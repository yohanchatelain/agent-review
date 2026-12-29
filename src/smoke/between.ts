// What happens to the workspace while VS Code is closed, between the `restore-1` and
// `restore-2` suites. Runs outside VS Code.
import * as fs from 'fs';
import * as path from 'path';

export function whileClosed(ws: string): void {
  const r = path.join(ws, 'r.ts');
  fs.writeFileSync(r, 'new 1\nnew 2\n' + fs.readFileSync(r, 'utf8'));
  fs.rmSync(path.join(ws, 'gone.ts'));
  // The agent answers one comment.
  const state = path.join(ws, '.agent-review');
  const { threads } = JSON.parse(fs.readFileSync(path.join(state, 'review.json'), 'utf8'));
  const { id } = threads.find((t: any) => t.notes[0].body === 'on a word');
  fs.mkdirSync(path.join(state, 'replies'), { recursive: true });
  fs.writeFileSync(path.join(state, 'replies', `${id}.md`), 'answered while closed\n');
}
