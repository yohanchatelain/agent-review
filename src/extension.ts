import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import {
  ReviewFile,
  RenderedThread,
  StoredThread,
  locate,
  renderReview,
  suggestionBody,
  suggestionDiff,
} from './render';

const run = promisify(execFile);
const CONTROLLER = 'agentReview';
const STATE_DIR = '.agent-review';

let nextNoteId = 1;

/** One comment in a thread. `raw` is the markdown the user typed. */
class Note implements vscode.Comment {
  readonly id = nextNoteId++;
  contextValue = 'note';
  body: string | vscode.MarkdownString;
  /** Created by "Suggest change" and never saved: Cancel drops it. */
  draft: boolean;
  constructor(
    public raw: string,
    public mode: vscode.CommentMode,
    public author: vscode.CommentAuthorInformation,
    public parent: vscode.CommentThread,
  ) {
    this.draft = mode === vscode.CommentMode.Editing;
    this.body = this.draft ? raw : display(raw, parent);
  }
  preview() {
    this.draft = false;
    this.mode = vscode.CommentMode.Preview;
    this.body = display(this.raw, this.parent);
  }
}

interface ThreadMeta {
  id: string;
  snippet: string[];
}

const threads = new Map<vscode.CommentThread, ThreadMeta>();
let controller: vscode.CommentController;
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;

// ---------- helpers ----------

function config() {
  return vscode.workspace.getConfiguration('agentReview');
}

function author(): vscode.CommentAuthorInformation {
  return { name: config().get<string>('reviewerName') || 'Reviewer' };
}

let fallbackRoot: string | undefined;

/** Workspace root, or the extension's global storage when no folder is open:
 * without a fallback, saving would silently do nothing in a single-file window. */
function root(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? fallbackRoot;
}

/**
 * How a file is recorded: relative to the first workspace folder, absolute otherwise.
 * (asRelativePath would make it relative to whichever folder holds it, and the
 * folder would be lost when the path is read back.)
 */
function storedPath(uri: vscode.Uri): string {
  const first = vscode.workspace.workspaceFolders?.[0];
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (first && folder && folder.uri.toString() === first.uri.toString()) {
    return path.relative(first.uri.fsPath, uri.fsPath).split(path.sep).join('/');
  }
  return uri.fsPath;
}

function uriOf(file: string): vscode.Uri {
  return vscode.Uri.file(path.isAbsolute(file) ? file : path.join(root() ?? '', file));
}

function rangeOf(thread: vscode.CommentThread): vscode.Range {
  const r: vscode.Range | undefined = thread.range;
  return r ?? new vscode.Range(0, 0, 0, 0);
}

function textOf(body: string | vscode.MarkdownString): string {
  return typeof body === 'string' ? body : body.value;
}

/** Show ```suggestion blocks as a GitHub-like diff against the commented lines. */
function display(raw: string, thread: vscode.CommentThread): vscode.MarkdownString {
  const md = new vscode.MarkdownString(suggestionDiff(raw, threads.get(thread)?.snippet ?? []));
  md.supportThemeIcons = false;
  return md;
}

