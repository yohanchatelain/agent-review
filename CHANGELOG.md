# Changelog

## 0.2.0

- Submit can hand the review to an agent directly: one already running in a VS Code terminal, a new
  terminal (Claude Code or Codex, more with `agentReview.agents`), or the Claude Code or Codex panel.
- Threads show where they stand, in their title and with a coloured bar beside their lines: open
  (yellow), answered (blue) or resolved (green). Threads whose text was removed or rewritten say
  that they are outdated.
- The agent can answer in the comment threads: the request names a reply file for each comment, and
  what the agent writes there shows up in the thread. **Go to next agent reply** walks through the
  answers. Answered threads are left out of the next request until you reply.
- Comment on part of a line: the selected text is highlighted, named in the thread title, and quoted
  in the request with its columns (`notes.md:12:18-44`).
- Comment in untitled editors (the request includes their whole text) and on the old side of Git
  diffs, deleted lines included.
- The shortcuts and context menu entries are no longer limited to local files, which should make them
  available in remote windows (SSH, WSL).

Fixes:

- Comments follow their code through edits, including when the commented lines themselves change.
  The request then quotes the current code and the old version. Identical lines elsewhere in the
  file are no longer mistaken for the commented ones.
- "Resolve submitted" and "Delete submitted" only touch what was in the request: threads added,
  replied to or edited since then stay open.
- A `review.json` that cannot be read is copied to `review-damaged-<time>.json` before anything is
  saved, and the file is now replaced in one step so that a crash cannot truncate it.
- Replying to a resolved thread reopens it, so that the reply is sent.
- Blank lines inside suggestions are kept as typed.
- Suggestions that were never saved are left out of the request instead of being sent with the
  original code. Submit warns about comments still being edited.
- Submit offers to save commented files that have unsaved changes.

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
