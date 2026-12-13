/**
 * 빙고 규칙 모듈 (서버·브라우저 공용)
 * 단어 정리·비교 키, 판 검증, 줄 정의와 완성된 줄 계산, 목표 줄 수 범위를 제공한다.
 * Node에서는 module.exports로, 브라우저에서는 window.BingoRules로 노출된다.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BingoRules = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SIZES = [3, 4, 5];
  const MAX_WORD_LEN = 12;
  const DEFAULT_TARGET = { 3: 2, 4: 2, 5: 3 };
  const PUNCTUATION = /[\s.,!?~'"`·・\-_()[\]{}<>/\\|:;]/g;
  const lineCache = new Map();

  /**
   * 사용자가 입력한 단어를 저장할 형태로 정리한다.
   * @param {*} word 입력값
   * @returns {string} NFC 정규화, 연속 공백 축약, 앞뒤 공백 제거 후 최대 길이로 자른 문자열 (문자열이 아니면 '')
   */
  function cleanWord(word) {
    if (typeof word !== 'string') return '';
    return Array.from(word.normalize('NFC').replace(/\s+/g, ' ').trim()).slice(0, MAX_WORD_LEN).join('').trim();
  }

  /**
   * 두 단어가 같은 단어인지 비교할 때 쓰는 키를 만든다.
   * @param {*} word 비교할 단어
   * @returns {string} 소문자로 바꾸고 공백·문장부호를 뺀 키 (예: '떡 볶이!' → '떡볶이')
   */
  function normalize(word) {
    return cleanWord(word).toLowerCase().replace(PUNCTUATION, '');
  }

  /**
   * 판 크기가 허용된 값인지 확인한다.
   * @param {*} size 판 한 변의 칸 수
   * @returns {boolean} 3, 4, 5 중 하나면 true
   */
  function isValidSize(size) {
    return SIZES.includes(size);
  }

  /**
   * 판 크기별 줄 목록(가로, 세로, 대각선 2개)을 만든다. 결과는 크기별로 캐시된다.
   * @param {number} size 판 한 변의 칸 수
   * @returns {{kind: string, index: number, cells: number[]}[]} 가로 size개, 세로 size개, 대각선(↘, ↙) 순서의 줄 목록
   */
  function lineDefs(size) {
    if (lineCache.has(size)) return lineCache.get(size);
    const lines = [];
    for (let r = 0; r < size; r += 1) {
      lines.push({ kind: 'row', index: r, cells: Array.from({ length: size }, (_, c) => r * size + c) });
    }
    for (let c = 0; c < size; c += 1) {
      lines.push({ kind: 'col', index: c, cells: Array.from({ length: size }, (_, r) => r * size + c) });
    }
    lines.push({ kind: 'diag', index: 0, cells: Array.from({ length: size }, (_, i) => i * size + i) });
    lines.push({ kind: 'diag', index: 1, cells: Array.from({ length: size }, (_, i) => i * size + (size - 1 - i)) });
    lineCache.set(size, lines);
    return lines;
  }

  /**
   * 체크된 칸 정보로 완성된 줄을 찾는다.
   * @param {number} size 판 한 변의 칸 수
   * @param {Array<*>} marks 칸별 체크 정보 (truthy면 체크된 칸)
   * @returns {number[]} 완성된 줄의 lineDefs 인덱스 목록
   */
  function completedLines(size, marks) {
    const done = [];
    lineDefs(size).forEach((line, idx) => {
      if (line.cells.every((cell) => Boolean(marks[cell]))) done.push(idx);
    });
    return done;
  }

  /**
   * 판 크기에서 나올 수 있는 줄 수의 최댓값을 구한다.
   * @param {number} size 판 한 변의 칸 수
   * @returns {number} 가로 + 세로 + 대각선 2개
   */
  function maxLines(size) {
    return size * 2 + 2;
  }

  /**
   * 판 크기별 기본 목표 줄 수를 돌려준다.
   * @param {number} size 판 한 변의 칸 수
   * @returns {number} 3×3·4×4는 2줄, 5×5는 3줄
   */
  function defaultTarget(size) {
    return DEFAULT_TARGET[size] || 3;
  }

  /**
   * 목표 줄 수를 판 크기에 맞는 범위(1 ~ 최대 줄 수)로 맞춘다.
   * @param {number} size 판 한 변의 칸 수
   * @param {*} target 요청된 목표 줄 수
   * @returns {number} 정수로 맞춘 목표 줄 수 (숫자가 아니면 기본값)
   */
  function clampTarget(size, target) {
    const n = Number(target);
    if (!Number.isFinite(n)) return defaultTarget(size);
    return Math.min(maxLines(size), Math.max(1, Math.round(n)));
  }

  /**
   * 한 사람의 판이 시작 조건(모든 칸 채움, 중복 없음)을 만족하는지 검사한다.
   * @param {Array<*>} words 칸별 단어 목록
   * @param {number} size 판 한 변의 칸 수
   * @returns {{ok: boolean, empty: number[], duplicates: number[], message: string}} 빈 칸·중복 칸 인덱스와 안내 문구
   */
  function validateBoard(words, size) {
    const total = size * size;
    const list = Array.isArray(words) ? words : [];
    const empty = [];
    const duplicates = [];
    const seen = new Map();
    for (let i = 0; i < total; i += 1) {
      const key = normalize(list[i]);
      if (!key) {
        empty.push(i);
        continue;
      }
      if (seen.has(key)) {
        duplicates.push(seen.get(key), i);
      } else {
        seen.set(key, i);
      }
    }
    const dupSet = Array.from(new Set(duplicates)).sort((a, b) => a - b);
    let message = '';
    if (list.length !== total) {
      message = '판 크기가 맞지 않아요. 새로고침 후 다시 채워주세요.';
    } else if (empty.length) {
      message = `빈 칸이 ${empty.length}개 남았어요.`;
    } else if (dupSet.length) {
      message = '같은 단어가 두 번 들어갔어요. 표시된 칸을 바꿔주세요.';
    }
    return { ok: !message, empty, duplicates: dupSet, message };
  }

  return {
    SIZES,
    MAX_WORD_LEN,
    cleanWord,
    normalize,
    isValidSize,
    lineDefs,
    completedLines,
    maxLines,
    defaultTarget,
    clampTarget,
    validateBoard
  };
});
