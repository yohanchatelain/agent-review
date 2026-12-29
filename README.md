# PR Review for Agents

GitHub-style pull request review on your local code, for coding agents. Comment on lines, propose
suggestions, then submit everything as one review request that an agent can act on. Nothing is
sent to GitHub.

## Use

- Hover a line number and click **+** (drag to cover several lines), or select code and press
  `Ctrl+Alt+M`. A comment thread opens inline, as on github.com. Select part of a line to comment on
  exactly that text.
- **Suggest change** (button in the thread, or `Ctrl+Alt+S` on a selection) opens a
  ```` ```suggestion ```` block holding the current code. Edit it and save; the thread then shows
  the change as a diff.
- Threads can be replied to, edited, resolved, reopened and deleted. They also appear in the
  built-in **Comments** panel. Works on both sides of Git diff editors, and in untitled
  editors.
- **Agent Review: Submit review** (status bar counter or Source Control title bar) asks for a
  verdict and overall instructions, then:
  - writes `.agent-review/review-<time>.md` and `.agent-review/latest.md`,
  - copies the request to the clipboard,
  - offers to send it to an agent (see below), or runs `agentReview.sendCommand` if set.
- **Agent Review: Preview review request** shows the request without submitting.

Open threads are saved in `.agent-review/review.json` and restored on reload. That folder
contains its own `.gitignore`, so it never shows up in git. Comments follow their code when it
moves or is edited. If it was edited, the request also quotes the version you commented on; if it is
gone, the request says so. Replying to a resolved thread reopens it.

## The request

Each open thread becomes a numbered section with `path:line`, the quoted code with line numbers
(plus `agentReview.contextLines` of context), and the comments. A comment on part of a line gives its
columns (`path:line:first-last`) and quotes that text. Resolved threads are left out.
The instructions at the top come from `agentReview.preamble`.

## Colours

A thread's title and the bar beside its lines show where it stands: 🟡 open (goes in the next
request), 🔵 answered by the agent (your turn), 🟢 resolved. A thread is marked *outdated* when its
text was removed or rewritten; it may then sit next to unrelated text.

The bar colours are `agentReview.open`, `agentReview.answered` and `agentReview.resolved`. The icons
in the Comments panel belong to VS Code, which only tells resolved from unresolved. If your theme
makes them hard to see, set them in `settings.json`:

```json
"workbench.colorCustomizations": {
  "commentsView.unresolvedIcon": "#d29922",
  "commentsView.resolvedIcon": "#3fb950",
  "editorCommentsWidget.unresolvedBorder": "#d29922",
  "editorCommentsWidget.resolvedBorder": "#3fb950",
  "editorGutter.commentUnresolvedGlyphForeground": "#d29922",
  "editorGutter.commentGlyphForeground": "#3fb950"
}
```

## The agent's answers

The request names a reply file for each comment, `.agent-review/replies/<id>.md`. When the agent
writes there, its text appears in the thread (a resolved thread reopens) and the file is removed.
The status bar shows how many answers are waiting; **Agent Review: Go to next agent reply** walks
through them.

Then reply to send the thread again, with the whole conversation, or resolve it. Answered threads
you did not reply to are left out of the next request. An answer to a thread you deleted cannot be
shown: its file stays in the folder.

## Sending to an agent

Submit lists the agents it can reach, the last one used first:

- **Running in a VS Code terminal:** the agent is told where the request is, at once. Its prompt must
  be empty and waiting: anything typed while it shows a question would answer that question. Not
  available on Windows.
- **In a new terminal:** starts Claude Code or Codex in the workspace, if installed. Add others, or
  options, with `agentReview.agents`, for example `{ "name": "Claude Code", "command": "claude --permission-mode plan" }`.
- **Claude Code panel**, if that extension is installed: the prompt is filled in, press Enter there.
- **Codex panel**, if that extension is installed: it opens and the prompt is copied. Codex does not
  let other extensions fill it in, so paste it there and press Enter. Codex in a terminal needs no paste.

VS Code cannot reach agents in terminals outside it: paste the request there, or point the agent at
`.agent-review/latest.md`.

To always send reviews the same way, without the list, set `agentReview.sendCommand` to a shell command. It runs from the
workspace root with the request on stdin and its path in `$AGENT_REVIEW_FILE`. Examples:

```sh
# Append to a file an agent watches
cat >> ~/inbox/reviews.md
# Hand the file to a CLI agent
my-agent --task-file "$AGENT_REVIEW_FILE"
```

If the command fails, the request is still saved and on the clipboard, and its output is in the
**Agent Review** output channel.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `agentReview.reviewerName` | `Reviewer` | Name shown on your comments. |
| `agentReview.agentName` | `Agent` | Name shown on the agent's replies. |
| `agentReview.preamble` | instructions to address each numbered comment | Text at the top of every request. |
| `agentReview.agents` | Claude Code, Codex | Terminal agents offered on submit. |
| `agentReview.sendCommand` | empty | Shell command run on submit (see above). |
| `agentReview.contextLines` | `0` | Lines of surrounding code quoted before and after each comment. |

## Notes and limitations

- Comments work in files, untitled editors and Git diffs; not yet in notebooks, the output panel or
  other read-only views.
- Saving an untitled editor to a file does not move its comments there: submit first, or comment on
  the saved file.
- A suggestion always replaces whole lines, even when the comment is on part of one.
- In a multi-root workspace, review state lives in the first folder. Files in other folders are
  recorded by absolute path.
- With no folder open (a single file), review state goes to the extension's global storage
  directory instead of `.agent-review`, and files are recorded by absolute path. State saved this
  way is not shared with a folder window: open the folder to see those comments there.
- While a file is open, comments follow each edit. If it changes while closed, a comment is found
  again by its lines and the three lines on each side; when several places match equally well, the
  request says so.

## Develop

```sh
npm install
npm test                      # compile + unit tests
npm run test:vscode           # integration tests in a downloaded VS Code (opens windows)
npm run test:vscode:headless  # same, on a virtual display (needs xvfb-run)
npm run package               # build the .vsix
```

Press F5 in VS Code to launch the extension in a development window.

To release, bump the version and push the tag (`npm version patch && git push --follow-tags`).
The `publish` workflow runs the tests and publishes to the Marketplace through Trusted Publishing.

## License

[Apache-2.0](LICENSE)
