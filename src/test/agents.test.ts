import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { agentIn, parsePs, promptFor } from '../agents';

const AGENTS = [{ name: 'Claude Code', command: 'claude' }, { name: 'Codex', command: 'codex --full-auto' }];
const PS = `
    1     0 Ss   /sbin/init
  100     1 Ss   /usr/bin/bash
  101   100 Sl+  /usr/lib/claude-code/claude --permission-mode auto
  102   101 S    python3 server.py codex
  200     1 Ss   -zsh
  201   200 S+   node /usr/local/bin/codex.js --x
  300     1 Ss+  /usr/bin/fish
  400     1 Ss+  /bin/bash
  401   400 T    claude
  500     1 Ss   bash
  501   500 S+   vim claude
`;

test('agentIn finds the agent in the foreground of a terminal', () => {
  const ps = parsePs(PS);
  assert.equal(ps.length, 11);
  const name = (shell: number) => agentIn(shell, ps, AGENTS)?.name;
  assert.equal(name(100), 'Claude Code');
  assert.equal(name(200), 'Codex', 'run by an interpreter');
  assert.equal(name(300), undefined, 'just a shell');
  assert.equal(name(400), undefined, 'suspended: the shell would get the text');
  assert.equal(name(500), undefined, 'only an argument of another program');
  assert.equal(name(999), undefined);
});

test('promptFor only uses paths that are safe to type in a shell', () => {
  assert.match(promptFor(['/home/me/My Project/.agent-review/r-1.md'])!, /in \/home\/me\/My Project\/\.agent-review\/r-1\.md and/);
  assert.match(promptFor(['/tmp/$(id)/r.md', '.agent-review/r.md'])!, /in \.agent-review\/r\.md and/);
  assert.match(promptFor(['/home/chloé/r.md'])!, /chloé/);
  for (const bad of ['a`b', 'a"b', "a'b", 'a;b', 'a\nb', 'a!b', 'a%b', '']) assert.equal(promptFor([bad]), undefined, bad);
  assert.match(promptFor(['r.md'])!, /^[\w .,]+$/, 'the sentence itself is safe too');
});
