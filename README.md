# Relay coding sessions

A small Relay app that runs Claude Code sessions as Claude Code's own background
sessions, and Codex sessions through hapi, the session tool, on its own screen
in Relay. The Relay agent lists the configured repositories and saves a draft
request. The user reads the draft on the screen, edits it if needed and presses
**Start**. Only then does the app start a session in the target's folder with
the request as its first message.

The screen combines a read-only code browser with coding sessions. Select a workspace
(a configured target, or a folder added through **Open workspace… › Choose a folder…**)
and a worktree to browse files without opening a session. The left sidebar switches
between **Files** and **Sessions**; code and diffs open in center tabs, with the selected
conversation on the right. **Focus** shows the conversation, **Build** shows code and
conversation together, and **Code only** shows files and the terminal dock. The layout
buttons use compact single-line labels, pane icons and an outlined active choice;
hover explanations and accessible descriptions explain each layout.
**Code only** selects **Files** in the sidebar; **Focus** selects **Sessions**.
Switching sidebar tabs switches between these single-pane layouts too. **Build**
keeps both panes visible and remembers either sidebar choice. Browsing a worktree
selects Files and reveals code. Sidebar changes keep unstarted session/draft forms visible.
One shared header holds the session title, status, Rename, Open in hapi, Stop,
layout controls and Review changes. The full selectable session ID stays below
the title. Session branch/folder details remain labeled; when the code browser
points elsewhere, a separate **Code:** label shows that worktree's branch and path.
Drag the dividers, or focus one and use arrow keys, to resize the panes.
On smaller screens, Build stacks code above the conversation.

Long conversations open at the newest 20 entries. Scroll to the top or select
**Show earlier messages** to reveal another batch. The app uses the entries it
already fetched first, then reads an older page from hapi or the native transcript.
Pending approvals and questions keep their entries available. Browser Find searches
the entries currently shown.

Selecting a session in the sidebar opens **Focus** and reveals its worktree, including
when reselecting the current session from **Code only**. Browsing a different worktree or workspace
keeps the conversation and its draft open; the header identifies the code's worktree,
and the conversation and terminal retain their own branch labels. The folder picker
opens as a dialog, so adding a folder or cancelling preserves the session, draft
and live terminal. An unstarted form stays in its original workspace when a folder
is added; the new folder is available in the workspace menu. Open file tabs,
expanded folders and reading positions are retained per worktree while the screen is
open. **Review changes** shows uncommitted changes against HEAD; a changed file's
**Code / Diff** buttons switch views; each tab keeps its own mode. Markdown files
(`.md` and `.markdown`), including READMEs, open as a formatted **Preview** with
headings, lists, tables and code blocks. **Source** shows their read-only text;
search results with line numbers always open Source. Preview and Source keep
separate reading positions. HTML is escaped, images appear as alt text, and relative
links stay text; external HTTP(S) and mail links remain clickable. A search jump
is applied once, so later scrolling is preserved on deployment reload. There are no file writes, staging, accept or
revert controls. Unsupported languages remain plain text.

Search the selected worktree by filename or literal text (case-insensitive), then open
a result at its line. Git searches cover tracked and unignored files; ignored files
can still be opened in the explorer. Non-Git added folders use a bounded directory
walk. Git metadata is hidden, symlinks are listed but never followed, and binary,
non-UTF-8 or files larger than 512 KiB show placeholders. Directories show at most
2,000 entries. Searches examine at most 10,000 candidates, 16 MiB of text and five
seconds, and return at most 200 results; partial results are labeled. The configured
hapi settings file and Claude daemon control key are excluded by configured path
and file identity from text reads, text search and diff content. Hard links are
excluded too; a missing Claude key does not prevent ordinary browsing.

