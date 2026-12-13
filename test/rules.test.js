/**
 * 규칙 모듈 단위 테스트
 * 단어 정리·비교, 줄 정의, 완성된 줄 계산, 목표 줄 범위, 판 검증을 확인한다.
 */
'use strict';

const assert = require('assert');
const R = require('../public/rules.js');

let passed = 0;

/**
 * 테스트 하나를 실행하고 결과를 출력한다.
 * @param {string} name 테스트 이름
 * @param {function()} fn 테스트 본문
 */
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('rules');

test('단어 정리: 공백 축약, 앞뒤 공백 제거, 12자 제한', () => {
  assert.strictEqual(R.cleanWord('  떡   볶이 '), '떡 볶이');
  assert.strictEqual(R.cleanWord('가나다라마바사아자차카타파하'), '가나다라마바사아자차카타');
  assert.strictEqual(R.cleanWord(42), '');
});

test('비교 키: 대소문자·공백·문장부호 무시', () => {
  assert.strictEqual(R.normalize('떡 볶이!'), R.normalize('떡볶이'));
  assert.strictEqual(R.normalize('Pizza'), R.normalize('pizza'));
  assert.strictEqual(R.normalize('!!!'), '');
  assert.notStrictEqual(R.normalize('성수'), R.normalize('성수동'));
});

test('줄 정의: 크기별 2n+2개, 각 줄은 n칸', () => {
  R.SIZES.forEach((n) => {
    const lines = R.lineDefs(n);
    assert.strictEqual(lines.length, n * 2 + 2);
    assert.strictEqual(R.maxLines(n), n * 2 + 2);
    lines.forEach((line) => assert.strictEqual(line.cells.length, n));
  });
  assert.deepStrictEqual(R.lineDefs(3)[6].cells, [0, 4, 8]);
  assert.deepStrictEqual(R.lineDefs(3)[7].cells, [2, 4, 6]);
  assert.deepStrictEqual(R.lineDefs(5)[5].cells, [0, 5, 10, 15, 20]);
});

test('완성된 줄: 가로·세로·대각선 판정', () => {
  const marks = Array(25).fill(null);
  [0, 1, 2, 3, 4].forEach((i) => {
    marks[i] = { by: 'me' };
  });
  assert.deepStrictEqual(R.completedLines(5, marks), [0]);
  [6, 12, 18, 24].forEach((i) => {
    marks[i] = { by: 'opp' };
  });
  assert.deepStrictEqual(R.completedLines(5, marks), [0, 10]);
  assert.strictEqual(R.completedLines(5, Array(25).fill(true)).length, 12);
});

test('목표 줄 수: 범위 맞추기와 기본값', () => {
  assert.strictEqual(R.defaultTarget(5), 3);
  assert.strictEqual(R.clampTarget(3, 99), 8);
  assert.strictEqual(R.clampTarget(4, 0), 1);
  assert.strictEqual(R.clampTarget(5, 'abc'), 3);
});

test('판 검증: 빈 칸, 중복(정규화 기준), 크기', () => {
  const words = Array.from({ length: 9 }, (_, i) => `단어${i}`);
  assert.ok(R.validateBoard(words, 3).ok);
  const empty = words.slice();
  empty[4] = '  ';
  const r1 = R.validateBoard(empty, 3);
  assert.ok(!r1.ok);
  assert.deepStrictEqual(r1.empty, [4]);
  const dup = words.slice();
  dup[8] = '단 어0';
  const r2 = R.validateBoard(dup, 3);
  assert.ok(!r2.ok);
  assert.deepStrictEqual(r2.duplicates, [0, 8]);
  assert.ok(!R.validateBoard(words.slice(0, 8), 3).ok);
});

console.log(`rules: ${passed}개 통과`);
