// Downloads VS Code (cached in .vscode-test/) and runs the integration test in a fresh workspace.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main() {
  const root = path.resolve(__dirname, '../..');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-review-'));
  fs.writeFileSync(path.join(ws, 'a.ts'), 'function f(x: number) {\n  const y = x + 1;\n  return y;\n}\n');
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'index'),
      launchArgs: [ws, '--disable-extensions', '--disable-workspace-trust'],
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE || undefined,
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
