// A window with a single file and no folder: state lives in the extension's global storage.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { commentOn, preview, reset, runCases, waitFor } from './harness';

export async function run(): Promise<void> {
  await runCases('no-folder', [
    ['comments are sent and answered', async () => {
      assert.equal(vscode.workspace.workspaceFolders, undefined);
      await reset();
      const file = process.env.AGENT_REVIEW_FILE_UNDER_TEST!;
      const thread = await commentOn(file, 0, 0, 'alone');
      const out: string = await vscode.commands.executeCommand('agentReview.submit', { verdict: 'Comment' });
      const reply = /Reply file: `(.+)`/.exec(await fs.readFile(out, 'utf8'))![1];
      assert.ok(path.isAbsolute(reply), 'no workspace to be relative to');
      assert.equal(path.dirname(path.dirname(reply)), path.dirname(out));
      await fs.writeFile(reply, 'Done.');
      await waitFor('the reply', async () => thread.comments.length === 2);
      assert.equal(await preview(), undefined);
      await reset();
    }],
  ]);
}
