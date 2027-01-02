# Coding mailbox

A local MCP server that sends messages directly into Codex, Claude Code, Antigravity and OpenCode conversations by provider and session ID. Any of these sessions can be a worker or an orchestrator, an OpenCode session once you add its plugin. Each client launches a stdio process. All of them share one private SQLite mailbox. It logs the messages between sessions, and holds each session’s status, its open questions to the user, each repository’s orchestrator, the files its sessions showed the user, and the clients’ asynchronous notes. Once the user registers the server, a session can post or check its inbox from any working directory.

## Install for your user account

Use Node 24.9 or later in the 24.x series on Linux, WSL 2 or macOS. From the repository root, install the app’s dependencies, which its Claude Code and Codex delivery needs, and the mailbox package, then register the MCP server.

```sh
npm ci
cd packages/coding-mailbox
npm ci
server="$PWD/src/mailbox-mcp.ts"
node_bin="$(command -v node)"
mailbox="$HOME/.local/state/coding-mailbox"
claude mcp add --scope user --transport stdio coding-mailbox -- "$node_bin" "$server" "$mailbox" claude codex
codex mcp add coding-mailbox -- "$node_bin" "$server" "$mailbox" codex claude
agy mcp add coding-mailbox "$node_bin" "$server" "$mailbox" antigravity codex
```

From another directory, run `claude mcp get coding-mailbox` and `codex mcp get coding-mailbox` to inspect the registrations. Open fresh provider sessions to pick up the tools.

### OpenCode

OpenCode does not tell an MCP server which session calls it, so there the mailbox is a small plugin, which starts the same server. You add it yourself. In the same shell as above, print its entry:

```sh
node -p 'JSON.stringify([url.pathToFileURL("src/opencode-plugin.ts").href, { command: [...process.argv.slice(1), "opencode", "claude"] }], null, 2)' "$node_bin" "$server" "$mailbox"
```

Put what it prints into the `plugin` list of `~/.config/opencode/opencode.json`, so that the file has `"plugin": [` the entry `]`, beside plugins you already have. Do not also add the mailbox under `mcp`: there it cannot know the session and refuses every call. Then open OpenCode again. The coding sessions app’s own OpenCode server takes the plugin when it next starts: it stops by itself after 10 minutes in which nothing ran or waited, and starts again with your next message. When you start an OpenCode orchestrator there and the plugin is missing, the app restarts a server at rest and looks again.

With a plugin in its settings, OpenCode first downloads a package of its own, `@opencode-ai/plugin`, and waits for it. Without internet that first start can take over a minute.

**Check it.** Ask a new OpenCode session “Post your status to the coding mailbox.” The status shows in the coding sessions app’s graph. When the session says that it has no such tool, the mailbox did not start. OpenCode goes on without it and does not say so on its screen. Run `opencode --print-logs` and look for `coding-mailbox` or `opencode-plugin.ts` in what it prints: the line gives the reason, such as a wrong path to Node.

The tools carry the names `coding-mailbox_send_to_session` and so on, and OpenCode’s `permission` settings apply to them by these names. A subagent cannot use them. It was tried with OpenCode 1.18.32: on 2026-12-31 one real message went each way between an OpenCode session and a Claude Code session. An OpenCode orchestrator was tried only with stand-ins.

## Send a message to a session

In any of these agents, ask “Send the review to Claude session `<uuid>`” or “Reply to Codex session `<uuid>`.” All of them have `send_to_session`. Pass the recipient’s provider, full session ID and the text. Existing calls that omit `provider` address Codex.

```json
{"provider":"claude","sessionId":"<worker UUID>","body":"Please review the empty state."}
```

Both `send_to_session` and the shell helper accept up to 32,000 characters (Unicode code points) per message or reply. The mailbox adds the sender and reply instructions after checking this limit.

The worker sees “Sent by …” with the provider and session UUID followed by the message in its existing conversation. The footer gives the return address and original message ID. To reply, call the same tool with the return address, reply text and `inReplyTo` set to that message ID.

