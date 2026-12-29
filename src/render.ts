// Pure functions for anchoring comments and rendering the review request.
// No `vscode` import here, so this file can be unit-tested with plain node.

import { Anchor } from './anchor';

export interface ReviewNote {
  author: string;
  body: string;
}

export interface StoredThread {
  id: string;
  /** Path relative to the workspace root (absolute if outside it). */
  file: string;
  /** Last known position: 0-based, inclusive. */
  start: number;
  end: number;
  /** The commented lines as they were when the thread was created. */
  snippet: string[];
  /** What is needed to find the code again. Absent in state saved before 0.1.3. */
  anchor?: Pick<Anchor, 'lines' | 'context'>;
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
  /** The code was found, but it is no longer what was commented on. */
  changed?: boolean;
  /** Several places match the code equally well; this is the nearest. */
  uncertain?: boolean;
  /** The editor has changes to this file that are not on disk. */
  unsaved?: boolean;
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
}

export function renderReview(items: RenderedThread[], opts: RenderOptions): string {
  const out: string[] = [];
  out.push('# Code review request', '');
  if (opts.preamble.trim()) out.push(opts.preamble.trim(), '');
  out.push(`- Workspace: \`${opts.workspace}\``);
  if (opts.git) out.push(`- Git: ${opts.git}`);
  out.push(`- Verdict: ${opts.verdict}`);
  out.push(`- Comments: ${items.length}`, '');
  if (opts.summary.trim()) out.push('## Summary', '', opts.summary.trim(), '');

  items.forEach((item, n) => {
    const t = item.thread;
    out.push(`## ${n + 1}. \`${t.file}:${lineLabel(item.start, item.end)}\``, '');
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
    const multi = t.notes.length > 1;
    for (const note of t.notes) {
      const body = note.body.trim();
      out.push(multi ? `**${note.author}:**\n\n${body}` : body, '');
    }
  });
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
