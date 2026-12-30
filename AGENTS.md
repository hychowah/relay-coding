# Coding sessions app instructions

This project connects Relay to Claude Code, Codex and Antigravity. Relay core holds no coding-specific code;
keep all of it here. See `docs/` for settings, the screen and the protocol
surface. It also holds the coding mailbox (`packages/coding-mailbox/`), which has
rules of its own (below).

## Boundaries to keep

These govern the app: everything in `src/` (the server, the screen and the PTY
hosts). The coding mailbox follows its own section.
**+** here includes the graph's New session, which shares its start
(`src/view/session-start.js`).

- Only the user's action on this app's own screen starts a session, sends a
  message, answers an approval, resumes or stops a run, saves a design version
  or changes a setting. No Relay operation and no presentation intent may do any
  of these. Three exceptions: the page assistant and the orchestrator handover below; and another app of
  the user's, listed by name for one workspace in the targets file, may start a
  session in that workspace for something the user marked in that app, even
  hours later, and may stop a session it started. It never starts one in a mode
  that skips approvals, and it never sends a message, answers an approval or
  changes a setting.
- Pressing **Hand over** on this app's own screen lets the app ask that
  project's orchestrator for a handover, start one new session with the
  project's saved choices, and stop the old one once the mailbox shows that the
  new one holds the role. When another session took the role instead, the old
  one stops only on the user's press. Cancel, **Give the role back** and a
  reminder send the old or the new session one fixed message. Automatic
  handover, off until the user turns it on for one project, lets it do the same
  from 80% context until the user turns it off. It never starts a mode that
  skips approvals without the user's press. Each of these messages may resume a
  stopped conversation or restart an idle worker on an earlier build, as the
  screen's send does. These count as the user's send, resume, start and stop
  wherever a rule here names one. A start or stop whose outcome is not known is
  never repeated without the user's press, and one handover never starts a
  second session. The start message is the user's saved text; the app adds only
  its fixed texts, which the screen shows. The rules are in
  `src/orchestrator.ts`. No Relay operation or view context reaches them.
- Turning the page assistant on is the user's permission for the app to start,
  message, stop and replace this one read-only session on a timer. Every other
  start, send and answer still needs the user's own action on the screen. These
  count as the user's start, send, resume and stop wherever a rule here names
  one. It is off until the user turns it on, and Pause stops it at once. One session
  and one message at a time: a check, or a question the user asks it, is saved
  before it is sent, and one whose outcome is not known is never sent again.
  The session has no tools: no
  MCP server, shell, file or messaging tool, and no hooks. Its answer is
  untrusted text. It may offer the words of an answer or a message to one
  session. Those go out only on the user's own press on this app's screen,
  exactly as shown, after a time in which they can undo it. It never approves,
  starts, stops or changes anything, and never alters what an approval shows. No
  Relay operation or view context reaches it.
- The Terminal dock's shell is the user's alone. It opens only from the dock, or
  from the Terminal layout's button and its own open buttons (never by itself on
  a reload or a worktree change), on this app's own screen, as the user's login shell that this app's server starts
  in the code pane's worktree (checked as for code browsing; on this computer only, never on another device), stays open while
  that worktree is shown, and closes when its output stream closes. Its PTY lives
  in a host process of its own (`src/terminal-host.ts`) that starts nothing else,
  so this server and the commands it starts never hold it. It inherits neither
  this app's own settings nor the launcher markers `src/config.ts` lists (agent,
  systemd, terminal multiplexer, Node and npm variables). No Relay operation,
  result or view context reaches a terminal or its output.
