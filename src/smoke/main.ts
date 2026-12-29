// Integration cases in a single-folder workspace. Each case uses its own file
// and starts with no threads.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { execFileSync } from 'child_process';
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
    assert.equal(a.label, '🟢 Resolved');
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
    assert.match((await preview())!, /`diff\.ts:2:1-5`[\s\S]*x \+ 2/);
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

  ['identical lines: the comment stays on its own copy', async () => {
    const file = await writeFile('same.py', 'def a():\n  return None\ndef b():\n  return None\ndef c():\n  return None\n');
    const thread = await commentOn(file, 3, 3, 'about b');
    await vscode.window.activeTextEditor!.edit((e) => e.insert(new vscode.Position(0, 0), '#\n#\n'));
    assert.match((await preview())!, /`same\.py:6`/);
    assert.equal(thread.range!.start.line, 5, 'the thread moves too');
  }],

  ['code that moved and was edited is still found, with its old version', async () => {
    const file = await writeFile('edited.ts', 'one\ntwo\nthree\nfour\n');
    await commentOn(file, 2, 2, 'about three');
    await vscode.window.activeTextEditor!.edit((e) => {
      e.insert(new vscode.Position(0, 0), '#\n#\n');
      e.insert(new vscode.Position(2, 5), '!');
    });
    const md = (await preview())!;
    assert.match(md, /`edited\.ts:5`/);
    assert.match(md, /5 \| three!/);
    assert.match(md, /It was:\n\n```typescript\nthree\n```/);
    assert.doesNotMatch(md, /no longer in the file/);
  }],

  ['deleted code is found again after an undo', async () => {
    const file = await writeFile('undo.ts', FN);
    const thread = await commentOn(file, 1, 1, 'back soon');
    await vscode.window.activeTextEditor!.edit((e) => e.delete(new vscode.Range(1, 0, 2, 0)));
    assert.match((await preview())!, /no longer in the file/);
    await vscode.window.showTextDocument(vscode.Uri.file(file));
    assert.match(thread.label!, /^🟡 Open \(outdated/);
    await vscode.commands.executeCommand('undo');
    await waitFor('the thread to be current again', async () => thread.label === '🟡 Open');
    const md = (await preview())!;
    assert.match(md, /`undo\.ts:2`/);
    assert.doesNotMatch(md, /no longer in the file|has changed/);
  }],

  ['a file rewritten on disk by the agent keeps its comments in place', async () => {
    const file = await writeFile('agent.ts', 'one\ntwo\nthree\nfour\n');
    await commentOn(file, 2, 2, 'about three');
    await fs.writeFile(file, '#\none\ntwo\nTHREE\nfour\n');
    await waitFor('reload', async () => vscode.window.activeTextEditor!.document.getText().includes('THREE'));
    const md = (await preview())!;
    assert.match(md, /`agent\.ts:4`/);
    assert.match(md, /4 \| THREE/);
  }],

  ['unsaved changes in the file are pointed out', async () => {
    const file = await writeFile('dirty.ts', FN);
    await commentOn(file, 1, 1, 'x');
    assert.doesNotMatch((await preview())!, /unsaved changes/);
    await vscode.window.showTextDocument(vscode.Uri.file(file));
    await vscode.window.activeTextEditor!.edit((e) => e.insert(new vscode.Position(0, 0), '#\n'));
    assert.match((await preview())!, /unsaved changes/);
    await vscode.workspace.saveAll();
    assert.doesNotMatch((await preview())!, /unsaved changes/);
    await waitFor('the new position to be stored', async () => (await stored()).threads[0].start === 2);
  }],

  ['a suggestion that was never saved is not sent or stored', async () => {
    const file = await writeFile('unsaved-suggestion.ts', FN);
    const thread = await commentOn(file, 1, 1, 'real');
    await vscode.commands.executeCommand('agentReview.addSuggestion', { thread, text: '' });
    assert.doesNotMatch((await preview())!, /^```suggestion/m);
    assert.deepEqual((await stored()).threads[0].notes.map((n: any) => n.body), ['real']);
    await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment', after: 'delete' });
    assert.equal(thread.comments.length, 2, 'the thread being written in is not deleted');
    await vscode.commands.executeCommand('agentReview.saveComment', thread.comments[1]);
    assert.match((await preview())!, /^```suggestion/m);
  }],

  ['a reply reopens a resolved thread', async () => {
    const file = await writeFile('reply.ts', FN);
    const thread = await commentOn(file, 1, 1, 'first');
    await vscode.commands.executeCommand('agentReview.resolveThread', thread);
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'still broken' });
    assert.equal(thread.state, vscode.CommentThreadState.Unresolved);
    assert.match((await preview())!, /still broken/);
    await vscode.commands.executeCommand('agentReview.resolveThread', thread);
    await vscode.commands.executeCommand('agentReview.addSuggestion', { thread, text: '' });
    await vscode.commands.executeCommand('agentReview.saveComment', thread.comments[2]);
    assert.equal(thread.state, vscode.CommentThreadState.Unresolved, 'so does a suggestion');
  }],

  ['comments written while a review is being sent are kept', async () => {
    const file = await writeFile('sending.ts', FN);
    await commentOn(file, 0, 0, 'sent');
    const answered = await commentOn(file, 1, 1, 'sent, then replied to');
    await setConfig('sendCommand', 'cat > late-started.md; while [ ! -e late-go ]; do sleep 0.05; done');
    try {
      const submitted = vscode.commands.executeCommand<string>('agentReview.submit', { verdict: 'Comment', after: 'delete' });
      await waitFor('the send command', () => fs.stat(path.join(root(), 'late-started.md')));
      await commentOn(file, 2, 2, 'late');
      await vscode.commands.executeCommand('agentReview.addComment', { thread: answered, text: 'late reply' });
      await writeFile('late-go', '');
      assert.doesNotMatch(await fs.readFile(await submitted, 'utf8'), /late/);
      const left = (await stored()).threads.map((t: any) => t.notes.map((n: any) => n.body));
      assert.deepEqual(left, [['sent, then replied to', 'late reply'], ['late']]);
    } finally {
      await writeFile('late-go', '');
      await setConfig('sendCommand', undefined);
    }
  }],

  ['a selection inside a line is pinpointed and followed', async () => {
    const file = await writeFile('prose.md', 'Intro.\nthe cat saw the dog. More text.\n');
    const editor = await select(file, 1, 1);
    editor.selection = new vscode.Selection(1, 12, 1, 15); // the second `the`
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
    assert.equal(await vscode.commands.executeCommand('agentReview.commentSelection'), thread, 'an empty box is reused');
    assert.equal(thread.label, 'Agent Review: “the”');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'which dog?' });
    assert.equal(thread.label, '🟡 Open: “the”');
    let md = (await preview())!;
    assert.match(md, /`prose\.md:2:13-15`/);
    assert.match(md, /about this part:\n\n```\nthe\n```/);

    // Now the first `the` is nearer to the old column than the commented one.
    await editor.edit((e) => {
      e.insert(new vscode.Position(0, 0), '#\n');
      e.insert(new vscode.Position(1, 0), 'And so ');
    });
    md = (await preview())!;
    assert.match(md, /`prose\.md:3:20-22`/);
    await editor.document.save();
    await waitFor('the new place to be stored', async () => (await stored()).threads[0].selection.startChar === 19);
  }],

  ['an untitled editor can be commented, and its text is sent', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: 'first line\nsecond line\n' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(1, 0, 1, 6);
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'reword' });
    const md = (await preview())!;
    assert.match(md, /`Untitled-\d+:2:1-6`/);
    assert.match(md, /## Full text of `Untitled-\d+`[\s\S]*first line\nsecond line/);
    assert.doesNotMatch(md, /no longer|unsaved changes/);
    assert.equal((await stored()).threads[0].uri, doc.uri.toString());
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await waitFor('close', async () => doc.isClosed);
    assert.match((await preview())!, /no longer in the file[\s\S]*2 \| second line/, 'once closed, the old text is quoted');
  }],

  ['a deleted line can be commented on the old side of a Git diff', async () => {
    const file = await writeFile('repo/old.ts', 'keep\ndeleted line\nend\n');
    const dir = path.dirname(file);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'x');
    await fs.writeFile(file, 'keep\nend\n');
    const api = (await vscode.extensions.getExtension<any>('vscode.git')!.activate()).getAPI(1);
    await api.openRepository(vscode.Uri.file(dir));
    const uri: vscode.Uri = api.toGitUri(vscode.Uri.file(file), 'HEAD');
    await vscode.window.showTextDocument(uri);
    vscode.window.activeTextEditor!.selection = new vscode.Selection(1, 0, 1, 12);
    const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'why remove this?' });
    const md = (await preview())!;
    assert.match(md, /`repo\/old\.ts:2`\n\n> This comment is on the version at git ref `HEAD`/);
    assert.match(md, /2 \| deleted line/);
    assert.doesNotMatch(md, /no longer in the file/);
    assert.equal((await stored()).threads[0].uri, uri.toString());
  }],

  ['other kinds of document are refused', async () => {
    const reg = vscode.workspace.registerTextDocumentContentProvider('elsewhere', { provideTextDocumentContent: () => 'text\n' });
    try {
      await vscode.window.showTextDocument(vscode.Uri.parse('elsewhere:/a.txt'));
      assert.equal(await vscode.commands.executeCommand('agentReview.commentSelection'), undefined);
    } finally {
      reg.dispose();
    }
  }],

  ['an agent reply lands in its thread, and the thread waits for the reviewer', async () => {
    const file = await writeFile('reply-file.ts', FN);
    const thread = await commentOn(file, 1, 1, 'rename y');
    await commentOn(file, 2, 2, 'other');
    const out: string = await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment', after: 'resolve' });
    const id = (await stored()).threads.find((t: any) => t.notes[0].body === 'rename y').id;
    const md = await fs.readFile(out, 'utf8');
    const rel = `.agent-review/replies/${id}.md`;
    assert.match(md, /## How to answer/);
    assert.ok(md.includes(`rename y\n\nReply file: \`${rel}\``), 'each comment names its reply file');

    // Written straight into the folder, as an agent would: submit created it.
    await fs.writeFile(path.join(root(), rel), 'Renamed.\n\nShould `f` change too?\n');
    await waitFor('the reply', async () => thread.comments.length === 2);
    assert.equal(thread.comments[1].author.name, 'Agent');
    assert.equal(thread.comments[1].contextValue, 'agentNote', 'no Edit button');
    assert.equal(thread.state, vscode.CommentThreadState.Unresolved, 'reopened');
    assert.equal(thread.label, '🔵 Answered');
    await waitFor('the file to be removed', async () => fs.access(path.join(root(), rel)).then(() => false, () => true));
    const saved = (await stored()).threads.find((t: any) => t.id === id);
    assert.deepEqual(saved.notes[1], { author: 'Agent', body: 'Renamed.\n\nShould `f` change too?', agent: true });

    assert.equal(await preview(), undefined, 'answered: not sent again');
    assert.equal(await vscode.commands.executeCommand('agentReview.nextReply'), thread);
    assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, file);
    await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'Yes.' });
    const next = (await preview())!;
    assert.match(next, /\*\*Reviewer:\*\*\n\nrename y\n\n\*\*Agent:\*\*\n\nRenamed\.[\s\S]*\*\*Reviewer:\*\*\n\nYes\./);

    // A second round uses the same file name.
    await fs.writeFile(path.join(root(), rel), 'Done.');
    await waitFor('the second reply', async () => thread.comments.length === 4);
  }],

  ['reply files that are empty, unknown or links are left alone', async () => {
    const file = await writeFile('odd.ts', FN);
    const thread = await commentOn(file, 1, 1, 'a');
    const linked = await commentOn(file, 2, 2, 'b');
    const marker = await commentOn(file, 0, 0, 'c');
    const ids = Object.fromEntries((await stored()).threads.map((t: any) => [t.notes[0].body, t.id]));
    const dir = path.join(root(), '.agent-review', 'replies');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${ids.a}.md`), ' \n');
    await fs.writeFile(path.join(dir, 'nobody.md'), 'lost');
    await fs.symlink(file, path.join(dir, `${ids.b}.md`));
    await fs.writeFile(path.join(dir, `${ids.c}.md`), 'read');
    try {
      await waitFor('the valid reply', async () => marker.comments.length === 2);
      assert.equal(thread.comments.length, 1);
      assert.equal(linked.comments.length, 1);
      await waitFor('its file to be removed', async () => (await fs.readdir(dir)).length === 3);
      // An empty file gets its text later.
      await fs.writeFile(path.join(dir, `${ids.a}.md`), 'now written');
      await waitFor('the late text', async () => thread.comments.length === 2);
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  }],

  ['a review is handed to an agent in a new terminal, then to the running one', async () => {
    // Logs its arguments, then each line typed into it.
    const agent = await writeFile('bin/fakeagent', '#!/bin/sh\necho "arg:$#:$1" >> agent.log\nwhile read -r line; do echo "typed:$line" >> agent.log; done\n');
    await fs.chmod(agent, 0o755);
    const log = () => fs.readFile(path.join(root(), 'agent.log'), 'utf8').catch(() => '');
    const settings = vscode.workspace.getConfiguration('agentReview');
    await settings.update('agents', [{ name: 'Fake', command: agent }], vscode.ConfigurationTarget.Global);
    const submitTo = (to: string): Thenable<string> => vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment', to });
    try {
      await commentOn(await writeFile('handover.ts', FN), 1, 1, 'x');
      const first = path.basename(await submitTo('new:Fake'));
      await waitFor('the agent to start', async () => (await log()).includes('arg:'));
      assert.match(await log(), /^arg:1:Read the code review request in \.agent-review\/review-/, 'the prompt is one argument');
      assert.ok((await log()).includes(first));
      await submitTo('running:Fake');
      await waitFor('the typed prompt', async () => (await log()).includes('typed:'));
      assert.match(await log(), /typed:Read the code review request in \/.*\.agent-review\/review-\d+-\d+\.md and address every comment/);

      // With the agent gone, its shell must not get anything.
      const terminal = vscode.window.terminals.find((t) => t.name === 'Fake')!;
      terminal.sendText('\u0004', false);
      await waitFor('the agent to quit', async () => {
        await fs.rm(path.join(root(), 'back'), { force: true });
        terminal.sendText('touch back');
        await new Promise((r) => setTimeout(r, 300));
        return fs.access(path.join(root(), 'back')).then(() => true);
      });
      const before = await log();
      await submitTo('running:Fake');
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await log(), before);
      terminal.dispose();
    } finally {
      await settings.update('agents', undefined, vscode.ConfigurationTarget.Global);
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
