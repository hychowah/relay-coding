# Coding mailbox rules

The [root guide](../../AGENTS.md)'s Working rules apply here too. Its Boundaries to keep govern the app, not the mailbox.

`packages/coding-mailbox/` is a stdio MCP server that coding agents launch
themselves, apart from the app. Its private SQLite mailbox keeps notes between
agents, and the record of their sessions (below). Its `send_to_session` (or its helper
`session-message.ts`, run from an agent's shell) delivers a message into
another agent's conversation by id, as a user message prefixed "Sent by
<agent> session <id>". Only an agent's call does this, never a Relay operation.
It may resume a stopped conversation to deliver, unless the call asks for
live-only delivery.

- Its `start_session` may start a Claude Code background session, only on the call
  of the session that holds the orchestrator role of a repository, in one of that
  repository's worktrees as a fresh `git worktree list` gives them. It goes only
  through `startSession` in `src/claude/claude-delivery.ts`: always mode `auto`,
  and a folder Claude Code does not trust is refused, never trusted here. A request
  starts at most one session, and an unconfirmed start is never repeated. A start ID
  ties the brief to the one session that was started for it.
- `packages/coding-mailbox/src/message-log.ts` holds the tables of the record and
  their contract: every message between sessions with its text and how its delivery
  ended (30 days), each session's status, its questions to the user (an open one is
  never deleted), the requests and questions an orchestrator closed without an
  answer (30 days) and each repository's orchestrator. Other programs may read them;
  only the mailbox writes them. Change them only by addition, because mailboxes of
  different ages share the file. A session is always the one its provider names,
  never one from a tool's input. A log that cannot be written never stops, repeats
  or changes a delivery between sessions; a start, or a message to an orchestrator,
  needs it and is refused without it. All text in it is untrusted and private.
- A `wait` counts however its delivery ended, as `merged` does: a live-only one
  that does not arrive answers `recorded`, not an error, and the app takes it as
  said.
- `session-files.ts` alone keeps files a session shows the user: a private copy
  made at the call, of a regular file reached without a link, in a worktree of
  the caller's repository or the session's own folder under the temporary
  folder, of a listed type checked against its bytes, within its limits. It
  guards against naming a private path, not against an agent that copies one. A
  file can be opened for a day, and an open question keeps its files; a full
  store refuses a new file and drops none.
- Claude Code: delivery goes only through `deliver` in
  `src/claude/claude-delivery.ts`, the operation the screen's send uses, with
  the same rules: a resume without the message, delivery only to the worker the
  resume confirmed, one restart of an idle worker on an earlier build (also
  for live-only delivery, as the screen's Send does), and a message never sent
  twice by one call. Its sends are not queued with the screen's for the same
  conversation (a known gap). The mailbox reads its sender from the environment
  at start, then drops the providers' session variables (`CLAUDECODE`,
  `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_ENTRYPOINT`, `CODEX_THREAD_ID`,
  `ANTIGRAVITY_CONVERSATION_ID`), so the `claude` commands it runs are not part
  of the sender's session.
  An old session of the page assistant, which the app no longer has, is refused, as its saved job's no-tools settings show.
- Codex: delivery goes only through `src/codex/codex-delivery.ts`. It connects
  to the socket the mailbox names (`CODING_MAILBOX_CODEX_SOCKET`, else under
  `$CODEX_HOME`) only after the app's private-socket check, and never starts
  the daemon. A conversation a Codex program has loaded takes the message as it
  is, with its own settings. One no Codex program has loaded is loaded only in
  the policy its rollout last recorded, mapped as the app maps it
  (`fromRecord`); where the app would load it in another policy or have the
  user choose a mode first, nothing is sent. A conversation whose rollout says
  it ran on another device is refused: the shared app-server would run it here.
  So is an old one of the page assistant, which the app no longer has, by the originator in its rollout.
  Codex's own requests go unanswered.
- Antigravity: the mailbox runs `agy --input-format stream-json` (not
  `agy acp`, and without `--dangerously-skip-permissions`) in a worker process
  of its own per conversation, and agy's own prompts decide approvals.
- OpenCode: delivery goes only through `src/opencode/opencode-delivery.ts`,
  which hands the message to the running coding sessions app over a private
  socket in the mailbox's folder. Without the app nothing is sent. An OpenCode
  ID keeps its upper and lower case. The text offers no shell helper, and the
  helper refuses to run inside OpenCode, because it cannot know the session.
- OpenCode's plugin (`src/opencode-plugin.ts`) runs inside OpenCode and imports
  only Node's own modules. A session's id comes only from it, beside a call's
  input and never in it. Before each call it asks OpenCode's own rules and shows
  them the whole input. It refuses a subagent, sends nothing for a turn that was
  stopped, and never repeats a call by itself.
- Its code reaches `src/` only through those three delivery modules, and nothing
  in `src/` imports it (the structure check enforces both).
- Its tests use the repository's stand-ins only (`tests/claude-stand-in.ts`,
  `tests/codex-stand-in.ts`, a stand-in `agy`) and a mailbox folder of their own.
  Never run its live test
  (`CODEX_MAILBOX_LIVE=1`) or point it at a real session without the user.
