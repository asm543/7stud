/**
 * 온라인 통합 테스트
 * 서버를 띄우고 웹소켓 봇 두 명으로 방 만들기부터 한 판 끝까지, 그리고 여러 판을 무작위로 치른다.
 * 확인: 권한(방장 전용, 차례), 판 검증, 상대 단어 비공개(끝나기 전), 체크·줄 판정 일관성, 직접 체크,
 * 재접속(같은 자리 복원), 다른 창 접속 시 이전 창 내보내기, 세 번째 사람 거절, 채팅, 한 판 더, 정적 파일.
 */
'use strict';

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const R = require('../public/rules.js');
const { start } = require('../server.js');

const RANDOM_GAMES = Number(process.argv[2]) || 120;
let port = 0;
let passed = 0;

/**
 * 테스트용 웹소켓 봇
 * 받은 메시지를 모두 기록하고, 조건에 맞는 메시지를 기다릴 수 있다.
 */
class Bot {
  /**
   * @param {string} name 이름
   * @param {string} [token] 재접속 토큰 (없으면 새로 만든다)
   */
  constructor(name, token) {
    this.name = name;
    this.token = token || crypto.randomBytes(18).toString('base64url');
    this.log = [];
    this.waiters = [];
    this.state = null;
  }

  /**
   * 서버에 연결한다.
   * @returns {Promise<Bot>} 연결된 봇
   */
  open() {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on('message', (raw) => {
      const text = String(raw);
      const msg = JSON.parse(text);
      this.log.push({ msg, text });
      if (msg.t === 'state') this.state = msg;
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(msg)) return true;
        clearTimeout(w.timer);
        w.resolve(msg);
        return false;
      });
    });
    return new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve(this));
      this.ws.once('error', reject);
    });
  }

  /**
   * 메시지를 보낸다.
   * @param {object} msg 보낼 메시지
   */
  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }

  /**
   * 앞으로 올 메시지 중 조건에 맞는 것을 기다린다.
   * @param {function(object): boolean} pred 조건
   * @param {string} label 시간 초과 때 보여줄 설명
   * @returns {Promise<object>} 메시지
   */
  waitFor(pred, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: 시간 초과 (${label})`)), 3000);
      this.waiters.push({ pred, resolve, timer });
    });
  }

  /**
   * 메시지를 보내고 그 결과로 오는 상태나 오류를 기다린다.
   * @param {object} msg 보낼 메시지
   * @param {function(object): boolean} pred 기다릴 조건
   * @param {string} label 설명
   * @returns {Promise<object>} 메시지
   */
  request(msg, pred, label) {
    const waiting = this.waitFor(pred, label || msg.t);
    this.send(msg);
    return waiting;
  }

  /**
   * 오류 메시지를 기대하며 보낸다.
   * @param {object} msg 보낼 메시지
   * @param {string} code 기대하는 오류 코드
   */
  async expectError(msg, code) {
    const err = await this.request(msg, (m) => m.t === 'error', `error ${code}`);
    assert.strictEqual(err.code, code, `${msg.t}: ${err.code} (${err.msg})`);
  }

  /**
   * 연결을 닫는다.
   * @returns {Promise<void>} 닫힌 뒤
   */
  close() {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

/**
 * 테스트 하나를 실행하고 결과를 출력한다.
 * @param {string} name 테스트 이름
 * @param {function(): Promise<void>} fn 테스트 본문
 */
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/**
 * HTTP GET 요청을 보낸다.
 * @param {string} path 경로
 * @returns {Promise<{status: number, body: string}>} 응답
 */
function get(path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

/**
 * 두 봇으로 방을 만들고 참가까지 마친다.
 * @param {object} [settings] 방장이 바꿀 설정
 * @returns {Promise<{a: Bot, b: Bot, code: string}>} 방장 봇, 참가 봇, 방 코드
 */
async function setupRoom(settings) {
  const a = await new Bot('A').open();
  const b = await new Bot('B').open();
  const joined = await a.request({ t: 'create', token: a.token, name: '상민' }, (m) => m.t === 'joined');
  await b.request({ t: 'join', code: joined.code, token: b.token, name: '선민' }, (m) => m.t === 'state' && m.players.length === 2);
  if (settings) await a.request({ t: 'settings', patch: settings }, (m) => m.t === 'state' && Object.keys(settings).every((k) => m.settings[k] === settings[k]));
  return { a, b, code: joined.code };
}

/**
 * 판 단어를 만든다. shared개는 두 사람이 같이 쓰고, 나머지는 각자만 쓴다.
 * @param {string} prefix 각자만 쓰는 단어 앞부분
 * @param {number} size 판 크기
 * @param {number} shared 같이 쓰는 단어 수
 * @returns {string[]} 섞인 단어 목록
 */
function makeWords(prefix, size, shared) {
  const total = size * size;
  const list = [];
  for (let i = 0; i < shared; i += 1) list.push(`공통${i}`);
  for (let i = shared; i < total; i += 1) list.push(`${prefix}${i}`);
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * 상태 하나가 규칙과 맞는지 검사한다 (체크 수 = 부르기 결과, 줄 계산, 차례).
 * @param {object} st 상태
 */
function checkInvariants(st) {
  if (st.phase !== 'play' && st.phase !== 'end') return;
  const { size } = st.settings;
  assert.deepStrictEqual(st.mine.lines, R.completedLines(size, st.mine.marks));
  assert.deepStrictEqual(st.opp.lines, R.completedLines(size, st.opp.marks));
  const myMarked = st.mine.marks.filter(Boolean).length;
  const expectMine = st.calls.filter((c) => c.mine !== null).length;
  assert.strictEqual(myMarked, expectMine, '내 체크 수와 부르기 기록이 다름');
  const oppMarked = st.opp.marks.filter(Boolean).length;
  assert.strictEqual(oppMarked, st.calls.filter((c) => c.theirs).length, '상대 체크 수와 부르기 기록이 다름');
  st.calls.forEach((c) => {
    if (c.by === 'me') assert.notStrictEqual(c.mine, null, '내가 부른 단어는 내 판에 체크돼야 함');
    if (c.mine !== null) assert.ok(st.mine.marks[c.mine], '부르기 기록의 칸이 체크돼 있어야 함');
    if (c.mine !== null && !c.claimed) assert.strictEqual(R.normalize(st.mine.words[c.mine]), R.normalize(c.word));
  });
  if (st.phase === 'end') {
    const t = st.settings.target;
    const mineWin = st.mine.lines.length >= t;
    const oppWin = st.opp.lines.length >= t;
    assert.ok(mineWin || oppWin, '끝났는데 아무도 목표에 닿지 않음');
    if (st.result.draw) assert.ok(mineWin && oppWin);
    else assert.strictEqual(st.result.winner === st.me, mineWin);
    assert.ok(Array.isArray(st.opp.words), '끝나면 상대 판이 공개돼야 함');
  } else {
    assert.strictEqual(st.opp.words, null, '끝나기 전에는 상대 판이 비공개여야 함');
  }
}

/**
 * 받은 메시지 중 게임이 끝나기 전의 것에 상대만 쓴 단어가 들어 있지 않은지 검사한다.
 * @param {Bot} bot 검사할 봇
 * @param {string} oppPrefix 상대만 쓰는 단어 앞부분
 */
function checkNoLeak(bot, oppPrefix) {
  bot.log.forEach(({ msg, text }) => {
    if (msg.t === 'state' && msg.phase === 'end') return;
    if (!text.includes(oppPrefix)) return;
    const called = msg.t === 'state' ? msg.calls.map((c) => c.word) : [];
    const leaked = (text.match(new RegExp(`${oppPrefix}\\d+`, 'g')) || []).filter((w) => !called.includes(w));
    assert.deepStrictEqual(leaked, [], `${bot.name}에게 상대 단어가 새어 나감: ${leaked.join(', ')}`);
  });
}

/**
 * 판을 채우고 두 사람 모두 준비해서 게임을 시작한다.
 * @param {Bot} a 방장 봇
 * @param {Bot} b 참가 봇
 * @param {number} size 판 크기
 * @param {number} shared 같이 쓰는 단어 수
 * @returns {Promise<object>} 게임이 시작된 방장 쪽 상태
 */
async function fillAndReady(a, b, size, shared) {
  await a.request({ t: 'ready', ready: true, words: makeWords('에이단어', size, shared) }, (m) => m.t === 'state' && m.mine.ready);
  return Promise.all([
    a.waitFor((m) => m.t === 'state' && m.phase === 'play', 'A play'),
    b.request({ t: 'ready', ready: true, words: makeWords('비단어', size, shared) }, (m) => m.t === 'state' && m.phase === 'play', 'B play')
  ]).then(([sa]) => sa);
}

/**
 * 차례대로 무작위 칸을 불러 게임을 끝까지 진행한다. 가끔 직접 체크도 한다.
 * @param {Bot} a 방장 봇
 * @param {Bot} b 참가 봇
 * @param {number} claimChance 직접 체크를 시도할 확률
 * @returns {Promise<object>} 끝난 방장 쪽 상태
 */
async function playOut(a, b, claimChance) {
  const bots = [a, b];
  let guard = 0;
  while (a.state.phase === 'play') {
    guard += 1;
    assert.ok(guard < 200, '게임이 끝나지 않음');
    const turnBot = bots[a.state.turn];
    const st = turnBot.state;
    checkInvariants(st);
    checkInvariants(bots[1 - a.state.turn].state);
    const last = st.calls[st.calls.length - 1];
    const free = st.mine.marks.map((m, i) => (m ? -1 : i)).filter((i) => i >= 0);
    if (last && last.by === 'opp' && last.mine === null && !last.claimed && Math.random() < claimChance) {
      const cell = free[crypto.randomInt(free.length)];
      await turnBot.request({ t: 'claim', cell }, (m) => m.t === 'state' && m.calls[m.calls.length - 1].claimed, 'claim');
      if (turnBot.state.phase !== 'play') break;
      await turnBot.expectError({ t: 'claim', cell: turnBot.state.mine.marks.findIndex((m) => !m) }, 'no_claim');
      continue;
    }
    const cell = free[crypto.randomInt(free.length)];
    const before = st.calls.length;
    await Promise.all([
      turnBot.request({ t: 'call', cell }, (m) => m.t === 'state' && m.calls.length === before + 1, 'call'),
      bots[1 - a.state.turn].waitFor((m) => m.t === 'state' && m.calls.length === before + 1, 'call seen')
    ]);
  }
  checkInvariants(a.state);
  checkInvariants(b.state);
  return a.state;
}

/**
 * 모든 테스트를 실행한다.
 */
async function main() {
  const server = await start(0);
  port = server.port;
  console.log('online');

  await test('정적 파일, /healthz, 폴더 밖 경로 차단', async () => {
    const home = await get('/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.body.includes('둘이서 빙고'));
    assert.strictEqual((await get('/healthz')).body, 'ok');
    assert.strictEqual((await get('/rules.js')).status, 200);
    assert.strictEqual((await get('/../server.js')).status, 404);
    assert.strictEqual((await get('/%2e%2e/server.js')).status, 404);
  });

  await test('방 만들기, 참가, 권한, 설정, 세 번째 사람 거절', async () => {
    const { a, b, code } = await setupRoom();
    assert.strictEqual(a.state.me, 0);
    assert.strictEqual(b.state.me, 1);
    assert.deepStrictEqual(b.state.players.map((p) => p.name), ['상민', '선민']);
    await b.expectError({ t: 'settings', patch: { size: 3 } }, 'not_host');
    await b.expectError({ t: 'start' }, 'not_host');
    await a.expectError({ t: 'settings', patch: { size: 6 } }, 'bad_settings');
    await a.request({ t: 'settings', patch: { size: 4 } }, (m) => m.t === 'state' && m.settings.size === 4);
    assert.strictEqual(a.state.settings.target, R.defaultTarget(4));
    await a.request({ t: 'settings', patch: { target: 50, topic: '  좋아하는   음식 ', first: 'guest' } }, (m) => m.t === 'state' && m.settings.first === 'guest');
    assert.strictEqual(a.state.settings.target, R.maxLines(4));
    assert.strictEqual(a.state.settings.topic, '좋아하는 음식');
    const c = await new Bot('C').open();
    await c.expectError({ t: 'join', code, token: c.token, name: '셋째' }, 'room_full');
    await c.expectError({ t: 'join', code: 'ZZZZZ', token: c.token, name: '셋째' }, 'no_room');
    await Promise.all([a.close(), b.close(), c.close()]);
  });

  await test('한 판 끝까지: 판 검증, 차례, 비공개, 직접 체크, 결과, 한 판 더', async () => {
    const { a, b } = await setupRoom({ size: 4, target: 2, first: 'host' });
    await a.request({ t: 'start' }, (m) => m.t === 'state' && m.phase === 'fill');
    assert.strictEqual(a.state.mine.words.length, 16);
    const dup = makeWords('에이단어', 4, 0);
    dup[3] = dup[0];
    await a.expectError({ t: 'ready', ready: true, words: dup }, 'invalid_board');
    await a.expectError({ t: 'ready', ready: true, words: dup.slice(0, 15) }, 'invalid_board');
    await a.request({ t: 'board', words: makeWords('에이단어', 4, 6) }, (m) => m.t === 'state');
    await b.waitFor((m) => m.t === 'state' && m.opp.filled === 16, 'B sees filled count');
    const play = await fillAndReady(a, b, 4, 6);
    assert.strictEqual(play.turn, 0);
    await b.expectError({ t: 'call', cell: 0 }, 'not_turn');
    await a.expectError({ t: 'call', cell: 99 }, 'bad_cell');
    await b.expectError({ t: 'claim', cell: 0 }, 'no_claim');
    const end = await playOut(a, b, 0.5);
    assert.strictEqual(end.phase, 'end');
    checkNoLeak(a, '비단어');
    checkNoLeak(b, '에이단어');
    const wordsBefore = b.state.mine.words.slice();
    await Promise.all([
      a.request({ t: 'rematch' }, (m) => m.t === 'state' && m.phase === 'fill' && m.round === 2),
      b.waitFor((m) => m.t === 'state' && m.phase === 'fill' && m.round === 2, 'B rematch')
    ]);
    assert.deepStrictEqual(b.state.mine.words, wordsBefore, '한 판 더 하면 이전 판 단어가 남아야 함');
    assert.strictEqual(b.state.mine.ready, false);
    await Promise.all([a.close(), b.close()]);
  });

  await test('재접속: 같은 토큰이면 같은 자리와 쓰던 판 복원, 다른 창은 이전 창을 내보냄', async () => {
    const { a, b, code } = await setupRoom({ size: 3 });
    await a.request({ t: 'start' }, (m) => m.t === 'state' && m.phase === 'fill');
    const draft = ['하나', '둘', '', '', '다섯', '', '', '', '아홉'];
    await b.request({ t: 'board', words: draft }, (m) => m.t === 'state');
    const seenOff = a.waitFor((m) => m.t === 'state' && m.players[1] && !m.players[1].connected, 'B off');
    await b.close();
    await seenOff;
    const b2 = await new Bot('B2', b.token).open();
    const back = await b2.request({ t: 'join', code, token: b.token, name: '' }, (m) => m.t === 'state');
    assert.strictEqual(back.me, 1);
    assert.strictEqual(back.players[1].name, '선민');
    assert.deepStrictEqual(back.mine.words, draft);
    const b3 = await new Bot('B3', b.token).open();
    const kicked = b2.waitFor((m) => m.t === 'kicked', 'kicked');
    await b3.request({ t: 'join', code, token: b.token, name: '선민' }, (m) => m.t === 'state');
    await kicked;
    await b2.expectError({ t: 'chat', text: '안녕' }, 'not_in_room');
    await Promise.all([a.close(), b2.close(), b3.close()]);
  });

  await test('채팅, 로비에서 나가기, 방장 넘겨받기', async () => {
    const { a, b } = await setupRoom();
    await Promise.all([
      a.request({ t: 'chat', text: '  빙고 하자 ' }, (m) => m.t === 'state' && m.chat.length === 1),
      b.waitFor((m) => m.t === 'state' && m.chat.length === 1, 'B chat')
    ]);
    assert.deepStrictEqual([b.state.chat[0].by, b.state.chat[0].text], ['opp', '빙고 하자']);
    await Promise.all([a.request({ t: 'leave' }, (m) => m.t === 'left'), b.waitFor((m) => m.t === 'state' && m.players.length === 1, 'B alone')]);
    assert.strictEqual(b.state.me, 0, '남은 사람이 방장이 돼야 함');
    await b.request({ t: 'settings', patch: { size: 3 } }, (m) => m.t === 'state' && m.settings.size === 3);
    await b.expectError({ t: 'start' }, 'need_two');
    await Promise.all([a.close(), b.close()]);
  });

  await test(`무작위 ${RANDOM_GAMES}판 (3×3 ~ 5×5, 목표 줄 무작위, 직접 체크 섞기)`, async () => {
    const tally = { win: 0, lose: 0, draw: 0 };
    for (let g = 0; g < RANDOM_GAMES; g += 1) {
      const size = R.SIZES[g % 3];
      const target = 1 + crypto.randomInt(Math.min(R.maxLines(size), 5));
      const { a, b } = await setupRoom({ size, target, first: 'random' });
      await a.request({ t: 'start' }, (m) => m.t === 'state' && m.phase === 'fill');
      await fillAndReady(a, b, size, crypto.randomInt(size * size + 1));
      const end = await playOut(a, b, 0.3);
      checkNoLeak(a, '비단어');
      checkNoLeak(b, '에이단어');
      if (end.result.draw) tally.draw += 1;
      else if (end.result.winner === 0) tally.win += 1;
      else tally.lose += 1;
      await Promise.all([a.close(), b.close()]);
    }
    console.log(`    방장 승 ${tally.win}, 상대 승 ${tally.lose}, 무승부 ${tally.draw}`);
  });

  await server.stop();
  console.log(`online: ${passed}개 통과`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