**Find in file** searches the current document. Select code and choose **Ask agent**
to append its relative filename, line range and exact displayed text to the current
conversation's draft. This requires a send-capable session in that same worktree and
a selection of at most 20,000 characters. Review or edit the draft, then explicitly
press **Send**. Nothing is sent by browsing, searching or choosing Ask agent.
Open files and their changes refresh every five seconds while visible; **↻** refreshes
the explorer. A changed file keeps its reading position where possible and clears its
old selection. The terminal remains the user's shell, opened only by clicking
**Terminal** at the bottom of the code pane for a hapi session. It stays open when
collapsed or while browsing elsewhere, and closes when that session is replaced or
its stream ends. Native transcript conversations retain their existing terminal limitation.

If hapi cannot list sessions, locally checked workspace roots remain available for
browsing and the sidebar displays the session error.

**+** starts a session in an existing worktree, or in an added folder outside Git.
An added folder allows both agents, is kept in the data folder and is the screen's
alone: Relay operations and drafts use only the targets file. Beside each workspace,
the menu counts its sessions that are working and those waiting for you, and marks
**Finished** a workspace where a session this browser saw working has since stopped
without asking for you, until you show that workspace; the closed picker sums the
other workspaces. A listing whose `warning` says it could not tell which sessions run
raises no mark, and the marks stay in this browser across reloads. **✕** then **Confirm**
in the workspace menu forgets it. The server owns the session model: hapi web's chat
normalizer and reducer, bundled from hapi's source, turn messages into blocks, and
the page draws the server's snapshots.

## Facts worth knowing

- **Rebuild with hapi.** `npm run build` (run before start, test and check)
  bundles hapi's chat code and transcript readers from `HAPI_SOURCE_DIR` into the ignored `build/`.
  That checkout must be the source the running hub was built from. After either
  changes, rebuild and restart this app.
- **Deployment refresh.** Open screens check the running version every 15 seconds
  and when they return to the foreground. A new build reloads the screen and
  restores its workspace, open view, worktree filter, code tabs, pane layout and unsent text.
  Reload waits for screen writes, selected attachments, live terminal streams and
  a conversation reading position that depends on a fetched page.
  If a restart closes a terminal stream, the refreshed session leaves the terminal closed until you select Terminal again. Screens that predate this
  feature need one manual refresh to pick it up.
- Click the pin beside a session to keep it in **Pinned** above the recent
  sessions, even after it drops out of the 30 most recent. Click it again to
  unpin. Workspace and worktree filters still apply. Hapi sessions use hapi’s
  global pin. Conversations opened from transcripts keep their pins in this
  app’s data folder.
- **Rename** in the session header saves the title in hapi. For conversations
  opened from transcripts, it saves a display name in this app's data folder.
- **Stop** asks for confirmation, including the composer's Stop buttons and Escape shortcut. Cancel keeps the run and your draft.
- The session header shows the full, selectable Claude Code or Codex session ID.
  If the native ID is unavailable, it shows the **hapi session ID** instead.
- **Session status.** The sidebar shows Working, Waiting for your reply, Needs approval,
  Paused at a prompt, Idle or Stopped. A pending approval takes priority over
  a question or ongoing work. An idle session shows **Unread reply** until you
  view the latest messages at the bottom of its visible conversation pane. Read
  positions are remembered in this browser across tabs and reloads. Visible
  rows refresh every 15 seconds. Working sessions show animated bars in the
  sidebar, session header and conversation. The bars stay still when reduced
  motion is enabled. Collapse **Worktrees** to give the session list more room.
- **Optional Codex questions** in hapi have their own card at the end of the conversation, under **Waiting for your reply**, however long ago Codex asked. Choose an option or type an answer and click **Send reply**. **Dismiss** closes the question and lets the current turn continue.
- **Last use** is the user's last message in a hapi session, or its creation
  before one; hapi's `updatedAt` also moves when its runner reconnects, so it is
  not used. For a conversation outside hapi it is its transcript's last write.
- Open **Weekly usage** at the foot of the sidebar to see the percentage used and
  the next reset in local time for each CLI account on the app server. The panel
  checks again every two minutes while visible. It uses Claude Code’s
  `get_usage` control request and Codex’s `account/rateLimits/read`. A missing
  weekly window, unsupported CLI, or failed read shows **Unavailable** for that agent.
