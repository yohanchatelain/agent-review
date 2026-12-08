// Small helpers shared by the integration suites (run inside VS Code).
import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';

export type Case = [name: string, fn: () => Promise<void>];

/** Run cases in order, report each one, and fail at the end if any failed. */
export async function runCases(suite: string, cases: Case[]): Promise<void> {
  const failed: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`  ok    ${suite} › ${name}`);
    } catch (e) {
      failed.push(name);
      console.log(`  FAIL  ${suite} › ${name}\n${indent(String((e as Error)?.stack ?? e))}`);
    }
  }
  console.log(`${suite}: ${cases.length - failed.length}/${cases.length} passed`);
  if (failed.length) throw new Error(`${suite}: ${failed.length} failed: ${failed.join(', ')}`);
}

function indent(s: string) {
  return s.split('\n').map((l) => '        ' + l).join('\n');
}

export function root(): string {
  return vscode.workspace.workspaceFolders![0].uri.fsPath;
}

export async function writeFile(rel: string, text: string, base = root()): Promise<string> {
  const p = path.join(base, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
  return p;
}

/** Open `file` and select lines [from, to] (0-based, inclusive). */
export async function select(file: string, from: number, to: number): Promise<vscode.TextEditor> {
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(from, 0, to, doc.lineAt(to).text.length);
  return editor;
}

export async function commentOn(file: string, from: number, to: number, text: string): Promise<vscode.CommentThread> {
  await select(file, from, to);
  const thread: vscode.CommentThread = await vscode.commands.executeCommand('agentReview.commentSelection');
  await vscode.commands.executeCommand('agentReview.addComment', { thread, text });
  return thread;
}

export async function stored(base = root()): Promise<any> {
  return JSON.parse(await fs.readFile(path.join(base, '.agent-review', 'review.json'), 'utf8'));
}

export async function preview(): Promise<string | undefined> {
  const md = await vscode.commands.executeCommand<string | undefined>('agentReview.preview');
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  return md;
}

export async function reset(): Promise<void> {
  await vscode.commands.executeCommand('agentReview.discardAll', true);
}

export function bodyOf(c: vscode.Comment): string {
  return typeof c.body === 'string' ? c.body : c.body.value;
}

export async function setConfig(key: string, value: unknown): Promise<void> {
  await vscode.workspace.getConfiguration('agentReview').update(key, value, vscode.ConfigurationTarget.Workspace);
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
