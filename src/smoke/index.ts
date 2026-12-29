// Entry point loaded by VS Code's test runner (see runSmoke.ts). The suite is chosen
// by AGENT_REVIEW_SUITE. By hand:
//   AGENT_REVIEW_SUITE=main code --extensionDevelopmentPath=. --extensionTestsPath=out/smoke <empty folder>
import * as damaged from './damaged';
import * as main from './main';
import * as nofolder from './nofolder';
import * as restore from './restore';
import * as multiroot from './multiroot';

export async function run(): Promise<void> {
  const suite = process.env.AGENT_REVIEW_SUITE ?? 'main';
  switch (suite) {
    case 'main':
      return main.run();
    case 'restore-1':
      return restore.runFirst();
    case 'restore-2':
      return restore.runSecond();
    case 'multiroot':
      return multiroot.run();
    case 'nofolder':
      return nofolder.run();
    case 'damaged-truncated':
    case 'damaged-partial':
      return damaged.run(suite);
    default:
      throw new Error(`unknown suite ${suite}`);
  }
}