- **Keep running when idle.** Open the Claude Code settings in the composer and check
  **Keep running when idle**. This sets Claude’s native pin for that background job,
  which prevents its normal idle shutdown. Pinning a stopped job takes effect the
  next time it runs. The sidebar pin controls where the conversation appears.
  The native pin writer supports Claude Code 2.1.332 and 2.1.333 on Linux, the
  versions whose pin code has been checked. On any other version the setting is
  greyed out and names the version, until that version is checked and added to
  `PIN_VERSIONS` in `src/claude-retention.ts`.
- **New-session settings.** After **+** creates a session, this browser remembers
  its worktree, agent, model, effort and permission choice for that workspace.
  The next **+** form opens with those choices and a blank request. If a choice
  is no longer available, the form shows the current default.
- **Model and effort.** A new session from **+** may choose them from the
  composer's lists: Claude Code's presets, and the Codex models hapi lists for
  the machine (only Default when it cannot). Default leaves the agent's own.
  Open the **Claude Code** menu in the composer to change either setting for
  that conversation. Choosing a setting resumes a stopped conversation without
  sending a message. Apply changes while Claude Code is idle. This requires
  hapi's live Claude attachment with native picker support. A model change
  clears the displayed effort until you choose a level for that model.
- **Attachments.** In an existing session, choose **Attach** to select a file
  or paste a screenshot into the message box. You can remove or replace it
  before sending. Each message takes one nonempty file up to 8 MiB and an
  optional caption. Hapi uploads files for its sessions and Codex conversations.
  For a Claude Code background conversation, the app saves a private copy in
  `claude-attachments/` under its data directory and sends a file reference to
  the selected worker. Files from accepted or unconfirmed sends stay on disk
  for 7 days so queued turns can read them later; the app deletes older ones
  when it starts and once a day. Earlier messages still show the filename. If Claude is waiting for an answer, the
  attachment goes in a separate follow-up.
- **Claude Code sessions** start as `claude --bg` in the chosen folder, with the
  request, and open as their conversation. A running one gets a message through
  Claude Code's daemon, as `claude` sends a reply: while it works the message is
  queued (**Queue**) and read at its next pause; when idle it starts a turn. A send only uses the selected worker’s daemon socket.
  If the session is stopped, the send button reads **Resume and send**. It runs
  `claude --bg --resume` in the conversation's folder without the message, waits until
  Claude Code lists the session again under the same ID, then sends through the daemon
  to that worker only. Claude Code lists a stopped job without a process, and a starting
  one the same way for a moment, so such a session gets a second look after a second: a
  worker that has appeared is used instead of resuming. If Claude Code starts a copy, the resume command
  fails, or the worker changes before delivery, nothing is sent and the draft stays; a
  copy is left idle for you to stop. If the resume succeeds but delivery fails, the draft
  stays and **Send** delivers it. **Resume**, beside it,
  runs the same resume without a message and leaves the draft, so the session can
  take messages from other agents again. If the
  daemon is unavailable, the composer keeps the draft. After a Claude Code
  update, the daemon refuses messages to a worker still on the earlier build (it
  stays on it while a terminal is attached). **Send** then stops that idle worker,
  which ends an attached terminal's view of it,
  resumes the conversation as above and delivers to the resumed worker, once per
  send. A worker in a turn or at a prompt is not stopped: send again when it is
  idle. No other send resumes. A send with a lost
  acknowledgement keeps its request ID so retrying it does not repeat delivery. When a background session waits for a prompt, the composer can **Queue** a follow-up.
  For a single question in Claude Code’s job state, the composer shows the question and
  choices. Pick a choice or type an answer and use **Send reply**, or choose **Queue follow-up**
  to leave the question open. For a group of single-choice questions, choose or type an answer
  for each. **Go to question** takes you to the first missing answer. Once all are answered,
  review the combined reply and use **Send answers**. Claude Code’s daemon accepts
  one text reply for the group and records it under the first question. Group answers clear when the prompt changes or closes.
  **Stop run** dismisses the prompt and keeps the text in the message box. To use that draft as a follow-up, edit it or click the send button.
  Text starting with `/` or `!` is refused: commands go in
  its terminal. **Stop** runs `claude stop`.
  Claude Code asks for workspace trust before the first background start.
  Review the folder shown on the start form and choose **Trust folder and start**
  to record your decision with Claude Code. A repository grant covers its linked worktrees.
  With CLI versions that cannot record trust from the screen, run `claude` in
  the selected folder once to review trust, then press **Start** again. An interactive session takes input only in its terminal (run
  `/bg` there).
