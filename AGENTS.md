# Coding sessions app instructions

This project connects Relay to Claude Code, Codex, Antigravity and OpenCode. Relay core holds no coding-specific code;
keep all of it here. See `docs/` for settings, the screen and the protocol
surface. It also holds the coding mailbox (`packages/coding-mailbox/`), which has
rules of its own.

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
  (`tests/codex-stand-in.ts`), a stand-in `agy acp` (`tests/agy-stand-in.ts`), a synthetic agy store (`antigravityStore` in `tests/fixture.ts`),
  a stand-in `opencode` (`tests/opencode-stand-in.ts`), a synthetic OpenCode database (`opencodeStore` in `tests/fixture.ts`)
  and stand-in devices (`tests/remote-stand-in.ts`: `ssh`, Codex's executor and a device's private app-server).
  Never point tests at a real Claude Code, Codex, agy, OpenCode, session, SSH host or device, and say which behaviour is verified only against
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

## Read before you change

Each part below has a guide with rules that must hold. Neither Codex nor Claude
Code loads them all when it starts here (Claude Code adds one only when it reads a
file in that folder), so open and read the whole guide before you plan, change or
review anything that touches its part, wherever the code is (`src/server.ts`,
`src/orchestrator.ts`, `src/view/` and the tests included). A change that touches
several parts needs each of their guides.

| What you touch | Read first |
|---|---|
| Claude Code: starting, sending, resuming or stopping, the model and effort picker, permission requests, process records, the daemon control key | [src/claude/AGENTS.md](src/claude/AGENTS.md) |
| Codex: the shared app-server, its model list and account usage, sends, approvals, questions, title requests, conversations on a device | [src/codex/AGENTS.md](src/codex/AGENTS.md) |
| Antigravity: agy's files, `agy acp`, models, usage, modes, queued messages, permission requests | [src/antigravity/AGENTS.md](src/antigravity/AGENTS.md) |
| OpenCode: its database, this app's own `opencode serve`, modes, sends, approvals and questions, a session busy in another program | [src/opencode/AGENTS.md](src/opencode/AGENTS.md) |
| Another device: `devices.json`, SSH, the executor, files and code browsing there | [src/remote/AGENTS.md](src/remote/AGENTS.md) |
| The coding mailbox, any code that reads its log, and the three modules it delivers through (`src/claude/claude-delivery.ts`, `src/codex/codex-delivery.ts` and `src/opencode/opencode-delivery.ts`) | [packages/coding-mailbox/AGENTS.md](packages/coding-mailbox/AGENTS.md) |

Put a new rule for one part in that part's guide, and a rule for the whole app
here. Keep this file, together with any one of those guides, under 32 KiB: Codex
stops reading there by default.

## Boundaries to keep

These govern the app: everything in `src/` (the server, the screen and the PTY
hosts). The coding mailbox follows its own guide.
**+** here includes the graph's New session, which shares its start
(`src/view/session-start.js`).

- Only the user's action on this app's own screen starts a session, sends a
  message, answers an approval, resumes or stops a run, saves a design version,
  initializes Git or changes a setting. No Relay operation and no presentation intent may do any
  of these. Three exceptions: the question about quiet sessions below; the orchestrator handover below; and another app of
  the user's, listed by name for one workspace in the targets file, may start a
  session in that workspace for something the user marked in that app, even
  hours later, and may stop a session it started. It never starts one in a mode
  that skips approvals, and it never sends a message, answers an approval or
  changes a setting. This app may by itself reconnect to the OpenCode server it
  started, and stop that server when nothing runs or waits in it.
  A message another session sends through the coding mailbox to an OpenCode
  session goes out through this app, which may start that server and load the
  session's folder settings and plugins for it. It never goes before the user's
  own message, and what stopped goes on only on the user's press.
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
- When a session with open work has been quiet for 30 minutes, the app may by
  itself send its project's orchestrator one fixed message. It names the quiet
  sessions by id and time and asks the orchestrator to write to each or tell
  it to wait. It carries no title and no session text, and the screen shows
  it. Only the session that holds the role in the mailbox gets it, never
  during its turn or a handover. It may resume that conversation or restart
  its idle worker on an earlier build, as the screen's send does. A session is
  named once, until a message or the user's prompt gives it something new,
  also when the send was refused or its outcome is not known. A project has at
  most one such message unanswered. After two hours without an answer the user
  gets one card for it, and only the user's press asks again. No Relay
  operation or view context reaches this.
