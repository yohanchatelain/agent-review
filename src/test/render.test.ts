import { test } from 'node:test';
import * as assert from "node:assert/strict";
import { fence, isAnswered, isStoredThread, lineLabel, renderReview, suggestionBody, suggestionDiff, StoredThread } from '../render';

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

test('lineLabel is 1-based', () => {
  assert.equal(lineLabel(0, 0), '1');
  assert.equal(lineLabel(4, 6), '5-7');
});

test('suggestion body survives code that contains a fence', () => {
  const body = suggestionBody(['```js', 'x', '```']);
  assert.equal(body, '````suggestion\n```js\nx\n```\n````');
  assert.match(suggestionDiff(body, ['old']), /^\*\*Suggested change\*\*\n\n````diff\n- old\n\+ ```js\n\+ x\n\+ ```\n````$/);
});

test('suggestionDiff turns each suggestion block into a diff and keeps other text', () => {
  const raw = 'Before.\n\n```suggestion\nnew\n```\n\nAfter.';
  assert.equal(suggestionDiff(raw, ['old']), 'Before.\n\n**Suggested change**\n\n```diff\n- old\n+ new\n```\n\nAfter.');
  assert.equal(suggestionDiff('```suggestion\n```', ['old']), '**Suggested change**\n\n```diff\n- old\n```', 'empty suggestion deletes');
  assert.equal(suggestionDiff('no blocks', ['old']), 'no blocks');
  assert.equal(suggestionDiff('```js\nx\n```', ['old']), '```js\nx\n```', 'other fences untouched');
});

test('renderReview pads line numbers to the widest one', () => {
  const t: StoredThread = { id: '1', file: 'a', start: 8, end: 9, snippet: ['p', 'q'], resolved: false, notes: [{ author: 'Me', body: 'n' }] };
  const md = renderReview(
    [{ thread: t, start: 8, end: 9, found: true, quote: { firstLine: 8, lines: ['p', 'q'] }, language: '' }],
    { preamble: '', verdict: 'Comment', summary: '', workspace: '/w' },
  );
  assert.match(md, /\n 9 \| p\n10 \| q\n/);
});

test('renderReview header: optional parts and no blank-line runs', () => {
  const t: StoredThread = { id: '1', file: 'a', start: 0, end: 0, snippet: ['x'], resolved: false, notes: [{ author: 'Me', body: '\n\nbody\n\n\n' }] };
  const item = { thread: t, start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['x'] }, language: 'go' };
  const bare = renderReview([item], { preamble: '  ', verdict: 'Approve', summary: ' ', workspace: '/w' });
  assert.doesNotMatch(bare, /## Summary/);
  assert.doesNotMatch(bare, /- Git:/);
  assert.doesNotMatch(bare, /\n\n\n/);
  assert.ok(bare.endsWith('body\n'));
  const full = renderReview([item], { preamble: 'P', verdict: 'Approve', summary: '', workspace: '/w', git: 'branch `main` at `abc`' });
  assert.match(full, /^# Code review request\n\nP\n\n- Workspace: `\/w`\n- Git: branch `main` at `abc`\n- Verdict: Approve\n- Comments: 1\n/);
});

test('renderReview fences quotes that contain backticks', () => {
  const t: StoredThread = { id: '1', file: 'a.md', start: 0, end: 0, snippet: ['```'], resolved: false, notes: [{ author: 'Me', body: 'n' }] };
  const md = renderReview(
    [{ thread: t, start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['```'] }, language: 'markdown' }],
    { preamble: '', verdict: 'Comment', summary: '', workspace: '/w' },
  );
  assert.match(md, /````markdown\n1 \| ```\n````/);
});

const plain = (notes: string[], snippet = ['x']): StoredThread => ({
  id: '1', file: 'a.py', start: 0, end: 0, snippet, resolved: false, notes: notes.map((body) => ({ author: 'Me', body })),
});
const opts = { preamble: '', verdict: 'Comment', summary: '', workspace: '/w' };

test('renderReview keeps blank lines inside a suggestion', () => {
  const body = '```suggestion\nimport os\n\n\ndef f():\n    pass\n```';
  const md = renderReview([{ thread: plain([body]), start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['x'] }, language: 'python' }], opts);
  assert.ok(md.includes(body));
});

test('renderReview shows the old code when it changed, and warns about doubtful places', () => {
  const item = { thread: plain(['n'], ['old']), start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['new'] }, language: 'python' };
  const md = renderReview([{ ...item, changed: true, uncertain: true, unsaved: true }], opts);
  assert.match(md, /1 \| new\n```\n\nThe code has changed since the comment was written\. It was:\n\n```python\nold\n```/);
  assert.match(md, /Several places in the file match/);
  assert.match(md, /unsaved changes/);
  assert.doesNotMatch(renderReview([item], opts), /has changed|Several places|unsaved/);
});

