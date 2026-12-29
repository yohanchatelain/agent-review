// Finding coding agents to hand a review to.
// No `vscode` import here, so this file can be unit-tested with plain node.

export interface Agent {
  name: string;
  /** Shell command that starts it; the prompt is added as the last argument. */
  command: string;
}

export interface Process {
  pid: number;
  ppid: number;
  /** In the foreground of its terminal, so that it receives what is typed there. */
  foreground: boolean;
  args: string[];
}

/** Read the output of `ps -axo pid=,ppid=,stat=,args=`. */
export function parsePs(text: string): Process[] {
  const out: Process[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m) out.push({ pid: +m[1], ppid: +m[2], foreground: m[3].includes('+'), args: m[4].trim().split(/\s+/) });
  }
  return out;
}

const baseName = (p: string) => p.replace(/^.*[\\/]/, '').replace(/\.(js|mjs|cjs|py|exe|cmd)$/i, '');
const INTERPRETER = /^(node|bun|deno|python[\d.]*|sh|bash|zsh|dash)$/;

/** The program an agent's command starts, as `ps` shows it. */
export function program(agent: Agent): string {
  return baseName(agent.command.trim().split(/\s+/)[0]);
}

/** The agent in the foreground of the terminal whose shell is `shell`, if any. */
export function agentIn(shell: number, processes: Process[], agents: Agent[]): Agent | undefined {
  let level = processes.filter((p) => p.pid === shell);
  const seen = new Set<number>();
  while (level.length > 0) {
    for (const p of level) {
      seen.add(p.pid);
      if (!p.foreground) continue;
      const first = baseName(p.args[0]);
      const name = INTERPRETER.test(first) && p.args[1] ? baseName(p.args[1]) : first;
      const agent = agents.find((a) => program(a) === name);
      if (agent) return agent;
    }
    const parents = new Set(level.map((p) => p.pid));
    level = processes.filter((p) => parents.has(p.ppid) && !seen.has(p.pid));
  }
  return undefined;
}

/** Whether `text` means itself inside double quotes in any shell. */
function isPlain(text: string): boolean {
  return /^[\p{L}\p{N} _/\\.,:+=@-]+$/u.test(text) && !text.endsWith('\\');
}

/**
 * What to tell the agent: where the request is, not the request itself, which would
 * have to be typed into a terminal. Tries each path in turn; undefined if none can be
 * typed safely. The rest of the text must stay free of quotes and shell characters.
 */
export function promptFor(paths: string[]): string | undefined {
  const file = paths.find(isPlain);
  return file && `Read the code review request in ${file} and address every comment, following its instructions for answering.`;
}