async function linesOf(uri: vscode.Uri): Promise<{ lines: string[]; language: string }> {
  const doc = await vscode.workspace.openTextDocument(uri);
  // VS Code keeps a deleted file's text in memory: only trust it if the file is on
  // disk or has unsaved edits.
  if (uri.scheme === 'file' && !doc.isDirty) await vscode.workspace.fs.stat(uri);
  return { lines: doc.getText().split(/\r?\n/), language: doc.languageId };
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function ensureMeta(thread: vscode.CommentThread): Promise<ThreadMeta> {
  let meta = threads.get(thread);
  if (!meta) {
    const r = rangeOf(thread);
    const { lines } = await linesOf(thread.uri);
    meta = { id: newId(), snippet: lines.slice(r.start.line, r.end.line + 1) };
    threads.set(thread, meta);
  }
  return meta;
}

function setResolved(thread: vscode.CommentThread, resolved: boolean) {
  thread.contextValue = resolved ? 'resolved' : 'open';
  thread.state = resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
}

function newThread(uri: vscode.Uri, range: vscode.Range, expanded: boolean): vscode.CommentThread {
  const thread = controller.createCommentThread(uri, range, []);
  thread.canReply = true;
  thread.label = 'Agent Review';
  thread.collapsibleState = expanded
    ? vscode.CommentThreadCollapsibleState.Expanded
    : vscode.CommentThreadCollapsibleState.Collapsed;
  setResolved(thread, false);
  return thread;
}

function removeThread(thread: vscode.CommentThread) {
  threads.delete(thread);
  thread.dispose();
}

// ---------- persistence ----------

function stateDir(): string | undefined {
  const r = root();
  return r && path.join(r, STATE_DIR);
}

async function ensureStateDir(): Promise<string | undefined> {
  const dir = stateDir();
  if (!dir) return undefined;
  await fs.mkdir(dir, { recursive: true });
  // Keep review state out of git without touching the project's .gitignore.
  await fs.writeFile(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
  return dir;
}

function snapshot(): StoredThread[] {
  const out: StoredThread[] = [];
  for (const [thread, meta] of threads) {
    const notes = (thread.comments as Note[])
      .filter((c) => c.raw.trim() !== '')
      .map((c) => ({ author: c.author.name, body: c.raw }));
    if (notes.length === 0) continue;
    const r = rangeOf(thread);
    out.push({
      id: meta.id,
      file: storedPath(thread.uri),
      start: r.start.line,
      end: r.end.line,
      snippet: meta.snippet,
      resolved: thread.contextValue === 'resolved',
      notes,
    });
  }
  return out;
}

/** Settles once saved threads are restored. Saving or reading threads before that
 * would see only part of them, and a save would drop the rest from disk. */
let restored: Promise<void> = Promise.resolve();

let saveChain = Promise.resolve();
function save(): Promise<void> {
  refreshStatus();
  saveChain = saveChain
    .then(() => restored)
    .then(async () => {
      const dir = await ensureStateDir();
      if (!dir) return;
      const data: ReviewFile = { version: 1, threads: snapshot() };
      await fs.writeFile(path.join(dir, 'review.json'), JSON.stringify(data, null, 2));
    })
    .catch((e) => output.appendLine(`save failed: ${e}`));
  return saveChain;
}

async function restore() {
  const dir = stateDir();
  if (!dir) return;
  let data: ReviewFile;
  try {
    data = JSON.parse(await fs.readFile(path.join(dir, 'review.json'), 'utf8'));
  } catch {
    return;
  }
  for (const t of data.threads ?? []) {
    const uri = uriOf(t.file);
    let start = t.start;
    try {
      const { lines } = await linesOf(uri);
      const at = locate(lines, t.snippet, t.start);
      if (at >= 0) start = at;
    } catch {
      // File gone: keep the thread at its old position so the comment is not lost.
    }
    const end = start + (t.end - t.start);
    const thread = newThread(uri, new vscode.Range(start, 0, end, 0), false);
    threads.set(thread, { id: t.id, snippet: t.snippet });
    thread.comments = t.notes.map((n) => new Note(n.body, vscode.CommentMode.Preview, { name: n.author }, thread));
    setResolved(thread, t.resolved);
  }
  refreshStatus();
}

function refreshStatus() {
  const open = snapshot().filter((t) => !t.resolved).length;
  vscode.commands.executeCommand('setContext', 'agentReview.hasComments', open > 0);
  if (open === 0) {
    statusItem.hide();
    return;
  }
  statusItem.text = `$(comment-discussion) ${open}`;
  statusItem.tooltip = `Agent Review: ${open} open thread${open === 1 ? '' : 's'}. Click to submit.`;
  statusItem.show();
}

// ---------- review request ----------

async function collect(): Promise<RenderedThread[]> {
  await restored;
  const contextLines = Math.max(0, config().get<number>('contextLines') ?? 0);
  const items: RenderedThread[] = [];
  for (const t of snapshot().filter((t) => !t.resolved)) {
    const uri = uriOf(t.file);
    let lines: string[] = [];
    let language = '';
    try {
      ({ lines, language } = await linesOf(uri));
    } catch {
      // Deleted file: fall through with found = false.
    }
    const at = locate(lines, t.snippet, t.start);
    const found = at >= 0 && lines.length > 0;
    const start = found ? at : t.start;
    const end = start + (t.end - t.start);
    const quote = found
      ? {
          firstLine: Math.max(0, start - contextLines),
          lines: lines.slice(Math.max(0, start - contextLines), end + 1 + contextLines),
        }
      : { firstLine: t.start, lines: t.snippet };
    items.push({ thread: t, start, end, found, quote, language });
  }
  items.sort((a, b) => a.thread.file.localeCompare(b.thread.file) || a.start - b.start);
  return items;
}

async function gitInfo(cwd: string): Promise<string | undefined> {
  try {
    const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    const sha = (await run('git', ['rev-parse', '--short', 'HEAD'], { cwd })).stdout.trim();
    const dirty = (await run('git', ['status', '--porcelain'], { cwd })).stdout.trim() !== '';
    return `branch \`${branch}\` at \`${sha}\`${dirty ? ' with uncommitted changes' : ''}`;
  } catch {
    return undefined;
  }
}

async function build(verdict: string, summary: string): Promise<{ md: string; count: number } | undefined> {
  const items = await collect();
  if (items.length === 0) {
    vscode.window.showInformationMessage('Agent Review: no open comments. Hover a line number and click + to add one.');
    return undefined;
  }
  const r = root() ?? '';
  const md = renderReview(items, {
    preamble: config().get<string>('preamble') ?? '',
    verdict,
    summary,
    workspace: r,
    git: r ? await gitInfo(r) : undefined,
  });
  return { md, count: items.length };
}

async function preview() {
  const built = await build('Draft (not submitted)', '');
  if (!built) return undefined;
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: built.md });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  return built.md;
}

