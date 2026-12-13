/**
 * 둘이서 빙고 서버
 * HTTP로 정적 파일(public/)과 상태 확인용 /healthz를 제공하고,
 * WebSocket(/ws)으로 방 만들기·참가·재접속, 판 채우기, 번갈아 부르기, 줄 판정, 한 판 더, 채팅을 처리한다.
 * 상대 판의 단어는 게임이 끝나기 전까지 절대 보내지 않는다.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const Rules = require('./public/rules.js');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROOMS = 300;
const MAX_PLAYERS = 2;
const ROOM_IDLE_MS = 30 * 60 * 1000;
const SWEEP_MS = 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const CHAT_KEEP = 60;
const CHAT_MAX_LEN = 200;
const NAME_MAX_LEN = 12;
const TOPIC_MAX_LEN = 30;
const MAX_MESSAGE_BYTES = 8 * 1024;
const RATE_WINDOW_MS = 5000;
const RATE_MAX_MESSAGES = 60;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 5;
const FIRST_OPTIONS = ['random', 'host', 'guest'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

const rooms = new Map();

/**
 * 사용자에게 그대로 보여줄 수 있는 오류.
 * @param {string} code 오류 종류 (클라이언트 분기용)
 * @param {string} msg 사용자에게 보여줄 문구
 */
class BingoError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
  }
}

/**
 * 아직 쓰이지 않은 방 코드를 만든다.
 * @returns {string} CODE_CHARS로 이루어진 5자리 코드
 */
function generateCode() {
  let code = '';
  do {
    code = Array.from({ length: CODE_LEN }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

/**
 * 닉네임을 정리한다.
 * @param {*} name 입력값
 * @returns {string} 공백 정리 후 최대 12자, 비어 있으면 '이름 없음'
 */
function cleanName(name) {
  const text = typeof name === 'string' ? name.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  return Array.from(text).slice(0, NAME_MAX_LEN).join('') || '이름 없음';
}

/**
 * 재접속용 토큰을 검사한다.
 * @param {*} token 클라이언트가 보낸 토큰
 * @returns {string} 그대로 쓸 수 있는 토큰
 * @throws {BingoError} 형식이 맞지 않을 때
 */
function cleanToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
    throw new BingoError('bad_token', '접속 정보가 올바르지 않아요. 새로고침 후 다시 해주세요.');
  }
  return token;
}

/**
 * 새 방 객체를 만든다.
 * @param {string} code 방 코드
 * @returns {object} 로비 단계의 빈 방
 */
function createRoom(code) {
  return {
    code,
    players: [],
    boards: [],
    settings: { size: 5, target: Rules.defaultTarget(5), topic: '', first: 'random' },
    phase: 'lobby',
    round: 0,
    marks: [],
    calls: [],
    turn: 0,
    result: null,
    chat: [],
    chatSeq: 0,
    lastActive: Date.now()
  };
}

/**
 * 토큰으로 방 안의 자리 번호를 찾는다.
 * @param {object} room 방
 * @param {string} token 재접속 토큰
 * @returns {number} 자리 번호(0 = 방장, 1 = 상대), 없으면 -1
 */
function seatOf(room, token) {
  return room.players.findIndex((p) => p.token === token);
}

/**
 * 연결에 묶인 방과 자리 번호를 확인한다.
 * @param {object} conn 연결 정보
 * @returns {{room: object, idx: number}} 현재 방과 자리 번호
 * @throws {BingoError} 방에 들어가 있지 않을 때
 */
function requireSeat(conn) {
  const room = conn.code ? rooms.get(conn.code) : null;
  const idx = room ? seatOf(room, conn.token) : -1;
  if (!room || idx < 0 || room.players[idx].ws !== conn.ws) {
    throw new BingoError('not_in_room', '방에 들어가 있지 않아요.');
  }
  return { room, idx };
}

/**
 * 방장인지 확인한다.
 * @param {number} idx 자리 번호
 * @throws {BingoError} 방장이 아닐 때
 */
function requireHost(idx) {
  if (idx !== 0) throw new BingoError('not_host', '방장만 할 수 있어요.');
}

/**
 * 방의 진행 단계를 확인한다.
 * @param {object} room 방
 * @param {string} phase 기대하는 단계 (lobby, fill, play, end)
 * @throws {BingoError} 단계가 다를 때
 */
function requirePhase(room, phase) {
  if (room.phase !== phase) throw new BingoError('bad_phase', '지금은 할 수 없는 동작이에요.');
}

/**
 * 웹소켓으로 JSON 메시지를 보낸다. 열려 있지 않으면 무시한다.
 * @param {WebSocket} ws 대상 소켓
 * @param {object} payload 보낼 객체
 */
function send(ws, payload) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
}

