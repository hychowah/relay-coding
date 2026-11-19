# Relay coding sessions

A small Relay app that hands a written request to a Claude Code or Codex
session through hapi, the session tool. The Relay agent lists the configured
repositories and saves a draft request. The user reads the draft on this app's
screen in Relay, edits it if needed and presses **Start**. Only then does the
app create a hapi session in the target's folder and send the request as its
first message. The session's hapi page then shows on the same screen, with a
link to open it in hapi directly.

The screen's home view, where Relay opens it, also lists the 30 most recently
used sessions, with a refresh button: hapi's own sessions that are not archived,
and the Claude Code and Codex conversations hapi finds on this machine that were
started outside it (hapi's `/api/existing-sessions`, marked "outside hapi"). A
conversation hapi has already opened is listed once, as its hapi session.

Last use is the user's last message in a hapi session, or its creation time
before one; hapi's `updatedAt` also moves when its runner reconnects, so it is
not used. For a conversation outside hapi it is its transcript's last write, or,
while it runs, its start, which is all hapi reports; the screen then says
"started". The sessions are grouped by project folder, a worktree under its
repository's folder, and the groups follow their most recent session.

Choosing a session shows its hapi page on the screen, with a link and a way back
to the list. Choosing a conversation from outside hapi first asks hapi to open
it (`POST /api/sessions/open`, JSON only). One hapi can attach to is marked "can
attach". For Claude Code, hapi attaches to a background conversation and shows
any other one's saved history read-only, without starting an agent; it does not
write the transcript or stop the original. hapi does not send to a read-only
one: to type into a conversation running in a terminal, run `/bg` in that
terminal and refresh, or use the resume command hapi's page shows. A Codex
conversation opens only while the Codex app has it loaded; any other is listed
but cannot be chosen, and says to open it in Codex first.

hapi only knows whether a conversation outside it can be attached to, so the
list does not call the others inactive. When hapi cannot list one agent's
conversations, the screen shows hapi's reason.

What the Relay agent learns about sessions: the operations and their results
carry no session data. The screen's reported context is `{viewId:"home"}` for
the list and `{viewId:"session", state:{sessionId}}` for an opened session,
with only hapi's session id; presenting that context reopens the session even
when hapi is down. What the agent may read about sessions is decided in phase 2.

The app implements Relay's HTTP protocol v2 and native presentation. Its
operations are read or draft only:

| Operation | Input | Result `data` |
| --- | --- | --- |
| `sessions.targets` | `{}` | `{targets:[{id,name,description,agents}]}` |
| `sessions.draft` | `{targetId, agent?, request, title?}` | draft summary |
| `sessions.status` | `{draftId}` | draft summary |

`request` is at most 20,000 characters and `title` at most 120. A draft summary
is `{draftId, status, title, target:{id,name}, agent, createdAt, startedAt?,
reason?, presentation}`. It has no hapi address or session id. `status` is
`draft`, `starting`, `started`, `discarded` or `failed`. `presentation` is
`{viewId:"draft", state:{draftId}}`; presenting it opens the review screen for
that draft, and reopening it later shows the same draft or its session.

Start has three outcomes besides success. If hapi clearly refuses, the draft
stays a draft and the screen shows hapi's reason. If hapi's answer is unclear,
the draft fails and says to check hapi, since a session may exist. If the
session was created but the request was not sent, the draft fails and the
screen shows the session.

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
| `RELAY_ALLOWED_ORIGINS` | Comma-separated Relay client origins that may frame the screen. Defaults to localhost and 127.0.0.1 over HTTP on ports 3210 and 3250. |
| `HAPI_URL` | hapi origin as reached from this server. Defaults to `http://127.0.0.1:3006`. |
| `HAPI_BROWSER_URL` | hapi origin as reached from the user's device, used for the framed session and its link. Defaults to `HAPI_URL`. |
| `HAPI_SETTINGS_FILE` | Required. hapi's settings file. The app reads only `cliApiToken` and `machineId` from it, at startup and at each Start. |
| `CODING_TARGETS_FILE` | Targets file. Defaults to `targets.json`. |
| `CODING_DATA_DIR` | Folder for the draft store. Defaults to `data`. |

A target is `{id, name, description, directory, agents, permissionMode?}`.
`agents` lists `claude` and/or `codex`. `permissionMode` is a hapi permission
mode for those agents and defaults to `default`. It is always sent when the
session is created, because hapi's own default may skip approvals, and the
review screen shows it beside the agent. The folder is never shown to the agent.

Add this entry to Relay's apps file and restart Relay. `trustedNative` is
needed because the framed hapi page uses forms for sign-in and typing, which
Relay's default frame restrictions block. For a remote client, set `browserUrl`
and `CODING_BROWSER_URL` to this app's origin as reached from that device,
include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`, and set
`HAPI_BROWSER_URL`.

```json
[{ "id": "coding", "name": "Coding sessions",
   "serverUrl": "http://127.0.0.1:3263", "trustedNative": true }]
```

## Checks

`npm test` runs the tests against a stand-in hapi server. `npm run check` runs
the type check.

Verified with the stand-in: a draft makes no hapi call; Start creates one
session with the configured folder and mode and sends the edited text; a second
Start creates nothing; Start from another site or host is refused; the three
Start outcomes; nothing from hapi's settings file except the machine id reaches
a response or the data folder; the session list's fields, grouping, order and
refusals, merging conversations from outside hapi, Codex ones that cannot be
opened, hapi's partial warnings, opening one and its refusals, and that no
agent-facing answer mentions a session.

Checked by hand: the merged list read once from the real hapi listed the running
and stopped conversations started outside it, newest first by project; the home
screen rendered these rows, their labels and a warning, and opened such a
conversation, in a headless browser against a stand-in. What hapi does on open
was read from its source only.

Not yet verified: real hapi apart from that list, including opening a
conversation from outside it; the screen and the
framed hapi page inside the Mac client, with `trustedNative`; hapi sign-in
inside that frame; the layout beside the chat; a remote client through
`CODING_BROWSER_URL`.