- **Permission mode.** A Claude Code session always gets one: the **+** form's
  choice, `auto` by default, or for a draft its target's mode when Claude Code
  has it, else `auto`. For Codex, choose a mode under **+** or keep the workspace's
  setting. **Yolo (full access)** runs without approval prompts. Click the Codex
  menu in the composer to change modes during a session. Sending to a stopped hapi session resumes it first with the session's current mode, else
  its target's, else hapi's `default`; hapi may give the resumed session a new
  id. The screen opens the resulting session and shows both IDs, including when delivery fails after resume. hapi always gets the mode, because its own default may skip approvals.
- **Send logs.** Existing-session sends write a JSON line to the coding app server’s stdout with the event `session-send`, UTC time, target ID, method (socket, hapi, hapi-resume, or none), outcome and resulting ID when known. Cached retries reuse the outcome. Message text, files and daemon credentials are excluded.
- **Conversations started outside hapi** (Claude Code or Codex in a terminal or
  app) are listed with hapi's sessions and read
  from their own transcript files, with hapi's own readers; reading starts and
  attaches nothing. hapi attaches to an idle Claude Code conversation on a
  model or effort change. It attaches to a Codex conversation when the user
  sends, stops, answers or changes a setting. An attached conversation is
  listed once. A Codex conversation needs the Codex app to have it loaded,
  or shows hapi's reason. Claude Code's
  list (`claude agents`) says which of its sessions run, work, or wait for a
  prompt's answer in their terminal (status `waiting`, shown as blocked); an
  idle one in state `blocked` has asked the user something and still takes a
  message (shown as waiting for your reply). A Codex one counts as
  running while its rollout was written in the last minute, or in the last 15
  minutes while its newest turn has not ended (a long command writes nothing until
  it ends), and as working while it runs and that turn has not ended. An unanswered synchronous Codex question stays
  **Waiting for your reply** until its call receives an output or the turn ends.
  To stop such a Codex question outside hapi, or a Claude Code reply that asks
  you something, from counting as waiting, click **Not waiting** beside its status
  in the session header. It then shows as idle in the header, the sidebar and the
  workspace menu, and the choice is kept in the data folder. It counts again when
  Codex asks a new question, or when Claude Code's next reply asks again.
  Without that choice, a hapi session stops waiting once stopped, and a Claude
  Code conversation once its background job exits.

## Protocol and screen API

The app implements Relay's HTTP protocol v2 and native presentation. Its
operations are read or draft only:

| Operation | Input | Result `data` |
| --- | --- | --- |
| `sessions.targets` | `{}` | `{targets:[{id,name,description,agents}]}` |
| `sessions.draft` | `{targetId, agent?, request, title?}` | draft summary |
| `sessions.status` | `{draftId}` | draft summary |

`request` is at most 20,000 characters and `title` at most 120. A draft summary
is `{draftId, status, title, target:{id,name}, agent, createdAt, startedAt?,
reason?, presentation}`, with no hapi address or session id. `status` is
`draft`, `starting`, `started`, `discarded` or `failed`. `presentation` is
`{viewId:"draft", state:{draftId}}`. The screen reports `{viewId:"home",
state:{targetId}}` (a target's or an added folder's id; no state for recent
sessions in all projects),
`{viewId:"session", state:{sessionId}}`, `{viewId:"conversation", state:{agent, id}}`
for a conversation outside hapi, or `{viewId:"draft", state:{draftId}}`.