- Claude Code's model and effort picker holds the only other PTY.
  `src/claude/claude-picker-host.ts` runs `claude attach <short id>` for one checked,
  idle background worker and one model or effort change the user chose on the
  screen, and starts nothing else. It types only `/model` or `/effort`, the keys
  that reach the chosen row, the key the picker's footer names for this session
  only once the chosen row is selected (only when it offers one, and never a key
  that saves) and the confirmation of Claude Code's own switch notice; it never
  changes the user's defaults. It closes a picker it opened and the attach
  client once the change is confirmed or refused, which leaves the worker
  running. Nothing of that screen leaves the host but a fixed phrase or, when
  the attach client ends before Claude Code drew its own screen (input box or
  picker) and showed only one line (its refusal), that line (at most 300
  characters), shown as text. No Relay operation or view context reaches it.
- Reading a conversation reads its transcript file, found
  only by a checked conversation id, and starts or attaches nothing. For a Claude
  Code background job it also reads the model and effort saved in that job's
  state, checked as for the pin and only on a Claude Code version whose format
  was read (or, for a build whose code cannot be read, observed by hand); nothing
  else of that file leaves `src/claude/claude-retention.ts`. For the page assistant's
  session it also answers whether that job still holds the no-tools settings it was
  started with, yes or no. For any Claude Code
  conversation it also reads the plan Claude Code keeps for it, one file by fixed
  name under the checked id, only in `src/claude/claude-plan.ts`, which never lists
  that folder or reads the agent's other drafts there. Only the
  user's send, resume, stop, answer or setting on the screen acts on one. A model
  or effort change on an idle Claude Code background conversation goes through
  Claude Code's own picker (above).
