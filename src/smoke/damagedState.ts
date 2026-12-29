// review.json contents for the `damaged-*` suites. Separate from damaged.ts because
// runSmoke.ts, which writes them, runs outside VS Code.
const GOOD = '{"id":"a","file":"d.ts","start":0,"end":0,"snippet":["x"],"resolved":false,"notes":[{"author":"R","body":"good"}]}';

export const DAMAGED: Record<string, string> = {
  // Cut short, as after a crash while writing.
  'damaged-truncated': `{"version":1,"threads":[${GOOD}`,
  // Valid JSON, but the second thread has no notes.
  'damaged-partial': `{"version":1,"threads":[${GOOD},{"id":"b","file":"d.ts","start":0,"end":0,"snippet":["x"]}]}`,
};