Start, from a draft or from **+**, has three outcomes besides success. If hapi
or Claude Code clearly refuses, nothing exists and the screen shows its reason.
If the answer is unclear, a session may exist. If a hapi session was created but
the request was not sent, the screen opens the session with that reason.

The screen's own routes, same-origin only, writes JSON only:

| Route | Use |
| --- | --- |
| `GET /api/version` | The running build's `{version}` for detecting a deployment |
| `GET /api/workspaces`, `GET /api/workspaces/:targetId` | Targets, then added folders (`added: true`); one workspace's configured `permissionMode`, worktrees (with `files`, `added`, `removed` uncommitted against HEAD; none for an added folder outside git) and sessions with `activity` (`?sessions=only` refreshes just the rows and `activity`) |
| `activity` in each sidebar listing | `[{id, working: [key], waiting: [key]}]` with the sessions of `GET /api/sessions` and `GET /api/workspaces/:targetId`: which sessions in each workspace, as opaque keys that stay the same between listings, in any folder and beyond the listed rows, are working or waiting for the user (a reply, an approval or a prompt), for the workspace menu. Beyond the listed rows, a Codex conversation outside hapi counts while it runs (see the session status above), or for 3 days while it asks the user something. Workspaces with neither are left out; a workspace listing whose sessions could not be listed has `[]` beside its `warning`. A live folder that no worktree listing has lists the workspaces again, at most once a minute while it fits none. |
| `GET /api/folders?folder=…` | An absolute folder's `{folder, parent, folders}`: subfolder names only, hidden ones last; the home folder by default |
| `POST /api/workspaces`, `POST /api/workspaces/:id/remove` | `{folder}`: adds an existing folder and answers its `{workspace}`; `{}`: forgets an added folder, changing nothing on disk |
| `GET /api/workspaces/:targetId/worktrees/changes?worktree=…` | That worktree's changed files: `{changes:[{file, status, added, removed}]}`; `status` is `modified`, `added`, `deleted` or `untracked`, and an untracked file's lines are not counted |
| `GET /api/workspaces/:targetId/worktrees/file?worktree=…&file=…` | One changed file's `{diff}` against HEAD; an untracked file is all added, and a patch over 2,000 lines keeps only its counts |
| `GET /api/workspaces/:targetId/browser/directory?worktree=…&path=…` | Relative directory entries `{entries:[{name,kind}],truncated}`; an empty path is the root. |
| `GET /api/workspaces/:targetId/browser/text?worktree=…&path=…` | One relative file's `{text}` or `{unavailable}` placeholder. |
| `GET /api/workspaces/:targetId/browser/search?worktree=…&mode=names\|text&q=…` | Literal search, 1–200 characters: `{results:[{file,line?,text?}],truncated,skipped}`. |
| `GET /api/usage` | Weekly account usage as `{claude, codex}`. Each value is `{usedPercent, resetsAt}` or `null`. Reset times are epoch milliseconds or `null`. Concurrent reads share a one-minute cache. |
| `GET /api/sessions` | Recent sessions in all projects, with `activity` |
| `GET /api/sessions/:id` | A session's snapshot: header, blocks from its latest 200 messages, and a `before` cursor for older messages. Hapi snapshots include `historyEpoch` and, when available, the raw `historyRange` for detecting skipped pages. An attached session returns `{conversation}`. |
| `GET /api/conversations/:agent/:id` | A conversation outside hapi, the same snapshot from its transcript |
| `GET /api/sessions/:id/history?before=…`, `GET /api/conversations/:agent/:id/history?before=…` | Read an older page as `{blocks, before}` using the cursor from the snapshot or previous page. A null cursor indicates the beginning of the history. Hapi snapshots and pages use `historyEpoch` to detect history rewrites and can include `sidechains: [{parentId, blocks}]` for child blocks whose parent is in a different page. |
| `GET /api/conversations/:agent/:id/events` | Server-sent `{type: "conversation-changed"}` when the transcript watch starts and when the file changes |
| `GET /api/events` | Server-sent `{type, sessionId, active?}` when a session changes |
| `GET /api/choices/:agent` | A new session's `{models:[{id, label, efforts?}], efforts, permissionModes}`; a Codex model lists its own efforts, `efforts` is for the default model; Claude Code adds its default `permissionMode` |
| `POST /api/sessions` | `{targetId, agent, worktree, text, model?, effort?, permissionMode?, trustDirectory?}`: a new session, `{sessionId}` in hapi, or `{agent, id}` for Claude Code |
| `POST /api/sessions/:id/messages` | `{text?, file?}`, resuming a stopped session first. `file` contains `filename`, `mimeType` and base64 `content`. A message needs text or a file. |
| `POST /api/conversations/:agent/:id/messages` | Codex accepts the same message as a hapi session. Claude Code accepts `{text?, file?, requestId, answerTo?, resume?}` and returns `{status, attachmentId?}`. The status is `queued` behind a working turn or `sent`. Use `answerTo` for the current question and `file` for a follow-up. `resume: true` (never with `answerTo`) first resumes a stopped conversation under its own ID without the message, unless Claude Code lists it running. The composer reuses its request ID when retrying the same caption, file and reply target. |
| `POST /api/conversations/:agent/:id/not-waiting` | `{asked}`, the snapshot's `asked`: saves that question of a Codex conversation outside hapi, or that asking reply of a Claude Code one, as set aside. While the conversation still asks it, it shows idle and stops counting as waiting; a new question waits again. |
| `POST /api/conversations/claude/:id/keep-running` | Sets the native idle-retention pin with `{enabled: boolean}`. |
| `POST /api/conversations/claude/:id/resume` | `{}`: run a stopped Claude Code conversation again under its own ID, without a message. A conversation Claude Code lists as running is left as it is. |
| `POST …/pin` | Under a session or conversation, saves `{pinned: boolean}` |
| `POST …/rename` | Under a session or conversation, saves a single-line `{title}` of up to 200 characters |
| `POST …/questions/:requestId` | Under a session or Codex conversation: `{text}` or `{dismiss: true}` for a pending optional Codex question |
| `POST …/approvals/:requestId` | Under a session or Codex conversation: `{decision: "approve" \| "deny"}` |
| `POST …/stop`, `…/settings` | Under a session or conversation: stop or change `{model?, effort?, permissionMode?}`. A Claude Code background conversation accepts one model preset (including `default`) or effort level per request and resumes without a prompt if stopped. |
| `GET /api/drafts/:id`, `POST /api/drafts/:id/start \| discard` | A draft and its Start or Discard. On either Claude start form, an untrusted folder can return `trustDirectory`; the screen sends that path back when the user accepts it. |
| `POST /api/sessions/:id/terminal` | `{cols, rows}`: opens a shell in the session's folder through hapi, which needs the session running; answers `{terminalId}` or hapi's reason |
| `GET /api/terminals/:id/output` | Server-sent output, each `data` a JSON string; a final `close` event carries the reason. Closing this stream closes the terminal |
| `POST /api/terminals/:id/input`, `…/resize` | `{data}` typed keys; `{cols, rows}` |

