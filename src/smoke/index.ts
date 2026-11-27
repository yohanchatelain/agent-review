// Integration test, run inside VS Code by runSmoke.ts (or by hand:
// code --extensionDevelopmentPath=. --extensionTestsPath=out/smoke <folder containing a.ts>).
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';

export async function run(): Promise<void> {
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const doc = await vscode.workspace.openTextDocument(path.join(root, 'a.ts'));
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(1, 0, 2, 5);

  const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
  assert.ok(thread, 'commentSelection returns the new thread');
  await vscode.commands.executeCommand('agentReview.addComment', { thread, text: 'Rename `y` to `total`.' });
  await vscode.commands.executeCommand('agentReview.addSuggestion', { thread, text: '' });
  const draft: any = thread.comments[1];
  assert.equal(draft.mode, vscode.CommentMode.Editing, 'suggestion opens in edit mode');
  assert.equal(draft.body, '```suggestion\n  const y = x + 1;\n  return y;\n```', 'suggestion is prefilled with the code');
  draft.body = '```suggestion\nconst total = x + 1;\nreturn total;\n```';
  await vscode.commands.executeCommand('agentReview.saveComment', draft);

  const shown = (thread.comments[1].body as vscode.MarkdownString).value;
  assert.match(shown, /```diff\n-   const y = x \+ 1;\n-   return y;\n\+ const total = x \+ 1;\n\+ return total;\n```/);

  // Move the code down two lines: the request must follow it.
  await editor.edit((e) => e.insert(new vscode.Position(0, 0), '// header\n// header\n'));

  await new Promise((r) => setTimeout(r, 300));
  const saved = JSON.parse(await fs.readFile(path.join(root, '.agent-review', 'review.json'), 'utf8'));
  assert.equal(saved.threads.length, 1);
  assert.equal(saved.threads[0].notes.length, 2);
  assert.equal(await fs.readFile(path.join(root, '.agent-review', '.gitignore'), 'utf8'), '*\n');

  const md: string = await vscode.commands.executeCommand('agentReview.preview');
  assert.match(md, /## 1\. `a\.ts:4-5`/);
  assert.match(md, /4 \|   const y = x \+ 1;\n5 \|   return y;/);
  assert.match(md, /Rename `y` to `total`\./);

  await vscode.commands.executeCommand('agentReview.resolveThread', thread);
  const after = JSON.parse(await fs.readFile(path.join(root, '.agent-review', 'review.json'), 'utf8'));
  assert.equal(after.threads[0].resolved, true);
}
