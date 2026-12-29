// Starting on a review.json that cannot be (fully) read. runSmoke.ts writes the file
// before each launch.
import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Case, commentOn, preview, root, runCases, stored, writeFile } from './harness';
import { DAMAGED } from './damagedState';

async function copies(): Promise<string[]> {
  const dir = path.join(root(), '.agent-review');
  const names = (await fs.readdir(dir)).filter((n) => n.startsWith('review-damaged-'));
  return Promise.all(names.map((n) => fs.readFile(path.join(dir, n), 'utf8')));
}

export async function run(suite: string): Promise<void> {
  const partial = suite === 'damaged-partial';
  const cases: Case[] = [
    ['the original is kept, and new comments are saved', async () => {
      const file = await writeFile('d.ts', 'x\ny\n');
      await commentOn(file, 1, 1, 'new');
      assert.deepEqual(await copies(), [DAMAGED[suite]]);
      const notes = (await stored()).threads.map((t: any) => t.notes[0].body).sort();
      assert.deepEqual(notes, partial ? ['good', 'new'] : ['new']);
      assert.match((await preview())!, /new/);
    }],
  ];
  await runCases(suite, cases);
}