## Run

With Node 24 (24.9 or later), install dependencies with `npm install`. Copy
`targets.example.json` to `targets.json` and list your repositories. Then:

```sh
HAPI_SETTINGS_FILE=/path/to/hapi/settings.json npm start
```

| Setting | Purpose and default |
| --- | --- |
| `PORT` | Loopback listener. Defaults to 3263. |
| `CODING_BROWSER_URL` | This app's origin as reached from the user's device: the `browserUrl` in Relay's apps file. Requests must name `127.0.0.1:PORT`, `localhost:PORT` or this origin's host. Not needed when the client uses loopback. |
| `RELAY_ALLOWED_ORIGINS` | Comma-separated Relay client origins that may show the screen. Defaults to localhost and 127.0.0.1 over HTTP on ports 3210 and 3250. |
| `HAPI_URL` | hapi origin as reached from this server. Defaults to `http://127.0.0.1:3006`. |
| `HAPI_BROWSER_URL` | hapi origin as reached from the user's device, for the "in hapi ↗" links. Defaults to `HAPI_URL`. |
| `HAPI_SETTINGS_FILE` | Required. hapi's settings file. The app reads only `cliApiToken` and `machineId` from it, at startup and at each sign-in. |
| `HAPI_SOURCE_DIR` | hapi's source checkout for `npm run build`: the clean checkout the running hub was built from, not a working copy with other changes. Defaults to `../hapi` beside this app. |
| `CODING_TARGETS_FILE` | Targets file. Defaults to `targets.json`. |
| `CODING_DATA_DIR` | Folder for drafts, added folders, conversation names, conversation pins, set-aside questions and Claude Code attachments. Defaults to `data`. |
| `CODEX_PATH` | Codex CLI for account usage. Defaults to `codex`. The app searches the service's `PATH` first, then `~/.local/bin`. |
| `CLAUDE_PATH` | The Claude Code command for its session list, background sessions and account usage. Defaults to `claude` on `PATH`. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | The tools' own folders, where their transcripts are read. Default `~/.claude` and `~/.codex`. |

