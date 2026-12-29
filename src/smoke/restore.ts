// Restoring threads after a restart. runSmoke.ts launches VS Code twice on the same
// folder: `restore-1` leaves threads behind, between.ts changes the files, and
// `restore-2` checks the threads.
import * as vscode from 'vscode';
import * as assert from 'assert';
import { Case, commentOn, preview, root, runCases, select, stored, waitFor, writeFile } from './harness';

export const R_TS = 'a\nb\nc\nd\n';

export async function runFirst(): Promise<void> {
  await runCases('restore-1', [
    ['leave threads behind', async () => {
      const r = await writeFile('r.ts', R_TS);
      const gone = await writeFile('gone.ts', 'old\n');
      const open = await commentOn(r, 1, 2, 'open thread');
      await vscode.commands.executeCommand('agentReview.addComment', { thread: open, text: 'second note' });
      const done = await commentOn(r, 3, 3, 'resolved thread');
      await vscode.commands.executeCommand('agentReview.resolveThread', done);
      const words = await writeFile('words.md', 'some words here\n');
      const editor = await select(words, 0, 0);
      editor.selection = new vscode.Selection(0, 5, 0, 10);
      const part: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
      await vscode.commands.executeCommand('agentReview.addComment', { thread: part, text: 'on a word' });
      await commentOn(gone, 0, 0, 'on a file that will be deleted');
      assert.equal((await stored()).threads.length, 4);
    }],
  ]);
}

export async function runSecond(): Promise<void> {
  const cases: Case[] = [
    ['threads come back and follow their code', async () => {
      // The first command activates the extension; the preview must wait for the
      // whole restore, not show what is restored so far.
      const md = (await preview())!;
      assert.match(md, /- Comments: [23]/, 'the resolved thread stays out; the answered one may have arrived already');
      assert.match(md, /`r\.ts:4-5`/, 'moved down by the two inserted lines');
      assert.match(md, /\*\*Reviewer:\*\*\n\nopen thread[\s\S]*second note/);
      assert.match(md, /`gone\.ts:1`[\s\S]*no longer in the file[\s\S]*1 \| old/);
      assert.doesNotMatch(md, /resolved thread/);
    }],
    ['a reply written while VS Code was closed is picked up', async () => {
      const t = await waitFor('the reply', async () =>
        (await stored()).threads.find((t: any) => t.notes[0].body === 'on a word' && t.notes.length === 2));
      assert.equal(t.selection.text, 'words', 'the selection is restored');
      assert.deepEqual(t.notes[1], { author: 'Agent', body: 'answered while closed', agent: true });
      await vscode.commands.executeCommand('agentReview.resolveThread', await vscode.commands.executeCommand('agentReview.nextReply'));
    }],
    ['the resolved thread is still stored', async () => {
      const s = await stored();
      assert.equal(s.threads.length, 4);
      const done = s.threads.find((t: any) => t.notes[0].body === 'resolved thread');
      assert.equal(done.resolved, true);
    }],
    ['restored threads can be used', async () => {
      await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment', after: 'resolve' });
      assert.ok((await stored()).threads.every((t: any) => t.resolved));
      assert.ok(root());
    }],
  ];
  await runCases('restore-2', cases);
}