| What the sender sees | Meaning |
| --- | --- |
| `status: "accepted"`, message ID and recipient | The provider accepted the text. A Codex receipt includes a turn ID. Claude and OpenCode report `sent` or `queued`. |
| A reply from the expected worker referencing the original message ID | The worker acknowledged the message. The reply body carries its response. |
| `status: "waiting"` and `orchestrator:<project>` | The project has no orchestrator now. The next one finds the message. |
| `status: "recorded"` and a reason | A `wait` sent with `resume: false` did not arrive. It is in the log and counts. |
| `delivery_failed` and the recipient | Delivery failed before the provider accepted the text. The reason identifies the problem. |
| `delivery_unknown` and the message ID | The provider may have received the text. Check the conversation before retrying. Each send creates a new message ID. |

**Kinds.** Set `kind` to say what a message is: `request`, `brief`, `hand-back`, `findings`, `question`, `answer`, `wait`, `merged` or `note`. The recipient sees it beside the message ID. Without one, a reply counts as `answer` and anything else as `note`. An `answer` closes the `request` or `question` it replies to. When one was settled in another way, the orchestrator it was sent to can close it with `close_message`, which tells the sender nothing. A `brief`, `hand-back` or `findings` stays open until the next step: a `hand-back`, `findings` or `merged`. `findings` say what the recipient must fix in work it handed back, so those to an orchestrator stay open only when it handed work to their sender, until that is merged, or got them before it took the role. To tell your orchestrator what you found, send a `note`. To say that you have a message and will deal with it later, send `wait`, which leaves it open. An orchestrator also sends `wait` when a session has nothing to do until the orchestrator writes again. That counts however its delivery ends: with `resume: false`, a stopped session stays stopped, and the answer is `recorded`.

**The log.** Every message between sessions, including the brief of a started session and a handover, is kept for 30 days in the private mailbox, with its text, sender, recipient, kind and how the delivery ended. If the log cannot be written, the message still goes out once, and its receipt says so in `notLogged`.

**Stopped workers.** A send tries the running recipient first. If the worker is stopped, the mailbox reopens the same saved conversation and sends the message there. A Codex conversation reopens only in the permission policy its saved session last recorded; when that policy cannot be passed on as recorded, or none is recorded, nothing is sent. Set `"resume": false` in the MCP call or pass `--no-resume` to the shell helper for live-only delivery. The bridge addresses the exact saved UUID and checks the provider’s confirmation before reporting acceptance. An approval or question pending in a worker stays under that provider’s control.

**Claude Code.** Use a background worker as the recipient. A foreground Claude terminal can send messages. To receive there through Relay, run `/bg` in that terminal first. The bridge delivers through the Relay app's own Claude Code delivery module (`src/claude/claude-delivery.ts` in this repository), as the screen sends. A worker left on an earlier Claude Code build after an update is restarted once when it is idle. The mailbox looks for `claude` on the inherited PATH, then in `~/.local/bin`. Set `CLAUDE_PATH` to select a specific executable. The MCP subprocess inherits its Claude sender ID at startup, then drops the providers' session variables, so the `claude` commands it runs are not part of the sender's session. After `/clear`, reconnect coding-mailbox before sending from the new conversation. [Claude session identity](https://code.claude.com/docs/en/env-vars)

