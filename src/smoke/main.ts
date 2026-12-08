// Integration cases in a single-folder workspace. Each case uses its own file
// and starts with no threads.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  Case, bodyOf, commentOn, preview, reset, root, runCases, select, setConfig, stored, waitFor, writeFile,
} from './harness';

const FN = 'function f(x: number) {\n  const y = x + 1;\n  return y;\n}\n';

const cases: Case[] = [
  ['comment and suggestion, shown as a diff, follow code that moves', async () => {
    const file = await writeFile('move.ts', FN);
    const editor = await select(file, 1, 2);
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
    assert.ok(thread, 'commentSelection returns the new thread');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'Rename `y` to `total`.' });
    await vscode.commands.executeCommand('agentReview.addSuggestion', { thread, text: '' });
    const draft: any = thread.comments[1];
    assert.equal(draft.mode, vscode.CommentMode.Editing, 'suggestion opens in edit mode');
    assert.equal(draft.body, '```suggestion\n  const y = x + 1;\n  return y;\n```', 'suggestion is prefilled with the code');
    draft.body = '```suggestion\nconst total = x + 1;\nreturn total;\n```';
    await vscode.commands.executeCommand('agentReview.saveComment', draft);
    assert.match(bodyOf(thread.comments[1]), /```diff\n- {3}const y = x \+ 1;\n- {3}return y;\n\+ const total = x \+ 1;\n\+ return total;\n```/);

    await editor.edit((e) => e.insert(new vscode.Position(0, 0), '// header\n// header\n'));
    const saved = await stored();
    assert.equal(saved.threads.length, 1);
    assert.equal(saved.threads[0].file, 'move.ts');
    assert.equal(saved.threads[0].notes.length, 2);
    assert.equal(await fs.readFile(path.join(root(), '.agent-review', '.gitignore'), 'utf8'), '*\n');

    const md = (await preview())!;
    assert.match(md, /## 1\. `move\.ts:4-5`/);
    assert.match(md, /4 \| {3}const y = x \+ 1;\n5 \| {3}return y;/);
    assert.match(md, /Rename `y` to `total`\./);
    assert.match(md, /```suggestion\nconst total = x \+ 1;/, 'the request keeps the raw suggestion block');
  }],

  ['a blank comment is ignored', async () => {
    const file = await writeFile('blank.ts', FN);
    const thread = await commentOn(file, 1, 1, '   \n ');
    assert.equal(thread.comments.length, 0);
    assert.equal((await stored()).threads.length, 0);
  }],

  ['edit a comment and save it', async () => {
    const file = await writeFile('edit.ts', FN);
    const thread = await commentOn(file, 1, 1, 'first');
    const note: any = thread.comments[0];
    await vscode.commands.executeCommand('agentReview.editComment', note);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
    assert.equal(bodyOf(thread.comments[0]), 'first', 'editing shows the raw markdown');
    note.body = 'second';
    await vscode.commands.executeCommand('agentReview.saveComment', note);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Preview);
    assert.equal((await stored()).threads[0].notes[0].body, 'second');
    assert.match((await preview())!, /second/);
  }],

  ['cancel an edit keeps the saved text', async () => {
    const file = await writeFile('cancel.ts', FN);
    const thread = await commentOn(file, 1, 1, 'keep me');
    const note: any = thread.comments[0];
    await vscode.commands.executeCommand('agentReview.editComment', note);
    note.body = 'typed but not saved';
    await vscode.commands.executeCommand('agentReview.cancelEdit', note);
    assert.equal(thread.comments.length, 1);
    assert.equal(thread.comments[0].mode, vscode.CommentMode.Preview);
    assert.equal(bodyOf(thread.comments[0]), 'keep me');
    assert.equal((await stored()).threads[0].notes[0].body, 'keep me');
  }],

  ['cancel an unsaved suggestion drops it, and its thread if it was alone', async () => {
    const file = await writeFile('draft.ts', FN);
    await select(file, 2, 2);
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.suggestSelection');
    assert.equal(thread.comments.length, 1);
    assert.equal(bodyOf(thread.comments[0]), '```suggestion\n  return y;\n```');
    await vscode.commands.executeCommand('agentReview.cancelEdit', thread.comments[0]);
    assert.equal(thread.comments.length, 0);
    assert.equal((await stored()).threads.length, 0);
    assert.equal(await preview(), undefined, 'nothing left to request');

    // In a thread that has a comment, cancelling a draft keeps the comment.
    const t2 = await commentOn(file, 1, 1, 'stays');
    await vscode.commands.executeCommand('agentReview.addSuggestion', { thread: t2, text: 'why' });
    assert.equal(bodyOf(t2.comments[1]), 'why\n\n```suggestion\n  const y = x + 1;\n```', 'reply text goes above the block');
    await vscode.commands.executeCommand('agentReview.cancelEdit', t2.comments[1]);
    assert.equal(t2.comments.length, 1);
    assert.deepEqual((await stored()).threads[0].notes.map((n: any) => n.body), ['stays']);
  }],

  ['delete one comment, then the last one removes the thread', async () => {
    const file = await writeFile('delete.ts', FN);
    const thread = await commentOn(file, 1, 1, 'one');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'two' });
    await vscode.commands.executeCommand('agentReview.deleteComment', thread.comments[0]);
    assert.deepEqual((await stored()).threads[0].notes.map((n: any) => n.body), ['two']);
    await vscode.commands.executeCommand('agentReview.deleteComment', thread.comments[0]);
    assert.equal((await stored()).threads.length, 0);
  }],

  ['delete a whole thread', async () => {
    const file = await writeFile('delthread.ts', FN);
    const a = await commentOn(file, 1, 1, 'gone');
    await commentOn(file, 2, 2, 'kept');
    await vscode.commands.executeCommand('agentReview.deleteThread', a);
    const s = await stored();
    assert.equal(s.threads.length, 1);
    assert.equal(s.threads[0].notes[0].body, 'kept');
  }],

  ['resolve hides a thread from the request; reopen brings it back', async () => {
    const file = await writeFile('resolve.ts', FN);
    const a = await commentOn(file, 1, 1, 'alpha');
    await commentOn(file, 2, 2, 'beta');
    await vscode.commands.executeCommand('agentReview.resolveThread', a);
    assert.equal(a.state, vscode.CommentThreadState.Resolved);
    assert.equal((await stored()).threads.find((t: any) => t.notes[0].body === 'alpha').resolved, true);
    let md = (await preview())!;
    assert.doesNotMatch(md, /alpha/);
    assert.match(md, /- Comments: 1/);
    await vscode.commands.executeCommand('agentReview.unresolveThread', a);
    assert.equal(a.state, vscode.CommentThreadState.Unresolved);
    md = (await preview())!;
    assert.match(md, /alpha/);
    assert.match(md, /- Comments: 2/);
    assert.ok(md.indexOf('alpha') < md.indexOf('beta'), 'threads are in line order');
  }],

  ['code deleted after commenting is flagged and the old code quoted', async () => {
    const file = await writeFile('gone.ts', FN);
    const thread = await commentOn(file, 1, 1, 'fix this');
    const editor = vscode.window.activeTextEditor!;
    await editor.edit((e) => e.delete(new vscode.Range(1, 0, 2, 0)));
    const md = (await preview())!;
    assert.match(md, /no longer in the file/);
    assert.match(md, /2 \| {3}const y = x \+ 1;/, 'quotes the old line with its old number');
    assert.ok(thread);
  }],

  ['a deleted file is reported with the old code', async () => {
    const file = await writeFile('deleted.ts', FN);
    await commentOn(file, 2, 2, 'about to vanish');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await fs.rm(file);
    const md = (await preview())!;
    assert.match(md, /deleted\.ts:3/);
    assert.match(md, /no longer in the file/);
    assert.match(md, /3 \| {3}return y;/);
  }],

  ['contextLines quotes surrounding code', async () => {
    const file = await writeFile('ctx.ts', FN);
    await commentOn(file, 1, 1, 'ctx');
    await setConfig('contextLines', 1);
    try {
      const md = (await preview())!;
      assert.match(md, /1 \| function f\(x: number\) \{\n2 \| {3}const y = x \+ 1;\n3 \| {3}return y;/);
    } finally {
      await setConfig('contextLines', undefined);
    }
  }],

  ['comment on the working-tree side of a diff editor', async () => {
    const before = await writeFile('diff-old.ts', FN);
    const after = await writeFile('diff.ts', FN.replace('x + 1', 'x + 2'));
    await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(before), vscode.Uri.file(after), 'diff');
    const editor = await waitFor('diff editor', async () => {
      const e = vscode.window.activeTextEditor;
      return e?.document.uri.fsPath === after ? e : undefined;
    });
    editor.selection = new vscode.Selection(1, 0, 1, 5);
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'in a diff' });
    assert.equal(thread.uri.fsPath, after);
    assert.match((await preview())!, /`diff\.ts:2`[\s\S]*x \+ 2/);
  }],

  ['submit writes the request, copies it, and can resolve what was sent', async () => {
    const file = await writeFile('submit.ts', FN);
    await commentOn(file, 1, 1, 'submit me');
    const out: string = await vscode.commands.executeCommand('agentReview.submit', {
      verdict: 'Request changes', summary: 'Tidy up.', after: 'resolve',
    });
    assert.match(path.basename(out), /^review-\d{8}-\d{6}\.md$/);
    const md = await fs.readFile(out, 'utf8');
    assert.equal(await fs.readFile(path.join(root(), '.agent-review', 'latest.md'), 'utf8'), md);
    assert.equal(await vscode.env.clipboard.readText(), md);
    assert.match(md, /- Verdict: Request changes/);
    assert.match(md, /## Summary\n\nTidy up\./);
    assert.match(md, /Address every numbered comment/, 'default preamble');
    assert.ok((await stored()).threads.every((t: any) => t.resolved), 'after: resolve');
    assert.equal(await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment' }), undefined,
      'nothing open: nothing submitted');
  }],

  ['submit can delete what was sent', async () => {
    const file = await writeFile('submit2.ts', FN);
    await commentOn(file, 1, 1, 'x');
    await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment', after: 'delete' });
    assert.equal((await stored()).threads.length, 0);
  }],

  ['sendCommand gets the request on stdin and its path in $AGENT_REVIEW_FILE', async () => {
    const file = await writeFile('send.ts', FN);
    await commentOn(file, 1, 1, 'send me');
    await setConfig('sendCommand', 'cat > sent.md && printf %s "$AGENT_REVIEW_FILE" > sent-path.txt');
    try {
      const out: string = await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment' });
      assert.equal(await fs.readFile(path.join(root(), 'sent.md'), 'utf8'), await fs.readFile(out, 'utf8'),
        'runs in the workspace root with the request on stdin');
      assert.equal(await fs.readFile(path.join(root(), 'sent-path.txt'), 'utf8'), out);
    } finally {
      await setConfig('sendCommand', undefined);
    }
  }],

  ['a failing sendCommand still saves the request', async () => {
    const file = await writeFile('sendfail.ts', FN);
    await commentOn(file, 1, 1, 'still saved');
    await setConfig('sendCommand', 'cat > /dev/null; exit 3');
    try {
      const out: string = await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment' });
      assert.match(await fs.readFile(out, 'utf8'), /still saved/);
      assert.match(await vscode.env.clipboard.readText(), /still saved/);
    } finally {
      await setConfig('sendCommand', undefined);
    }
  }],

  ['reviewerName and preamble settings are used', async () => {
    const file = await writeFile('settings.ts', FN);
    await setConfig('reviewerName', 'Ada');
    await setConfig('preamble', 'Custom instructions.');
    try {
      const t = await commentOn(file, 1, 1, 'one');
      await vscode.commands.executeCommand('agentReview.addComment', { thread: t, text: 'two' });
      assert.equal(t.comments[0].author.name, 'Ada');
      const md = (await preview())!;
      assert.match(md, /Custom instructions\./);
      assert.doesNotMatch(md, /Address every numbered comment/);
      assert.match(md, /\*\*Ada:\*\*\n\none/);
    } finally {
      await setConfig('reviewerName', undefined);
      await setConfig('preamble', undefined);
    }
  }],

  ['discard all', async () => {
    const file = await writeFile('discard.ts', FN);
    await commentOn(file, 1, 1, 'a');
    await commentOn(file, 2, 2, 'b');
    await vscode.commands.executeCommand('agentReview.discardAll', true);
    assert.equal((await stored()).threads.length, 0);
  }],
];

export async function run(): Promise<void> {
  // Every case starts with no threads.
  await runCases('main', cases.map(([name, fn]): Case => [name, async () => { await reset(); await fn(); }]));
}
