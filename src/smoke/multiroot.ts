// Two workspace folders, each with its own same-named file.
import * as vscode from 'vscode';
import * as assert from 'assert';
import * as path from 'path';
import { commentOn, preview, runCases, stored, writeFile } from './harness';

export async function run(): Promise<void> {
  const [first, second] = vscode.workspace.workspaceFolders!.map((f) => f.uri.fsPath);
  await runCases('multi-root', [
    ['comments in both folders point at the right files', async () => {
      const a = await writeFile('same.ts', 'first folder\n', first);
      const b = await writeFile('same.ts', 'second folder\n', second);
      await commentOn(a, 0, 0, 'in first');
      await commentOn(b, 0, 0, 'in second');

      const s = await stored(first);
      const files = s.threads.map((t: any) => t.file).sort();
      assert.deepEqual(files, [path.join(second, 'same.ts'), 'same.ts'].sort(),
        'first folder relative, other folders absolute');

      const md = (await preview())!;
      assert.doesNotMatch(md, /no longer in the file/);
      assert.match(md, /`same\.ts:1`\n\n```typescript\n1 \| first folder\n```\n\nin first/);
      assert.match(md, /second folder\n```\n\nin second/);
    }],
  ]);
}