test('isStoredThread accepts old and new state, and rejects damaged entries', () => {
  const t = plain(['n']);
  assert.ok(isStoredThread(t), 'saved before 0.1.3');
  assert.ok(isStoredThread({ ...t, anchor: { lines: ['x'], context: { before: [], after: [''] } } }));
  for (const bad of [null, 'x', {}, { ...t, notes: undefined }, { ...t, start: -1 }, { ...t, end: 'x' }, { ...t, snippet: [1] },
    { ...t, notes: [{ author: 'Me' }] }, { ...t, anchor: null }, { ...t, anchor: { lines: ['x'], context: {} } }]) {
    assert.equal(isStoredThread(bad), false, JSON.stringify(bad));
  }
});

test('renderReview pinpoints a selection', () => {
  const selection = { startLine: 0, startChar: 4, endLine: 0, endChar: 7, text: 'cat' };
  const t = { ...plain(['n'], ['the cat sat']), selected: 'cat', selection };
  const item = { thread: t, start: 11, end: 11, found: true, quote: { firstLine: 11, lines: ['the cat sat'] }, language: '', selection };
  const md = renderReview([item], opts);
  assert.match(md, /`a\.py:12:5-7`/);
  assert.match(md, /about this part:\n\n```\ncat\n```/);
  assert.doesNotMatch(md, /When the comment was written/);
  const edited = renderReview([{ ...item, selection: { ...selection, text: 'cow' } }], opts);
  assert.match(edited, /this part:\n\n```\ncow\n```\n\nWhen the comment was written, that part was:\n\n```\ncat\n```/);
  assert.match(renderReview([{ ...item, selection: undefined }], opts), /`a\.py:12`[\s\S]*no longer there:\n\n```\ncat\n```/);
  const lines = { ...selection, endLine: 2, endChar: 3 };
  assert.match(renderReview([{ ...item, selection: lines }], opts), /`a\.py:12:5-14:3`/);
});

test('renderReview names the git version, and includes text that is not on disk', () => {
  const item = { thread: plain(['n']), start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['x'] }, language: '' };
  assert.match(renderReview([{ ...item, gitRef: 'HEAD' }], opts), /on the version at git ref `HEAD`/);
  assert.match(renderReview([{ ...item, gitRef: '' }], opts), /on the version staged in git/);
  const md = renderReview([item], { ...opts, texts: [{ name: 'Untitled-1', language: 'markdown', text: 'x\n```\ny' }] });
  assert.match(md, /## Full text of `Untitled-1`\n[\s\S]*````markdown\nx\n```\ny\n````\n$/);
});

test('isStoredThread checks selections', () => {
  const t = { ...plain(['n']), uri: 'untitled:Untitled-1', selected: 'x' };
  assert.ok(isStoredThread({ ...t, selection: { startLine: 0, startChar: 0, endLine: 0, endChar: 1, text: 'x' } }));
  assert.equal(isStoredThread({ ...t, selection: { text: 'x' } }), false);
  assert.equal(isStoredThread({ ...t, uri: 3 }), false);
});

test('isAnswered: the agent had the last word', () => {
  const t = plain(['a', 'b']);
  assert.equal(isAnswered(t), false);
  t.notes[1].agent = true;
  assert.equal(isAnswered(t), true);
  assert.equal(isAnswered({ ...t, notes: [...t.notes, { author: 'Me', body: 'c' }] }), false);
});

test('renderReview explains reply files only when there are some', () => {
  const item = { thread: plain(['n']), start: 0, end: 0, found: true, quote: { firstLine: 0, lines: ['x'] }, language: '' };
  assert.doesNotMatch(renderReview([item], opts), /How to answer|Reply file/);
  const md = renderReview([{ ...item, replyFile: 'r/1.md' }], opts);
  assert.match(md, /## How to answer/);
  assert.match(md, /\nn\n\nReply file: `r\/1\.md`\n$/);
});
