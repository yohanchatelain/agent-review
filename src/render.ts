// Pure functions for anchoring comments and rendering the review request.
// No `vscode` import here, so this file can be unit-tested with plain node.

import { Anchor, Selection } from './anchor';

export interface ReviewNote {
  author: string;
  body: string;
  /** Written by the agent, not by the reviewer. */
  agent?: boolean;
}

export interface StoredThread {
  id: string;
  /** Path relative to the workspace root (absolute if outside it), or an untitled editor's name. */
  file: string;
  /** Where to find the text when it is not the file on disk: an untitled editor, or a version in git. */
  uri?: string;
  /** Last known position: 0-based, inclusive. */
  start: number;
  end: number;
  /** The commented lines as they were when the thread was created. */
  snippet: string[];
  /** What is needed to find the code again. Absent in state saved before 0.2.0. */
  anchor?: Pick<Anchor, 'lines' | 'context'>;
  /** Set when the comment is about part of the lines: that text when the thread was created... */
  selected?: string;
  /** ...and where it is now. */
  selection?: Selection;
  resolved: boolean;
  notes: ReviewNote[];
}

export interface ReviewFile {
  version: 1;
  threads: StoredThread[];
}

/** A backtick fence long enough not to be closed by anything inside `text`. */
export function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

export function lineLabel(start: number, end: number): string {
  return start === end ? `${start + 1}` : `${start + 1}-${end + 1}`;
}

/** `line:first-last` columns, or `line:column-line:column`. 1-based, inclusive. */
export function selectionLabel(start: number, s: Selection): string {
  const first = `${start + s.startLine + 1}:${s.startChar + 1}`;
  // A selection that ends just after a line break ends at column 0: show the break's line as is.
  return s.startLine === s.endLine ? `${first}-${s.endChar}` : `${first}-${start + s.endLine + 1}:${Math.max(1, s.endChar)}`;
}

export interface RenderedThread {
  thread: StoredThread;
  /** Where the code is now; equals thread.start/end if unchanged. */
  start: number;
  end: number;
  /** False when the commented code can no longer be found in the file. */
  found: boolean;
  /** Lines to quote (current file content, or the old snippet if not found). */
  quote: { firstLine: number; lines: string[] };
  language: string;
  /** File in which the agent can answer. */
  replyFile?: string;
  /** Where the selected text is now, for a comment on part of the lines. */
  selection?: Selection;
  /** The comment is on this git version of the file ('' or '~': the staged one). */
  gitRef?: string;
  /** The code was found, but it is no longer what was commented on. */
  changed?: boolean;
  /** Several places match the code equally well; this is the nearest. */
  uncertain?: boolean;
  /** The editor has changes to this file that are not on disk. */
  unsaved?: boolean;
}

/** The agent had the last word: the thread waits for the reviewer, not for the agent. */
export function isAnswered(t: StoredThread): boolean {
  return t.notes[t.notes.length - 1]?.agent === true;
}

/** Whether `t`, read from disk, has everything needed to restore it. */
export function isStoredThread(t: any): t is StoredThread {
  const strings = (a: unknown) => Array.isArray(a) && a.every((s) => typeof s === 'string');
  const line = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  return (
    typeof t === 'object' && t !== null &&
    typeof t.id === 'string' && typeof t.file === 'string' &&
    line(t.start) && line(t.end) && t.end >= t.start &&
    strings(t.snippet) &&
    (t.uri === undefined || typeof t.uri === 'string') &&
    (t.selected === undefined || typeof t.selected === 'string') &&
    (t.selection === undefined ||
      (typeof t.selection?.text === 'string' &&
        [t.selection.startLine, t.selection.startChar, t.selection.endLine, t.selection.endChar].every(line))) &&
    (t.anchor === undefined ||
      (strings(t.anchor?.lines) &&
        (t.anchor.context === undefined || (strings(t.anchor.context?.before) && strings(t.anchor.context?.after))))) &&
    Array.isArray(t.notes) && t.notes.every((n: any) => typeof n?.author === 'string' && typeof n?.body === 'string')
  );
}

export interface RenderOptions {
  preamble: string;
  verdict: string;
  summary: string;
  workspace: string;
  git?: string;
  /** Commented texts that are not on disk, quoted whole so that the agent can read them. */
  texts?: { name: string; language: string; text: string }[];
}