/**
 * 연결을 방 자리에 묶는다. 같은 자리에 이미 다른 창이 붙어 있으면 그 창을 내보낸다.
 * @param {object} conn 연결 정보
 * @param {object} room 방
 * @param {number} idx 자리 번호
 */
function attach(conn, room, idx) {
  const player = room.players[idx];
  if (player.ws && player.ws !== conn.ws) {
    const old = player.ws;
    if (old.conn) old.conn.code = null;
    send(old, { t: 'kicked', msg: '다른 창에서 이 방에 들어와서 여기서는 연결을 끊었어요.' });
  }
  player.ws = conn.ws;
  player.connected = true;
  conn.code = room.code;
  room.lastActive = Date.now();
}

/**
 * 연결이 다른 방에 묶여 있으면 그 자리를 '연결 끊김'으로 바꾼다.
 * @param {object} conn 연결 정보
 */
function detach(conn) {
  const room = conn.code ? rooms.get(conn.code) : null;
  conn.code = null;
  if (!room) return;
  const idx = seatOf(room, conn.token);
  if (idx >= 0 && room.players[idx].ws === conn.ws) {
    room.players[idx].ws = null;
    room.players[idx].connected = false;
    broadcast(room);
  }
}

/**
 * 방에 사람을 앉힌다.
 * @param {object} room 방
 * @param {string} token 재접속 토큰
 * @param {string} name 닉네임
 * @returns {number} 앉은 자리 번호
 */
function addPlayer(room, token, name) {
  room.players.push({ token, name, ws: null, connected: false });
  room.boards.push({ words: [], ready: false });
  return room.players.length - 1;
}

/**
 * 판 채우기 단계로 들어간다. 판 크기가 같으면 이전 판의 단어를 그대로 남긴다.
 * @param {object} room 방
 */
function enterFill(room) {
  const total = room.settings.size * room.settings.size;
  room.boards.forEach((board) => {
    if (board.words.length !== total) board.words = Array(total).fill('');
    board.ready = false;
  });
  room.marks = [];
  room.calls = [];
  room.result = null;
  room.round += 1;
  room.phase = 'fill';
}

/**
 * 두 사람이 모두 준비되면 게임을 시작한다. 먼저 부를 사람은 설정에 따라 정한다.
 * @param {object} room 방
 */
function enterPlay(room) {
  const total = room.settings.size * room.settings.size;
  room.marks = room.boards.map(() => Array(total).fill(null));
  room.calls = [];
  room.result = null;
  if (room.settings.first === 'host') room.turn = 0;
  else if (room.settings.first === 'guest') room.turn = 1;
  else room.turn = crypto.randomInt(2);
  room.phase = 'play';
}

/**
 * 두 사람의 완성된 줄을 세서 승부가 났으면 게임을 끝낸다. 동시에 목표에 닿으면 무승부.
 * @param {object} room 방
 * @returns {boolean} 게임이 끝났으면 true
 */
function settle(room) {
  const { size, target } = room.settings;
  const reached = room.marks.map((marks) => Rules.completedLines(size, marks).length >= target);
  if (!reached[0] && !reached[1]) return false;
  room.result = reached[0] && reached[1] ? { draw: true, winner: null } : { draw: false, winner: reached[0] ? 0 : 1 };
  room.phase = 'end';
  return true;
}

/**
 * 판에서 같은 단어가 있는 칸을 찾는다.
 * @param {string[]} words 판의 단어 목록
 * @param {string} word 찾을 단어
 * @returns {number} 칸 번호, 없으면 -1
 */
function findWord(words, word) {
  const key = Rules.normalize(word);
  return words.findIndex((w) => Rules.normalize(w) === key);
}

