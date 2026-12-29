import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Anchor, Change, capture, relocate, shift } from '../anchor';

const PY = ['def a():', '  return None', 'def b():', '  return None', 'def c():', '  return None', ''];
const at = (start: number, end = start, uncertain = false) => ({ start, end, uncertain });
const old = (lines: string[], start: number): Anchor => ({ start, end: start + lines.length - 1, lines });

test('relocate tells identical lines apart by their neighbours', () => {
  const a = capture(PY, 3, 3);
  assert.deepEqual(relocate(PY, a), at(3), 'unchanged');
  assert.deepEqual(relocate(['#', '#', ...PY], a), at(5), 'line 3 is now another `return None`');
});

test('relocate finds code edited in place, not a lookalike', () => {
  const a = capture(PY, 3, 3);
  const now = ['#', '#', ...PY];
  now[5] = '  return 1';
  assert.deepEqual(relocate(now, a), at(5));
  now.splice(5, 1, '  x = 1', '  return x');
  assert.deepEqual(relocate(now, a), at(5, 6), 'one line became two');
});

test('relocate returns undefined when the code was deleted', () => {
  const lines = ['one', 'two', 'three', 'four'];
  assert.equal(relocate(['one', 'three', 'four'], capture(lines, 1, 1)), undefined);
  assert.equal(relocate([], capture(lines, 1, 1)), undefined);
  assert.equal(relocate(['other'], capture(lines, 1, 1)), undefined);
});

test('relocate prefers the exact line when something was added next to it', () => {
  const lines = ['one', 'two', 'three'];
  assert.deepEqual(relocate(['one', 'two', 'new', 'three'], capture(lines, 1, 1)), at(1));
});

test('relocate says when it had to choose', () => {
  const a = capture(['top', 'x', 'bottom'], 1, 1);
  assert.deepEqual(relocate(['p', 'x', 'q', 'r', 'x', 's'], a), at(1, 1, true));
});

test('relocate handles the edges of the file', () => {
  const lines = ['first', 'mid', 'last'];
  assert.deepEqual(relocate(['FIRST', 'mid', 'last'], capture(lines, 0, 0)), at(0));
  assert.deepEqual(relocate(['first', 'mid', 'LAST'], capture(lines, 2, 2)), at(2));
});

test('relocate reads state saved without neighbours', () => {
  assert.deepEqual(relocate(['x', 'a', 'b'], old(['a', 'b'], 0)), at(1, 2));
  assert.deepEqual(relocate(['x', 'a', 'x', 'x', 'a'], old(['a'], 3)), at(4, 4, true));
  assert.equal(relocate(['x'], old(['a', 'b'], 0)), undefined);
});

const edit = (startLine: number, startChar: number, endLine: number, endChar: number, text: string): Change =>
  ({ startLine, startChar, endLine, endChar, text });

test('shift follows edits around and inside the code', () => {
  const a = capture(['0', 'one', 'two', '3'], 1, 2);
  const range = (...c: Change[]) => shift(a, c);
  assert.deepEqual(range(edit(0, 0, 0, 0, '#\n#\n')), { start: 3, end: 4 }, 'lines added above');
  assert.deepEqual(range(edit(0, 0, 1, 0, '')), { start: 0, end: 1 }, 'line removed above');
  assert.deepEqual(range(edit(1, 0, 1, 0, 'new\n')), { start: 2, end: 3 }, 'line added just above');
  assert.deepEqual(range(edit(2, 3, 2, 3, '\nnew')), { start: 1, end: 2 }, 'line added just below');
  assert.deepEqual(range(edit(3, 0, 3, 1, 'x\ny')), { start: 1, end: 2 }, 'below');
  assert.deepEqual(range(edit(1, 1, 1, 1, 'X')), { start: 1, end: 2 }, 'typing inside');
  assert.deepEqual(range(edit(1, 3, 1, 3, '\r\nnew')), { start: 1, end: 3 }, 'line added inside, CRLF');
  assert.equal(range(edit(0, 0, 3, 1, '')), undefined, 'everything replaced');
  assert.equal(range(edit(2, 0, 3, 0, '')), undefined, 'cut across the end');
});

test('shift applies several edits from one change in any order', () => {
  const a = capture(['0', 'one', 'two', '3'], 1, 2);
  const edits = [edit(0, 0, 0, 0, '#\n'), edit(1, 3, 1, 3, '\nnew')];
  assert.deepEqual(shift(a, edits), { start: 2, end: 4 });
  assert.deepEqual(shift(a, [...edits].reverse()), { start: 2, end: 4 });
});
