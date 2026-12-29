// Keeps a comment attached to its code while the file changes.
// No `vscode` import here, so this file can be unit-tested with plain node.

/** Where a comment sits, with the text needed to find that place again. */
export interface Anchor {
  /** 0-based, inclusive. */
  start: number;
  end: number;
  /** The lines from start to end, as last seen. */
  lines: string[];
  /** Neighbouring lines, as last seen. Absent in state saved by versions before 0.1.3. */
  context?: { before: string[]; after: string[] };
}

export interface Place {
  start: number;
  end: number;
  /** Several places match equally well: this is only the nearest one. */
  uncertain: boolean;
}

/** One edit, in the coordinates of the document before it. */
export interface Change {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  text: string;
}

const CONTEXT = 3;

export function capture(lines: string[], start: number, end: number): Anchor {
  return {
    start,
    end,
    lines: lines.slice(start, end + 1),
    context: { before: lines.slice(Math.max(0, start - CONTEXT), start), after: lines.slice(end + 1, end + 1 + CONTEXT) },
  };
}

/** Find the anchor in `lines`. Undefined if the code is gone. */
export function relocate(lines: string[], a: Anchor): Place | undefined {
  const before = a.context?.before ?? [];
  const after = a.context?.after ?? [];
  const size = a.lines.length;
  const full = before.length + after.length;

  // Exact copies of the code: the one with most of its old neighbours wins, then the nearest.
  const score = (i: number) => {
    let n = 0;
    for (let k = 1; k <= before.length && lines[i - k] === before[before.length - k]; k++) n++;
    for (let k = 0; k < after.length && lines[i + size + k] === after[k]; k++) n++;
    return n;
  };
  let best = -1;
  let bestScore = -1;
  let ties = 0;
  for (let i = 0; size > 0 && i + size <= lines.length; i++) {
    if (!a.lines.every((l, k) => lines[i + k] === l)) continue;
    const s = score(i);
    if (s > bestScore) {
      best = i;
      bestScore = s;
      ties = 1;
    } else if (s === bestScore) {
      ties++;
      if (Math.abs(i - a.start) < Math.abs(best - a.start)) best = i;
    }
  }
  const exact: Place | undefined =
    best < 0
      ? undefined
      : { start: best, end: best + size - 1, uncertain: ties > 1 && !(a.context && bestScore === full && best === a.start) };
  if (exact && a.context && bestScore === full) return exact;

  // The old neighbours are still there but the code between them is not: it was edited
  // in place, and an exact copy elsewhere is only a lookalike.
  const edited = between(lines, a);
  if (edited && !(exact && exact.start >= edited.start && exact.end <= edited.end)) return edited;
  return exact;
}

/** The lines between the anchor's old neighbours, if exactly one place has them. */
function between(lines: string[], a: Anchor): Place | undefined {
  if (!a.context) return undefined;
  const { before, after } = a.context;
  if (![...before, ...after].some((l) => l.trim() !== '')) return undefined;
  const matches = (at: number, want: string[]) => want.every((l, k) => lines[at + k] === l);
  const longest = a.lines.length * 2 + 10;
  let found: Place | undefined;
  for (let start = before.length; start <= lines.length; start++) {
    // No neighbours before means the code was at the top of the file.
    if (before.length === 0 && start > 0) break;
    if (!matches(start - before.length, before)) continue;
    for (let next = start; next <= lines.length && next - start <= longest; next++) {
      if (after.length === 0 ? next !== lines.length : !matches(next, after)) continue;
      if (next === start) break; // Nothing left between them: deleted.
      if (found) return undefined;
      found = { start, end: next - 1, uncertain: false };
      break;
    }
  }
  return found;
}

/**
 * Follow edits made in an open document. Returns the new start and end, or undefined
 * if an edit cut across the edge of the commented lines, so they must be searched for.
 */
export function shift(a: Anchor, changes: readonly Change[]): { start: number; end: number } | undefined {
  let { start, end } = a;
  const lastLength = a.lines[a.lines.length - 1]?.length ?? 0;
  // Bottom to top, so that each edit's coordinates are still right when it is applied.
  const ordered = [...changes].sort((x, y) => y.startLine - x.startLine || y.startChar - x.startChar);
  for (const c of ordered) {
    const delta = c.text.split(/\r\n|\r|\n/).length - 1 - (c.endLine - c.startLine);
    if (c.endLine < start || (c.endLine === start && c.endChar === 0)) {
      start += delta;
      end += delta;
    } else if (c.startLine > end || (c.startLine === end && c.startChar >= lastLength)) {
      continue;
    } else if (c.startLine >= start && c.endLine <= end) {
      end += delta;
    } else {
      return undefined;
    }
  }
  return { start, end };
}