/**
 * 칸 번호가 판 범위 안의 정수인지 확인한다.
 * @param {object} room 방
 * @param {*} cell 칸 번호
 * @returns {number} 검증된 칸 번호
 * @throws {BingoError} 범위를 벗어날 때
 */
function requireCell(room, cell) {
  const total = room.settings.size * room.settings.size;
  if (!Number.isInteger(cell) || cell < 0 || cell >= total) {
    throw new BingoError('bad_cell', '그 칸은 고를 수 없어요.');
  }
  return cell;
}

/**
 * 한 사람에게 보낼 방 상태를 만든다. 상대 판의 단어는 게임이 끝났을 때만 넣는다.
 * @param {object} room 방
 * @param {number} me 받는 사람의 자리 번호
 * @returns {object} state 메시지
 */
function buildState(room, me) {
  const { size } = room.settings;
  const opp = me === 0 ? 1 : 0;
  const hasOpp = room.players.length > 1;
  const myMarks = room.marks[me] || null;
  const oppMarks = hasOpp ? room.marks[opp] || null : null;
  const myBoard = room.boards[me];
  const oppBoard = hasOpp ? room.boards[opp] : null;
  return {
    t: 'state',
    code: room.code,
    me,
    phase: room.phase,
    round: room.round,
    settings: { ...room.settings },
    players: room.players.map((p) => ({ name: p.name, connected: p.connected })),
    turn: room.turn,
    result: room.result,
    mine: {
      words: myBoard.words.slice(),
      ready: myBoard.ready,
      marks: myMarks ? myMarks.map((m) => (m ? { by: m.by === me ? 'me' : 'opp', call: m.call, manual: m.manual } : null)) : null,
      lines: myMarks ? Rules.completedLines(size, myMarks) : []
    },
    opp: oppBoard
      ? {
          filled: oppBoard.words.filter((w) => Rules.normalize(w)).length,
          ready: oppBoard.ready,
          marks: oppMarks ? oppMarks.map((m) => (m ? { by: m.by === me ? 'me' : 'opp', call: m.call, manual: m.manual } : null)) : null,
          lines: oppMarks ? Rules.completedLines(size, oppMarks) : [],
          words: room.phase === 'end' ? oppBoard.words.slice() : null
        }
      : null,
    calls: room.calls.map((c) => ({
      no: c.no,
      by: c.by === me ? 'me' : 'opp',
      word: c.word,
      mine: c.cells[me],
      theirs: c.cells[opp] !== null,
      claimed: c.claimed
    })),
    chat: room.chat.map((m) => ({ seq: m.seq, by: m.by === me ? 'me' : 'opp', text: m.text, at: m.at }))
  };
}

/**
 * 방에 연결된 모든 사람에게 각자의 상태를 보낸다.
 * @param {object} room 방
 */
function broadcast(room) {
  room.players.forEach((p, idx) => {
    if (p.connected) send(p.ws, buildState(room, idx));
  });
}

/**
 * 새 방을 만들고 만든 사람을 방장 자리에 앉힌다.
 * @param {object} conn 연결 정보
 * @param {object} msg {token, name}
 */
function handleCreate(conn, msg) {
  if (rooms.size >= MAX_ROOMS) throw new BingoError('server_full', '지금은 방을 더 만들 수 없어요. 잠시 뒤에 다시 해주세요.');
  const token = cleanToken(msg.token);
  detach(conn);
  conn.token = token;
  const room = createRoom(generateCode());
  rooms.set(room.code, room);
  const idx = addPlayer(room, token, cleanName(msg.name));
  attach(conn, room, idx);
  send(conn.ws, { t: 'joined', code: room.code, me: idx });
  broadcast(room);
}

/**
 * 방에 참가한다. 같은 토큰이면 원래 자리로 돌아간다.
 * @param {object} conn 연결 정보
 * @param {object} msg {code, token, name}
 */
