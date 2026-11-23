# Relay coding sessions

A small Relay app that runs Claude Code and Codex sessions through hapi, the
session tool, on its own screen in Relay. The Relay agent lists the configured
repositories and saves a draft request. The user reads the draft on the screen,
edits it if needed and presses **Start**. Only then does the app create a hapi
session in the target's folder and send the request as its first message.

The screen shows a workspace (a configured target), its worktrees with their
uncommitted work against HEAD, its sessions, and one session's conversation,
with approvals and a composer, its worktree's changes, and a terminal in its
folder; **+** starts a session in an existing worktree. The server owns the
session model: hapi web's own chat normalizer and reducer, bundled from hapi's
source, turn hapi's messages into blocks, and the page draws the server's
snapshots.

## Facts worth knowing

- **Rebuild with hapi.** `npm run build` (run before start, test and check)
  bundles hapi's chat code from `HAPI_SOURCE_DIR` into the ignored `build/`.
  That checkout must be the source the running hub was built from. After either
  changes, rebuild and restart this app.
- **Last use** is the user's last message in a hapi session, or its creation
  before one; hapi's `updatedAt` also moves when its runner reconnects, so it is
  not used. For a conversation outside hapi it is its transcript's last write,
  or, while it runs, its start, which is all hapi reports.
- **Model and effort.** A new session from **+** may choose them from the
  composer's lists: Claude Code's presets, and the Codex models hapi lists for
  the machine (only Default when it cannot). Default leaves hapi's own.
- **Permission mode.** A new session gets its target's mode. Sending to a
  stopped session resumes it first with the session's current mode, else its
  target's, else hapi's `default`; hapi may give the resumed session a new id. The mode is always
  sent, because hapi's own default may skip approvals.
- **Conversations started outside hapi** are listed with hapi's own sessions
  and open only from the screen, through hapi's open call. For Claude Code, hapi
  attaches to a background conversation and shows any other one's saved history
  read-only, without starting an agent or writing the transcript; to type into
  one running in a terminal, run `/bg` there and refresh. The composer types
  into such an attached conversation through hapi's live-input call, which
  refuses commands and control characters and types one request id at most
  once; a stopped one is reconnected first through hapi's resume, which
  attaches to it again, and its terminal keeps its permission mode. A
  Codex conversation opens only while the Codex app has it loaded. hapi only
  knows whether a conversation can be attached to, so the list does not call
  the others inactive.
- **The list of conversations outside hapi may be up to about 30 s old.**
  hapi finds them by reading every transcript on the machine, which takes
  seconds, so the app shows its last scan and scans again in the background;
  the bar updates when a scan finds a change.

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
state:{targetId}}` (no state for recent sessions in all projects),
`{viewId:"session", state:{sessionId}}` or `{viewId:"draft", state:{draftId}}`.

Start, from a draft or from **+**, has three outcomes besides success. If hapi
clearly refuses, nothing exists and the screen shows hapi's reason. If hapi's
answer is unclear, a session may exist. If the session was created but the
request was not sent, the screen opens the session with that reason.

The screen's own routes, same-origin only, writes JSON only:

| Route | Use |
| --- | --- |
| `GET /api/workspaces`, `GET /api/workspaces/:targetId` | Targets; one target's worktrees (with `files`, `added`, `removed` uncommitted against HEAD) and sessions |
| `GET /api/workspaces/:targetId/worktrees/changes?worktree=…` | That worktree's changed files: `{changes:[{file, status, added, removed}]}`; `status` is `modified`, `added`, `deleted` or `untracked`, and an untracked file's lines are not counted |
| `GET /api/workspaces/:targetId/worktrees/file?worktree=…&file=…` | One changed file's `{diff}` against HEAD; an untracked file is all added, and a patch over 2,000 lines keeps only its counts |
| `GET /api/sessions` | Recent sessions in all projects |
| `GET /api/sessions/:id` | A session's snapshot: header and blocks from its latest 200 messages |
| `GET /api/events` | Server-sent `{type, sessionId, active?}` when a session changes, and `{type: "outside-changed"}` when the conversations outside hapi change |
| `GET /api/choices/:agent` | A new session's `{models:[{id, label, efforts?}], efforts}`; a Codex model lists its own efforts, `efforts` is for the default model |
| `POST /api/sessions` | `{targetId, agent, worktree, text, model?, effort?}`: a new session |
| `POST /api/sessions/open` | `{agent, id}`: open a conversation from outside hapi |
| `POST /api/sessions/:id/messages` | `{text}`, resuming a stopped session first; for a live Claude Code terminal (`live` in its snapshot) `{text, requestId}`, reconnecting a stopped one first, answered with hapi's `{status}`: `sent`, `queued`, `terminal-required` or `unconfirmed` |
| `POST /api/sessions/:id/approvals/:requestId` | `{decision: "approve" \| "deny"}` |
| `POST /api/sessions/:id/stop`, `…/settings` | Stop; `{model?, effort?, permissionMode?}` |
| `GET /api/drafts/:id`, `POST /api/drafts/:id/start \| discard` | A draft and its Start or Discard |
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
| `CODING_DATA_DIR` | Folder for the draft store. Defaults to `data`. |

A target is `{id, name, description, directory, agents, permissionMode?}`.
`directory` is the repository's main worktree. `agents` lists `claude` and/or
`codex`. `permissionMode` is a hapi permission mode for those agents and
defaults to `default`. The folder is never shown to the agent.

Add this entry to Relay's apps file and restart Relay. For a remote client, set
`browserUrl` and `CODING_BROWSER_URL` to this app's origin as reached from that
device, include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`, and set
`HAPI_BROWSER_URL`.

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

## Checks

`npm test` runs the tests against a stand-in hapi server; `npm run check` runs
the type check. Both build the hapi bundle first.

Not yet verified: send, sending into a live Claude Code terminal, reconnecting
a stopped one, resume, approve, stop, settings, a new session with a model and
effort, hapi's machine Codex model list, opening a conversation from outside
hapi and the terminal against the real hapi;
typing latency in the terminal inside the Mac client; the screen
inside the Mac client, in light and dark, beside the chat; links opening in the
external browser; a remote client.