/** Part of the commented lines. Line numbers count from the first commented line. */
export interface Selection {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  /** The selected text, as last seen. */
  text: string;
}

type Span = Omit<Selection, 'text'>;

function textIn(lines: string[], s: Span): string {
  const part = lines.slice(s.startLine, s.endLine + 1);
  if (part.length === 0) return '';
  // End first: on a single line, cutting the start would move the end.
  part[part.length - 1] = part[part.length - 1].slice(0, s.endChar);
  part[0] = part[0].slice(s.startChar);
  return part.join('\n');
}

/** The selection from `startChar` in the first of `lines` to `endChar` in the last.
 * Undefined if it is empty, or covers whole lines (give or take indentation). */
export function select(lines: string[], startChar: number, endChar: number): Selection | undefined {
  const span = { startLine: 0, startChar, endLine: lines.length - 1, endChar };
  const text = textIn(lines, span);
  const last = lines[lines.length - 1] ?? '';
  const whole = (lines[0] ?? '').slice(0, startChar).trim() === '' && last.slice(endChar).trim() === '';
  return whole || text.trim() === '' ? undefined : { ...span, text };
}

/** Find the selected text in the commented lines: same place, else the nearest copy. */
export function findSelection(lines: string[], s: Selection): Selection | undefined {
  if (textIn(lines, s) === s.text) return s;
  const all = lines.join('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const l of lines) {
    starts.push(offset);
    offset += l.length + 1;
  }
  const hint = (starts[s.startLine] ?? offset) + s.startChar;
  let best = -1;
  for (let i = all.indexOf(s.text); i >= 0; i = all.indexOf(s.text, i + 1)) {
    if (best < 0 || Math.abs(i - hint) < Math.abs(best - hint)) best = i;
  }
  if (best < 0) return undefined;
  const place = (at: number) => {
    let line = starts.length - 1;
    while (starts[line] > at) line--;
    return [line, at - starts[line]];
  };
  const [startLine, startChar] = place(best);
  const [endLine, endChar] = place(best + s.text.length);
  return { startLine, startChar, endLine, endChar, text: s.text };
}

/**
 * Follow edits, as `shift` does for whole lines. `from` is the first commented line
 * before the edits, `lines` the commented lines after them and `to` the first of those.
 * Undefined if an edit cut across the edge of the selection or removed it.
 */
export function shiftSelection(s: Selection, changes: readonly Change[], from: number, to: number, lines: string[]): Selection | undefined {
  type Pos = [line: number, char: number];
  const compare = (a: Pos, b: Pos) => a[0] - b[0] || a[1] - b[1];
  let start: Pos = [from + s.startLine, s.startChar];
  let end: Pos = [from + s.endLine, s.endChar];
  const ordered = [...changes].sort((x, y) => y.startLine - x.startLine || y.startChar - x.startChar);
  for (const c of ordered) {
    const a: Pos = [c.startLine, c.startChar];
    const b: Pos = [c.endLine, c.endChar];
    const added = c.text.split(/\r\n|\r|\n/);
    // Where a position at or after the edit goes.
    const move = ([line, char]: Pos): Pos => [
      line + added.length - 1 - (c.endLine - c.startLine),
      line !== c.endLine ? char : char - c.endChar + added[added.length - 1].length + (added.length === 1 ? c.startChar : 0),
    ];
    if (compare(b, start) <= 0) {
      start = move(start);
      end = move(end);
    } else if (compare(a, end) >= 0) {
      continue;
    } else if (compare(a, start) >= 0 && compare(b, end) <= 0) {
      end = move(end);
    } else {
      return undefined;
    }
  }
  const span = { startLine: start[0] - to, startChar: start[1], endLine: end[0] - to, endChar: end[1] };
  if (span.startLine < 0 || span.endLine >= lines.length) return undefined;
  const text = textIn(lines, span);
  return text === '' ? undefined : { ...span, text };
}
