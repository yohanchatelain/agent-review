import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Anchor, Change, capture, findSelection, relocate, select, shift, shiftSelection } from '../anchor';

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

const LINE = 'the cat and the dog';

test('select keeps part of a line, and ignores whole lines and blanks', () => {
  assert.deepEqual(select([LINE], 12, 15), { startLine: 0, startChar: 12, endLine: 0, endChar: 15, text: 'the' });
  assert.deepEqual(select(['a one', 'mid', 'two b'], 2, 3)?.text, 'one\nmid\ntwo');
  assert.equal(select(['  x = 1'], 2, 7), undefined, 'the whole line but its indentation');
  assert.equal(select(['a', 'b'], 0, 1), undefined, 'whole lines');
  assert.equal(select([LINE], 4, 4), undefined, 'a bare cursor');
  assert.equal(select([LINE], 3, 4), undefined, 'only a space');
});

test('findSelection takes the same place, else the nearest copy', () => {
  const s = select([LINE], 12, 15)!;
  assert.equal(findSelection([LINE], s)?.startChar, 12);
  assert.equal(findSelection(['x ' + LINE], s)?.startChar, 14);
  assert.equal(findSelection(['gone'], s), undefined);
  const two = select(['a one', 'two b'], 2, 3)!;
  assert.deepEqual(findSelection(['new', 'a one', 'two b'], two), { startLine: 1, startChar: 2, endLine: 2, endChar: 3, text: 'one\ntwo' });
});

test('shiftSelection follows edits, even next to copies of the text', () => {
  const s = select([LINE], 12, 15)!; // the second `the`, on line 5
  const go = (after: string[], to: number, ...c: Change[]) => shiftSelection(s, c, 5, to, after);
  assert.equal(go(['the big cat and the dog'], 5, edit(5, 4, 5, 4, 'big '))?.startChar, 16, 'typing before');
  assert.equal(go(['cat and the dog'], 5, edit(5, 0, 5, 4, ''))?.startChar, 8, 'deleting before');
  assert.equal(go([LINE + '!'], 5, edit(5, 19, 5, 19, '!'))?.startChar, 12, 'typing after');
  assert.equal(go([LINE], 7, edit(0, 0, 0, 0, '#\n#\n'))?.startChar, 12, 'lines above');
  assert.deepEqual(go(['the cat', 'and the dog'], 5, edit(5, 7, 5, 8, '\n')),
    { startLine: 1, startChar: 4, endLine: 1, endChar: 7, text: 'the' }, 'line split before it');
  assert.equal(go(['the cat and thXe dog'], 5, edit(5, 14, 5, 14, 'X'))?.text, 'thXe', 'typing inside');
  assert.equal(go(['the cat and  dog'], 5, edit(5, 12, 5, 15, '')), undefined, 'deleted');
  assert.equal(go(['the cat and dog'], 5, edit(5, 14, 5, 16, '')), undefined, 'cut across the edge');
});