export function renderReview(items: RenderedThread[], opts: RenderOptions): string {
  const out: string[] = [];
  out.push('# Code review request', '');
  if (opts.preamble.trim()) out.push(opts.preamble.trim(), '');
  out.push(`- Workspace: \`${opts.workspace}\``);
  if (opts.git) out.push(`- Git: ${opts.git}`);
  out.push(`- Verdict: ${opts.verdict}`);
  out.push(`- Comments: ${items.length}`, '');
  if (items.some((i) => i.replyFile)) {
    out.push(
      '## How to answer',
      '',
      'Each comment names a reply file (relative paths start at the workspace). To answer the comment, write your reply there as plain Markdown: what you did, why you did not, or a question. The reviewer sees it in the comment thread. Write each file once, in one go; it disappears when it has been read. Do not edit the other files in that folder.',
      '',
    );
  }
  if (opts.summary.trim()) out.push('## Summary', '', opts.summary.trim(), '');

  items.forEach((item, n) => {
    const t = item.thread;
    const place = item.selection ? selectionLabel(item.start, item.selection) : lineLabel(item.start, item.end);
    out.push(`## ${n + 1}. \`${t.file}:${place}\``, '');
    if (item.gitRef !== undefined) {
      const version = item.gitRef === '' || item.gitRef === '~' ? 'the version staged in git' : `the version at git ref \`${item.gitRef}\``;
      out.push(`> This comment is on ${version}, not on the file as it is now. Line numbers are for that version.`, '');
    }
    if (!item.found) {
      out.push(
        `> This code was last seen at ${t.start === t.end ? 'line' : 'lines'} ${lineLabel(t.start, t.end)} and is no longer in the file. The quote below is the old version.`,
        '',
      );
    }
    if (item.uncertain) {
      out.push('> Several places in the file match this code. This is the nearest one: check that it is the one the comment is about.', '');
    }
    if (item.unsaved) {
      out.push('> This file has unsaved changes in the editor. The quote and line numbers come from there and may differ from the file on disk.', '');
    }
    const width = String(item.quote.firstLine + item.quote.lines.length).length;
    const numbered = item.quote.lines
      .map((l, k) => `${String(item.quote.firstLine + k + 1).padStart(width)} | ${l}`)
      .join('\n');
    const f = fence(numbered);
    out.push(`${f}${item.language}`, numbered, f, '');
    if (item.changed) {
      const old = t.snippet.join('\n');
      const g = fence(old);
      out.push('The code has changed since the comment was written. It was:', '', `${g}${item.language}`, old, g, '');
    }
    if (t.selected !== undefined) {
      const quoteText = (intro: string, text: string) => {
        const g = fence(text);
        out.push(intro, '', g, text, g, '');
      };
      if (!item.selection) {
        quoteText('The comment is about this text, which is no longer there:', t.selected);
      } else {
        quoteText('The comment is about this part:', item.selection.text);
        if (item.selection.text !== t.selected) quoteText('When the comment was written, that part was:', t.selected);
      }
    }
    const multi = t.notes.length > 1;
    for (const note of t.notes) {
      const body = note.body.trim();
      out.push(multi ? `**${note.author}:**\n\n${body}` : body, '');
    }
    if (item.replyFile) out.push(`Reply file: \`${item.replyFile}\``, '');
  });
  for (const { name, language, text } of opts.texts ?? []) {
    const f = fence(text);
    out.push(`## Full text of \`${name}\``, '', 'This text is in an unsaved editor, not in a file on disk.', '', `${f}${language}`, text, f, '');
  }
  return out.join('\n').trimEnd() + '\n';
}

/**
 * Replace each ```suggestion block in `raw` with a diff from `old` (the commented
 * lines) to the suggested lines, as GitHub shows it.
 */
export function suggestionDiff(raw: string, old: string[]): string {
  const re = /^(`{3,})suggestion[ \t]*\n([\s\S]*?)\n?^\1[ \t]*$/gm;
  return raw.replace(re, (_m, _f, body: string) => {
    const diff = [...old.map((l) => `- ${l}`), ...(body === '' ? [] : body.split('\n')).map((l) => `+ ${l}`)].join('\n');
    const f = fence(diff);
    return `**Suggested change**\n\n${f}diff\n${diff}\n${f}`;
  });
}

/** Body pre-filled by "Suggest change": the current code inside a suggestion fence. */
export function suggestionBody(lines: string[]): string {
  const text = lines.join('\n');
  const f = fence(text);
  return `${f}suggestion\n${text}\n${f}`;
}