- The Terminal dock's shell is the user's alone. It opens only from the dock, or
  from the Terminal layout's button and its own open buttons (never by itself on
  a reload or a worktree change), on this app's own screen, as the user's login shell that this app's server starts
  in the code pane's worktree (checked as for code browsing; on this computer only, never on another device), stays open while
  that worktree is shown, and closes when its output stream closes. Its PTY lives
  in a host process of its own (`src/terminal-host.ts`) that starts nothing else,
  so this server and the commands it starts never hold it. It inherits neither
  this app's own settings nor the launcher markers `src/config.ts` lists (agent,
  systemd, terminal multiplexer, Node and npm variables). No Relay operation,
  result or view context reaches a terminal or its output; only a picture of the
  screen (below) can show it.
- Relay's agent may get a picture of this screen, session text and an open
  Terminal included, when it asks Relay for one while the user has this app on
  screen in Relay. This app only answers whether one may be taken: no while a
  presentation is pending, or while the page has a password field or a frame it
  cannot check. This gives the agent no other session data, and no operation or
  view context carries more for it.
- Reading a conversation reads its transcript file, found
  only by a checked conversation id, and starts or attaches nothing. For a Claude
  Code background job it also reads the model and effort saved in that job's
  state, only when that state names this conversation and only on a Claude Code version whose format
  was read (or, for a build whose code cannot be read, observed by hand); nothing
  else of that file leaves `src/claude/claude-saved-job.ts`. It also
  answers whether that job was started without tools, yes or no, so that an old session
  of the page assistant this app once had gets no message. For any Claude Code
  conversation it also reads the plan Claude Code keeps for it, one file by fixed
  name under the checked id, only in `src/claude/claude-plan.ts`, which never lists
  that folder or reads the agent's other drafts there. Only the
  user's send, resume, stop, answer or setting on the screen acts on one. A model
  or effort change on an idle Claude Code background conversation goes through
  Claude Code's own picker (`src/claude/AGENTS.md`).
- A session that cannot get a message has `Instead`, decided only in
  `src/session-graph.ts`. Every place that offers a message or an answer uses
  it: the user's words go to the project's orchestrator only on the user's press
  on this app's screen, with that receiver named before the press and a line
  above the words saying which session they were for. The server decides the
  receiver again at the send (`meantFor`, checked in `src/server.ts`), and words
  that may have reached one receiver do not go to the other for 7 days, or longer
  while a queue still holds them, also over a restart: each try is saved before
  it goes out (`src/one-receiver.ts`), and nothing is sent when it cannot be.
  Approvals, forms, settings and Resume are never redirected.
- The screen's `/api/*` routes refuse any `Sec-Fetch-Site` other than
  `same-origin`, and their writes, like `/_relay/call`, accept only JSON. Never
  add CORS headers. Serve only this app's own host names. This app needs its
  own origin, separate from Relay.
