# Changelog

## 0.1.2

- With no folder open (a single-file window), review state goes to the extension's global storage
  directory instead of being silently dropped, so comments are saved automatically. Files are
  recorded by absolute path in that mode.

## 0.1.1

First release. (0.1.0 was tagged but never published: the extension name `agent-review` was taken.)

- Line and range comments on local files, in editors and in the working-tree side of diff editors.
- `suggestion` blocks, shown as a diff against the commented lines.
- Reply, edit, resolve, reopen and delete threads; the built-in Comments panel lists them.
- Threads are saved in `.agent-review/review.json` and follow their code when it moves.
- **Submit review** writes the request to `.agent-review/`, copies it to the clipboard, and can pipe
  it to a shell command (`agentReview.sendCommand`).
- Multi-root workspaces: files outside the first folder are recorded by absolute path.
