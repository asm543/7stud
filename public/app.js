/**
 * 둘이서 빙고 클라이언트
 * 서버(WebSocket /ws)와 연결을 유지하고, 받은 방 상태에 맞춰 홈·입장 중·로비·판 채우기·게임·결과 화면을 그린다.
 * 화면은 처음 한 번 만들고(mount) 상태가 바뀌면 필요한 부분만 고쳐서(update) 입력 중인 값과 포커스를 지킨다.
 */
(function () {
  'use strict';

  const R = window.BingoRules;
  const KEYS = { token: 'bingo.token', name: 'bingo.name', last: 'bingo.last' };
  const CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/;
  const PING_MS = 25000;
  const DRAFT_DELAY_MS = 400;
  const TOPIC_DELAY_MS = 500;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING_PATH = 'M52 14C74 13 90 30 88 52C86 74 68 89 46 87C25 85 11 68 13 47C15 27 31 13 53 15C65 16 74 21 81 29';
  const TOPICS = ['좋아하는 음식', '같이 가고 싶은 곳', '데이트 하고 싶은 것', '요즘 빠진 것', '서로의 첫인상'];
  const DEMO_WORDS = ['떡볶이', '바다', '고양이', '노래방', '빙고', '산책', '영화', '라면', '여행'];
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const appEl = document.getElementById('app');
  const chatSlot = document.getElementById('chat-slot');
  const bannerEl = document.getElementById('conn-banner');
  const toastEl = document.getElementById('toast');

  const token = ensureToken();
  const ui = { state: null, code: null, creating: false, invite: null, screenKey: null, screen: null, chat: null };
  const net = { ws: null, queue: [], retry: 0, timer: null, lastPong: 0 };
  let toastTimer = null;

  /**
   * localStorage에서 값을 읽는다.
   * @param {string} key 키
   * @returns {string|null} 저장된 값 (저장소를 쓸 수 없으면 null)
   */
  function readStore(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  /**
   * localStorage에 값을 쓰거나 지운다. 실패하면 조용히 넘어간다.
   * @param {string} key 키
   * @param {string|null} value 저장할 값 (null이면 삭제)
   */
  function writeStore(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
    } catch (e) {
      return;
    }
  }

  /**
   * 이 브라우저의 재접속 토큰을 읽거나 새로 만든다.
   * @returns {string} 24자 토큰
   */
  function ensureToken() {
    const saved = readStore(KEYS.token);
    if (saved && /^[A-Za-z0-9_-]{16,64}$/.test(saved)) return saved;
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const bytes = new Uint8Array(24);
    window.crypto.getRandomValues(bytes);
    const fresh = Array.from(bytes, (b) => chars[b & 63]).join('');
    writeStore(KEYS.token, fresh);
    return fresh;
  }

  /**
   * 자식 노드를 붙인다. 문자열·숫자는 텍스트 노드로 넣고 null·false는 건너뛴다.
   * @param {Element} el 부모 요소
   * @param {Array<*>} children 자식 목록 (중첩 배열 허용)
   */
  function appendChildren(el, children) {
    children.flat(Infinity).forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    });
  }

  /**
   * HTML 요소를 만든다. 사용자 입력은 항상 텍스트 노드로 들어가므로 마크업으로 해석되지 않는다.
   * @param {string} tag 태그 이름
   * @param {object|null} props 속성 (class, text, dataset, on이벤트, 그 밖의 속성)
   * @param {...*} children 자식
   * @returns {HTMLElement} 만든 요소
   */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    Object.entries(props || {}).forEach(([key, value]) => {
      if (value === null || value === undefined || value === false) return;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    });
    appendChildren(el, children);
    return el;
  }

  /**
   * SVG 요소를 만든다.
   * @param {string} tag 태그 이름
   * @param {object|null} attrs 속성
   * @param {...*} children 자식
   * @returns {SVGElement} 만든 요소
   */
  function svg(tag, attrs, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value !== null && value !== undefined) el.setAttribute(key, String(value));
    });
    appendChildren(el, children);
    return el;
  }

  /**
   * 화면 아래에 짧은 알림을 잠깐 띄운다.
   * @param {string} message 알림 문구
   */
  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  /**
   * 단어 끝 글자의 받침에 맞는 조사를 붙인다.
   * @param {string} word 단어
   * @param {string} withFinal 받침이 있을 때 조사 (예: '이')
   * @param {string} withoutFinal 받침이 없을 때 조사 (예: '가')
   * @returns {string} 조사를 붙인 단어 (한글이 아니면 받침 없는 쪽)
   */
  function josa(word, withFinal, withoutFinal) {
    const code = word.charCodeAt(word.length - 1);
    if (code >= 0xac00 && code <= 0xd7a3) return word + ((code - 0xac00) % 28 ? withFinal : withoutFinal);
    return word + withoutFinal;
  }

  /**
   * 따옴표로 감싼 단어에 받침에 맞는 조사를 붙인다.
   * @param {string} word 단어
   * @param {string} withFinal 받침이 있을 때 조사
   * @param {string} withoutFinal 받침이 없을 때 조사
   * @returns {string} 예: ‘떡볶이’와
   */
  function quoted(word, withFinal, withoutFinal) {
    const particle = josa(word, withFinal, withoutFinal).slice(word.length);
    return `‘${word}’${particle}`;
  }

  /**
   * 방 상태에서 자리 번호의 이름을 꺼낸다.
   * @param {object} st 방 상태
   * @param {number} idx 자리 번호
   * @returns {string} 이름 (자리가 비었으면 '상대')
   */
  function nameOf(st, idx) {
    const p = st.players[idx];
    return p ? p.name : '상대';
  }

  /**
   * 상대 자리 번호를 구한다.
   * @param {object} st 방 상태
   * @returns {number} 상대 자리 번호
   */
  function oppIdx(st) {
    return st.me === 0 ? 1 : 0;
  }

  /**
   * 서버에 연결한다. 이미 연결 중이면 아무것도 하지 않는다. 끊기면 점점 간격을 늘려 다시 연결한다.
   */
  function connect() {
    if (net.ws && net.ws.readyState <= 1) return;
    clearTimeout(net.timer);
    const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`);
    net.ws = ws;
    ws.addEventListener('open', () => {
      if (net.ws !== ws) return;
      net.retry = 0;
      bannerEl.hidden = true;
      if (ui.code) rawSend({ t: 'join', code: ui.code, token, name: readStore(KEYS.name) || '' });
      net.queue.splice(0).forEach(rawSend);
      refreshConnection();
    });
    ws.addEventListener('message', (event) => {
      if (net.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      onMessage(msg);
    });
    ws.addEventListener('close', () => {
      if (net.ws !== ws) return;
      net.ws = null;
      bannerEl.hidden = !(ui.code && ui.state);
      const delay = Math.min(8000, 500 * 2 ** net.retry);
      net.retry += 1;
      net.timer = setTimeout(connect, delay);
      refreshConnection();
    });
  }

  /**
   * 화면으로 돌아왔을 때 연결이 살아 있는지 확인한다. 열려 보이는데 4초 안에 응답이 없으면 끊고 다시 연결한다.
   */
  function checkAlive() {
    if (!net.ws || net.ws.readyState !== 1) {
      connect();
      return;
    }
    const ws = net.ws;
    const sentAt = Date.now();
    rawSend({ t: 'ping' });
    setTimeout(() => {
      if (net.ws !== ws || net.lastPong >= sentAt) return;
      net.ws = null;
      ws.close();
      connect();
    }, 4000);
  }

  /**
   * 열린 소켓으로 바로 보낸다.
   * @param {object} msg 보낼 메시지
   */
  function rawSend(msg) {
    net.ws.send(JSON.stringify(msg));
  }

  /**
   * 메시지를 보낸다. 아직 연결되지 않았으면 연결된 뒤에 보내도록 쌓아 둔다.
   * @param {object} msg 보낼 메시지
   */
  function send(msg) {
    if (net.ws && net.ws.readyState === 1) rawSend(msg);
    else {
      net.queue.push(msg);
      connect();
    }
  }

  /**
   * 연결 여부가 바뀌었을 때 현재 화면에 알린다.
   */
  function refreshConnection() {
    if (ui.screen && ui.screen.onConnection) ui.screen.onConnection(Boolean(net.ws && net.ws.readyState === 1));
  }

  /**
   * 서버 메시지를 종류별로 처리한다.
   * @param {object} msg 받은 메시지
   */
  function onMessage(msg) {
    if (msg.t === 'joined') {
      ui.code = msg.code;
      ui.creating = false;
      ui.invite = null;
      writeStore(KEYS.last, msg.code);
      window.history.replaceState(null, '', `/?room=${msg.code}`);
    } else if (msg.t === 'state') {
      handleState(msg);
    } else if (msg.t === 'error') {
      handleError(msg);
    } else if (msg.t === 'pong') {
      net.lastPong = Date.now();
    } else if (msg.t === 'left') {
      leaveLocally();
    } else if (msg.t === 'kicked') {
      ui.invite = ui.code;
      ui.code = null;
      ui.state = null;
      render();
      toast(msg.msg);
    }
  }

  /**
   * 새 방 상태를 받아 변화에 맞는 알림을 띄우고 화면을 갱신한다.
   * @param {object} st 방 상태
   */
  function handleState(st) {
    if (st.code !== ui.code) return;
    const prev = ui.state && ui.state.code === st.code ? ui.state : null;
    ui.state = st;
    if (prev) notifyChanges(prev, st);
    render();
  }

  /**
   * 이전 상태와 비교해 상대 입장·연결 끊김, 내 차례 시작, 줄 완성을 알린다.
   * @param {object} prev 이전 상태
   * @param {object} st 새 상태
   */
  function notifyChanges(prev, st) {
    const before = prev.players[prev.me === 0 ? 1 : 0];
    const after = st.players[oppIdx(st)];
    if (!before && after) toast(`${josa(after.name, '이', '가')} 들어왔어요.`);
    else if (before && !after) toast(`${josa(before.name, '이', '가')} 나갔어요.`);
    else if (before && after && before.connected && !after.connected) toast(`${josa(after.name, '과', '와')} 연결이 끊겼어요. 같은 링크로 돌아올 수 있어요.`);
    else if (before && after && !before.connected && after.connected) toast(`${josa(after.name, '이', '가')} 다시 들어왔어요.`);
    if (st.phase !== 'play' || prev.phase !== 'play' || prev.round !== st.round) return;
    if (st.turn === st.me && prev.turn !== st.me && navigator.vibrate) navigator.vibrate(30);
    if (st.mine.lines.length > prev.mine.lines.length) toast(`${st.mine.lines.length}줄 완성!`);
    else if (st.opp && prev.opp && st.opp.lines.length > prev.opp.lines.length) {
      toast(`${josa(nameOf(st, oppIdx(st)), '이', '가')} ${st.opp.lines.length}줄을 채웠어요.`);
    }
  }

  /**
   * 서버 오류를 알리고, 입장에 실패했으면 홈으로 돌아간다.
   * @param {object} msg {code, msg, req}
   */
  function handleError(msg) {
    if (msg.req === 'join' || msg.req === 'create') {
      if (msg.code === 'no_room') {
        writeStore(KEYS.last, null);
        window.history.replaceState(null, '', '/');
        ui.invite = null;
      } else if (ui.code) {
        ui.invite = ui.code;
      }
      ui.code = null;
      ui.creating = false;
      ui.state = null;
      render();
    }
    toast(msg.msg);
  }

  /**
   * 방을 나간 뒤 로컬 상태를 비우고 홈으로 간다.
   */
  function leaveLocally() {
    ui.code = null;
    ui.state = null;
    ui.invite = null;
    writeStore(KEYS.last, null);
    window.history.replaceState(null, '', '/');
    render();
  }

  /**
   * 나가기 버튼: 확인 후 서버에 알린다. 연결이 없으면 바로 홈으로 간다.
   */
  function confirmLeave() {
    if (!window.confirm('방에서 나갈까요? 게임 중이면 같은 링크로 다시 돌아올 수 있어요.')) return;
    if (net.ws && net.ws.readyState === 1) rawSend({ t: 'leave' });
    else leaveLocally();
  }

  /**
   * 이름을 저장하고 방에 들어간다.
   * @param {string} code 방 코드
   * @param {string} name 이름
   */
  function joinRoom(code, name) {
    writeStore(KEYS.name, name);
    ui.code = code;
    ui.state = null;
    render();
    if (net.ws && net.ws.readyState === 1) rawSend({ t: 'join', code, token, name });
    else connect();
  }

  /**
   * 이름을 저장하고 새 방을 만든다.
   * @param {string} name 이름
   */
  function createRoom(name) {
    writeStore(KEYS.name, name);
    ui.creating = true;
    render();
    send({ t: 'create', token, name });
  }

  /**
   * 초대 링크를 공유 시트로 보내거나, 지원하지 않으면 복사한다.
   * @param {string} code 방 코드
   */
  async function shareInvite(code) {
    const url = `${window.location.origin}/?room=${code}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: '둘이서 빙고', text: `빙고 하자! 방 코드 ${code}`, url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    copyText(url, '초대 링크를 복사했어요.');
  }

  /**
   * 글자를 클립보드에 복사한다. 실패하면 직접 복사할 수 있게 창으로 보여준다.
   * @param {string} text 복사할 글자
   * @param {string} done 성공했을 때 알림 문구
   */
  async function copyText(text, done) {
    try {
      await navigator.clipboard.writeText(text);
      toast(done);
    } catch (e) {
      window.prompt('아래 내용을 복사해서 보내주세요.', text);
    }
  }

  /**
   * 칸마다 조금씩 다른 동그라미 기울기를 정한다.
   * @param {number} i 칸 번호
   * @returns {number} -9 ~ 9도
   */
  function ringTilt(i) {
    return ((i * 47) % 19) - 9;
  }

  /**
   * 단어 길이에 맞춰 칸 안 글자 크기 비율을 정한다.
   * @param {string} text 단어
   * @returns {number} 칸 너비 대비 글자 크기 비율
   */
  function wordScale(text) {
    const len = Array.from(text).length;
    if (len <= 2) return 0.34;
    if (len <= 3) return 0.3;
    if (len <= 4) return 0.26;
    if (len <= 6) return 0.22;
    if (len <= 8) return 0.19;
    return 0.17;
  }

  /**
   * 형광펜 줄의 시작·끝 좌표를 구한다 (판 좌표계: 칸 하나 = 1).
   * @param {{kind: string, index: number}} line 줄 정의
   * @param {number} size 판 크기
   * @returns {string} SVG path d 값
   */
  function linePath(line, size) {
    const pad = 0.16;
    const dpad = 0.24;
    if (line.kind === 'row') return `M${pad} ${line.index + 0.5}L${size - pad} ${line.index + 0.5}`;
    if (line.kind === 'col') return `M${line.index + 0.5} ${pad}L${line.index + 0.5} ${size - pad}`;
    if (line.index === 0) return `M${dpad} ${dpad}L${size - dpad} ${size - dpad}`;
    return `M${size - dpad} ${dpad}L${dpad} ${size - dpad}`;
  }

  /**
   * 화면 낭독기용 칸 설명을 만든다.
   * @param {string|null} text 단어
   * @param {object|null} mark 체크 정보
   * @param {number} i 칸 번호
   * @returns {string} 예: '3번 칸 떡볶이, 내가 부른 단어로 체크됨'
   */
  function cellLabel(text, mark, i) {
    const base = `${i + 1}번 칸 ${text || '비어 있음'}`;
    if (!mark) return base;
    return `${base}, ${mark.by === 'me' ? '내가' : '상대가'} 부른 단어로 체크됨`;
  }

  /**
   * 빙고 판 컴포넌트
   * size×size 칸에 단어, 손으로 그린 동그라미(체크), 완성된 줄의 형광펜 줄을 그린다.
   * 구성: .board(그리드) > .cell(.word, svg.ring) 여러 개 + svg.hl(형광펜 줄)
   * set(view)로 단어·체크·줄·선택·힌트·중복 표시를 갱신하며, 처음 그린 뒤 새로 생긴 체크와 줄만 그려지는 애니메이션을 준다.
   * @param {{size: number, onCell?: function(number), mini?: boolean, label?: string, extraClass?: string}} opts 판 옵션
   * @returns {{el: HTMLElement, set: function(object)}} 판 요소와 갱신 함수
   */
  function createBoard(opts) {
    const { size } = opts;
    const interactive = typeof opts.onCell === 'function';
    const root = h('div', {
      class: ['board', opts.mini ? 'mini' : '', opts.extraClass || ''].join(' ').trim(),
      style: `--n:${size}`,
      role: 'group',
      'aria-label': opts.label || '빙고 판'
    });
    const cells = [];
    for (let i = 0; i < size * size; i += 1) {
      const word = h('span', { class: 'word', 'data-ph': String(i + 1) });
      const ring = svg('svg', { class: 'ring', viewBox: '0 0 100 100', 'aria-hidden': 'true', style: `--rot:${ringTilt(i)}deg` }, svg('path', { d: RING_PATH, pathLength: 1 }));
      const cell = h(interactive ? 'button' : 'div', { class: 'cell empty', type: interactive ? 'button' : null }, word, ring);
      if (interactive) cell.addEventListener('click', () => opts.onCell(i));
      cells.push({ el: cell, word, text: '', mark: '' });
      root.append(cell);
    }
    const hl = svg('svg', { class: 'hl', viewBox: `0 0 ${size} ${size}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    root.append(hl);
    const drawn = new Map();
    let primed = false;

    /**
     * 완성된 줄 목록에 맞춰 형광펜 줄을 더하거나 뺀다.
     * @param {number[]} lines 완성된 줄 인덱스
     * @param {boolean} animate 새 줄을 그리는 애니메이션 여부
     */
    function drawLines(lines, animate) {
      const want = new Set(lines);
      drawn.forEach((el, idx) => {
        if (!want.has(idx)) {
          el.remove();
          drawn.delete(idx);
        }
      });
      want.forEach((idx) => {
        if (drawn.has(idx)) return;
        const path = svg('path', { d: linePath(R.lineDefs(size)[idx], size), pathLength: 1, class: animate ? 'draw' : null });
        hl.append(path);
        drawn.set(idx, path);
      });
    }

    /**
     * 판 표시를 갱신한다.
     * @param {{words?: string[], marks?: Array<object|null>|null, lines?: number[], selected?: number|null, active?: number|null, hint?: Set<number>, dupes?: Set<number>, disabled?: boolean, animate?: boolean}} view 표시할 내용
     */
    function set(view) {
      const animate = primed && !reducedMotion.matches && view.animate !== false;
      cells.forEach((c, i) => {
        if (view.words) {
          const text = view.words[i] || '';
          if (text !== c.text) {
            c.text = text;
            c.word.textContent = text;
            c.word.style.setProperty('--k', String(wordScale(text)));
          }
          c.el.classList.toggle('empty', !text.trim());
        }
        const mark = view.marks ? view.marks[i] : null;
        const markKey = mark ? `${mark.by}${mark.manual ? '~' : ''}` : '';
        if (markKey !== c.mark) {
          c.el.classList.toggle('on', Boolean(mark));
          c.el.classList.toggle('by-me', Boolean(mark) && mark.by === 'me');
          c.el.classList.toggle('by-opp', Boolean(mark) && mark.by === 'opp');
          c.el.classList.toggle('manual', Boolean(mark && mark.manual));
          c.el.classList.toggle('draw', Boolean(mark) && animate);
          c.mark = markKey;
        }
        c.el.classList.toggle('selected', view.selected === i);
        c.el.classList.toggle('active', view.active === i);
        c.el.classList.toggle('hint', Boolean(view.hint && view.hint.has(i)));
        c.el.classList.toggle('dupe', Boolean(view.dupes && view.dupes.has(i)));
        if (interactive) {
          c.el.setAttribute('aria-label', cellLabel(c.text, mark, i));
          c.el.setAttribute('aria-disabled', view.disabled ? 'true' : 'false');
          c.el.setAttribute('aria-pressed', view.selected === i || view.active === i ? 'true' : 'false');
        }
      });
      drawLines(view.lines || [], animate);
      primed = true;
    }

    return { el: root, set };
  }

  /**
   * 여러 값 중 하나를 고르는 버튼 묶음 컴포넌트
   * 구성: .seg > button(aria-pressed) 여러 개
   * @param {{value: *, label: string}[]} options 선택지
   * @param {function(*)} onPick 고를 때 호출
   * @param {string} label 묶음 설명
   * @returns {{el: HTMLElement, update: function(*, boolean, string[]=)}} 요소와 갱신 함수(현재 값, 잠금 여부, 바꿀 라벨)
   */
  function createSeg(options, onPick, label) {
    const el = h('div', { class: 'seg', role: 'group', 'aria-label': label });
    const buttons = options.map((opt) => {
      const b = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => onPick(opt.value) }, opt.label);
      el.append(b);
      return b;
    });
    return {
      el,
      update(value, disabled, labels) {
        buttons.forEach((b, i) => {
          b.setAttribute('aria-pressed', String(options[i].value === value));
          b.disabled = disabled;
          if (labels && labels[i]) b.textContent = labels[i];
        });
      }
    };
  }

  /**
   * 방 화면 위쪽 줄 컴포넌트
   * 구성: 서비스 이름, 방 코드, 나가기 버튼
   * @param {string} code 방 코드
   * @returns {HTMLElement} header 요소
   */
  function createRoomBar(code) {
    return h(
      'header',
      { class: 'roombar' },
      h('span', { class: 'brand' }, '둘이서 빙고'),
      h('span', { class: 'code', 'aria-label': `방 코드 ${code}` }, code),
      h('button', { class: 'btn text', type: 'button', onclick: confirmLeave }, '나가기')
    );
  }

  /**
   * 홈의 예시 판에서 대각선 세 칸에 동그라미를 치고 형광펜을 긋는다.
   * @param {{set: function(object)}} board 3×3 예시 판
   */
  function playDemo(board) {
    const steps = [{ i: 0, by: 'me' }, { i: 4, by: 'opp' }, { i: 8, by: 'me' }];
    const marks = Array(9).fill(null);
    board.set({ words: DEMO_WORDS, marks, lines: [], animate: false });
    if (reducedMotion.matches) {
      steps.forEach((s) => {
        marks[s.i] = { by: s.by };
      });
      board.set({ marks, lines: R.completedLines(3, marks), animate: false });
      return;
    }
    steps.forEach((s, n) => {
      setTimeout(() => {
        marks[s.i] = { by: s.by };
        board.set({ marks: marks.slice(), lines: R.completedLines(3, marks) });
      }, 600 + n * 520);
    });
  }

  /**
   * 홈 화면 컴포넌트
   * 구성: 예시 판과 소개, 이름 입력과 방 만들기(또는 초대받은 방 참가), 이전 방 돌아가기, 코드로 참가, 연결 상태
   * @returns {{el: HTMLElement, onConnection: function(boolean)}} 화면
   */
  function HomeScreen() {
    const invite = ui.invite;
    const lastCode = readStore(KEYS.last);
    const demo = createBoard({ size: 3, label: '예시 빙고 판', extraClass: 'demo' });
    playDemo(demo);
    const nameInput = h('input', { type: 'text', id: 'name-input', maxlength: '12', autocomplete: 'nickname', placeholder: '상대에게 보일 이름', value: readStore(KEYS.name) || '' });
    const status = h('p', { class: 'status', 'aria-live': 'polite' });

    /**
     * 이름 입력값을 확인한다.
     * @returns {string|null} 이름, 비어 있으면 null
     */
    function readName() {
      const name = nameInput.value.trim();
      if (name) return name;
      toast('이름을 먼저 적어주세요.');
      nameInput.focus();
      return null;
    }

    const nameField = h('label', { class: 'field', for: 'name-input' }, h('span', { class: 'field-label' }, '내 이름'), nameInput);
    let main;
    if (invite) {
      main = h(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            const name = readName();
            if (name) joinRoom(invite, name);
          }
        },
        h('p', { class: 'invite-note' }, `${invite} 방에 초대받았어요`),
        nameField,
        h('button', { class: 'btn primary block', type: 'submit' }, '참가하기'),
        h(
          'button',
          {
            class: 'btn text',
            type: 'button',
            onclick: () => {
              ui.invite = null;
              window.history.replaceState(null, '', '/');
              ui.screenKey = null;
              render();
            }
          },
          '새 방을 만들래요'
        )
      );
    } else {
      const codeInput = h('input', { type: 'text', class: 'code-input', maxlength: '5', autocapitalize: 'characters', autocomplete: 'off', placeholder: '방 코드 5자리', 'aria-label': '방 코드' });
      main = h(
        'div',
        { class: 'stack' },
        h(
          'form',
          {
            class: 'stack',
            onsubmit: (e) => {
              e.preventDefault();
              const name = readName();
              if (name) createRoom(name);
            }
          },
          nameField,
          h('button', { class: 'btn primary block', type: 'submit' }, '방 만들기')
        ),
        lastCode && CODE_PATTERN.test(lastCode)
          ? h(
              'button',
              {
                class: 'btn block',
                type: 'button',
                onclick: () => {
                  const name = readName();
                  if (name) joinRoom(lastCode, name);
                }
              },
              `${lastCode} 방으로 돌아가기`
            )
          : null,
        h(
          'details',
          { class: 'join-code' },
          h('summary', null, '방 코드로 참가하기'),
          h(
            'form',
            {
              class: 'row',
              onsubmit: (e) => {
                e.preventDefault();
                const code = codeInput.value.trim().toUpperCase();
                if (!CODE_PATTERN.test(code)) {
                  toast('방 코드 5자리를 확인해주세요.');
                  codeInput.focus();
                  return;
                }
                const name = readName();
                if (name) joinRoom(code, name);
              }
            },
            codeInput,
            h('button', { class: 'btn grow-0', type: 'submit' }, '참가')
          )
        )
      );
    }

    const el = h(
      'section',
      { class: 'home' },
      h('div', { class: 'hero' }, demo.el, h('h1', null, '둘이서 빙고'), h('p', { class: 'lede' }, '같은 주제로 각자 판을 채우고 번갈아 단어를 불러요. 상대 판에도 있는 단어면 같이 지워져요.')),
      main,
      status
    );

    return {
      el,
      onConnection(open) {
        status.textContent = open ? '' : '서버에 연결하는 중이에요. 한동안 아무도 안 썼으면 깨어나는 데 1분쯤 걸려요.';
      }
    };
  }

  /**
   * 입장 중 화면 컴포넌트
   * 구성: 진행 문구, 서버 깨우는 중 안내, 취소 버튼
   * @returns {{el: HTMLElement, onConnection: function(boolean)}} 화면
   */
  function JoiningScreen() {
    const note = h('p', { class: 'hint center' });
    const el = h(
      'section',
      { class: 'screen joining' },
      h('h2', { class: 'center' }, ui.code ? `${ui.code} 방에 들어가는 중` : '방을 만드는 중'),
      note,
      h(
        'button',
        {
          class: 'btn block',
          type: 'button',
          onclick: () => {
            net.queue.length = 0;
            ui.invite = ui.code;
            ui.code = null;
            ui.creating = false;
            render();
          }
        },
        '취소'
      )
    );
    return {
      el,
      onConnection(open) {
        note.textContent = open ? '' : '서버가 깨어나는 중이에요. 처음엔 1분쯤 걸릴 수 있어요.';
      }
    };
  }

  /**
   * 로비 화면 컴포넌트
   * 구성: 방 코드와 초대 버튼, 참가자 목록, 설정(판 크기·빙고 조건·주제·먼저 부를 사람), 시작 버튼
   * 방장만 설정을 바꾸고 시작할 수 있고, 상대에게는 같은 설정이 잠긴 채로 보인다.
   * @param {object} st 방 상태
   * @returns {{el: HTMLElement, update: function(object)}} 화면
   */
  function LobbyScreen(st) {
    const code = st.code;
    const players = h('ul', { class: 'players' });

    /**
     * 설정 변경을 서버에 보낸다.
     * @param {object} patch 바꿀 설정
     */
    function sendSettings(patch) {
      send({ t: 'settings', patch });
    }

    const sizeSeg = createSeg(R.SIZES.map((n) => ({ value: n, label: `${n}×${n}` })), (v) => sendSettings({ size: v }), '판 크기');
    const targetValue = h('span', { class: 'stepper-value' });
    const minus = h('button', { class: 'btn small', type: 'button', 'aria-label': '줄 수 줄이기', onclick: () => sendSettings({ target: ui.state.settings.target - 1 }) }, '−');
    const plus = h('button', { class: 'btn small', type: 'button', 'aria-label': '줄 수 늘리기', onclick: () => sendSettings({ target: ui.state.settings.target + 1 }) }, '+');
    const targetHint = h('p', { class: 'hint' });
    const topicInput = h('input', { type: 'text', id: 'topic-input', maxlength: '30', placeholder: '비워 두면 자유 주제', autocomplete: 'off' });
    let topicTimer = null;
    topicInput.addEventListener('input', () => {
      clearTimeout(topicTimer);
      topicTimer = setTimeout(() => sendSettings({ topic: topicInput.value }), TOPIC_DELAY_MS);
    });
    const chipButtons = TOPICS.map((t) =>
      h(
        'button',
        {
          class: 'chip',
          type: 'button',
          onclick: () => {
            topicInput.value = t;
            clearTimeout(topicTimer);
            sendSettings({ topic: t });
          }
        },
        t
      )
    );
    const firstSeg = createSeg(
      [
        { value: 'random', label: '무작위' },
        { value: 'host', label: '방장' },
        { value: 'guest', label: '상대' }
      ],
      (v) => sendSettings({ first: v }),
      '먼저 부를 사람'
    );
    const startBtn = h('button', { class: 'btn primary block', type: 'button', onclick: () => send({ t: 'start' }) }, '판 채우기 시작');
    const startNote = h('p', { class: 'hint center' });

    const el = h(
      'section',
      { class: 'screen lobby' },
      createRoomBar(code),
      h(
        'div',
        { class: 'invite-box' },
        h('p', { class: 'hint' }, '이 코드나 링크를 보내면 바로 들어와요'),
        h('p', { class: 'big-code' }, code),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', onclick: () => shareInvite(code) }, '초대 링크 보내기'),
          h('button', { class: 'btn', type: 'button', onclick: () => copyText(code, '방 코드를 복사했어요.') }, '코드 복사')
        )
      ),
      players,
      h(
        'div',
        { class: 'settings' },
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '판 크기'), sizeSeg.el),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '빙고 조건'), h('div', { class: 'stepper' }, minus, targetValue, plus), targetHint),
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: 'topic-input' }, '주제'), topicInput, h('div', { class: 'chips' }, chipButtons)),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '먼저 부르는 사람'), firstSeg.el)
      ),
      startBtn,
      startNote
    );

    /**
     * 로비 표시를 새 상태에 맞춘다.
     * @param {object} s 방 상태
     */
    function update(s) {
      const isHost = s.me === 0;
      const { size, target, topic, first } = s.settings;
      players.replaceChildren(
        ...[0, 1].map((idx) => {
          const p = s.players[idx];
          if (!p) return h('li', { class: 'player waiting' }, h('span', { class: 'dot' }), '상대를 기다리는 중이에요');
          const tags = [idx === 0 ? '방장' : null, idx === s.me ? '나' : null, p.connected ? null : '연결 끊김'].filter(Boolean).join(', ');
          return h('li', { class: `player ${idx === s.me ? 'me' : 'opp'}${p.connected ? '' : ' off'}` }, h('span', { class: 'dot' }), h('span', null, p.name), h('span', { class: 'tag' }, tags));
        })
      );
      sizeSeg.update(size, !isHost);
      targetValue.textContent = `${target}줄`;
      minus.disabled = !isHost || target <= 1;
      plus.disabled = !isHost || target >= R.maxLines(size);
      targetHint.textContent = `가로, 세로, 대각선 중 ${target}줄을 먼저 채우면 이겨요.`;
      if (document.activeElement !== topicInput) topicInput.value = topic;
      topicInput.disabled = !isHost;
      chipButtons.forEach((b) => {
        b.disabled = !isHost;
      });
      firstSeg.update(first, !isHost, ['무작위', nameOf(s, 0), s.players[1] ? s.players[1].name : '상대']);
      startBtn.hidden = !isHost;
      startBtn.disabled = s.players.length < 2;
      if (isHost) startNote.textContent = s.players.length < 2 ? '상대가 들어오면 시작할 수 있어요.' : '시작하면 둘 다 판을 채우는 화면으로 넘어가요.';
      else startNote.textContent = `${josa(nameOf(s, 0), '이', '가')} 시작하면 판을 채워요.`;
    }

    update(st);
    return { el, update };
  }

  /**
   * 판 채우기 화면 컴포넌트
   * 구성: 주제, 내 판(칸을 누르면 그 칸을 고침), 칸 입력줄과 다음 칸 버튼, 칸 섞기·한 번에 입력, 검사 문구, 상대 진행 상황, 준비 완료 버튼
   * 입력 중인 단어는 이 화면이 갖고 있고, 서버에는 잠시 멈췄을 때 저장한다(재접속 복원용).
   * @param {object} st 방 상태
   * @returns {{el: HTMLElement, update: function(object)}} 화면
   */
  function FillScreen(st) {
    const size = st.settings.size;
    const total = size * size;
    const words = Array.from({ length: total }, (_, i) => st.mine.words[i] || '');
    const local = { words, active: Math.max(0, words.findIndex((w) => !w.trim())), ready: st.mine.ready, timer: null };
    const board = createBoard({ size, onCell: pickCell, label: '내 판', extraClass: 'editing' });
    const editorLabel = h('label', { class: 'editor-label', for: 'cell-input' });
    const editorInput = h('input', { type: 'text', id: 'cell-input', maxlength: String(R.MAX_WORD_LEN), enterkeyhint: 'next', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    const nextBtn = h('button', { class: 'btn small', type: 'submit' }, '다음 칸');
    const editor = h(
      'form',
      {
        class: 'editor',
        onsubmit: (e) => {
          e.preventDefault();
          goNext();
        }
      },
      editorLabel,
      h('div', { class: 'row' }, editorInput, nextBtn)
    );
    const bulkArea = h('textarea', { rows: '4', 'aria-label': '여러 단어 한 번에 입력', placeholder: '쉼표나 줄바꿈으로 나눠 적어요\n예: 떡볶이, 바다, 고양이' });
    const bulkPanel = h('div', { class: 'bulk', hidden: true }, bulkArea, h('button', { class: 'btn small', type: 'button', onclick: applyBulk }, '빈 칸에 채우기'));
    const shuffleBtn = h('button', { class: 'btn small', type: 'button', onclick: shuffle }, '칸 섞기');
    const bulkBtn = h(
      'button',
      {
        class: 'btn small',
        type: 'button',
        'aria-expanded': 'false',
        onclick: () => {
          bulkPanel.hidden = !bulkPanel.hidden;
          bulkBtn.setAttribute('aria-expanded', String(!bulkPanel.hidden));
          if (!bulkPanel.hidden) bulkArea.focus();
        }
      },
      '한 번에 입력'
    );
    const checkMsg = h('p', { class: 'check', 'aria-live': 'polite' });
    const oppStatus = h('p', { class: 'opp-status' });
    const readyBtn = h('button', { class: 'btn primary block', type: 'button', onclick: toggleReady });

    editorInput.addEventListener('input', () => {
      if (local.ready) return;
      local.words[local.active] = editorInput.value;
      refresh();
      scheduleDraft();
    });

    const topic = st.settings.topic;
    const el = h(
      'section',
      { class: 'screen fill' },
      createRoomBar(st.code),
      h('div', { class: 'topic-line' }, h('span', { class: 'field-label' }, topic ? '주제' : '주제 없이'), h('p', { class: 'topic' }, topic || '자유 주제')),
      h('p', { class: 'hint' }, `판은 끝날 때까지 서로 안 보여요. 상대도 적었을 것 같은 단어를 노려보세요. ${st.settings.target}줄을 먼저 채우면 이겨요.`),
      board.el,
      editor,
      h('div', { class: 'tools' }, shuffleBtn, bulkBtn),
      bulkPanel,
      checkMsg,
      oppStatus,
      readyBtn
    );

    /**
     * 칸을 눌러 그 칸을 고치기 시작한다.
     * @param {number} i 칸 번호
     */
    function pickCell(i) {
      if (local.ready) return;
      local.active = i;
      editorInput.value = local.words[i];
      editorInput.focus();
      refresh();
    }

    /**
     * 다음 빈 칸(없으면 바로 다음 칸)으로 옮긴다.
     */
    function goNext() {
      if (local.ready) return;
      let next = -1;
      for (let step = 1; step <= total; step += 1) {
        const i = (local.active + step) % total;
        if (!local.words[i].trim()) {
          next = i;
          break;
        }
      }
      local.active = next >= 0 ? next : (local.active + 1) % total;
      editorInput.value = local.words[local.active];
      editorInput.focus();
      refresh();
    }

    /**
     * 칸 위치를 무작위로 섞는다.
     */
    function shuffle() {
      if (local.ready) return;
      for (let i = total - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [local.words[i], local.words[j]] = [local.words[j], local.words[i]];
      }
      editorInput.value = local.words[local.active];
      refresh();
      scheduleDraft();
    }

    /**
     * 한 번에 입력한 단어들을 빈 칸에 차례로 채운다. 이미 판에 있는 단어와 자리가 없는 단어는 뺀다.
     */
    function applyBulk() {
      if (local.ready) return;
      const have = new Set(local.words.map((w) => R.normalize(w)).filter(Boolean));
      const incoming = [];
      bulkArea.value.split(/[,\n，、]/).forEach((raw) => {
        const w = R.cleanWord(raw);
        const key = R.normalize(w);
        if (!key || have.has(key)) return;
        have.add(key);
        incoming.push(w);
      });
      let placed = 0;
      local.words.forEach((w, i) => {
        if (!w.trim() && placed < incoming.length) {
          local.words[i] = incoming[placed];
          placed += 1;
        }
      });
      const left = incoming.length - placed;
      bulkArea.value = '';
      editorInput.value = local.words[local.active];
      refresh();
      scheduleDraft();
      toast(left > 0 ? `${placed}개를 채웠어요. ${left}개는 빈 칸이 없어 뺐어요.` : `${placed}개를 채웠어요.`);
    }

    /**
     * 잠시 뒤 지금까지 쓴 판을 서버에 저장한다.
     */
    function scheduleDraft() {
      clearTimeout(local.timer);
      local.timer = setTimeout(() => {
        if (!local.ready) send({ t: 'board', words: local.words.map((w) => R.cleanWord(w)) });
      }, DRAFT_DELAY_MS);
    }

    /**
     * 준비 완료를 켜거나 끈다. 켤 때는 판을 먼저 검사한다.
     */
    function toggleReady() {
      if (local.ready) {
        send({ t: 'ready', ready: false });
        return;
      }
      const cleaned = local.words.map((w) => R.cleanWord(w));
      const check = R.validateBoard(cleaned, size);
      if (!check.ok) {
        toast(check.message);
        return;
      }
      clearTimeout(local.timer);
      send({ t: 'ready', ready: true, words: cleaned });
    }

    /**
     * 판, 입력줄, 검사 문구, 준비 버튼을 지금 값에 맞춘다.
     */
    function refresh() {
      const check = R.validateBoard(local.words, size);
      board.set({ words: local.words, active: local.ready ? null : local.active, dupes: new Set(check.duplicates), disabled: local.ready });
      editorLabel.textContent = `${local.active + 1}번 칸`;
      editorInput.disabled = local.ready;
      nextBtn.disabled = local.ready;
      shuffleBtn.disabled = local.ready;
      bulkBtn.disabled = local.ready;
      if (local.ready) bulkPanel.hidden = true;
      checkMsg.classList.toggle('bad', !check.ok && check.duplicates.length > 0);
      checkMsg.textContent = check.ok ? (local.ready ? '준비 완료! 이제 판을 고칠 수 없어요.' : '다 채웠어요. 준비 완료를 누르면 시작을 기다려요.') : check.message;
      readyBtn.textContent = local.ready ? '다시 고치기' : '준비 완료';
      readyBtn.classList.toggle('primary', !local.ready);
    }

    /**
     * 서버 상태(내 준비 여부, 상대 진행 상황)를 반영한다.
     * @param {object} s 방 상태
     */
    function update(s) {
      local.ready = s.mine.ready;
      const oppName = nameOf(s, oppIdx(s));
      if (!s.opp) oppStatus.textContent = '';
      else if (s.opp.ready) oppStatus.textContent = `${josa(oppName, '은', '는')} 준비를 마쳤어요.`;
      else oppStatus.textContent = `${josa(oppName, '은', '는')} ${total}칸 중 ${s.opp.filled}칸을 채웠어요.`;
      oppStatus.classList.toggle('ready', Boolean(s.opp && s.opp.ready));
      refresh();
    }

    editorInput.value = local.words[local.active];
    update(st);
    return { el, update };
  }

  /**
   * 점수판 컴포넌트
   * 구성: 나와 상대 각각의 이름, 완성한 줄 수, 목표까지의 점(파랑 = 나, 빨강 = 상대), 지금 차례 강조
   * @returns {{el: HTMLElement, update: function(object)}} 요소와 갱신 함수
   */
  function createScore() {
    /**
     * 한 사람 몫의 칸을 만든다.
     * @param {string} cls 'me' 또는 'opp'
     * @returns {{el: HTMLElement, name: HTMLElement, lines: HTMLElement, pips: HTMLElement}} 구성 요소
     */
    function makeSide(cls) {
      const name = h('span', { class: 'name' });
      const lines = h('span', { class: 'lines' });
      const pips = h('span', { class: 'pips', 'aria-hidden': 'true' });
      return { el: h('div', { class: `side ${cls}` }, name, h('span', { class: 'tally' }, lines, pips)), name, lines, pips };
    }
    const mine = makeSide('me');
    const theirs = makeSide('opp');
    const el = h('div', { class: 'score' }, mine.el, theirs.el);

    /**
     * 점수판을 갱신한다.
     * @param {object} s 방 상태
     */
    function update(s) {
      const { target } = s.settings;
      const rows = [
        [mine, `${nameOf(s, s.me)} (나)`, s.mine.lines.length, s.turn === s.me],
        [theirs, nameOf(s, oppIdx(s)), s.opp ? s.opp.lines.length : 0, s.turn !== s.me]
      ];
      rows.forEach(([side, name, count, turn]) => {
        side.name.textContent = name;
        side.lines.textContent = `${count}줄`;
        side.el.classList.toggle('turn', s.phase === 'play' && turn);
        side.pips.replaceChildren(...Array.from({ length: target }, (_, i) => h('i', { class: i < count ? 'f' : null })));
      });
    }
    return { el, update };
  }

  /**
   * 게임 화면 컴포넌트
   * 구성: 목표 줄, 점수판, 차례 안내, 방금 부른 단어, 내 판, 아래쪽 동작 줄(부르기·직접 체크), 상대 판(위치만), 부른 단어 기록
   * 내 차례에 칸을 고르면 '부르기' 버튼이 뜨고, 상대가 부른 단어가 내 판에 없으면 비슷한 단어 칸을 직접 체크할 수 있다.
   * @param {object} st 방 상태
   * @returns {{el: HTMLElement, update: function(object)}} 화면
   */
  function PlayScreen(st) {
    const size = st.settings.size;
    const local = { selected: null, claimMode: false };
    const score = createScore();
    const targetLine = h('p', { class: 'target-line' }, `${st.settings.target}줄을 먼저 채우면 빙고`);
    const turnEl = h('p', { class: 'turn-msg', 'aria-live': 'polite' });
    const lastEl = h('div', { class: 'lastcall' });
    const board = createBoard({ size, onCell, label: '내 판' });
    const actionText = h('p', { class: 'action-text' });
    const actionBtn = h('button', { class: 'btn primary block', type: 'button', onclick: confirmAction });
    const cancelBtn = h('button', { class: 'btn text', type: 'button', onclick: cancelAction }, '취소');
    const actionBar = h('div', { class: 'actionbar', hidden: true }, actionText, h('div', { class: 'row' }, actionBtn, cancelBtn));
    const oppBoard = createBoard({ size, mini: true, label: '상대 판에서 체크된 위치' });
    const oppTitle = h('h3', null);
    const callList = h('ol', { class: 'chips calls' });
    const el = h(
      'section',
      { class: 'screen play' },
      createRoomBar(st.code),
      targetLine,
      score.el,
      turnEl,
      lastEl,
      board.el,
      actionBar,
      h(
        'div',
        { class: 'side-info' },
        h('div', null, oppTitle, oppBoard.el, h('p', { class: 'hint' }, '단어는 끝나면 보여요')),
        h('div', null, h('h3', null, '부른 단어'), callList)
      )
    );

    /**
     * 지금 상대가 부른 단어에 직접 체크할 수 있는지 본다.
     * @param {object} s 방 상태
     * @returns {object|null} 직접 체크할 수 있는 마지막 부르기, 아니면 null
     */
    function claimable(s) {
      const last = s.calls[s.calls.length - 1];
      if (s.phase !== 'play' || s.turn !== s.me || !last) return null;
      return last.by === 'opp' && last.mine === null && !last.claimed ? last : null;
    }

    /**
     * 내 판의 칸을 눌렀을 때: 내 차례면 그 칸을 고르거나 고르기를 푼다.
     * @param {number} i 칸 번호
     */
    function onCell(i) {
      const s = ui.state;
      if (!s || s.phase !== 'play' || s.turn !== s.me || s.mine.marks[i]) return;
      local.selected = local.selected === i ? null : i;
      update(s);
    }

    /**
     * 동작 줄의 버튼: 고른 칸을 부르거나, 직접 체크 모드면 그 칸을 체크한다.
     */
    function confirmAction() {
      if (local.selected === null) return;
      send({ t: local.claimMode ? 'claim' : 'call', cell: local.selected });
      local.selected = null;
      local.claimMode = false;
    }

    /**
     * 고르기나 직접 체크 모드를 취소한다.
     */
    function cancelAction() {
      local.selected = null;
      local.claimMode = false;
      update(ui.state);
    }

    /**
     * 방금 부른 단어 카드를 그린다.
     * @param {object} s 방 상태
     * @param {object|null} canClaim 직접 체크할 수 있는 마지막 부르기
     */
    function renderLast(s, canClaim) {
      const last = s.calls[s.calls.length - 1];
      const oppName = nameOf(s, oppIdx(s));
      lastEl.className = `lastcall${last ? ` by-${last.by}` : ''}`;
      if (!last) {
        lastEl.replaceChildren(h('p', { class: 'said' }, `${josa(nameOf(s, s.turn), '이', '가')} 먼저 불러요.`));
        return;
      }
      const who = last.by === 'me' ? '내가 부른 단어 ' : `${josa(oppName, '이', '가')} 부른 단어 `;
      let result;
      if (last.by === 'me') result = last.theirs ? `${oppName}의 판에도 있었어요!` : `${oppName}의 판에는 없었어요.`;
      else if (last.mine !== null) result = last.claimed ? '비슷한 단어로 내 판에 체크했어요.' : '내 판에도 있어서 같이 체크됐어요!';
      else result = '내 판에는 없어요.';
      const claimBtn =
        canClaim && !local.claimMode
          ? h(
              'button',
              {
                class: 'btn small',
                type: 'button',
                onclick: () => {
                  local.claimMode = true;
                  local.selected = null;
                  update(ui.state);
                }
              },
              '비슷한 단어가 있어요'
            )
          : null;
      lastEl.replaceChildren(...[h('p', { class: 'said' }, who, h('b', null, `‘${last.word}’`)), h('p', { class: 'result' }, result), claimBtn].filter(Boolean));
    }

    /**
     * 게임 화면을 새 상태에 맞춘다.
     * @param {object} s 방 상태
     */
    function update(s) {
      const myTurn = s.phase === 'play' && s.turn === s.me;
      const canClaim = claimable(s);
      if (!myTurn) local.selected = null;
      if (!canClaim) local.claimMode = false;
      if (local.selected !== null && s.mine.marks[local.selected]) local.selected = null;
      const hint = local.claimMode ? new Set(s.mine.marks.map((m, i) => (m ? -1 : i)).filter((i) => i >= 0)) : null;
      board.set({ words: s.mine.words, marks: s.mine.marks, lines: s.mine.lines, selected: local.selected, hint, disabled: !myTurn });
      score.update(s);
      const oppName = nameOf(s, oppIdx(s));
      if (!myTurn) turnEl.textContent = `${josa(oppName, '이', '가')} 고르는 중이에요.`;
      else if (local.claimMode) turnEl.textContent = `${quoted(canClaim.word, '과', '와')} 같은 칸을 골라요.`;
      else turnEl.textContent = '내 차례예요. 부를 단어를 골라요.';
      renderLast(s, canClaim);
      if (myTurn && local.claimMode) {
        actionBar.hidden = false;
        actionText.textContent = '직접 체크는 한 번만 할 수 있어요.';
        actionBtn.disabled = local.selected === null;
        actionBtn.textContent = local.selected === null ? '체크할 칸을 골라요' : `${quoted(s.mine.words[local.selected], '을', '를')} 체크하기`;
      } else if (myTurn && local.selected !== null) {
        actionBar.hidden = false;
        actionText.textContent = '';
        actionBtn.disabled = false;
        actionBtn.textContent = `${quoted(s.mine.words[local.selected], '을', '를')} 부르기`;
      } else {
        actionBar.hidden = true;
      }
      oppTitle.textContent = `${oppName}의 판`;
      if (s.opp) oppBoard.set({ marks: s.opp.marks, lines: s.opp.lines });
      if (!s.calls.length) {
        callList.replaceChildren(h('li', { class: 'empty-note' }, '아직 없어요'));
      } else {
        callList.replaceChildren(
          ...s.calls.map((c) => {
            const both = c.by === 'me' ? c.theirs : c.mine !== null;
            return h('li', { class: `chip by-${c.by}${both ? ' both' : ''}`, title: both ? '두 판에 다 있었어요' : null }, c.word);
          })
        );
      }
      document.title = myTurn ? '내 차례 - 둘이서 빙고' : '둘이서 빙고';
    }

    board.set({ words: st.mine.words, marks: st.mine.marks, lines: st.mine.lines, animate: false });
    update(st);
    return { el, update };
  }

  /**
   * 결과 화면 컴포넌트
   * 구성: 결과 제목, 부른 단어·통한 단어 수, 두 판에 다 있던 단어, 내 판과 공개된 상대 판, 한 판 더·설정 바꾸기 버튼
   * 마지막으로 체크된 칸과 줄은 화면이 열릴 때 다시 그려 보여준다.
   * @param {object} st 방 상태
   * @returns {{el: HTMLElement, update: function(object)}} 화면
   */
  function EndScreen(st) {
    const size = st.settings.size;
    const oppName = nameOf(st, oppIdx(st));
    const result = st.result || { draw: true, winner: null };
    const won = !result.draw && result.winner === st.me;
    let title = '동시에 빙고! 무승부예요';
    if (!result.draw) title = won ? '빙고! 내가 이겼어요' : `${oppName}의 빙고!`;
    const oppWords = (st.opp && st.opp.words) || [];
    const oppKeys = new Set(oppWords.map((w) => R.normalize(w)));
    const shared = st.mine.words.filter((w) => oppKeys.has(R.normalize(w)));
    const lastNo = st.calls.length;

    const mineBoard = createBoard({ size, label: '내 판' });
    const oppBoard = createBoard({ size, label: `${oppName}의 판` });

    /**
     * 마지막 부르기 전 상태의 체크를 만든다.
     * @param {Array<object|null>|null} marks 최종 체크
     * @returns {Array<object|null>} 마지막 부르기로 생긴 체크를 뺀 목록
     */
    function beforeLast(marks) {
      return (marks || []).map((m) => (m && m.call === lastNo ? null : m));
    }

    const mineBefore = beforeLast(st.mine.marks);
    const oppBefore = beforeLast(st.opp && st.opp.marks);
    mineBoard.set({ words: st.mine.words, marks: mineBefore, lines: R.completedLines(size, mineBefore), animate: false });
    oppBoard.set({ words: oppWords, marks: oppBefore, lines: R.completedLines(size, oppBefore), animate: false });
    setTimeout(() => {
      mineBoard.set({ marks: st.mine.marks, lines: st.mine.lines });
      oppBoard.set({ marks: st.opp ? st.opp.marks : null, lines: st.opp ? st.opp.lines : [] });
    }, 350);

    const rematchBtn = h('button', { class: 'btn primary block', type: 'button', onclick: () => send({ t: 'rematch' }) }, '한 판 더 (지금 판 그대로 시작)');
    const lobbyBtn = h('button', { class: 'btn block', type: 'button', onclick: () => send({ t: 'lobby' }) }, '설정 바꾸기');
    const el = h(
      'section',
      { class: 'screen end' },
      createRoomBar(st.code),
      h(
        'div',
        { class: `result-head${result.draw ? '' : won ? ' win' : ' lose'}` },
        h('h2', null, title),
        h('p', { class: 'hint' }, `부른 단어 ${st.calls.length}개. 두 판에 같이 있던 단어는 ${shared.length}개였어요.`)
      ),
      shared.length ? h('ul', { class: 'chips' }, shared.map((w) => h('li', { class: 'chip shared' }, w))) : null,
      h(
        'div',
        { class: 'boards' },
        h('figure', null, h('figcaption', null, `내 판 (${st.mine.lines.length}줄)`), mineBoard.el),
        h('figure', null, h('figcaption', null, `${oppName}의 판 (${st.opp ? st.opp.lines.length : 0}줄)`), oppBoard.el)
      ),
      h('div', { class: 'end-actions' }, rematchBtn, lobbyBtn)
    );

    /**
     * 방장 여부에 따라 설정 바꾸기 버튼을 보인다.
     * @param {object} s 방 상태
     */
    function update(s) {
      lobbyBtn.hidden = s.me !== 0;
      rematchBtn.disabled = s.players.length < 2;
    }

    update(st);
    return { el, update };
  }

  /**
   * 대화 패널 컴포넌트
   * 구성: 펼치기 버튼(안 읽은 수), 메시지 목록(파랑 = 나, 빨강 = 상대), 입력줄
   * 접혀 있을 때 상대 메시지가 오면 알림을 띄운다. 방에 있는 동안 화면이 바뀌어도 유지된다.
   * @returns {{el: HTMLElement, update: function(object)}} 요소와 갱신 함수
   */
  function createChat() {
    const badge = h('span', { class: 'badge', hidden: true });
    const toggle = h('button', { class: 'chat-toggle', type: 'button', 'aria-expanded': 'false', onclick: () => setOpen(body.hidden) }, '대화', badge);
    const list = h('ol', { class: 'chat-list', 'aria-live': 'polite' });
    const input = h('input', { type: 'text', maxlength: '200', placeholder: '하고 싶은 말', enterkeyhint: 'send', autocomplete: 'off', 'aria-label': '보낼 메시지' });
    const form = h(
      'form',
      {
        class: 'chat-form',
        onsubmit: (e) => {
          e.preventDefault();
          const text = input.value.trim();
          if (!text) return;
          send({ t: 'chat', text });
          input.value = '';
        }
      },
      input,
      h('button', { class: 'btn small', type: 'submit' }, '보내기')
    );
    const body = h('div', { class: 'chat-body', hidden: true }, list, form);
    const el = h('section', { class: 'chat', 'aria-label': '대화' }, toggle, body);
    const seen = { rendered: -1, read: 0, primed: false };

    /**
     * 패널을 펼치거나 접는다. 펼치면 모두 읽은 것으로 한다.
     * @param {boolean} open 펼칠지 여부
     */
    function setOpen(open) {
      body.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      if (open) {
        seen.read = seen.rendered;
        badge.hidden = true;
        list.scrollTop = list.scrollHeight;
        input.focus();
      }
    }

    /**
     * 새 메시지를 그리고 안 읽은 수를 갱신한다.
     * @param {object} s 방 상태
     */
    function update(s) {
      const msgs = s.chat;
      const lastSeq = msgs.length ? msgs[msgs.length - 1].seq : 0;
      if (lastSeq !== seen.rendered) {
        list.replaceChildren(...(msgs.length ? msgs.map((m) => h('li', { class: m.by }, m.text)) : [h('li', { class: 'empty-note' }, '아직 대화가 없어요')]));
        const fresh = msgs.filter((m) => m.seq > seen.rendered && m.by === 'opp');
        if (seen.primed && fresh.length && body.hidden) toast(`${nameOf(s, oppIdx(s))}: ${fresh[fresh.length - 1].text}`);
        if (!seen.primed) seen.read = lastSeq;
        seen.rendered = lastSeq;
        list.scrollTop = list.scrollHeight;
      }
      if (!body.hidden) seen.read = seen.rendered;
      const unread = msgs.filter((m) => m.seq > seen.read && m.by === 'opp').length;
      badge.hidden = unread === 0;
      badge.textContent = String(unread);
      seen.primed = true;
    }

    return { el, update };
  }

  /**
   * 화면 키에 맞는 화면을 만든다.
   * @param {string} key 화면 키 (home, joining, lobby, fill-N, play-N, end-N)
   * @param {object|null} st 방 상태
   * @returns {object} 화면 컴포넌트
   */
  function buildScreen(key, st) {
    if (key === 'home') return HomeScreen();
    if (key === 'joining') return JoiningScreen();
    if (st.phase === 'lobby') return LobbyScreen(st);
    if (st.phase === 'fill') return FillScreen(st);
    if (st.phase === 'play') return PlayScreen(st);
    return EndScreen(st);
  }

  /**
   * 지금 상태에 맞는 화면을 보여준다. 단계가 바뀌면 새로 만들고, 같으면 갱신만 한다.
   */
  function render() {
    const st = ui.code && ui.state && ui.state.code === ui.code ? ui.state : null;
    let key = 'home';
    if (st) key = st.phase === 'lobby' ? 'lobby' : `${st.phase}-${st.round}`;
    else if (ui.code || ui.creating) key = 'joining';
    if (key !== ui.screenKey) {
      ui.screenKey = key;
      ui.screen = buildScreen(key, st);
      appEl.replaceChildren(ui.screen.el);
      window.scrollTo(0, 0);
      refreshConnection();
    } else if (st && ui.screen.update) {
      ui.screen.update(st);
    }
    if (st) {
      if (!ui.chat) {
        ui.chat = createChat();
        chatSlot.replaceChildren(ui.chat.el);
      }
      ui.chat.update(st);
    } else if (ui.chat) {
      ui.chat = null;
      chatSlot.replaceChildren();
    }
    if (!st || st.phase !== 'play') document.title = '둘이서 빙고';
    bannerEl.hidden = !st || Boolean(net.ws && net.ws.readyState === 1);
  }

  /**
   * 첫 화면을 정한다. 주소의 방 코드가 이 브라우저가 마지막으로 있던 방이면 바로 다시 들어가고, 아니면 초대 화면을 보여준다.
   */
  function boot() {
    const param = (new URLSearchParams(window.location.search).get('room') || '').trim().toUpperCase();
    const urlCode = CODE_PATTERN.test(param) ? param : null;
    if (urlCode && urlCode === readStore(KEYS.last) && readStore(KEYS.name)) ui.code = urlCode;
    else if (urlCode) ui.invite = urlCode;
    render();
    connect();
    setInterval(() => {
      if (ui.code && net.ws && net.ws.readyState === 1) rawSend({ t: 'ping' });
    }, PING_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkAlive();
    });
    window.addEventListener('online', connect);
  }

  boot();
})();