- A Codex conversation on this computer is reached only through Codex's shared app-server, in
  `src/codex/codex.ts` over `src/codex/codex-rpc.ts`, on a socket checked as this user's
  alone. Only the user's start, send, stop, answer or setting on the screen
  connects to it, and only that starts the daemon (`codex app-server daemon
  start`, in a systemd scope of its own where the user's systemd runs); this app never stops, restarts, updates
  or configures it. Its model list and account usage come from a short-lived
  `codex app-server` of this app's own, over standard input and output, which is
  never asked anything else. A send loads a conversation no Codex program has
  loaded in an explicit policy (below) and joins a loaded one with its own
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
  **Resume**, **Resume and send**, or a model or effort choice, resumes a stopped
  Claude Code conversation under its own id without a prompt, only when Claude Code's fresh
  list does not show it running (a job listed without a process gets a second
  look first), and counts only after a clean exit. A copy that Claude Code starts
  instead is stopped at once; it never gets a message.
  One other send resumes: a **Send** that Claude Code's daemon refuses because an
  idle worker runs an earlier Claude Code build (`ESKEW`) stops that worker, and once
  Claude Code's list no longer shows its process, resumes the conversation the same
  way, once per send. A worker in a turn or at a prompt keeps its run. A resume never
  carries the message; it is delivered only to the worker the resume confirmed. A send delivers only through the selected Claude Code worker’s daemon socket.
  A missing worker or a refused send keeps the draft for the user.
- A workspace on another device (`devices.json`, `src/devices.ts`, `docs/remote-devices.md`) is reached only
  through `src/remote/`, by the user's own OpenSSH with the fixed options in `src/remote/ssh.ts`, to the
  destination the devices file names; nothing from the browser or a Relay operation becomes an SSH argument,
  and a host key that `known_hosts` lacks is never accepted. A remote command is one of that module's fixed
  scripts, with values checked to need no quoting. The one program this app puts on a device is Codex's own
  `codex-exec-server` (with, for Linux, the `bwrap` Codex ships beside it, which runs every command there), of
  this computer's Codex version, copied over SSH into a folder that, like each folder above it up to the home
  folder, is the user's own and closed to others' writes, and each file checked by SHA-256 on the device
  before every start; no sign-in, key, setting or other file of this computer goes there. Nothing connects
  until the user opens the device's workspace or acts on one of its conversations; listings use what was last
  read. A device that cannot be reached is refused with its reason, never replaced by this computer.
  A device's folders are place keys (`<device>:<path>`) wherever the server and screen pass folders. Code
  browsing there keeps the rules here over the worker's calls, with two differences: the executor reads a
  file whole, so its kind and size are checked before and its path after, with no device-and-inode tie to
  what was read (a file that grows past about 6 MiB in between ends the worker's connection); and text search
  in a Git worktree is `git grep`'s own walk there.
- A Codex conversation on a device (only where the device's `agents` allow `codex`) goes only through that
  device's private `codex app-server` in `src/codex/codex-remote.ts`, never the shared one: this app starts it
  on the user's start, send, stop, answer or setting for a conversation there, in an empty folder of this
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
- An Antigravity (`agy`) conversation is read from agy's files and driven only
  through `agy acp`, a child process of this server per conversation it acts on, in
  `src/antigravity/antigravity-acp.ts` over `src/json-rpc.ts`.
  - `src/antigravity/antigravity-transcript.ts` opens two names under agy's data
    folder, by fixed name and a checked conversation id: `conversation_summaries.db`,
    read only (SQLite keeps its `-wal` and `-shm` beside it, as agy does), and
    `brain/<id>/.system_generated/logs/transcript_full.jsonl`; its conversation module
    watches those and the database's `-wal`. It never lists that folder. Reading starts
    and attaches nothing.
  - `agy acp` is spawned with an argument list (`acp`, plus
    `--dangerously-skip-permissions` only for a conversation in Always proceed), never
    a shell. It runs in the conversation's folder, with the service's environment
    without this app's own settings, the launcher markers `src/config.ts` lists and
    npm's `PATH` entries, `~/.local/bin` on `PATH`, and nothing set or removed for
    agy's sign-in.
  - Only the user's start, send, stop or answer on the screen starts one. It closes
    after 10 quiet minutes, once agy's list shows the conversation idle with nothing in
    the background, and a service restart ends it.
  - The server runs two other agy commands, and only these: the model list,
    `agy --output-format=json models`, at server start and for the + form, the
    settings route, an orchestrator's choices and start, and a page's choices, at most once every ten minutes (a minute
    after a failed read); and account usage, `agy --output-format json -p /usage`,
    at server start and for Weekly usage, at most once a minute (a failed read
    included). Each runs one at a time, through one runner in
    `src/antigravity/antigravity-models.ts`, with execFile and an argument list in
    the home folder, with `agy acp`'s environment, standard input closed, a 15 s
    timeout and an output bound. Neither is asked anything else. These reads touch
    no conversation, start no turn and spend no tokens (observed:
    `docs/development.md`). `-p /usage` is agy's prompt mode, so a usage run that
    answers with a conversation id or a turn count above zero is logged as such
    (identifiers only), shows Unavailable, and usage is not run again until the
    server restarts. The reads at start run after the server listens and change
    only what is kept and the usage log; none is retried in a loop.
  - The last good list is kept in `antigravity-kept.json` in the data folder
    (only model ids and labels, and when it was read; nothing of any
    conversation). After a restart the saved list is an ordinary kept list with
    its true age (at most a day). agy's last logged usage reading under a day old
    stands in only until the first read ends (`accountUsage` in `src/usage.ts`).
    A model agy dropped since
    is refused by agy at `session/set_model`, which refuses that send with nothing
    written.
  - Every prompt follows the conversation's recorded mode (`session/set_mode`) and,
    once the user chose one, its recorded model (`session/set_model`, an id from
    agy's list, which the screen shows as a model and an effort); a refused one refuses that send, with nothing written. A
    conversation this app did not start runs in its workspace's mode, never Always
    proceed, else Default, and in the model agy keeps for it. Only the user's
    change on the screen sets a conversation's mode or model, from its next prompt;
    choosing to keep agy's current model clears the recorded one, with no list
    check, and agy keeps the conversation's current model.
    A change into or out of Always proceed also ends this app's process for the
    conversation, and with it anything that process still runs in the background;
    it is refused while that process runs a turn (a send under way included) or
    holds a request. A model or effort change worked out from the recorded model
    is refused when that record changed meanwhile.
  - Files for a start or send use the shared private staging and expiry rules. Give agy
    the staged paths in the text and native media only when supported. Confirm
    against the complete prompt text. Never retry automatically without the files.
  - One send at a time per conversation, from its start until agy answers its
    prompt. A message counts as sent only once agy wrote it to its transcript with the
    same text, or answered its prompt.
  - A queued message is the user's send delayed and may start an `agy acp`
    process. Hold up to ten text messages per conversation. Only a normal turn
    end advances the queue. Stop, interruption or failed or uncertain delivery
    halts it and keeps pending text. Never send twice. A restart clears the queue.
    Stop also cancels a direct Send still being prepared.
  - A message is never written twice by this app: not by a resume, a restart or a
    retry. A second press of the same send is written again only after that send's
    process ended with nothing typed after it.
  - No send is made while agy's list shows another program running the conversation.
  - Hold only the permission requests and questions agy asks that process for its
    conversation. Answer one only with the user's Approve (agy's one-time option,
    never an always option), Deny, reply or decline. Cancel them all only on the
    user's Stop, and drop them when the process ends. Any other request of agy's gets
    a method-not-found error.
  - An approval shows what it asks whole (`cardOf`), its folder included, or offers
    only Deny.
  - Never read, list or open `antigravity-oauth-token`; agy reads its own sign-in.
- The composer's **Keep running when idle** writes Claude's native pin under its
  own pin-file lock, for the checked saved background job, only on a Claude Code
  version whose pin code was read and listed. Another version shows the setting
  greyed out with its version. The sidebar pin is separate.
- A tool permission request from Claude Code's PermissionRequest hook (which the
  user adds to Claude Code's settings by hand; this app never edits them) is held
  in `src/claude/claude-permissions.ts` only for the conversation's own background
  worker in Claude Code's fresh list. Only the user's Approve, Always allow or
  Deny on the screen answers one: allow, allow with Claude Code's own suggested
  rules unchanged, or deny. Never send a changed tool input. Every other request,
  any failure, and a request Claude Code no longer waits on closes with no answer,
  so Claude Code's own prompt decides. The hook command imports only Node's own modules.
- A resume deletes a Claude Code process record (`sessions/<pid>.json` and that
  pid's `.key` files, never read) only on the user's second press, after the
  screen offered it, and only in `src/claude/claude-claims.ts`. The record names the
  checked conversation id, this machine (by a readable, nonempty machine id;
  without one nothing is stale) and another pid namespace that no
  visible process runs in, its own pid, and a start before the computer's; no
  process here has that pid; the file is regular with one link; Claude Code's
  fresh list does not show the conversation running; and the Claude Code
  version's record code was read and listed. The press checks it all again and
  removes only a file still the one checked, keys first.
- Claude Code's daemon control key is read only to send a message, at that
  send, and is never logged, returned or stored.
- The screen's `/api/*` routes refuse any `Sec-Fetch-Site` other than
  `same-origin`, and their writes, like `/_relay/call`, accept only JSON. Never
  add CORS headers. Serve only this app's own host names. This app needs its
  own origin, separate from Relay.
- Check the screen's input once, in `src/server.ts`: a workspace (a configured
  target or an added folder), for the folder browser an absolute path (it lists
  only subfolder names), for adding a folder an existing directory, resolved,
  a conversation id that is a UUID, text that
  is not blank (optional on a follow-up with files) and, sent to a Claude Code
  conversation, does not start with `/` or `!`, sent to or starting an
  Antigravity one, does not start with `/` (and a send comes without a
  question to answer or a resume),
  for **+** and settings to an Antigravity conversation, a model from agy's list
  as split into models and efforts (for settings, or null for agy's own) and an
  effort that model has, sent to agy only as one of agy's own entries; for
  settings, one change at a time,
  for **+** and **Review changes** a
  worktree checked against a fresh `git worktree list` (for **+** in an added
  folder outside git, that folder itself; on a device, that device's list, by place key), for **+** a permission
  mode from the chosen agent's list and files checked as a message's, and for a diff a file
  in that worktree's current change list. Code browsing checks the workspace and
  fresh worktree (or added non-Git folder), normalized relative file/folder path
  and bounded search query here too, and the terminal that worktree, a size
  within bounds and keys as text. File reads and search never follow symlinks,
  expose Git metadata or read Claude's daemon control key,
  including their hard links. Exclude their configured paths even when absent.
  The app's one write into a worktree is the user's **Save version** on this
  app's own screen, on this computer only. It creates `.design/` and
  `.design/.versions/` if absent and one new `<id>.html` and `<id>.json` pair
  under a generated id, through folders opened one by one without following
  links and files created exclusively. On failure it cleans up only files
  it just created. It never overwrites or deletes existing files, stages,
  commits or writes elsewhere. No Relay operation, view context or device
  reaches it.
  Display lookups, such as a session's
  workspace and branch, may use the last listing. The modules behind it trust
  their input.
- A draft's Start and a new session from **+** share one start path, with its
  outcomes. Only a draft's Start updates the draft store. No await between its
  status check and the `starting` save, so a draft starts at most once. Return
  a draft to `draft` only when Claude Code, Codex or Antigravity clearly started
  nothing (for Antigravity: no process started, agy created no conversation, or agy
  refused the first message, its mode or its model, whose process then ends).
- Always send a permission mode explicitly. A Claude Code session always gets
  one, `auto` by default: the **+** form's choice, or for a draft its target's
  mode when Claude Code has that mode. Codex's own configuration may skip
  approvals, so a new Codex conversation gets the **+** form's choice or its
  target's mode, a Codex conversation loaded for a send or setting the policy
  its rollout last recorded, as recorded (one this app cannot pass on as it is,
  or that names only a permission profile, goes back no looser: a profile loads
  in the strictest sandbox it allows, else the user chooses a mode first), else
  its workspace's mode, else `default`. A new Antigravity conversation gets the
  **+** form's choice (**+** without one is refused), or for a draft its
  target's mode when agy has that mode (Always proceed included), else
  `default`; a later send the mode this app recorded for it, the user's change
  on the screen included, else its workspace's agy mode unless that is Always
  proceed, else `default`. A new orchestrator
  gets the mode saved for its project, else its target's, for every agent.
- The embedded report form (`reportForm=1`, `src/view/report-form.js`) is
  this app's own screen. It shows the fixed `$deliver-change` request with
  placeholders for the report id and description, and names the attachments
  and their limits. Only a trusted click on Save & start, Start session or
  folder trust approval asks its Relay parent for one saved report. Check
  origin, source, token, a fresh request id and the evidence. Start through
  `POST /api/sessions` in a local workspace root from the targets file or an
  added folder. Ask for approvals unless the user explicitly chooses another
  mode on this form for this attempt. Only here may the app send an agent
  the saved description, recording and optional screenshot from Relay
  without showing them in this form before Start.
  The form's view context carries only the request id, outcome and, on
  success, the new conversation's agent and id for Relay to save with
  the report and reopen.
- Operations and their results carry no session data: no conversation id,
  title or folder. Outside the report form above, the view context carries
  only a workspace id, a draft id or
  an opened conversation's agent and id, never paths, titles or messages.
  What the agent may read about sessions is decided in a later phase.
- Session text, request text and titles are untrusted. Bound what the agent
  sends, and render all of it as text, or as Markdown with HTML escaped;
  terminal output goes only to xterm. Send exactly the text the user saw.
  Only the report form above may include unseen Relay text and files.
  The page assistant's check, and the question the user asks it, are the other
  exception: they carry text of the user's sessions, statuses and messages that they
  may not have seen, only to the assistant's own session.
  Preview a worktree's HTML file only in an isolated iframe, never in the
  screen's own document. Keep the sandbox empty except in the desktop and
  phone canvas for picking an element of a working file here or on a
  device and for limiting its motion. There only `allow-scripts` is
  permitted. The screen and canvas allow inline script only by the SHA-256
  hash of the app's exact frame script (`src/view/design-frame.js`), run
  before the file. CSS animations and transitions play only in a frame that
  script limits; the app's style sheet turns them off in every other. In
  every frame put the restrictive CSP ahead of all file bytes, block
  workspace scripts and refuse meta refresh.
  On this computer the user's **Download HTML** may offer a working HTML
  file's checked bytes as an `application/octet-stream` Blob, never rendered
  in the app's origin, with only the app's own text and the file name in
  the tab it opens from a frame.
  A pick supplies bounded text from that frame only. Only the user's
  **Send** on the comment card sends it, with their comment, to the chosen
  session of the matching worktree, as one message whose added lines the
  card shows under its heading. It never touches the composer's draft.
  After a failed send, only the user's **Add to draft** puts it there.
- The transcript formats stay in
  `src/claude/claude-transcript.ts`, `src/codex/codex-transcript.ts` and `src/antigravity/antigravity-transcript.ts`, Claude Code's command and daemon channel in
  `src/claude/claude.ts`, its picker in `src/claude/claude-picker.ts` and its permission hook's format in `src/claude/claude-permissions.ts`, Codex's app-server protocol in `src/codex/codex.ts` and `src/codex/codex-rpc.ts`, agy's ACP in `src/antigravity/antigravity-acp.ts`; the page draws only the server's snapshots. Run commands with
  `execFile` and an argument list, never a shell; the user's text is one
  argument. The exceptions are the PTY hosts, each spawned with an argument
  list: `src/terminal.ts` spawns `src/terminal-host.ts`, which starts the user's
  own interactive login shell, and `src/claude/claude-picker.ts` spawns
  `src/claude/claude-picker-host.ts`, which starts `claude attach`, each with an
  argument list; and `agy acp` (above), a device's `ssh` connections to its executor and a device's or the
  page assistant's private `codex app-server` (above), each spawned with an argument list because a
  long-lived stream cannot go through `execFile`, which buffers its output.
  A command that may start an agent's daemon (Claude Code's `--bg`, with `stop`
  through the same runner, and Codex's `daemon start`) goes through `inOwnScope`
  (`src/config.ts`): in a
  systemd scope of its own where the user's systemd runs, so a restart of this
  service leaves that daemon and its sessions running.
- A new session's folder comes only from the targets file, or a folder the user
  added on the screen, and the worktrees git reports for them. Relay operations
  and drafts use only the targets file; an added folder is the screen's alone.
  No folder is ever shown to the agent. The page assistant's session is the one
  exception: it runs in an empty folder of this app's own in the data folder.
- The app reads the mailbox log and never writes it. Reading starts and sends
  nothing, and only an orchestrator's start or handover the user allowed (above)
  acts on what it says. The page assistant's check (above) may also be sent because
  of what it says. Only `src/mailbox-log.ts` reads it, by the tables' contract (Coding
  mailbox, below), and bounds its text. What the user answered, dismissed or put
  off in the graph is kept in this app's own data.
- A file a session showed is served only by its id, through
  `src/mailbox-log.ts`, as an attachment that is never a page of this origin,
  and drawn only in the viewer (`src/view/file-viewer.js`): HTML as in Design's
  plain preview, a PDF by pdf.js as canvases only, with no script, form or link
  of the file. pdf.js's worker may load only this app's own scripts. A path
  in a reply's link is served only when the user presses the link, as the same
  attachment to the same viewer. The server finds the root, the conversation's
  own worktree or added folder on this computer, and reads by the code
  browser's rules. No link or image in a reply leads to this app's own address.
  No Relay operation, view context, recording or assistant check carries a
  file, its path, name or title.
- Every good account usage reading is logged for good in `usage-log.jsonl` in
  the data folder: only the figures the screen shows (fields in
  `docs/setup.md`), nothing of any conversation. Logging never starts a read.
- Keep machine paths, addresses and personal details out of tracked files.
  `targets.json`, `devices.json`, `data/` and `build/` stay local.

## Coding mailbox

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
  never deleted) and each repository's orchestrator. Other programs may read them;
  only the mailbox writes them. Change them only by addition, because mailboxes of
  different ages share the file. A session is always the one its provider names,
  never one from a tool's input. A log that cannot be written never stops, repeats
  or changes a delivery between sessions; a start, or a message to an orchestrator,
  needs it and is refused without it. All text in it is untrusted and private.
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
  The page assistant's session, as its saved job's no-tools settings show, is refused.
- Codex: delivery goes only through `src/codex/codex-delivery.ts`. It connects
  to the socket the mailbox names (`CODING_MAILBOX_CODEX_SOCKET`, else under
  `$CODEX_HOME`) only after the app's private-socket check, and never starts
  the daemon. A conversation a Codex program has loaded takes the message as it
  is, with its own settings. One no Codex program has loaded is loaded only in
  the policy its rollout last recorded, mapped as the app maps it
  (`fromRecord`); where the app would load it in another policy or have the
  user choose a mode first, nothing is sent. A conversation whose rollout says
  it ran on another device is refused: the shared app-server would run it here.
  So is the page assistant's, by the originator in its rollout.
  Codex's own requests go unanswered.
- Antigravity: the mailbox runs `agy --input-format stream-json` (not
  `agy acp`, and without `--dangerously-skip-permissions`) in a worker process
  of its own per conversation, and agy's own prompts decide approvals.
- Its code reaches `src/` only through those two delivery modules, and nothing
  in `src/` imports it (the structure check enforces both).
- Its tests use the repository's stand-ins only (`tests/claude-stand-in.ts`,
  `tests/codex-stand-in.ts`, a stand-in `agy`) and a mailbox folder of their own.
  Never run its live test
  (`CODEX_MAILBOX_LIVE=1`) or point it at a real session without the user.

## Working rules

- Read [the architecture map](docs/architecture.md) before adding code and use
  it to choose where the code belongs.
- The pre-commit hook runs the structure check. It fails only on a broken rule
  in `tools/structure.json`: an import that crosses a boundary in the map, or a
  native form in `src/view/`. Fix the code, never allow it.
- Never split or move code because a file is long. Restructure where a change
  costs too much: one decision kept in several places, files that always
  change together, a file whose parts change for different reasons, repeated
  fixes in one area. The check's note about a large file is a reason to look.
- Build the smallest thing a current requirement needs.
- Test with a stand-in `claude` command, a stand-in Codex daemon
  (`tests/codex-stand-in.ts`), a stand-in `agy acp` (`tests/agy-stand-in.ts`), a synthetic agy store (`antigravityStore` in `tests/fixture.ts`)
  and stand-in devices (`tests/remote-stand-in.ts`: `ssh`, Codex's executor and a device's private app-server).
  Never point tests at a real Claude Code, Codex, agy, session, SSH host or device, and say which behaviour is verified only against
  the stand-ins.
- Keep the README for people on GitHub: what the app does, led by the graph, one
  worked example of orchestration, and a quick start. Its pictures come only from
  `node tools/screenshots.ts`, with invented projects. Put screen behaviour in `docs/using.md`, routes in `docs/api.md`,
  settings in `docs/setup.md` and test and verification notes in
  `docs/development.md`.
- Run `npm test` and `npm run check` before handing work over. Both also run
  the coding mailbox's own tests and type check.
- After merging a worktree's branch into `main`, remove the merged worktree
  and tell its session agent the merge is complete. Include the merge commit.