A target is `{id, name, description, directory, agents, permissionMode?}`.
`directory` is the repository's main worktree. `agents` lists `claude` and/or
`codex`. `permissionMode` is a hapi permission mode for those agents and
defaults to `default`; a Claude Code draft uses it only when Claude Code has
that mode, else `auto`. The folder is never shown to the agent.

Add this entry to Relay's apps file and restart Relay. For a remote client, set
`browserUrl` and `CODING_BROWSER_URL` to this app's origin as reached from that
device, include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`, and set
`HAPI_BROWSER_URL`.

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

## Checks

Install the repository's pre-commit hook once per clone with
`git config core.hooksPath tools/hooks`. It requires Python 3.8 or later and
checks the import boundaries of staged files; a large file gets a note and
never fails it. Run `python3 tools/check_structure.py` to check the working
tree. See the [architecture map](docs/architecture.md) for where code belongs.

`npm test` runs the tests against a stand-in hapi server, a stand-in `claude`
command, a stand-in Codex app server and a stand-in daemon socket; `npm run check` runs the type check. Both
build the hapi bundle first.

`npm run test:browser` runs the browser regressions in headless Chromium
against the same local stand-ins, including a stand-in terminal socket. Install its
browser once with `npx playwright install chromium`. This separate suite covers
selection-to-draft, search navigation, read-only input, resize, deployment restoration,
terminal lifetime, composer attachments, resuming (with and without sending) a stopped Claude Code conversation, and opening a Claude Code conversation whose
transcript appears after the session starts.

Weekly usage reads and reset times have been verified only with the stand-in CLIs.
Claude Code background settings, **Resume**, **Resume and send**, the restart of a worker left on an earlier
build and attachment delivery have been verified
with a stand-in Claude Code command, daemon and hapi server. The browser suite
exercises file selection and screenshot paste. Attachment consumption by a live
Claude Code worker, and so whether 7 days of staged files is enough, remains
unverified; pruning is tested only on a temporary data folder.

Not yet verified: reading real Claude Code and Codex transcripts and
`claude agents --json`; this app starting, waking, steering and stopping real
Claude Code background sessions (live tests by hand ran the same commands and
sent the same daemon line), text that starts with `-` (sent after `--`),
steering during a real prompt, while the user is attached in a terminal, or
across a Claude Code version skew, and a page that opens a real Claude Code
conversation before its transcript exists; send, sending to a Codex conversation outside
hapi, resume, approve, stop, rename, settings, a new Codex session with a chosen
model, effort and permission mode, hapi's machine Codex model list and the
terminal against the real hapi;
typing latency in the terminal inside the Mac client; the screen
inside the Mac client, in light and dark, beside the chat; links opening in the
external browser; a remote client; the folder browser and an added folder's
sessions against real Claude Code, Codex and hapi.
