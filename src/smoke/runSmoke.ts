// Downloads VS Code (cached in .vscode-test/) and runs the integration suites, each in
// a fresh workspace. Set VSCODE_EXECUTABLE to use an installed VS Code instead.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { whileClosed } from './between';
import { DAMAGED } from './damagedState';

const root = path.resolve(__dirname, '../..');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-review-'));
}

async function launch(suite: string, open: string, env: Record<string, string> = {}): Promise<void> {
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'index'),
    extensionTestsEnv: { AGENT_REVIEW_SUITE: suite, ...env },
    launchArgs: [open, '--disable-extensions', '--disable-workspace-trust'],
    vscodeExecutablePath: process.env.VSCODE_EXECUTABLE || undefined,
  });
}

async function main() {
  const made: string[] = [];
  const dir = () => {
    const d = tempDir();
    made.push(d);
    return d;
  };
  try {
    await launch('main', dir());

    // Restore: two launches on the same folder, changing files in between.
    const ws = dir();
    await launch('restore-1', ws);
    whileClosed(ws);
    await launch('restore-2', ws);

    // A review.json that cannot be read.
    for (const [suite, text] of Object.entries(DAMAGED)) {
      const d = dir();
      fs.mkdirSync(path.join(d, '.agent-review'));
      fs.writeFileSync(path.join(d, '.agent-review', 'review.json'), text);
      await launch(suite, d);
    }

    // A single file, no folder.
    const single = path.join(dir(), 'single.ts');
    fs.writeFileSync(single, 'only line\n');
    await launch('nofolder', single, { AGENT_REVIEW_FILE_UNDER_TEST: single });

    // Multi-root workspace.
    const outer = dir();
    const a = path.join(outer, 'first');
    const b = path.join(outer, 'second');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const file = path.join(outer, 'two.code-workspace');
    fs.writeFileSync(file, JSON.stringify({ folders: [{ path: a }, { path: b }] }));
    await launch('multiroot', file);
  } finally {
    for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
