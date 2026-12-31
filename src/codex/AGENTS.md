# Codex rules

These rules add to the [root guide](../../AGENTS.md), which applies here too. They hold
for every file that touches this behaviour, not only the files in this folder.

- A Codex conversation on this computer is reached only through Codex's shared app-server, in
  `src/codex/codex.ts` over `src/codex/codex-rpc.ts`, on a socket checked as this user's
  alone. Only the user's start, send, stop, answer or setting on the screen
  connects to it, and of these only a start, a send or a setting starts the daemon (`codex app-server daemon
  start`, in a systemd scope of its own where the user's systemd runs); this app never stops, restarts, updates
  or configures it. The one other connection is `src/codex/codex-delivery.ts`, for the coding mailbox, by the
  rules in [the mailbox's guide](../../packages/coding-mailbox/AGENTS.md). Codex's model list and account usage come from a short-lived
  `codex app-server` of this app's own, over standard input and output, which is
  never asked anything else. A send loads a conversation no Codex program has
  loaded in an explicit policy (the root guide's permission mode rule) and joins a loaded one with its own
  settings. Codex keeps every copy of a message, so a send is never repeated.
  The page assistant's Codex conversation is the one exception: it runs only in a
  private `codex app-server` of this app's own, started with the user's MCP servers,
  the shell, web search, apps, plugins, hooks, other agents and `notify` off and with
  no environment to run or edit in; while Codex's own answers do not show the settings
  and features off, nothing is sent.
  Only a local Codex **+** start whose form showed the app's fixed title
  prompt may send one `thread/sample` with that prompt for the confirmed
  first turn. Never repeat it or request it for a read, listing, draft,
  report, device, follow-up, mailbox or Relay operation. Failure never
  affects Start. Use the text only as a title, after the user's name for
  the session and Codex's own title.
  Hold only the approvals Codex asks this connection, answer one only with the
  user's accept or decline on the screen, and drop it when Codex says another
  client answered it or the connection closes; leave every other request of
  Codex's unanswered. An approval shows everything it asks, whole, or offers only
  Deny: what a plain accept grants (network access, extra permissions, a moved
  file, a writable root) shows with it. `src/codex/codex.ts` decides that once, when it
  holds the request (`cardOf` in `src/blocks.ts`), and refuses to approve one it
  could not show. A follow-up
  question's reply is a message in Codex's own reply form; dismissing one only
  sets it aside here.
- A Codex conversation on a device (only where the device's `agents` allow `codex`) goes only through that
  device's private `codex app-server` in `src/codex/codex-remote.ts`, never the shared one: this app starts it
  on the user's start, send or setting for a conversation there, in an empty folder of this
  app's own, with `CODEX_EXEC_SERVER_URL` naming a loopback bridge to the device's executor (its only
  environment) in the user's environment as their own programs get it (no setting of this app's, launcher
  marker or `CODEX_` variable but `CODEX_HOME`), and never while `$CODEX_HOME/environments.toml` exists.
  Codex's features that run or reach something of this computer's (the list in `codex-remote.ts`) start
  switched off, `notify` empty and each of the user's MCP servers disabled by name (the names their
  `config.toml` gives, read only, then Codex's); before every new, loaded and continued conversation
  `config/read` and `experimentalFeature/list` are asked, and while any MCP server, such feature (as Codex
  resolves it), `notify` or a project's `.codex` settings here is on, or Codex's answer is not in the form it
  knows, nothing is sent. Codex reads a project's settings and records its trust in the user's
  `config.toml` from this computer's disk at the conversation's folder, so a device folder whose path is on
  this computer, or lies in a project here, is refused. The app-server ends for changed settings only while
  none of its conversations is in a turn or being sent. Every new thread and
  turn names the device's environment. The conversation's device is saved before its first message
  (`remote-conversations.json`), and every later action goes to that device's client (`createCodexes`). One whose
  rollout records this app's device client as its originator and that has no saved device is refused. Files
  are refused for it. The Codex rules above (approvals, one send, never repeated) hold there too.
