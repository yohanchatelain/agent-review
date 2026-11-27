import { test } from 'node:test';
import * as assert from "node:assert/strict";
import { fence, locate, renderReview, suggestionBody, StoredThread } from '../render';

test('locate keeps the original position when it still matches', () => {
  assert.equal(locate(['a', 'b', 'a', 'b'], ['a', 'b'], 2), 2);
});

test('locate follows code that moved, preferring the nearest match', () => {
  const lines = ['x', 'a', 'b', 'y', 'y', 'y', 'a', 'b'];
  assert.equal(locate(lines, ['a', 'b'], 5), 6);
  assert.equal(locate(lines, ['a', 'b'], 0), 1);
});

test('locate returns -1 when the code is gone', () => {
  assert.equal(locate(['x'], ['a'], 0), -1);
});

test('fence outgrows backticks inside the text', () => {
  assert.equal(fence('plain'), '```');
  assert.equal(fence('has ```` four'), '`````');
});

test('suggestion body wraps current code', () => {
  assert.equal(suggestionBody(['let x = 1;']), '```suggestion\nlet x = 1;\n```');
});

test('renderReview numbers comments and quotes code with line numbers', () => {
  const t: StoredThread = {
    id: '1', file: 'src/a.ts', start: 9, end: 10, snippet: ['foo()', 'bar()'],
    resolved: false, notes: [{ author: 'Me', body: 'Rename these.' }],
  };
  const md = renderReview(
    [{ thread: t, start: 11, end: 12, found: true, quote: { firstLine: 11, lines: ['foo()', 'bar()'] }, language: 'typescript' }],
    { preamble: 'Do it.', verdict: 'Request changes', summary: 'Overall: tidy up.', workspace: '/w' },
  );
  assert.match(md, /## 1\. `src\/a\.ts:12-13`/);
  assert.match(md, /```typescript\n12 \| foo\(\)\n13 \| bar\(\)\n```/);
  assert.match(md, /Rename these\./);
  assert.match(md, /## Summary\n\nOverall: tidy up\./);
});

test('renderReview flags code that disappeared', () => {
  const t: StoredThread = {
    id: '1', file: 'a.py', start: 0, end: 0, snippet: ['gone'], resolved: false,
    notes: [{ author: 'Me', body: 'x' }, { author: 'Me', body: 'y' }],
  };
  const md = renderReview(
    [{ thread: t, start: 0, end: 0, found: false, quote: { firstLine: 0, lines: ['gone'] }, language: '' }],
    { preamble: '', verdict: 'Comment', summary: '', workspace: '/w' },
  );
  assert.match(md, /no longer in the file/);
  assert.match(md, /\*\*Me:\*\*\n\nx/);
});
