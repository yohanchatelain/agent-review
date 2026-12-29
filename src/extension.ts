import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { constants, mkdirSync, watch } from 'fs';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { Agent, agentIn, parsePs, promptFor } from './agents';
import { Anchor, Selection, capture, findSelection, relocate, select, shift, shiftSelection } from './anchor';
import {
  ReviewFile,
  RenderedThread,
  RenderOptions,
  StoredThread,
  isAnswered,
  isStoredThread,
  renderReview,
  suggestionBody,
  suggestionDiff,
} from './render';

const run = promisify(execFile);
const CONTROLLER = 'agentReview';
const STATE_DIR = '.agent-review';
/** Inside STATE_DIR: the agent answers thread `<id>` by writing `<id>.md` here. */
const REPLIES_DIR = 'replies';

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
    /** Written by the agent: can be deleted but not edited. */
    readonly agent = false,
  ) {
    if (agent) this.contextValue = 'agentNote';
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

/** Where a thread stands. Colours are contributed in package.json as `agentReview.<state>`. */
type State = 'open' | 'answered' | 'resolved';
const STATE_LABEL: Record<State, string> = { open: '🟡 Open', answered: '🔵 Answered', resolved: '🟢 Resolved' };
let stateBars: Record<State, vscode.TextEditorDecorationType>;

// ---------- helpers ----------

function config() {
  return vscode.workspace.getConfiguration('agentReview');
}

function author(): vscode.CommentAuthorInformation {
  return { name: config().get<string>('reviewerName') || 'Reviewer' };
}

let fallbackRoot: string | undefined;
let memory: vscode.Memento;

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

/** Say where the thread stands, and which part of the lines it is about. */
function labelThread(thread: vscode.CommentThread, meta: ThreadMeta) {
  let label = thread.comments.length > 0 ? STATE_LABEL[stateOf(thread)] : 'Agent Review';
  // VS Code leaves the thread wherever the edit put it, which can be next to unrelated code.
  if (meta.lost) label += ' (outdated: this text was removed or rewritten)';
  if (meta.selected !== undefined) {
    const text = meta.selected.replace(/\s+/g, ' ').trim();
    label += `: “${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`;
  }
  if (thread.label !== label) thread.label = label;
}

function removeThread(thread: vscode.CommentThread) {
  threads.delete(thread);
  thread.dispose();
  refreshMarks();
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
  refreshMarks();
}

/** The file may have changed on disk while it was closed. */
function onOpen(doc: vscode.TextDocument) {
  const lines = docLines(doc);
  for (const [thread, meta] of threadsIn(doc)) findAgain(thread, meta, lines);
  refreshMarks();
}

function stateOf(thread: vscode.CommentThread): State {
  if (thread.contextValue === 'resolved') return 'resolved';
  return (thread.comments[thread.comments.length - 1] as Note | undefined)?.agent ? 'answered' : 'open';
}

/** Show where each thread stands, in its title and beside its lines, and mark the exact
 * text of comments on part of a line: VS Code only marks whole lines. */
function refreshMarks() {
  for (const [thread, meta] of threads) labelThread(thread, meta);
  for (const editor of vscode.window.visibleTextEditors) {
    const placed = threadsIn(editor.document).filter(([thread, m]) => !m.lost && thread.comments.length > 0);
    for (const state of Object.keys(stateBars) as State[]) {
      editor.setDecorations(
        stateBars[state],
        placed.filter(([thread]) => stateOf(thread) === state).map(([, m]) => new vscode.Range(m.anchor.start, 0, m.anchor.end, 0)),
      );
    }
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
      .map((c) => ({ author: c.author.name, body: c.raw, ...(c.agent && { agent: true }) }));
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

let saveChain: Promise<unknown> = Promise.resolve();
/** Resolves to whether the state was written. */
function save(): Promise<boolean> {
  refreshStatus();
  refreshMarks();
  const done = saveChain
    .then(() => restored)
    .then(async () => {
      if (saveBlocked) return false;
      const dir = await ensureStateDir();
      if (!dir) return false;
      const data: ReviewFile = { version: 1, threads: snapshot() };
      // Write aside, then rename: a crash midway cannot leave a truncated state file.
      const file = path.join(dir, 'review.json');
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, JSON.stringify(data, null, 2));
      await fs.rename(temp, file);
      return true;
    })
    .catch((e) => {
      output.appendLine(`save failed: ${e}`);
      return false;
    });
  saveChain = done;
  return done;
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
    thread.comments = t.notes.map((n) => new Note(n.body, vscode.CommentMode.Preview, { name: n.author }, thread, n.agent === true));
    setResolved(thread, t.resolved);
  }
  refreshStatus();
  refreshMarks();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Goes in the next request: not resolved, and not waiting for the reviewer. */
function isPending(t: StoredThread): boolean {
  return !t.resolved && !isAnswered(t);
}

function refreshStatus() {
  const all = snapshot();
  const open = all.filter(isPending).length;
  const answered = all.filter((t) => !t.resolved && isAnswered(t)).length;
  vscode.commands.executeCommand('setContext', 'agentReview.hasComments', open > 0);
  if (open + answered === 0) {
    statusItem.hide();
    return;
  }
  statusItem.text = `$(comment-discussion) ${open}${answered ? ` $(reply) ${answered}` : ''}`;
  statusItem.tooltip =
    `Agent Review: ${plural(open, 'thread')} to submit` +
    (answered ? `, ${answered} answered by the agent` : '') +
    `. Click to ${open ? 'submit' : 'see the answers'}.`;
  statusItem.command = open ? 'agentReview.submit' : 'agentReview.nextReply';
  statusItem.show();
}

// ---------- agent replies ----------

/** A reply still being written keeps changing: read it once it has been still this long. */
const REPLY_SETTLED_MS = 300;

let replyTimer: NodeJS.Timeout | undefined;
let replyChain: Promise<unknown> = Promise.resolve();

function checkReplies() {
  clearTimeout(replyTimer);
  replyTimer = setTimeout(() => {
    replyChain = replyChain.then(readReplies).catch((e) => output.appendLine(`reading replies failed: ${e}`));
  }, REPLY_SETTLED_MS);
}

/** Move the agent's reply files into their threads. */
async function readReplies() {
  await restored;
  const state = stateDir();
  if (!state) return;
  const dir = path.join(state, REPLIES_DIR);
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.md')).sort();
  const answered: vscode.CommentThread[] = [];
  const read: { file: string; mtimeMs: number }[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const thread = [...threads].find(([, m]) => `${m.id}.md` === name)?.[0];
    if (!thread) {
      output.appendLine(`${file}: no such thread, left in place`);
      continue;
    }
    try {
      // lstat: a link could point at any file on the machine.
      const { mtimeMs, ...stat } = await fs.lstat(file).then((s) => ({ mtimeMs: s.mtimeMs, isFile: s.isFile() }));
      if (!stat.isFile) continue;
      const age = Date.now() - mtimeMs;
      if (age >= 0 && age < REPLY_SETTLED_MS) {
        checkReplies();
        continue;
      }
      const body = (await fs.readFile(file, 'utf8')).trim();
      if (body === '' || !threads.has(thread)) continue;
      read.push({ file, mtimeMs });
      // Already there if a previous run stopped between saving and deleting the file.
      const last = thread.comments[thread.comments.length - 1] as Note | undefined;
      if (last?.agent && last.raw === body) continue;
      const name = config().get<string>('agentName') || 'Agent';
      thread.comments = [...thread.comments, new Note(body, vscode.CommentMode.Preview, { name }, thread, true)];
      setResolved(thread, false);
      answered.push(thread);
    } catch (e) {
      output.appendLine(`${file}: ${e}`);
    }
  }
  if (read.length === 0) return;
  // Delete the files only once their text is safe in review.json.
  if (!(await save())) return;
  for (const { file, mtimeMs } of read) {
    try {
      if ((await fs.lstat(file)).mtimeMs === mtimeMs) await fs.unlink(file);
      else checkReplies(); // Written again since: that is another reply.
    } catch (e) {
      output.appendLine(`${file}: ${e}`);
    }
  }
  if (answered.length > 0) announce(answered);
}

function announce(answered: vscode.CommentThread[]) {
  vscode.window
    .showInformationMessage(`The agent answered ${plural(answered.length, 'comment')}.`, 'Show')
    .then((choice) => choice && nextReply());
}

let shown: vscode.CommentThread | undefined;

/** Go to the next thread the agent answered, in file order, and open it. */
async function nextReply(): Promise<vscode.CommentThread | undefined> {
  await restored;
  const open = new Set(snapshot().filter((t) => !t.resolved && isAnswered(t)).map((t) => t.id));
  const list = [...threads]
    .filter(([, m]) => open.has(m.id))
    .sort(([a, m], [b, n]) => a.uri.toString().localeCompare(b.uri.toString()) || m.anchor.start - n.anchor.start)
    .map(([t]) => t);
  if (list.length === 0) {
    vscode.window.showInformationMessage('Agent Review: no answers waiting for you.');
    return undefined;
  }
  shown = list[(shown ? list.indexOf(shown) + 1 : 0) % list.length];
  shown.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  try {
    const at = rangeOf(shown).start;
    await vscode.window.showTextDocument(shown.uri, { selection: new vscode.Range(at, at) });
  } catch {
    // Deleted file or closed untitled editor: the Comments panel still lists the thread.
    await vscode.commands.executeCommand('workbench.action.focusCommentsPanel');
  }
  return shown;
}

/** Path of a thread's reply file as written in the request. */
function replyFile(id: string): string {
  const name = `${STATE_DIR}/${REPLIES_DIR}/${id}.md`;
  return vscode.workspace.workspaceFolders ? name : path.join(root() ?? '', name);
}

function watchInWorkspace(dir: string): vscode.Disposable[] {
  const pattern = new vscode.RelativePattern(vscode.Uri.file(dir), '*.md');
  const watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
  return [watcher, watcher.onDidCreate(checkReplies), watcher.onDidChange(checkReplies)];
}

/** VS Code's watcher misses a folder outside the workspace that does not exist yet.
 * This one is in the extension's own storage, so create it and watch it directly. */
function watchInStorage(dir: string): vscode.Disposable[] {
  try {
    mkdirSync(dir, { recursive: true });
    const watcher = watch(dir, checkReplies);
    watcher.on('error', (e) => output.appendLine(`watching ${dir} failed: ${e}`));
    return [{ dispose: () => watcher.close() }];
  } catch (e) {
    output.appendLine(`watching ${dir} failed: ${e}`);
    return [];
  }
}

function watchReplies(): vscode.Disposable[] {
  const dir = stateDir();
  if (!dir) return [];
  return [
    ...(vscode.workspace.workspaceFolders ? watchInWorkspace(path.join(dir, REPLIES_DIR)) : watchInStorage(path.join(dir, REPLIES_DIR))),
    // In case the watcher missed something (network drives, folder created late).
    vscode.window.onDidChangeWindowState((s) => s.focused && checkReplies()),
    { dispose: () => clearTimeout(replyTimer) },
  ];
}

// ---------- review request ----------

type FullText = NonNullable<RenderOptions['texts']>[number];

async function collect(): Promise<{ items: RenderedThread[]; texts: FullText[] }> {
  await restored;
  const contextLines = Math.max(0, config().get<number>('contextLines') ?? 0);
  const items: RenderedThread[] = [];
  const texts = new Map<string, FullText>();
  for (const t of snapshot().filter(isPending)) {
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
      items.push({ thread: t, start: t.start, end: t.end, found: false, quote: { firstLine: t.start, lines: t.snippet }, language, unsaved, gitRef: ref, replyFile: replyFile(t.id) });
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
      replyFile: replyFile(t.id),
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

// ---------- handing the request to an agent ----------

/** Somewhere the review can go. `key` identifies the choice, to offer it first next time. */
interface Target extends vscode.QuickPickItem {
  key: string;
  /** Returns false if it could not be handed over. */
  send(file: string): Promise<boolean>;
}

function agents(): Agent[] {
  const list = config().get<unknown>('agents');
  if (!Array.isArray(list)) return [];
  return list.filter((a) => typeof a?.name === 'string' && typeof a?.command === 'string' && a.command.trim() !== '');
}

/** The request's path from the workspace root, where new agents start, and in full. */
function pathsOf(file: string): { relative: string[]; full: string[] } {
  const relative = vscode.workspace.workspaceFolders ? [`${STATE_DIR}/${path.basename(file)}`] : [];
  return { relative: [...relative, file], full: [file, ...relative] };
}

async function onPath(name: string): Promise<boolean> {
  if (path.isAbsolute(name)) return fs.access(name, constants.X_OK).then(() => true, () => false);
  const endings = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ending of endings) {
      if (await fs.access(path.join(dir, name + ending), constants.X_OK).then(() => true, () => false)) return true;
    }
  }
  return false;
}

async function agentInTerminal(terminal: vscode.Terminal): Promise<Agent | undefined> {
  const pid = await terminal.processId;
  if (!pid || terminal.exitStatus || process.platform === 'win32') return undefined;
  try {
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,stat=,args='], { maxBuffer: 16 * 1024 * 1024 });
    return agentIn(pid, parsePs(stdout), agents());
  } catch (e) {
    output.appendLine(`ps failed: ${e}`);
    return undefined;
  }
}

async function typeInto(terminal: vscode.Terminal, agent: Agent, file: string): Promise<boolean> {
  const prompt = promptFor(pathsOf(file).full);
  // The agent may have quit since the list was shown: its shell must not get the text.
  if (!prompt || (await agentInTerminal(terminal))?.name !== agent.name) return false;
  terminal.show();
  terminal.sendText(prompt, false);
  // Text and Enter in one go can be taken for a paste, which is not submitted.
  await new Promise((r) => setTimeout(r, 300));
  terminal.sendText('', true);
  return true;
}

async function startAgent(agent: Agent, file: string): Promise<boolean> {
  const prompt = promptFor(pathsOf(file).relative);
  if (!prompt) return false;
  const terminal = vscode.window.createTerminal({ name: agent.name, cwd: root() });
  terminal.show();
  terminal.sendText(`${agent.command.trim()} "${prompt}"`);
  return true;
}

const CLAUDE_EXTENSION = 'anthropic.claude-code';

/** The Claude Code extension opens links with a prompt filled in, for the user to send. */
async function openClaudePanel(file: string): Promise<boolean> {
  const prompt = promptFor(pathsOf(file).relative);
  if (!prompt) return false;
  const link = vscode.Uri.from({
    scheme: vscode.env.uriScheme, authority: CLAUDE_EXTENSION, path: '/open', query: `prompt=${encodeURIComponent(prompt)}`,
  });
  // asExternalUri makes the link come back to this window.
  return vscode.env.openExternal(await vscode.env.asExternalUri(link));
}

const CODEX_EXTENSION = 'openai.chatgpt';
const CODEX_OPEN = 'chatgpt.openSidebar';

/** The Codex extension has no way to fill in a prompt, so it goes on the clipboard, in
 * place of the request. Not attached as a file: that can be sent with an empty message,
 * and Codex does not act on what an attachment says. */
async function openCodexPanel(file: string): Promise<boolean> {
  const prompt = promptFor(pathsOf(file).relative);
  if (!prompt) return false;
  await vscode.extensions.getExtension(CODEX_EXTENSION)?.activate();
  await vscode.commands.executeCommand(CODEX_OPEN);
  await vscode.env.clipboard.writeText(prompt);
  return true;
}

async function targets(): Promise<Target[]> {
  const list: Target[] = [];
  for (const terminal of vscode.window.terminals) {
    const agent = await agentInTerminal(terminal);
    if (!agent) continue;
    list.push({
      key: `running:${agent.name}`,
      label: `$(terminal) ${agent.name}, running in terminal “${terminal.name}”`,
      detail: 'Sent at once. Its prompt must be empty and waiting for input.',
      send: (file) => typeInto(terminal, agent, file),
    });
  }
  if (vscode.extensions.getExtension(CLAUDE_EXTENSION)) {
    list.push({
      key: 'panel:claude',
      label: '$(comment-discussion) Claude Code panel',
      detail: 'Opens a new conversation with the prompt filled in: press Enter there to send it.',
      send: openClaudePanel,
    });
  }
  const codex = vscode.extensions.getExtension(CODEX_EXTENSION);
  if (codex?.packageJSON?.contributes?.commands?.some((c: any) => c?.command === CODEX_OPEN)) {
    list.push({
      key: 'panel:codex',
      label: '$(comment-discussion) Codex panel',
      detail: 'Opens Codex and copies a prompt: paste it in the message box, then press Enter.',
      send: openCodexPanel,
    });
  }
  for (const agent of agents()) {
    if (!(await onPath(agent.command.trim().split(/\s+/)[0]))) continue;
    list.push({
      key: `new:${agent.name}`,
      label: `$(add) ${agent.name}, in a new terminal`,
      detail: `Runs \`${agent.command.trim()}\` in the workspace.`,
      send: (file) => startAgent(agent, file),
    });
  }
  const last = memory.get<string>('lastTarget');
  return [...list.filter((t) => t.key === last), ...list.filter((t) => t.key !== last)];
}

const COPIED = 'saved and copied to the clipboard';

/** Hand the request over. Returns what to tell the user became of it. */
async function handOver(file: string, to?: string): Promise<string> {
  const list = await targets();
  let target = list.find((t) => t.key === to);
  if (to === undefined) {
    if (list.length === 0) return COPIED;
    const copy: Target = { key: 'copy', label: '$(clippy) Nobody: I will paste it myself', send: async () => false };
    target = await vscode.window.showQuickPick([...list, copy], {
      title: 'Submit review',
      placeHolder: 'Send it to… (it is already saved and copied)',
      ignoreFocusOut: true,
    });
    if (!target || target === copy) return COPIED;
    await memory.update('lastTarget', target.key);
  }
  const name = target?.label.replace(/^\$\([\w-]+\) /, '') ?? to;
  try {
    if (target && (await target.send(file))) {
      if (target.key === 'panel:claude') return `${COPIED}, and opened in the Claude Code panel`;
      if (target.key === 'panel:codex') {
        return 'saved, but not sent yet: paste in the Codex message box (the prompt is on the clipboard), then press Enter';
      }
      return `${COPIED}, and sent to ${name}`;
    }
  } catch (e) {
    output.appendLine(`sending to ${name} failed: ${e}`);
  }
  vscode.window.showWarningMessage(`Agent Review: could not send to ${name}. The request is on the clipboard: paste it there.`);
  return COPIED;
}

type After = 'resolve' | 'delete';

interface SubmitArgs {
  verdict: string;
  summary?: string;
  after?: After;
  /** Key of a Target. Without it, a scripted submit sends to nobody but `sendCommand`. */
  to?: string;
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
  await fs.mkdir(path.join(dir, REPLIES_DIR), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const file = path.join(dir, `review-${stamp}.md`);
  await fs.writeFile(file, built.md);
  await fs.writeFile(path.join(dir, 'latest.md'), built.md);
  await vscode.env.clipboard.writeText(built.md);

  const command = (config().get<string>('sendCommand') ?? '').trim();
  let outcome = COPIED;
  if (command) {
    try {
      await sendTo(command, file, built.md);
      outcome = `${COPIED}, and sent`;
    } catch (e) {
      output.show(true);
      vscode.window.showErrorMessage(`Agent Review: send command failed (${e}). The request is still saved and on the clipboard.`);
    }
  } else if (!given || given.to !== undefined) {
    outcome = await handOver(file, given?.to);
  }

  if (given) {
    if (given.after) await afterSubmit(given.after, built.sent);
    return file;
  }
  // Say what was left out, so that nobody waits for an answer to it.
  const answered = snapshot().filter((t) => !t.resolved && isAnswered(t)).length;
  const left = answered ? ` ${plural(answered, 'thread')} already answered by the agent left out.` : '';
  const choice = await vscode.window.showInformationMessage(
    `Review with ${plural(built.sent.length, 'comment')} ${outcome}.${left}`,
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
  const open = snapshot().filter(isPending);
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
  const answered = snapshot().filter((t) => !t.resolved && isAnswered(t)).length;
  if (answered > 0) {
    vscode.window
      .showInformationMessage(
        `Agent Review: nothing to send. ${plural(answered, 'thread')} answered by the agent: reply to send it again, or resolve it.`,
        'Show answers',
      )
      .then((choice) => choice && nextReply());
    return;
  }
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
  memory = context.globalState;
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

  const bar = (state: State) =>
    vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderStyle: 'solid',
      borderWidth: '0 0 0 3px',
      borderColor: new vscode.ThemeColor(`agentReview.${state}`),
      overviewRulerColor: new vscode.ThemeColor(`agentReview.${state}`),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    });
  stateBars = { open: bar('open'), answered: bar('answered'), resolved: bar('resolved') };

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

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
  cmd('agentReview.nextReply', nextReply);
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
    ...Object.values(stateBars),
    ...watchReplies(),
    vscode.window.onDidChangeVisibleTextEditors(refreshMarks),
    vscode.workspace.onDidChangeTextDocument(onEdit),
    vscode.workspace.onDidOpenTextDocument(onOpen),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      // Record where the comments are now, together with the file they refer to.
      if (threadsIn(doc).length > 0) return save();
    }),
  );
  restored = restore().catch((e) => output.appendLine(`restore failed: ${e}`));
  checkReplies();
}

export function deactivate() {}