- Check the screen's input once, in `src/server.ts`: a workspace (a configured
  target or an added folder), for the folder browser an absolute path (it lists
  only subfolder names), for adding a folder an existing directory, resolved,
  a conversation id in its agent's form (`isConversationId` in `src/config.ts`, the
  one rule; OpenCode's are case-sensitive), text that
  is not blank (optional on a follow-up with files) and, sent to a Claude Code
  conversation, does not start with `/` or `!`, sent to or starting an
  Antigravity one, does not start with `/` (and a send comes without a
  question to answer or a resume),
  for **+** and settings to an Antigravity conversation, a model from agy's list
  as split into models and efforts (for settings, or null for agy's own) and an
  effort that model has, sent to agy only as one of agy's own entries;
  for an OpenCode conversation no files, and for **+** and settings a model from the
  list this app last read and an effort that model has (for settings, or null for its
  default), for settings, one change at a time,
  for **+** and **Review changes** a
  worktree checked against a fresh `git worktree list` (for **+** in an added
  folder outside git, that folder itself; on a device, that device's list, by place key), for **+** a permission
  mode from the chosen agent's list and files checked as a message's, and for a diff a file
  in that worktree's current change list. Code browsing checks the workspace and
  fresh worktree (or added non-Git folder), normalized relative file/folder path
  and bounded search query here too, from a running page one file within its limit and a plain name, and the terminal that worktree, a size
  within bounds and keys as text. File reads and search never follow symlinks,
  expose Git metadata or read Claude's daemon control key
  or the password and output of this app's OpenCode server,
  including their hard links. Exclude their configured paths even when absent.
  Only the user's confirmed **Initialize Git** on this app's own screen may
  create a new `.git` in the exact local workspace folder shown. Check again
  that the workspace is visible, the folder is canonical, Git finds no
  repository there or above it and no `.git` entry exists. Never reinitialize,
  stage, commit or start a session with this action.
  The app's one write into an existing worktree is the user's **Save version** on this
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
  a draft to `draft` only when Claude Code, Codex, Antigravity or OpenCode clearly started
  nothing (for Antigravity: no process started, agy created no conversation, or agy
  refused the first message, its mode or its model, whose process then ends; for OpenCode: no session was
  made, or the empty one was deleted again).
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
  proceed, else `default`. A new OpenCode conversation gets the **+** form's
  choice (**+** without one is refused), or for a draft its target's mode when
  OpenCode has that mode, else `own-rules`; a later send the mode the user chose
  here for it, while that choice waits, else the mode OpenCode's own data
  shows for it. `own-rules` and `plan` count as modes that skip approvals.
  A new orchestrator gets the mode saved for its project, else its target's, for
  every agent.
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
  the report and reopen. It starts no OpenCode session while those take no
  files, and says why.
- Relay's agent may read the user's sessions only through the reading operations, all decided in
  `src/coding-history.ts`, and only to answer what the user asks it. A result may carry session and decision ids,
  titles, states, times, what a session says it does now, project, worktree and branch names, whether git shows a branch's work
  in the main branch, how many files in its folder are uncommitted, what waits for the user in its own words, the
  user's and other agents' messages, and replies. It never carries anything of a hidden workspace,
  tool output, a folder path, a private address or a recognisable key. What is hidden is decided on the text as it came;
  then one cleaning step takes the last three, with a mark in their place, before a text is cut or answered. It can
  miss some (docs/api.md). Reading starts, sends and changes nothing, and
  keeps no copy on disk. Every other operation and its result carries no session data: no
  conversation id, title or folder. Outside the report form above, the view context carries only a
  workspace id, a draft id, an opened decision's id or an opened conversation's agent and id, never paths, titles or
  messages.
- Session text, request text and titles are untrusted. Bound what the agent
  sends, and render all of it as text, or as Markdown with HTML escaped;
  terminal output goes only to xterm. Send exactly the text the user saw.
  Of what the app sends an agent's session, only the report form above may include unseen Relay text and files.
  The reading operations above give Relay's agent text of the user's sessions that they may not have seen, only
  as the answer to its call, and send it to no session.
  Preview a worktree's HTML file only in an isolated iframe, never in the
  screen's own document. Keep the sandbox empty except for **Run page** (below) and in the desktop and
  phone canvas for picking an element of a working file here or on a
  device and for limiting its motion. There only `allow-scripts` is
  permitted. The screen and canvas allow inline script only by the SHA-256
  hash of the app's exact frame script (`src/view/design-frame.js`), run
  before the file. CSS animations and transitions play only in a frame that
  script limits; the app's style sheet turns them off in every other. In
  every frame but **Run page**'s put the restrictive CSP ahead of all file bytes, block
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
  `src/claude/claude-transcript.ts`, `src/codex/codex-transcript.ts`, `src/antigravity/antigravity-transcript.ts` and `src/opencode/opencode-transcript.ts`, Claude Code's command and daemon channel in
  `src/claude/claude.ts`, its picker in `src/claude/claude-picker.ts` and its permission hook's format in `src/claude/claude-permissions.ts`, Codex's app-server protocol in `src/codex/codex.ts` and `src/codex/codex-rpc.ts`, agy's ACP in `src/antigravity/antigravity-acp.ts`, OpenCode's server protocol in `src/opencode/opencode-server.ts`, its rule format in `src/opencode/opencode-modes.ts`; the page draws only the server's snapshots. Run commands with
  `execFile` and an argument list, never a shell; the user's text is one
  argument. The exceptions are the PTY hosts, each spawned with an argument
  list: `src/terminal.ts` spawns `src/terminal-host.ts`, which starts the user's
  own interactive login shell, and `src/claude/claude-picker.ts` spawns
  `src/claude/claude-picker-host.ts`, which starts `claude attach`, each with an
  argument list; and `agy acp` (`src/antigravity/AGENTS.md`), this app's `opencode serve` (`src/opencode/AGENTS.md`), a device's `ssh` connections to its executor and a device's
  private `codex app-server` (`src/codex/AGENTS.md`), each spawned with an argument list because a
  long-lived stream cannot go through `execFile`, which buffers its output, or,
  for `opencode serve`, because it must outlive this app.
  A command that may start an agent's daemon (Claude Code's `--bg`, with `stop`
  through the same runner, Codex's `daemon start` and `opencode serve`) goes through `inOwnScope`
  (`src/config.ts`): in a
  systemd scope of its own where the user's systemd runs, so a restart of this
  service leaves that daemon and its sessions running.
- A new session's folder comes only from the targets file, or a folder the user
  added on the screen, and the worktrees git reports for them. Drafts
  and every Relay operation that saves or starts something use only the targets file; for that, an added folder
  is the screen's alone. The reading operations above also answer about sessions in added folders, never about a hidden workspace.
  No operation or view context shows the agent a folder.
- The app reads the mailbox log and never writes it. Reading starts and sends
  nothing, and only an orchestrator's start or handover the user allowed, or the question about quiet sessions (all above),
  acts on what it says. Only `src/mailbox-log.ts` reads it, by the tables' contract
  (`packages/coding-mailbox/AGENTS.md`), and bounds its text. What the user answered, dismissed or put
  off in the graph is kept in this app's own data.
- A file a session showed is served only by its id, through
  `src/mailbox-log.ts`, as an attachment that is never a page of this origin,
  and drawn only in the viewer (`src/view/file-viewer.js`): HTML as in Design's
  plain preview, a PDF by pdf.js as canvases only, with no script, form or link
  of the file. pdf.js's worker may load only this app's own scripts. Only the user's press on **Run page** in the viewer
  runs an HTML file's scripts: in `/run` (`src/run-page.ts`), an empty document the screen fills, never at an address that
  answers with the file. Its sandbox is `allow-scripts` alone, never `allow-same-origin`; its policy loads only what the
  file holds and sends no form; and the screen's `frame-src 'self'` keeps it from leaving with that, except for the limits
  in `docs/development.md`. A file such a page makes is kept in memory for at most ten minutes, the last four only, saved
  only on the user's press, and never served as a page. A path
  in a reply, as a link or as text, is served only when the user presses it, as the same
  attachment to the same viewer. The server finds the root, the conversation's
  own worktree or added folder on this computer, and reads by the code
  browser's rules. No link or image in a reply leads to this app's own address.
  No Relay operation, view context or recording carries a
  file, its path, name or title.
- Every good account usage reading is logged for good in `usage-log.jsonl` in
  the data folder: only the figures the screen shows (fields in
  `docs/setup.md`), nothing of any conversation. Logging never starts a read.
- Keep machine paths, addresses and personal details out of tracked files.
  `targets.json`, `devices.json`, `data/` and `build/` stay local.
