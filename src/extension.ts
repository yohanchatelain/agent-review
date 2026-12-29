import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { Anchor, Selection, capture, findSelection, relocate, select, shift, shiftSelection } from './anchor';
import {
  ReviewFile,
  RenderedThread,
  RenderOptions,
  StoredThread,
  isStoredThread,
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
  /** The lines as they were when the thread was created. */
  snippet: string[];
  /** Where the lines are now. */
  anchor: Anchor;
  /** The lines could not be found after the last change; `anchor` is where they were. */
  lost?: boolean;
  /** For a comment on part of the lines: the text when the thread was created... */
  selected?: string;
  /** ...and where it is now, or where it was if `selectionLost`. */
  selection?: Selection;
  selectionLost?: boolean;
}

const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

const threads = new Map<vscode.CommentThread, ThreadMeta>();
let controller: vscode.CommentController;
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
let highlight: vscode.TextEditorDecorationType;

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
  if (uri.scheme === 'untitled') return uri.path;
  const first = vscode.workspace.workspaceFolders?.[0];
  // A git version is named after its file.
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(uri.fsPath));
  if (first && folder && folder.uri.toString() === first.uri.toString()) {
    return path.relative(first.uri.fsPath, uri.fsPath).split(path.sep).join('/');
  }
  return uri.fsPath;
}

function uriOf({ file, uri }: StoredThread): vscode.Uri {
  if (uri) return vscode.Uri.parse(uri);
  return vscode.Uri.file(path.isAbsolute(file) ? file : path.join(root() ?? '', file));
}

/** Files, untitled editors, and the versions the Git extension shows in diffs.
 * Keep in step with the `when` clauses in package.json. */
function canComment(uri: vscode.Uri): boolean {
  return ['file', 'untitled', 'git'].includes(uri.scheme);
}

