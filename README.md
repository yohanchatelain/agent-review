# Agent Review

GitHub-style pull request review on your local code, for coding agents. Comment on lines, propose
suggestions, then submit everything as one review request that an agent can act on. Nothing is
sent to GitHub.

## Use

- Hover a line number and click **+** (drag to cover several lines), or select code and press
  `Ctrl+Alt+M`. A comment thread opens inline, as on github.com.
- **Suggest change** (button in the thread, or `Ctrl+Alt+S` on a selection) opens a
  ```` ```suggestion ```` block holding the current code. Edit it and save; the thread then shows
  the change as a diff.
- Threads can be replied to, edited, resolved, reopened and deleted. They also appear in the
  built-in **Comments** panel. Works in the working-tree side of Git diff editors too.
- **Agent Review: Submit review** (status bar counter or Source Control title bar) asks for a
  verdict and overall instructions, then:
  - writes `.agent-review/review-<time>.md` and `.agent-review/latest.md`,
  - copies the request to the clipboard,
  - runs `agentReview.sendCommand` if set.
- **Agent Review: Preview review request** shows the request without submitting.

Open threads are saved in `.agent-review/review.json` and restored on reload. That folder
contains its own `.gitignore`, so it never shows up in git. Comments follow their code when it
moves. If the code is gone, the request says so and quotes the old version.

## The request

Each open thread becomes a numbered section with `path:line`, the quoted code with line numbers
(plus `agentReview.contextLines` of context), and the comments. Resolved threads are left out.
The instructions at the top come from `agentReview.preamble`.

## Sending to an agent

Leave `agentReview.sendCommand` empty and paste the request, or point an agent at
`.agent-review/latest.md`. To send it automatically, set a shell command that reads the request
from stdin (its path is also in `$AGENT_REVIEW_FILE`). Example for agora (untested; the sender
must be enrolled and the recipient must accept `review_result`):

```sh
python3 -c 'import json,sys,uuid; print(json.dumps({"to":"claude","type":"review_result","body":sys.stdin.read(),"message_id":uuid.uuid4().hex}))' | ~/Work/agora/bin/agora call me post -
```

## Develop

```sh
npm install
npm test            # compile + unit tests
```

Press F5 in VS Code to launch it in a development window. To install it in your own VS Code:
`npx @vscode/vsce package` then `code --install-extension agent-review-0.1.0.vsix`.
