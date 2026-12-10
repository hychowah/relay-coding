# Protocol and screen API

The app implements Relay's HTTP protocol v2 and native presentation. Its
operations are read or draft only:

| Operation | Input | Result `data` |
| --- | --- | --- |
| `sessions.targets` | `{}` | `{targets:[{id,name,description,agents}]}` |
| `sessions.draft` | `{targetId, agent?, request, title?}` | draft summary |
| `sessions.status` | `{draftId}` | draft summary |

`request` is at most 20,000 characters and `title` at most 120. A draft summary
is `{draftId, status, title, target:{id,name}, agent, createdAt, startedAt?,
reason?, presentation}`, with no conversation id. `status` is
`draft`, `starting`, `started`, `discarded` or `failed`. `presentation` is
`{viewId:"draft", state:{draftId}}`. The screen reports `{viewId:"home",
state:{targetId}}` (a target's or an added folder's id; no state for recent
sessions in all projects),
`{viewId:"conversation", state:{agent, id}}` for a conversation, or
`{viewId:"draft", state:{draftId}}`.

Start, from a draft or from **+**, has two outcomes besides success. If Claude
Code or Codex clearly refuses, nothing exists and the screen shows its reason.
If the answer is unclear, a conversation may exist.

The screen's files are `GET /view/:file`: the names `build/view/manifest.json` lists, the chunks they load and
their source maps. A name carries a hash of the file's contents, so the browser may keep it for good; any other name
is 404. Scripts, stylesheets and the routes' JSON answers are gzipped when the browser accepts gzip; source maps,
event streams and terminal output are not.

The screen's own routes, same-origin only, writes JSON only:

| Route | Use |
| --- | --- |
| `GET /api/version` | The running build's `{version}` for detecting a deployment: it changes with the screen's files or the server's code |
| `GET /api/workspaces`, `GET /api/workspaces/:targetId` | Targets, then added folders (`added: true`); one workspace's configured `permissionMode`, worktrees (with `files`, `added`, `removed` uncommitted against HEAD; none for an added folder outside git) and sessions with `activity` (`?sessions=only` refreshes just the rows and `activity`) |
| `activity` in each sidebar listing | `[{id, working: [key], waiting: [key]}]` with the sessions of `GET /api/sessions` and `GET /api/workspaces/:targetId`: which sessions in each workspace, as opaque keys that stay the same between listings, in any folder and beyond the listed rows, are working or waiting for the user (a reply, an approval or a prompt), for the workspace menu. Beyond the listed rows, a Codex conversation counts while it runs (see **Conversations** in [using.md](using.md#sessions-in-detail)), or for 3 days while it asks the user something. Workspaces with neither are left out. A live folder that no worktree listing has lists the workspaces again, at most once a minute while it fits none. |
| `GET /api/folders?folder=…` | An absolute folder's `{folder, parent, folders}`: subfolder names only, hidden ones last; the home folder by default |
| `POST /api/workspaces`, `POST /api/workspaces/:id/remove` | `{folder}`: adds an existing folder and answers its `{workspace}`; `{}`: forgets an added folder, changing nothing on disk |
| `GET /api/workspaces/:targetId/worktrees/changes?worktree=…` | That worktree's changed files: `{changes:[{file, status, added, removed}]}`; `status` is `modified`, `added`, `deleted` or `untracked`, and an untracked file's lines are not counted |
| `GET /api/workspaces/:targetId/worktrees/file?worktree=…&file=…` | One changed file's `{diff}` against HEAD; an untracked file is all added, and a patch over 2,000 lines keeps only its counts |
| `GET /api/workspaces/:targetId/browser/directory?worktree=…&path=…` | Relative directory entries `{entries:[{name,kind}],truncated}`; an empty path is the root. |
| `GET /api/workspaces/:targetId/browser/text?worktree=…&path=…` | One relative file's `{text}` or `{unavailable}` placeholder. |
| `GET /api/workspaces/:targetId/browser/search?worktree=…&mode=names\|text&q=…` | Literal search, 1–200 characters: `{results:[{file,line?,text?}],truncated,skipped}`. |
| `GET /api/usage` | Weekly account usage as `{claude, codex, updating?}`. Each account is `{usedPercent, resetsAt}` or `null`. Reset times are epoch milliseconds or `null`. All screens share one reading. The first read waits for it; later reads answer at once. A read of a reading over a minute old starts one new reading and answers the old one with `updating: true`. |
| `GET /api/sessions` | Recent sessions in all projects, with `activity` |
| `GET /api/conversations/:agent/:id` | A conversation's snapshot from its transcript: header, blocks from its latest 200 records, and a `before` cursor for older ones. A Claude Code snapshot adds `claudeSettings: {model, effort, lastUsed?}` for the header, from its background job's explicitly saved model and effort (on Linux and checked Claude Code versions only): each a name, `"default"` or null when unknown; `lastUsed: true` marks `model` as the model of the latest reply, given when no selection is known. A running Claude Code one adds `claudeName`, its name in Claude Code's list, which other sessions use to reach it, and `namesakes: [{id, status, terminal}]` for the other running sessions listed under that name, when there are any. A Claude Code one adds `permissionRequest: {requestId, tool, input, always?}` while its background session holds a tool permission request for the screen, the oldest when subagents asked side by side: the tool's name, its whole input as indented JSON and, when Claude Code suggested rules this app can describe, what **Always allow** applies, one line per rule |
| `GET /api/conversations/:agent/:id/history?before=…` | Read an older page as `{blocks, before}` using the cursor from the snapshot or previous page. A null cursor indicates the beginning of the history. A page is the transcript's latest 200 records before the cursor, which is a byte offset. |
| `GET /api/events` | The screen's one update stream, server-sent. It opens with `{type: "ready", streamId}`, then carries `{type: "conversation-changed"}` for the followed conversation, and a comment line every 25 seconds so a screen that left without closing it ends its stream. It stays open until the screen closes it |
| `POST /api/events/:streamId/follow` | `{agent, id}` makes the stream carry `conversation-changed` for that conversation: when its watch starts, when its transcript appears or changes and, for a Claude Code background job, when Claude Code saves a new model or effort for it, or when a tool permission request held for the screen comes or goes, and for a Codex conversation this app's connection follows, when Codex's status for it changes or an approval comes or goes. `{}` follows none. A closed stream answers 404 |
| `GET /api/choices/:agent` | A new session's `{models:[{id, label, efforts?}], efforts, permissionModes}`; a Codex model lists its own efforts, `efforts` is for the default model, and the list comes from a short-lived Codex app-server (502 when Codex cannot list it the first time; after that the last list answers at once and a new one is read in the background when it is ten minutes old); Claude Code adds its default `permissionMode`. Codex's modes are `default`, `read-only`, `autoReview` and `yolo` |
| `POST /api/sessions` | `{targetId, agent, worktree, text, model?, effort?, permissionMode?, name?, trustDirectory?}`: a new conversation, `{agent, id}`. `name`, Claude Code only, is the session's name in Claude Code: one trimmed line of up to 200 characters without control characters |
| `POST /api/conversations/:agent/:id/messages` | Each of `files` contains `filename`, `mimeType` and base64 `content`: up to 10 files, 8 MiB each and 32 MiB in all, as the snapshot's `attachmentLimits` says; a message needs text or a file. Codex accepts `{text?, files?, requestId}` and answers `{}` once Codex took the message. Codex keeps every copy of a message, so the app never sends one again: a 502 whose answer was unclear asks the user to check the conversation first. Claude Code accepts `{text?, files?, requestId, answerTo?, resume?}` and returns `{status, attachmentId?}`, one ID for all of a message's files. The status is `queued` behind a working turn or `sent`. Use `answerTo` for the current question and `files` for a follow-up. `resume: true` (never with `answerTo`) first resumes a stopped conversation under its own ID without the message, unless Claude Code lists it running. `clearStaleClaim: true` (only with `resume: true`) confirms clearing a stale record, as for **Resume**. The composer reuses its request ID when retrying the same caption, files and reply target. |
| `POST /api/conversations/:agent/:id/not-waiting` | `{asked}`, the snapshot's `asked`: saves that question of a Codex conversation, or that asking reply of a Claude Code one, as set aside. While the conversation still asks it, it shows idle and stops counting as waiting; a new question waits again. |
| `POST /api/conversations/claude/:id/keep-running` | Sets the native idle-retention pin with `{enabled: boolean}`. |
| `POST /api/conversations/claude/:id/resume` | `{clearStaleClaim?}`: run a stopped Claude Code conversation again under its own ID, without a message. A conversation Claude Code lists as running is left as it is. When a stale record from before a restart would make Claude Code start a copy, this route, a resuming message and a model or effort change start nothing and answer 409 with `staleClaim: true`; `clearStaleClaim: true` removes that record, then resumes. |
| `POST …/pin` | Under a conversation, saves `{pinned: boolean}` in this app |
| `POST …/rename` | Under a conversation, saves a single-line `{title}` of up to 200 characters without control characters, only in this app |
| `POST …/questions/:requestId` | Under a Codex conversation (400 under another agent): `{text}` or `{dismiss: true}` for a pending optional Codex question. The request id is Codex's own question id from the snapshot, still open in its rollout (else 409): a reply goes to Codex as a message in its own reply form, and a dismissal is kept only in this app's data folder |
| `POST …/approvals/:requestId` | Under a Codex conversation: `{decision: "approve" \| "deny"}`; a Codex conversation's approval is one this app's connection holds, by the id its snapshot shows. Under a Claude Code conversation, for the `permissionRequest` its snapshot shows: `{decision: "approve" \| "always" \| "deny"}`. A request no longer waiting answers 409, as does `always` when Claude Code suggested no rule this app can describe. A pending approval on a step carries `asks`, what it asks as text, whole (at most 4,000 characters), or `unreadable`, why it cannot be shown in full, and then the screen offers only Deny; with neither, it asks for the file changes its step shows in full. Approving a Codex approval that is `unreadable` answers 409 with the reason, and it stays waiting for a Deny |
| `POST …/stop`, `…/settings` | Under a conversation: stop or change `{model?, effort?, permissionMode?}`. A Codex stop interrupts the turn in progress through Codex's shared server, and answers 502 when that server does not have the conversation loaded, since any turn it runs is then in a Codex program of its own. A Claude Code background conversation accepts one model preset (including `default`) or effort level per request and resumes without a prompt if stopped, or, as for resume, answers 409 with `staleClaim: true` and starts nothing. Claude Code's own picker makes the change for that session only; a busy, blocked or terminal session answers 409, and a draft or prompt in Claude Code's input, or a change Claude Code did not confirm, answers 502 with the reason. |
| `GET /api/drafts/:id`, `POST /api/drafts/:id/start \| discard` | A draft and its Start or Discard. On either Claude start form, an untrusted folder can return `trustDirectory`; the screen sends that path back when the user accepts it. |
| `POST /api/workspaces/:targetId/terminal` | `{worktree, cols, rows}`: starts the user's login shell in a worktree checked as for code browsing, 2 to 1000 columns and rows. Answers a stream of JSON lines (`application/x-ndjson`): `{terminalId}`, then `{output}` lines, then `{closed}` with the reason when the shell ends. The shell lives as long as this response: closing it closes the shell |
| `POST /api/terminals/:id/input`, `…/resize` | `{data}` typed keys as text; `{cols, rows}` within the same bounds. Input answers 503 and types nothing while about 1 MB of keys waits for a shell that is not reading |