**Codex.** Use sessions on the same local app-server daemon. The bridge uses the sender ID supplied with the MCP call. The default destination is the Unix control socket under `$CODEX_HOME/app-server-control` (normally `~/.codex/app-server-control`). For a custom daemon, set `CODING_MAILBOX_CODEX_SOCKET` in the MCP launch environment. The mailbox connects only to a socket owned by your user, closed to others, in a folder only you can write, as the Relay app does. A conversation another Codex program has open keeps its own settings. A conversation that runs on another device (started from the Relay app's coding sessions screen) is refused, because this daemon would run it on this computer; send to it from that screen.

**OpenCode.** Use `{"provider":"opencode","sessionId":"ses_…"}`, with the ID exactly as written, because upper and lower case differ. The coding sessions app sends the message, so it must run; it listens on `opencode.sock` in the mailbox folder. `sent` means that OpenCode has the message, and `queued` that the app saved it and sends it once the session can take it. The user can hold or remove a queued message, or it can stop there, and the sender does not hear of it. A new message is refused while the session's messages are stopped, or when 20 already wait. The shell helper refuses to run inside OpenCode, because it cannot tell which session it is in. Sessions that started before this version cannot address OpenCode: open a fresh one.

### Antigravity workers

To send **from** Antigravity, use `send_to_session` in a fresh `agy` conversation. The MCP request supplies the current conversation UUID. If using the shell helper, use `--from antigravity` in the agent’s shell.

To receive reviews **in** Antigravity, start a worker in its project directory and give its printed UUID to the orchestrator:

```sh
node /path/to/relay-coding-sessions/packages/coding-mailbox/src/antigravity-worker.ts "Wait for a review."
```

The worker owns one local `agy` process and writes incoming reviews to its native streaming input. Send with `{"provider":"antigravity","sessionId":"<printed UUID>","body":"Review the change."}`. Acceptance requires a completed user-input event from that UUID. The worker sends its final text back to the original sender with the request ID. In reply to an open `brief` or `findings` it counts as a `hand-back`, in reply to an open `hand-back` as `findings`, and otherwise as an `answer`. Incoming replies end the exchange. This adapter uses the installed `agy` executable directly.

For an existing local conversation, finish any active work, close the original client, and send to its UUID. This starts a worker for the saved UUID in its original workspace. It closes after 60 seconds idle. Receiving live input requires a mailbox worker. The saved-session lookup uses agy’s local CLI store. [Antigravity conversation IDs](https://antigravity.google/docs/cli/commands/resume/)

Set `CODING_MAILBOX_DIR` on the worker and shell helper when the MCP registration uses a custom mailbox directory. The default is `~/.local/state/coding-mailbox`. The worker searches the inherited PATH, then `~/.local/bin`, including when an MCP client resumes a session. Set `AGY_PATH` to select a specific executable.

**Sessions with an older MCP tool list** can use the helper from their agent shell. Supply the review or reply on stdin.

```sh
node /path/to/relay-coding-sessions/packages/coding-mailbox/src/session-message.ts "claude:$worker_id" < review.txt
node /path/to/relay-coding-sessions/packages/coding-mailbox/src/session-message.ts "codex:$orchestrator_id" "$message_id" < reply.txt
node /path/to/relay-coding-sessions/packages/coding-mailbox/src/session-message.ts --no-resume "claude:$worker_id" < follow-up.txt
node /path/to/relay-coding-sessions/packages/coding-mailbox/src/session-message.ts --kind hand-back "orchestrator:$project" < hand-back.txt
```

The helper takes the sender ID from the provider environment. When a nested shell has multiple provider IDs, select the current provider with `--from codex`  , `--from claude` or `--from antigravity`. A bare recipient UUID keeps the existing Codex CLI behavior.

## Coordinate the sessions of a repository

One session can be the orchestrator of a repository. The others do one change each and hand it back. The tools work in any session of the four agents (OpenCode with its plugin), except that `start_session` always starts Claude Code.

| Tool | What it does |
| --- | --- |
| `claim_orchestrator` | Makes the calling session the orchestrator of its repository. The session passes `repository`, the path it works in, and the claim is refused when the mailbox finds it in another one. While another session holds the role, the claim is refused unless it passes `replace`. |
| `release_orchestrator` | Gives up the role with a handover text, which the next orchestrator reads first. |
| `read_open_messages` | Lists the messages to the session, or to the role it holds, that still need a reply. `unconfirmed` marks one whose delivery was never confirmed. |
| `close_message` | Closes a `request` or `question` to the orchestrator that was settled in another way. Nothing is sent, and its sender’s session stays as it is. The log keeps who closed it and when, for 30 days. |
| `start_session` | Starts a Claude Code background session with a brief, in an existing worktree of the orchestrator’s repository. |
| `post_status` | Replaces what the session says about itself: its purpose, steps and decisions. |
| `ask_user` | Records a question to the user, with up to four choices and up to five files to show with it. It stays open until the session closes it. |
| `show_file` | Shows the user a file in the session’s conversation, on the app’s screen (below). |
| `remove_file` | Takes back a file the session showed. |
| `close_question` | Closes one of the session’s own questions. |

**Showing a file.** `show_file` takes a full `path` and a `title`, and `ask_user` takes the same in `files`. The mailbox copies the file at once into its private folder, so later changes to the original do not matter. It accepts PDF, PNG, JPEG, GIF, WebP and HTML up to 32 MiB, and Markdown (`.md`, `.markdown`) and text (`.txt`, `.log`) up to 512 KiB, when the contents agree with the name. The file must be in a worktree of the session’s repository, reached without a symbolic link. For any other file, the refusal names a private folder of the session’s own to copy it to. Pass an earlier file’s ID as `replaces` to put a corrected one in its place.

The user can open a file for one day. With a question, that day starts when the session closes the question. The mailbox deletes its copy then, at its next hourly check, while any session’s mailbox runs. A question that is never closed, because its session never came back, keeps its files and their share of the 2 GiB. It never deletes the original, also not one copied to the session’s own folder. A session holds up to 30 files and 256 MiB, and all sessions 2 GiB. When these are full, a new file is refused and none is dropped. The rule of place keeps a session from naming a private file directly. It does not stop an agent that copies one to an accepted place first. Codex, Antigravity and OpenCode do not tell the mailbox which folder a session works in, so there the repository is the one the mailbox process was started in.

**The orchestrator’s address.** Send to `orchestrator:<project>` instead of a session UUID, and the message reaches whoever holds the role. `<project>` is the repository’s folder name, or its full path when two projects share a name, or for another repository that never had an orchestrator. A linked worktree counts as its main repository. A repository that keeps its Git data in a separate folder goes by its working folder, where git can tell which that is. The working folder’s full path always reaches it, and the path or name of the Git folder still reaches it. A message from an orchestrator gives this address for the reply, so a reply after a handover reaches the next one. While nobody holds the role, the receipt says `waiting` and the next orchestrator finds the message, if it claims the role within the 30 days. A role belongs to the repository that the session was started in.

**Starting a session.** Only an orchestrator can start one. The session runs in permission mode `auto`, and a folder Claude Code does not trust yet is refused; run `claude` there once to accept it.

| `status` from `start_session` | Meaning |
| --- | --- |
| `started`, with the session’s address | Claude Code lists the session, or the session has reported itself. |
| `unknown` | A session may be running. Check Claude Code’s list before you start another one. |
| An error | Nothing was started. The reason says why. |

Pass the ID of the message that asked for the work as `request`. Asking again for the same request returns the first session. The brief carries a start ID, which the new session passes to `post_status` with its first status. Any other session that uses the ID, such as a subagent given the brief, is told to stop.

### Optional skills

Two short skills say which tool to call and when: [`mailbox-worker`](skills/mailbox-worker/SKILL.md) for a session that does one change, and [`mailbox-orchestrator`](skills/mailbox-orchestrator/SKILL.md) for the one that coordinates. The tool descriptions already hold the basic rules, so the mailbox works without them. If you have skills of your own for this work, use those or this pair in a session, not both.

To install them for Claude Code, copy both folders, then ask for a skill by name in a new session:

```sh
mkdir -p ~/.claude/skills
cp -R /path/to/relay-coding-sessions/packages/coding-mailbox/skills/mailbox-* ~/.claude/skills/
```

## Exchange a Claude Code–Codex mailbox note

In Claude Code, ask “Post a coding-mailbox note in thread `review-42` with key `request-1` asking Codex to review commit abc123.” In Codex, ask “Check the coding-mailbox inbox for `review-42` and post your findings in the same thread.” Claude can check for the reply on its next turn.

- `post_message(thread, key, body)` delivers to the peer named in the launch configuration. Reuse the same key for a retry. A different body needs a new key. Messages hold up to 4,000 characters (Unicode code points).
- `read_inbox(thread, after?)` reads up to five incoming messages. Pass the returned `nextAfter` to continue. Each reader keeps its own cursor.

All sessions configured with the same role can read that role’s incoming messages. Agree on a distinct thread per task. Delivery to the mailbox is immediate. An agent reads the note when it calls the inbox tool.

## Checks

From `packages/coding-mailbox`, `npm test` launches separate MCP clients against a temporary mailbox and verifies delivery, retries, isolation, pagination and input checks. It checks Claude delivery through the Relay app's own code against the repository's stand-in `claude` command and daemon, Codex delivery against its stand-in app-server, and exercises two Antigravity workers with a stand-in CLI, including a lost acknowledgement. It also checks the log, the orchestrator role, session starts, statuses, questions and the files shown to the user, with Claude Code sessions on the same stand-ins, and OpenCode’s plugin in Node against the real mailbox process. `npm run check` runs TypeScript over the package and the app code it imports. The repository's root `npm test` and `npm run check` run both. With Codex installed, `CODEX_MAILBOX_LIVE=1 npm test` also starts an isolated app server on a private Unix socket, opens two independent conversations, calls the MCP tool from each client and verifies receipt, correlated reply, unreachable IDs, live-only delivery and automatic resume. This test needs no model credentials.