/** The version a `git:` document shows; see toGitUri in VS Code's Git extension. */
function gitRef(uri: vscode.Uri): string | undefined {
  if (uri.scheme !== 'git') return undefined;
  try {
    const { ref } = JSON.parse(uri.query);
    return typeof ref === 'string' ? ref : '';
  } catch {
    return '';
  }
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

function docLines(doc: vscode.TextDocument): string[] {
  return doc.getText().split(/\r?\n/);
}

async function linesOf(uri: vscode.Uri): Promise<{ lines: string[]; language: string; unsaved: boolean }> {
  // Opening an untitled document that is gone would create an empty one.
  const doc =
    uri.scheme === 'untitled'
      ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
      : await vscode.workspace.openTextDocument(uri);
  if (!doc) throw new Error(`${uri} is closed`);
  // VS Code keeps a deleted file's text in memory: only trust it if the file is on
  // disk or has unsaved edits.
  if (uri.scheme === 'file' && !doc.isDirty) await vscode.workspace.fs.stat(uri);
  return { lines: docLines(doc), language: doc.languageId, unsaved: doc.isDirty && !doc.isUntitled };
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function ensureMeta(thread: vscode.CommentThread): Promise<ThreadMeta> {
  let meta = threads.get(thread);
  if (!meta) {
    const r = rangeOf(thread);
    const { lines } = await linesOf(thread.uri);
    const anchor = capture(lines, r.start.line, r.end.line);
    meta = { id: newId(), snippet: anchor.lines, anchor };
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

/** Say which part of the lines the thread is about. */
function labelThread(thread: vscode.CommentThread, meta: ThreadMeta) {
  if (meta.selected === undefined) return;
  const text = meta.selected.replace(/\s+/g, ' ').trim();
  thread.label = `Agent Review: “${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`;
}

function removeThread(thread: vscode.CommentThread) {
  threads.delete(thread);
  thread.dispose();
  refreshHighlights();
}

// ---------- following the code ----------

function threadsIn(doc: vscode.TextDocument): [vscode.CommentThread, ThreadMeta][] {
  const uri = doc.uri.toString();
  return [...threads].filter(([thread]) => thread.uri.toString() === uri);
}

function moveTo(
  thread: vscode.CommentThread, meta: ThreadMeta, lines: string[], start: number, end: number, changes?: Parameters<typeof shift>[1],
) {
  const from = meta.anchor.start;
  meta.anchor = capture(lines, start, end);
  meta.lost = false;
  if (meta.selection) {
    const now = meta.anchor.lines;
    const followed = changes && !meta.selectionLost ? shiftSelection(meta.selection, changes, from, start, now) : undefined;
    const found = followed ?? findSelection(now, meta.selection);
    // If it is gone, keep where it was: an undo may bring it back.
    meta.selectionLost = !found;
    if (found) meta.selection = found;
  }
  const r = rangeOf(thread);
  if (r.start.line !== start || r.end.line !== end) thread.range = new vscode.Range(start, 0, end, 0);
}

/** Search for the code again. If it is gone or ambiguous, the old anchor is kept, so
 * that an undo brings it back and the request can say so. */
function findAgain(thread: vscode.CommentThread, meta: ThreadMeta, lines: string[]) {
  const place = relocate(lines, meta.anchor);
  if (place && !place.uncertain) moveTo(thread, meta, lines, place.start, place.end);
  else meta.lost = true;
}

function onEdit(e: vscode.TextDocumentChangeEvent) {
  if (e.contentChanges.length === 0) return;
  const affected = threadsIn(e.document);
  if (affected.length === 0) return;
  const lines = docLines(e.document);
  const changes = e.contentChanges.map((c) => ({
    startLine: c.range.start.line,
    startChar: c.range.start.character,
    endLine: c.range.end.line,
    endChar: c.range.end.character,
    text: c.text,
  }));
  for (const [thread, meta] of affected) {
    const to = meta.lost ? undefined : shift(meta.anchor, changes);
    if (to) moveTo(thread, meta, lines, to.start, to.end, changes);
    else findAgain(thread, meta, lines);
  }
  refreshHighlights();
}

/** The file may have changed on disk while it was closed. */
function onOpen(doc: vscode.TextDocument) {
  const lines = docLines(doc);
  for (const [thread, meta] of threadsIn(doc)) findAgain(thread, meta, lines);
  refreshHighlights();
}

/** Mark the exact text of comments on part of a line: VS Code only marks whole lines. */
function refreshHighlights() {
  for (const editor of vscode.window.visibleTextEditors) {
    const ranges = threadsIn(editor.document)
      .filter(([thread, m]) => !m.lost && !m.selectionLost && thread.comments.length > 0 && thread.contextValue !== 'resolved')
      .flatMap(([, { anchor, selection: s }]) =>
        s ? [new vscode.Range(anchor.start + s.startLine, s.startChar, anchor.start + s.endLine, s.endChar)] : [],
      );
    editor.setDecorations(highlight, ranges);
  }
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

/** Threads with their saved comments. Suggestions still being written are left out:
 * VS Code does not tell us what was typed until they are saved. */
function snapshot(): StoredThread[] {
  const out: StoredThread[] = [];
  for (const [thread, meta] of threads) {
    const notes = (thread.comments as Note[])
      .filter((c) => !c.draft && c.raw.trim() !== '')
      .map((c) => ({ author: c.author.name, body: c.raw }));
    if (notes.length === 0) continue;
    const { start, end, lines, context } = meta.anchor;
    out.push({
      id: meta.id,
      file: storedPath(thread.uri),
      uri: thread.uri.scheme === 'file' ? undefined : thread.uri.toString(),
      start,
      end,
      snippet: meta.snippet,
      anchor: { lines, context },
      selected: meta.selected,
      selection: meta.selection,
      resolved: thread.contextValue === 'resolved',
      notes,
    });
  }
  return out;
}

/** Settles once saved threads are restored. Saving or reading threads before that
 * would see only part of them, and a save would drop the rest from disk. */
let restored: Promise<void> = Promise.resolve();

/** Set when a damaged state file could not be copied: saving would destroy it. */
let saveBlocked = false;

let saveChain = Promise.resolve();
function save(): Promise<void> {
  refreshStatus();
  refreshHighlights();
  saveChain = saveChain
    .then(() => restored)
    .then(async () => {
      if (saveBlocked) return;
      const dir = await ensureStateDir();
      if (!dir) return;
      const data: ReviewFile = { version: 1, threads: snapshot() };
      // Write aside, then rename: a crash midway cannot leave a truncated state file.
      const file = path.join(dir, 'review.json');
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, JSON.stringify(data, null, 2));
      await fs.rename(temp, file);
    })
    .catch((e) => output.appendLine(`save failed: ${e}`));
  return saveChain;
}

/** Copy a state file we cannot fully read, before the next save replaces it. */
async function keepDamaged(file: string, reason: string) {
  const copy = path.join(path.dirname(file), `review-damaged-${Date.now()}.json`);
  output.appendLine(`${file}: ${reason}`);
  try {
    await fs.copyFile(file, copy);
    vscode.window.showWarningMessage(`Agent Review: some saved comments could not be read. The original file was kept as ${copy}.`);
  } catch (e) {
    saveBlocked = true;
    output.appendLine(`could not copy it: ${e}`);
    vscode.window.showErrorMessage(`Agent Review: saved comments in ${file} could not be read or copied. New comments will not be saved until you move that file and reload the window.`);
  }
}

async function readState(file: string): Promise<StoredThread[]> {
  try {
    const all: unknown = JSON.parse(await fs.readFile(file, 'utf8'))?.threads;
    if (!Array.isArray(all)) throw new Error('no list of threads');
    const good = all.filter(isStoredThread);
    if (good.length < all.length) await keepDamaged(file, `${all.length - good.length} unreadable thread(s)`);
    return good;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') await keepDamaged(file, String(e));
    return [];
  }
}

async function restore() {
  const dir = stateDir();
  if (!dir) return;
  for (const t of await readState(path.join(dir, 'review.json'))) {
    const uri = uriOf(t);
    const anchor: Anchor = { start: t.start, end: t.end, lines: t.anchor?.lines ?? t.snippet, context: t.anchor?.context };
    let lines: string[] | undefined;
    try {
      ({ lines } = await linesOf(uri));
    } catch {
      // File gone: keep the thread at its old position so the comment is not lost.
    }
    const thread = newThread(uri, new vscode.Range(t.start, 0, t.end, 0), false);
    const meta: ThreadMeta = { id: t.id, snippet: t.snippet, anchor, lost: true, selected: t.selected, selection: t.selection };
    labelThread(thread, meta);
    threads.set(thread, meta);
    if (lines) findAgain(thread, meta, lines);
    thread.comments = t.notes.map((n) => new Note(n.body, vscode.CommentMode.Preview, { name: n.author }, thread));
    setResolved(thread, t.resolved);
  }
  refreshStatus();
  refreshHighlights();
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

type FullText = NonNullable<RenderOptions['texts']>[number];

async function collect(): Promise<{ items: RenderedThread[]; texts: FullText[] }> {
  await restored;
  const contextLines = Math.max(0, config().get<number>('contextLines') ?? 0);
  const items: RenderedThread[] = [];
  const texts = new Map<string, FullText>();
  for (const t of snapshot().filter((t) => !t.resolved)) {
    const uri = uriOf(t);
    let lines: string[] = [];
    let language = '';
    let unsaved = false;
    try {
      ({ lines, language, unsaved } = await linesOf(uri));
    } catch {
      // Deleted file: nothing will be found.
    }
    const ref = gitRef(uri);
    if (uri.scheme === 'untitled' && lines.length > 0) texts.set(t.file, { name: t.file, language, text: lines.join('\n') });
    const place = relocate(lines, { start: t.start, end: t.end, lines: t.anchor?.lines ?? t.snippet, context: t.anchor?.context });
    if (!place) {
      items.push({ thread: t, start: t.start, end: t.end, found: false, quote: { firstLine: t.start, lines: t.snippet }, language, unsaved, gitRef: ref });
      continue;
    }
    const { start, end, uncertain } = place;
    const first = Math.max(0, start - contextLines);
    items.push({
      thread: t,
      start,
      end,
      found: true,
      quote: { firstLine: first, lines: lines.slice(first, end + 1 + contextLines) },
      language,
      changed: !sameLines(lines.slice(start, end + 1), t.snippet),
      uncertain,
      unsaved,
      gitRef: ref,
      selection: t.selection && findSelection(lines.slice(start, end + 1), t.selection),
    });
  }
  items.sort((a, b) => a.thread.file.localeCompare(b.thread.file) || a.start - b.start);
  return { items, texts: [...texts.values()] };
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

async function build(verdict: string, summary: string): Promise<{ md: string; sent: StoredThread[] } | undefined> {
  const { items, texts } = await collect();
  if (items.length === 0) {
    noComments();
    return undefined;
  }
  const r = root() ?? '';
  const md = renderReview(items, {
    preamble: config().get<string>('preamble') ?? '',
    verdict,
    summary,
    workspace: r,
    git: r ? await gitInfo(r) : undefined,
    texts,
  });
  return { md, sent: items.map((i) => i.thread) };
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
  if (!given && !(await readyToSubmit())) return undefined;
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
    if (given.after) await afterSubmit(given.after, built.sent);
    return file;
  }
  const choice = await vscode.window.showInformationMessage(
    `Review with ${built.sent.length} comment${built.sent.length === 1 ? '' : 's'} saved${sent} and copied to the clipboard.`,
    'Open',
    'Resolve submitted',
    'Delete submitted',
  );
  if (choice === 'Open') {
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  } else if (choice === 'Resolve submitted') {
    await afterSubmit('resolve', built.sent);
  } else if (choice === 'Delete submitted') {
    await afterSubmit('delete', built.sent);
  }
  return file;
}

function isSubmitArgs(a: unknown): a is SubmitArgs {
  // The Source Control title bar passes its own object: only take ours.
  return typeof a === 'object' && a !== null && typeof (a as SubmitArgs).verdict === 'string';
}

/**
 * Resolve or delete the threads that were in the request. The user may have kept
 * working since: a thread added, replied to or edited after that stays open.
 */
async function afterSubmit(after: After, sent: StoredThread[]) {
  const sentNotes = new Map(sent.map((t) => [t.id, JSON.stringify(t.notes)]));
  const now = new Map(snapshot().map((t) => [t.id, JSON.stringify(t.notes)]));
  for (const [thread, { id }] of [...threads]) {
    if (!sentNotes.has(id) || sentNotes.get(id) !== now.get(id) || isEditing(thread)) continue;
    if (after === 'resolve') setResolved(thread, true);
    else removeThread(thread);
  }
  await save();
}

function isEditing(thread: vscode.CommentThread): boolean {
  return thread.comments.some((c) => c.mode === vscode.CommentMode.Editing);
}

/** Before asking for a verdict: is there something to send, and is it all saved? */
async function readyToSubmit(): Promise<boolean> {
  await restored;
  const editing = [...threads.keys()].filter((t) => t.contextValue !== 'resolved' && isEditing(t)).length;
  if (editing > 0) {
    const ok = await vscode.window.showWarningMessage(
      `${editing} thread${editing === 1 ? ' has' : 's have'} a comment you are still editing.`,
      { modal: true, detail: 'What you typed there is not in the review until you click Save in the comment.' },
      'Submit without it',
    );
    if (!ok) return false;
  }
  const open = snapshot().filter((t) => !t.resolved);
  if (open.length === 0) {
    noComments();
    return false;
  }
  // Untitled editors need no saving: their whole text goes in the request.
  const files = new Set(open.map((t) => uriOf(t).toString()));
  const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && !d.isUntitled && files.has(d.uri.toString()));
  if (dirty.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${dirty.length} commented file${dirty.length === 1 ? ' has' : 's have'} unsaved changes.`,
      { modal: true, detail: 'The agent reads files from disk, so it would not see them.' },
      'Save and submit',
      'Submit anyway',
    );
    if (!choice) return false;
    if (choice === 'Save and submit') {
      for (const d of dirty) {
        if (await d.save()) continue;
        vscode.window.showErrorMessage(`Agent Review: could not save ${d.fileName}. The review was not submitted.`);
        return false;
      }
    }
  }
  return true;
}

function noComments() {
  vscode.window.showInformationMessage('Agent Review: no open comments. Hover a line number and click + to add one.');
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
  // The code may have been edited between opening the box and writing the first comment.
  if (thread.comments.length === 0) {
    meta.snippet = meta.anchor.lines;
    if (!meta.selectionLost) meta.selected = meta.selection?.text;
  }
  if (suggestion) {
    const raw = (reply.text.trim() ? reply.text.trim() + '\n\n' : '') + suggestionBody(meta.snippet);
    thread.comments = [...thread.comments, new Note(raw, vscode.CommentMode.Editing, author(), thread)];
  } else {
    if (!reply.text.trim()) return;
    // Resolved threads are not sent: a reply means there is something left to say.
    setResolved(thread, false);
    thread.comments = [...thread.comments, new Note(reply.text, vscode.CommentMode.Preview, author(), thread)];
  }
  await save();
}

async function onSelection(suggestion: boolean) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  if (!canComment(editor.document.uri)) {
    vscode.window.showInformationMessage('Agent Review: comments work in files, untitled editors and Git diffs, not here.');
    return;
  }
  const sel = editor.selection;
  let endLine = sel.end.line;
  let endChar = sel.end.character;
  if (endChar === 0 && endLine > sel.start.line) {
    endLine--;
    endChar = editor.document.lineAt(endLine).text.length;
  }
  const range = new vscode.Range(sel.start.line, 0, endLine, 0);
  const anchor = capture(docLines(editor.document), sel.start.line, endLine);
  const snippet = anchor.lines;
  const selection = select(snippet, sel.start.character, endChar);

  // The same text again, and nothing written there yet: go back to that box.
  const waiting = threadsIn(editor.document).find(
    ([t, m]) => t.comments.length === 0 && m.anchor.start === anchor.start && m.anchor.end === anchor.end &&
      m.selection?.startChar === selection?.startChar && m.selection?.text === selection?.text,
  );
  const thread = waiting?.[0] ?? newThread(editor.document.uri, range, true);
  if (waiting) {
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  } else {
    const meta: ThreadMeta = { id: newId(), snippet, anchor, selected: selection?.text, selection };
    threads.set(thread, meta);
    labelThread(thread, meta);
  }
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
      if (!canComment(doc.uri)) return [];
      return [new vscode.Range(0, 0, Math.max(doc.lineCount - 1, 0), 0)];
    },
  };

  highlight = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.wordHighlightStrongBackground'),
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });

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
      // A saved suggestion is a comment like any other: see addNote.
      if (n.draft) setResolved(n.parent, false);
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

  context.subscriptions.push(
    controller,
    statusItem,
    output,
    highlight,
    vscode.window.onDidChangeVisibleTextEditors(refreshHighlights),
    vscode.workspace.onDidChangeTextDocument(onEdit),
    vscode.workspace.onDidOpenTextDocument(onOpen),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      // Record where the comments are now, together with the file they refer to.
      if (threadsIn(doc).length > 0) return save();
    }),
  );
  restored = restore().catch((e) => output.appendLine(`restore failed: ${e}`));
}

export function deactivate() {}