function handleJoin(conn, msg) {
  const token = cleanToken(msg.token);
  const code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
  const room = rooms.get(code);
  if (!room) throw new BingoError('no_room', '방을 찾을 수 없어요. 코드를 확인하거나 새 방을 만들어주세요.');
  let idx = seatOf(room, token);
  if (idx < 0) {
    if (room.players.length >= MAX_PLAYERS) throw new BingoError('room_full', '이 방에는 이미 두 사람이 있어요.');
    if (room.phase !== 'lobby') throw new BingoError('in_game', '이미 게임이 진행 중인 방이에요.');
    if (conn.code !== code || conn.token !== token) detach(conn);
    conn.token = token;
    idx = addPlayer(room, token, cleanName(msg.name));
  } else {
    if (conn.code && (conn.code !== code || conn.token !== token)) detach(conn);
    conn.token = token;
    if (typeof msg.name === 'string' && msg.name.trim()) room.players[idx].name = cleanName(msg.name);
  }
  attach(conn, room, idx);
  send(conn.ws, { t: 'joined', code: room.code, me: idx });
  broadcast(room);
}

/**
 * 방에서 나간다. 로비에서는 자리를 비우고, 게임 중에는 자리를 남겨 같은 링크로 돌아올 수 있게 한다.
 * @param {object} conn 연결 정보
 */
function handleLeave(conn) {
  const { room, idx } = requireSeat(conn);
  conn.code = null;
  if (room.phase === 'lobby') {
    room.players.splice(idx, 1);
    room.boards.splice(idx, 1);
    if (!room.players.length) {
      rooms.delete(room.code);
    }
  } else {
    room.players[idx].ws = null;
    room.players[idx].connected = false;
  }
  send(conn.ws, { t: 'left' });
  if (rooms.has(room.code)) broadcast(room);
}

/**
 * 방장이 로비에서 설정(판 크기, 목표 줄 수, 주제, 먼저 부를 사람)을 바꾼다.
 * @param {object} conn 연결 정보
 * @param {object} msg {patch: {size?, target?, topic?, first?}}
 */
function handleSettings(conn, msg) {
  const { room, idx } = requireSeat(conn);
  requireHost(idx);
  requirePhase(room, 'lobby');
  const patch = msg.patch && typeof msg.patch === 'object' ? msg.patch : {};
  const next = { ...room.settings };
  if (patch.size !== undefined) {
    if (!Rules.isValidSize(patch.size)) throw new BingoError('bad_settings', '판 크기는 3, 4, 5 중에서 골라주세요.');
    if (patch.size !== next.size) next.target = Rules.defaultTarget(patch.size);
    next.size = patch.size;
  }
  if (patch.target !== undefined) next.target = Rules.clampTarget(next.size, patch.target);
  if (patch.topic !== undefined) {
    const topic = typeof patch.topic === 'string' ? patch.topic.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
    next.topic = Array.from(topic).slice(0, TOPIC_MAX_LEN).join('');
  }
  if (patch.first !== undefined) {
    if (!FIRST_OPTIONS.includes(patch.first)) throw new BingoError('bad_settings', '먼저 부를 사람을 다시 골라주세요.');
    next.first = patch.first;
  }
  next.target = Rules.clampTarget(next.size, next.target);
  room.settings = next;
  broadcast(room);
}

/**
 * 방장이 판 채우기를 시작한다. 두 사람이 모두 있어야 한다.
 * @param {object} conn 연결 정보
 */
function handleStart(conn) {
  const { room, idx } = requireSeat(conn);
  requireHost(idx);
  requirePhase(room, 'lobby');
  if (room.players.length < MAX_PLAYERS) throw new BingoError('need_two', '상대가 들어와야 시작할 수 있어요.');
  enterFill(room);
  broadcast(room);
}

/**
 * 채우는 중인 판을 서버에 저장한다 (재접속 때 복원용). 상대에게는 채운 칸 수만 알려진다.
 * @param {object} conn 연결 정보
 * @param {object} msg {words: string[]}
 */
function handleBoard(conn, msg) {
  const { room, idx } = requireSeat(conn);
  requirePhase(room, 'fill');
  const board = room.boards[idx];
  if (board.ready) throw new BingoError('locked', '준비 완료 상태에서는 고칠 수 없어요. 다시 고치기를 눌러주세요.');
  const total = room.settings.size * room.settings.size;
  if (!Array.isArray(msg.words) || msg.words.length !== total) throw new BingoError('bad_board', '판 크기가 맞지 않아요. 새로고침 후 다시 채워주세요.');
  board.words = msg.words.map((w) => Rules.cleanWord(w));
  broadcast(room);
}

