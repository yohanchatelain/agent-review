// Pure functions for anchoring comments and rendering the review request.
// No `vscode` import here, so this file can be unit-tested with plain node.

export interface ReviewNote {
  author: string;
  body: string;
}

export interface StoredThread {
  id: string;
  /** Path relative to the workspace root (absolute if outside it). */
  file: string;
  /** 0-based, inclusive. */
  start: number;
  end: number;
  /** The commented lines as they were when the thread was created. */
  snippet: string[];
  resolved: boolean;
  notes: ReviewNote[];
}

export interface ReviewFile {
  version: 1;
  threads: StoredThread[];
}

/**
 * Find where `snippet` now sits in `lines`. Prefers the original position,
 * then the match nearest to it. Returns -1 if the code is gone.
 */
export function locate(lines: string[], snippet: string[], hint: number): number {
  if (snippet.length === 0) return Math.min(hint, Math.max(lines.length - 1, 0));
  const matchesAt = (i: number) => snippet.every((s, k) => lines[i + k] === s);
  if (hint >= 0 && hint + snippet.length <= lines.length && matchesAt(hint)) return hint;
  let best = -1;
  for (let i = 0; i + snippet.length <= lines.length; i++) {
    if (matchesAt(i) && (best < 0 || Math.abs(i - hint) < Math.abs(best - hint))) best = i;
  }
  return best;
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
        `> This code was at lines ${lineLabel(t.start, t.end)} when commented and is no longer in the file. The quote below is the old version.`,
        '',
      );
    }
    const width = String(item.quote.firstLine + item.quote.lines.length).length;
    const numbered = item.quote.lines
      .map((l, k) => `${String(item.quote.firstLine + k + 1).padStart(width)} | ${l}`)
      .join('\n');
    const f = fence(numbered);
    out.push(`${f}${item.language}`, numbered, f, '');
    const multi = t.notes.length > 1;
    for (const note of t.notes) {
      const body = note.body.trim();
      out.push(multi ? `**${note.author}:**\n\n${body}` : body, '');
    }
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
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