function sendTo(command: string, file: string, md: string): Promise<void> {
  return new Promise((resolve, reject) => {
    output.appendLine(`$ ${command}`);
    const child = spawn(command, {
      shell: true,
      cwd: root(),
      env: { ...process.env, AGENT_REVIEW_FILE: file },
    });
    child.stdout.on('data', (d) => output.append(String(d)));
    child.stderr.on('data', (d) => output.append(String(d)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit code ${code}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(md);
  });
}

type After = 'resolve' | 'delete';

interface SubmitArgs {
  verdict: string;
  summary?: string;
  after?: After;
}

/**
 * Submit the review. From the UI it asks for a verdict and a summary; called with
 * SubmitArgs (scripts, tests) it asks nothing and does not wait on the final notice.
 * Returns the path of the written request.
 */
async function submit(args?: unknown): Promise<string | undefined> {
  const given = isSubmitArgs(args) ? args : undefined;
  const asked = given ? undefined : await askVerdict();
  if (!given && !asked) return undefined;
  const { verdict, summary } = given
    ? { verdict: given.verdict, summary: given.summary ?? '' }
    : asked!;

  const built = await build(verdict, summary);
  if (!built) return undefined;
  const dir = await ensureStateDir();
  if (!dir) {
    vscode.window.showErrorMessage('Agent Review: open a folder first.');
    return undefined;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const file = path.join(dir, `review-${stamp}.md`);
  await fs.writeFile(file, built.md);
  await fs.writeFile(path.join(dir, 'latest.md'), built.md);
  await vscode.env.clipboard.writeText(built.md);

  const command = (config().get<string>('sendCommand') ?? '').trim();
  let sent = '';
  if (command) {
    try {
      await sendTo(command, file, built.md);
      sent = ' and sent';
    } catch (e) {
      output.show(true);
      vscode.window.showErrorMessage(`Agent Review: send command failed (${e}). The request is still saved and on the clipboard.`);
    }
  }

  if (given) {
    if (given.after) await afterSubmit(given.after);
    return file;
  }
  const choice = await vscode.window.showInformationMessage(
    `Review with ${built.count} comment${built.count === 1 ? '' : 's'} saved${sent} and copied to the clipboard.`,
    'Open',
    'Resolve submitted',
    'Delete submitted',
  );
  if (choice === 'Open') {
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  } else if (choice === 'Resolve submitted') {
    await afterSubmit('resolve');
  } else if (choice === 'Delete submitted') {
    await afterSubmit('delete');
  }
  return file;
}

function isSubmitArgs(a: unknown): a is SubmitArgs {
  // The Source Control title bar passes its own object: only take ours.
  return typeof a === 'object' && a !== null && typeof (a as SubmitArgs).verdict === 'string';
}

/** Resolve or delete every open thread (all of them were in the request). */
async function afterSubmit(after: After) {
  for (const thread of [...threads.keys()]) {
    if (thread.contextValue === 'resolved' || thread.comments.length === 0) continue;
    if (after === 'resolve') setResolved(thread, true);
    else removeThread(thread);
  }
  await save();
}

async function askVerdict(): Promise<{ verdict: string; summary: string } | undefined> {
  const verdict = await vscode.window.showQuickPick(
    [
      { label: 'Request changes', description: 'The agent should change the code' },
      { label: 'Comment', description: 'Questions or remarks; changes optional' },
      { label: 'Approve', description: 'Looks good; comments are minor' },
    ],
    { title: 'Submit review', placeHolder: 'Verdict' },
  );
  if (!verdict) return undefined;
  const summary = await vscode.window.showInputBox({
    title: 'Submit review',
    prompt: 'Overall instructions for the agent (optional)',
    ignoreFocusOut: true,
  });
  if (summary === undefined) return undefined;
  return { verdict: verdict.label, summary };
}

// ---------- comment actions ----------

async function addNote(reply: vscode.CommentReply, suggestion: boolean) {
  const thread = reply.thread;
  const meta = await ensureMeta(thread);
  if (thread.comments.length === 0) {
    // First comment: re-capture the lines, since the range may have been extended by dragging.
    const r = rangeOf(thread);
    meta.snippet = (await linesOf(thread.uri)).lines.slice(r.start.line, r.end.line + 1);
    setResolved(thread, false);
  }
  if (suggestion) {
    const raw = (reply.text.trim() ? reply.text.trim() + '\n\n' : '') + suggestionBody(meta.snippet);
    thread.comments = [...thread.comments, new Note(raw, vscode.CommentMode.Editing, author(), thread)];
  } else {
    if (!reply.text.trim()) return;
    thread.comments = [...thread.comments, new Note(reply.text, vscode.CommentMode.Preview, author(), thread)];
  }
  await save();
}

async function onSelection(suggestion: boolean) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const sel = editor.selection;
  let endLine = sel.end.line;
  if (sel.end.character === 0 && endLine > sel.start.line) endLine--;
  const range = new vscode.Range(sel.start.line, 0, endLine, 0);
  const thread = newThread(editor.document.uri, range, true);
  const snippet = editor.document.getText().split(/\r?\n/).slice(sel.start.line, endLine + 1);
  threads.set(thread, { id: newId(), snippet });
  if (suggestion) {
    thread.comments = [new Note(suggestionBody(snippet), vscode.CommentMode.Editing, author(), thread)];
  }
  return thread;
}

function updateNote(note: Note, fn: (n: Note) => void) {
  const thread = note.parent;
  thread.comments = thread.comments.map((c) => {
    if ((c as Note).id === note.id) fn(c as Note);
    return c;
  });
}

export function activate(context: vscode.ExtensionContext) {
  fallbackRoot = context.globalStorageUri.fsPath;
  output = vscode.window.createOutputChannel('Agent Review');
  controller = vscode.comments.createCommentController(CONTROLLER, 'Agent Review');
  controller.options = {
    prompt: 'Comment for the agent…',
    placeHolder: 'Markdown. Use "Suggest change" to propose a replacement.',
  };
  controller.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (doc.uri.scheme !== 'file') return [];
      return [new vscode.Range(0, 0, Math.max(doc.lineCount - 1, 0), 0)];
    },
  };

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'agentReview.submit';

  const cmd = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  cmd('agentReview.addComment', (reply: vscode.CommentReply) => addNote(reply, false));
  cmd('agentReview.addSuggestion', (reply: vscode.CommentReply) => addNote(reply, true));
  cmd('agentReview.commentSelection', () => onSelection(false));
  cmd('agentReview.suggestSelection', () => onSelection(true));

  cmd('agentReview.editComment', (note: Note) =>
    updateNote(note, (n) => {
      n.mode = vscode.CommentMode.Editing;
      n.body = n.raw;
    }),
  );
  cmd('agentReview.saveComment', (note: Note) => {
    updateNote(note, (n) => {
      n.raw = textOf(note.body);
      n.preview();
    });
    return save();
  });
  cmd('agentReview.cancelEdit', (note: Note) => {
    const thread = note.parent;
    if (note.draft) {
      // A suggestion draft that was never saved: drop it.
      thread.comments = thread.comments.filter((c) => (c as Note).id !== note.id);
      if (thread.comments.length === 0) removeThread(thread);
      return save();
    }
    updateNote(note, (n) => n.preview());
  });
  cmd('agentReview.deleteComment', (note: Note) => {
    const thread = note.parent;
    thread.comments = thread.comments.filter((c) => (c as Note).id !== note.id);
    if (thread.comments.length === 0) removeThread(thread);
    return save();
  });

  cmd('agentReview.resolveThread', (thread: vscode.CommentThread) => {
    setResolved(thread, true);
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    return save();
  });
  cmd('agentReview.unresolveThread', (thread: vscode.CommentThread) => {
    setResolved(thread, false);
    return save();
  });
  cmd('agentReview.deleteThread', (thread: vscode.CommentThread) => {
    removeThread(thread);
    return save();
  });

  cmd('agentReview.submit', submit);
  cmd('agentReview.preview', preview);
  cmd('agentReview.discardAll', async (force?: unknown) => {
    // `force === true` (scripts, tests) skips the confirmation.
    if (force !== true) {
      const ok = await vscode.window.showWarningMessage('Delete every Agent Review comment?', { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
    }
    for (const thread of [...threads.keys()]) removeThread(thread);
    return save();
  });

  context.subscriptions.push(controller, statusItem, output);
  restored = restore().catch((e) => output.appendLine(`restore failed: ${e}`));
}

export function deactivate() {}