/**
 * 준비 완료를 켜거나 끈다. 켤 때는 판을 검사하고, 두 사람이 모두 준비되면 게임을 시작한다.
 * @param {object} conn 연결 정보
 * @param {object} msg {ready: boolean, words?: string[]}
 */
function handleReady(conn, msg) {
  const { room, idx } = requireSeat(conn);
  requirePhase(room, 'fill');
  const board = room.boards[idx];
  if (!msg.ready) {
    board.ready = false;
    broadcast(room);
    return;
  }
  const words = Array.isArray(msg.words) ? msg.words.map((w) => Rules.cleanWord(w)) : board.words;
  const check = Rules.validateBoard(words, room.settings.size);
  if (!check.ok) throw new BingoError('invalid_board', check.message);
  board.words = words;
  board.ready = true;
  if (room.boards.length === MAX_PLAYERS && room.boards.every((b) => b.ready)) enterPlay(room);
  broadcast(room);
}

/**
 * 내 차례에 내 판의 칸 하나를 불러서 체크한다. 상대 판에 같은 단어가 있으면 함께 체크된다.
 * @param {object} conn 연결 정보
 * @param {object} msg {cell: number}
 */
function handleCall(conn, msg) {
  const { room, idx } = requireSeat(conn);
  requirePhase(room, 'play');
  if (room.turn !== idx) throw new BingoError('not_turn', '아직 내 차례가 아니에요.');
  const cell = requireCell(room, msg.cell);
  if (room.marks[idx][cell]) throw new BingoError('marked', '이미 체크된 칸이에요.');
  const opp = idx === 0 ? 1 : 0;
  const no = room.calls.length + 1;
  const word = room.boards[idx].words[cell];
  room.marks[idx][cell] = { by: idx, call: no, manual: false };
  const oppCell = findWord(room.boards[opp].words, word);
  const matched = oppCell >= 0 && !room.marks[opp][oppCell];
  if (matched) room.marks[opp][oppCell] = { by: idx, call: no, manual: false };
  const cells = [null, null];
  cells[idx] = cell;
  cells[opp] = matched ? oppCell : null;
  room.calls.push({ no, by: idx, word, cells, claimed: false });
  if (!settle(room)) room.turn = opp;
  broadcast(room);
}

/**
 * 상대가 방금 부른 단어가 내 판에 자동으로 맞지 않았을 때, 비슷한 단어 칸을 직접 체크한다.
 * 내 차례가 시작된 뒤 내가 부르기 전까지, 한 번만 할 수 있다.
 * @param {object} conn 연결 정보
 * @param {object} msg {cell: number}
 */
function handleClaim(conn, msg) {
  const { room, idx } = requireSeat(conn);
  requirePhase(room, 'play');
  const last = room.calls[room.calls.length - 1];
  if (room.turn !== idx || !last || last.by === idx) throw new BingoError('no_claim', '상대가 방금 부른 단어에만 직접 체크할 수 있어요.');
  if (last.cells[idx] !== null || last.claimed) throw new BingoError('no_claim', '이 단어는 이미 내 판에 체크됐어요.');
  const cell = requireCell(room, msg.cell);
  if (room.marks[idx][cell]) throw new BingoError('marked', '이미 체크된 칸이에요.');
  room.marks[idx][cell] = { by: last.by, call: last.no, manual: true };
  last.cells[idx] = cell;
  last.claimed = true;
  settle(room);
  broadcast(room);
}

/**
 * 게임이 끝난 뒤 같은 설정으로 한 판 더 한다. 각자 이전 판의 단어가 남아 있다.
 * @param {object} conn 연결 정보
 */
function handleRematch(conn) {
  const { room } = requireSeat(conn);
  requirePhase(room, 'end');
  enterFill(room);
  broadcast(room);
}

/**
 * 방장이 게임이 끝난 뒤 설정을 바꾸러 로비로 돌아간다.
 * @param {object} conn 연결 정보
 */
function handleToLobby(conn) {
  const { room, idx } = requireSeat(conn);
  requireHost(idx);
  requirePhase(room, 'end');
  room.boards.forEach((b) => {
    b.ready = false;
  });
  room.phase = 'lobby';
  broadcast(room);
}

/**
 * 채팅 메시지를 남긴다. 최근 60개만 보관한다.
 * @param {object} conn 연결 정보
 * @param {object} msg {text: string}
 */
function handleChat(conn, msg) {
  const { room, idx } = requireSeat(conn);
  const text = typeof msg.text === 'string' ? Array.from(msg.text.normalize('NFC').trim()).slice(0, CHAT_MAX_LEN).join('') : '';
  if (!text) return;
  room.chatSeq += 1;
  room.chat.push({ seq: room.chatSeq, by: idx, text, at: Date.now() });
  if (room.chat.length > CHAT_KEEP) room.chat.splice(0, room.chat.length - CHAT_KEEP);
  broadcast(room);
}

const HANDLERS = {
  create: handleCreate,
  join: handleJoin,
  leave: handleLeave,
  settings: handleSettings,
  start: handleStart,
  board: handleBoard,
  ready: handleReady,
  call: handleCall,
  claim: handleClaim,
  rematch: handleRematch,
  lobby: handleToLobby,
  chat: handleChat
};

/**
 * 받은 메시지 하나를 처리한다. 사용자 오류는 error 메시지로 돌려준다.
 * @param {object} conn 연결 정보
 * @param {Buffer|string} raw 받은 원본 데이터
 */
function handleMessage(conn, raw) {
  const now = Date.now();
  if (now - conn.rateStart > RATE_WINDOW_MS) {
    conn.rateStart = now;
    conn.rateCount = 0;
  }
  conn.rateCount += 1;
  if (conn.rateCount > RATE_MAX_MESSAGES) return;
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch (err) {
    return;
  }
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.t === 'ping') {
    send(conn.ws, { t: 'pong' });
    return;
  }
  const handler = HANDLERS[msg.t];
  if (!handler) return;
  try {
    handler(conn, msg);
    const room = conn.code ? rooms.get(conn.code) : null;
    if (room) room.lastActive = Date.now();
  } catch (err) {
    if (err instanceof BingoError) {
      send(conn.ws, { t: 'error', code: err.code, msg: err.message, req: msg.t });
    } else {
      console.error(err);
      send(conn.ws, { t: 'error', code: 'server', msg: '서버에서 문제가 생겼어요. 잠시 뒤에 다시 해주세요.', req: msg.t });
    }
  }
}

/**
 * public/ 폴더의 정적 파일과 /healthz를 응답한다. 폴더 밖 경로는 막는다.
 * @param {http.IncomingMessage} req 요청
 * @param {http.ServerResponse} res 응답
 */
function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch (err) {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('ok');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404).end();
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('없는 페이지예요.');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

/**
 * 아무도 접속하지 않은 채 오래된 방을 지운다.
 */
function sweepRooms() {
  const now = Date.now();
  rooms.forEach((room, code) => {
    const anyone = room.players.some((p) => p.connected);
    if (!anyone && now - room.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  });
}

/**
 * HTTP + WebSocket 서버를 띄운다.
 * @param {number} port 들을 포트 (0이면 빈 포트)
 * @returns {Promise<{port: number, stop: function(): Promise<void>}>} 실제 포트와 종료 함수
 */
function start(port) {
  const server = http.createServer(serveStatic);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });

  wss.on('connection', (ws) => {
    const conn = { ws, code: null, token: null, rateStart: Date.now(), rateCount: 0 };
    ws.conn = conn;
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('message', (raw) => handleMessage(conn, raw));
    ws.on('close', () => detach(conn));
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.alive) {
        ws.terminate();
        return;
      }
      ws.alive = false;
      ws.ping();
    });
  }, HEARTBEAT_MS);
  const sweeper = setInterval(sweepRooms, SWEEP_MS);

  return new Promise((resolve) => {
    server.listen(port, () => {
      resolve({
        port: server.address().port,
        stop: () =>
          new Promise((done) => {
            clearInterval(heartbeat);
            clearInterval(sweeper);
            wss.clients.forEach((ws) => ws.terminate());
            wss.close();
            server.close(() => done());
          })
      });
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  start(port).then(({ port: actual }) => {
    console.log(`빙고 서버: http://localhost:${actual}`);
  });
}

module.exports = { start, rooms };
