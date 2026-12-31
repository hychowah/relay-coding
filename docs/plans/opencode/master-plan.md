# OpenCode as the fourth agent

Status: agreed 2026-12-30; phases 1 to 3 merged and live, phase 4 merged and in part live

## Outcome

OpenCode sessions work on this screen as Antigravity's do. You can see them in the sidebar, read their history,
start one with **+** or from a draft, send, stop, answer approvals and questions, and choose a model, its effort and a
permission mode. Later they also take part in the coding mailbox.

Scenarios:

- You ran `opencode` in a terminal in a workspace. Its session shows in that workspace's sidebar under OpenCode's own
  title, and opening it shows its history.
- You start one with **+** and watch it work. When OpenCode asks for an approval or asks a question, the card shows.
- This app restarts while OpenCode works. The turn goes on, and its open approval shows again afterwards.
- An OpenCode session gets a brief through the mailbox and hands its work back.

Disappointing results to avoid: a turn that hangs with no card; a message sent twice; two programs running one session
at the same time; a command that ran without asking in a mode that promised to ask.

## Decided with the user (2026-12-30)

- "Full support, all matching sessions": the sidebar lists every OpenCode session whose folder matches a workspace,
  wherever it was started.
- "OpenCode's own rules, as in its terminal": the mode a new session gets unless the user picks another. OpenCode then
  runs most commands and edits files without asking.
- "Separate process that survives a restart": this app starts one private OpenCode server when it needs one, in a
  process of its own, and finds it again after a restart of this app.
- "Add it here as phase 4": the coding mailbox and handover.
- "Yes, they count": **OpenCode's own rules** and **Plan** count as modes that skip approvals (answered in the
  orchestrator's session).
- "Agreed": this plan, with **Ask first** as an optional mode that turns subagents off.

## Behaviour that holds in every phase

**Modes.** The app always sends the mode explicitly.

- **OpenCode's own rules** (default): its `build` agent with the user's own OpenCode configuration.
- **Plan:** its `plan` agent. No file edits outside OpenCode's plan files, but it can still run commands.
- **Ask first:** rules added to the session ask before commands, edits and other tools that act. Subagents are off,
  because OpenCode does not pass "ask" rules on to them. The user's own "deny" rules must still hold.
- The rules in `AGENTS.md` for a mode that skips approvals hold for **OpenCode's own rules** and **Plan**, because both
  run commands without asking: another app or an automatic handover never starts one without the user's press, and the
  report form starts no OpenCode session while those take no files. A start
  by the user keeps **OpenCode's own rules** as its default.
- There is no "always approve" mode. The app never answers an approval for the user, and never sends OpenCode's
  "always".

**The server process.**

- It listens on this computer only, with a password the app makes. The password is saved in the app's data folder,
  readable only by the user, and never appears in an argument list, a log or the screen.
- The app stops only the server it started, and only when nothing runs or waits in it. After an OpenCode update, the
  new version starts at such a moment.
- A shutdown of the computer or of WSL still ends running turns. The next Send continues the session.
- The password keeps out web pages and other users. It does not keep out programs that run as the user, including the
  commands OpenCode runs, which inherit it.

**Relay's own OpenCode.** Relay gives its `opencode serve` processes a data folder of their own. This app never opens
that folder and never contacts, signals or stops a process it did not start, so those sessions stay out of the list.

**Limits the user would notice.**

- OpenCode has no lock between programs. A session that seems to be running in another program takes no Send here until
  it settles.
- An approval or question waiting in the user's terminal is answered there. Its card cannot show here.

**Versions.** OpenCode 1.x from 1.18.32 on. An older one or a 2.x says that it is not supported. 2.x keeps sessions in
other tables and runs a shared background service, so it needs a plan of its own.

## Phases

The estimates are rough: product lines, without tests. Each phase also updates the docs it changes:
`docs/architecture.md`, and `docs/using.md`, `docs/api.md`, `docs/setup.md` and `docs/development.md` where they apply.

### 1. Read

- Outcome: each workspace lists its OpenCode sessions with title and working or idle state, and opening one shows its
  history as blocks. Subagent sessions stay out. The composer does not offer Send yet, and says why. This phase starts
  nothing.
- Boundary: OpenCode's database is opened read-only, by fixed queries on the session, message and part tables, and one
  look in SQLite's own index for the name `session_v2`, which marks 2.x. The same file has sign-in tables (`account`,
  `control_account`, `credential`), which are never read, nor is `auth.json`.
- OpenCode's ids are not UUIDs (`ses_` and 26 characters), so each id check in the app (one
  rule, `isConversationId` in `src/config.ts`) needs a form for them, and so does the UUID rule in `AGENTS.md`.
- Touches: a new `src/opencode/`, the agents table and id checks in `src/server.ts`, `src/config.ts`, the sidebar and
  page, `tools/structure.json`. About 600 lines.
- Exit conditions and evidence:
  - Tests on an invented database: listing per workspace, subagents left out, titles, history blocks and paging,
    working and idle, and a missing, unreadable, older or 2.x store.
  - `npm test` and `npm run check` pass.
  - The user opens one of their OpenCode sessions on the running app.

### 2. Drive

Done 2026-12-31: merged at ee69b5f, live the same day, and the real round trip passed every check.
[docs/development.md](../../development.md) has what it showed.

- Prerequisite: the terms of the model providers the user connects are checked for this use, and recorded here with the
  date.
- Outcome: **+** and a draft's Start start a session in the chosen mode. Send continues one and Stop ends its turn.
  Approval and question cards show what OpenCode asks, a subagent's requests included. A message is never sent twice,
  and a failed send keeps the draft. Turns and open cards survive a restart of this app.
- Boundary: the orchestrator choices do not offer OpenCode until phase 4. **+** and the report form refuse files for
  OpenCode and say why.
- Touches: a client for OpenCode's local server and its process in `src/opencode/`, each `switch` over the agents in
  `src/server.ts`, the orchestrator's choices, the **+** form, the report form and cards in `src/view/`. About 1,500 lines.
- Exit conditions and evidence:
  - Tests against a stand-in server: start in each mode, send, resume, stop, approve, deny, answer and decline a
    question, a lost server, a session busy in another program, and an app restart during a turn and during an open
    approval. Also: no message sent twice; a failed send keeps the draft; Ask first turns subagents off and keeps the
    user's "deny" rules; "always" is never sent; the password is in no argument list, log or answer; only the app's own
    quiet server is stopped, and an OpenCode update waits for that.
  - `npm test` and `npm run check` pass.
  - With the user's yes, one real round trip, including an app restart during a turn and, in Ask first, one
    command that asks.

### 3. Settings

- Prerequisite: the graph-chat-model branch is merged, because it changes the composer and its controls.
- Outcome: **Model** and **Effort** menus from the providers the user connected, with search when the list is long, and
  a mode change during a conversation. Reading the list spends no tokens.
- Touches: a models module in `src/opencode/`, the settings and choices routes, the composer. About 400 lines.
- Exit conditions and evidence: stand-in tests for the list, a model, effort and mode change and a model that is gone;
  both checks pass; the user changes model and mode on a real session.
- Agreed with the user on 2026-12-31: a choice goes out with the next message; Ask first can be left during a conversation,
  and the app checks each time that OpenCode's rules really changed; the model list is read only on a press of **Load
  models**, once for all projects, because the user's providers are global.
  The same day: that press may restart the app's own server when nothing runs or waits in it, because OpenCode works its list
  out once for each start.
- Done: the model and effort in every message, the list, the check for a model that is gone, changes of model, effort and mode, and the
  Model menu with **Load models** and a search, inside the settings menu (the user's choice of two mockups), in **+** and in the graph's **New session**.
  Known limit: OpenCode leaves a model out of its list when it finds its data invalid (a plugin can add one). It still runs in
  the terminal and is refused here.

### 4. Mailbox and handover

- Settled from the source of 1.18.32 and by a trial with it: OpenCode does not tell an MCP server which session calls it, and tells a
  plugin's tools. Decided with the user (2026-12-31): a small plugin that the user adds; a message wakes a sleeping session
  and waits while it is busy; the mailbox's tools are on in Ask first, without asking, but for
  starting a worker, which asks. Another plugin or tool server that uses exactly such a name on its own runs without asking
  too: "Keep trusting tools by name for now."
- OpenCode's list of tools names a plugin's too, so an OpenCode session is not started as an orchestrator, and no
  session is asked to hand over to one, where the plugin is missing. Automatic handover from an OpenCode session does
  not begin, because the app does not read how full its context is.
- Three slices: another session's message reaches an OpenCode session; an OpenCode session uses the mailbox itself; it
  holds the orchestrator role.
- Outcome: an OpenCode session sends and receives mailbox messages, posts its status, asks the user questions, holds
  the orchestrator role and hands it over. Delivery goes only to the app's own OpenCode server, never into a session
  busy in another program.
- Boundary: the user adds the mailbox, and any plugin, to OpenCode's own settings from a short guide. The app never
  edits those settings. An orchestrator still starts only Claude Code workers.
- Boundary: the mailbox reaches `src/` only through its delivery modules. OpenCode's would be a third,
  `src/opencode/opencode-delivery.ts`. That changes an import rule in `tools/structure.json`, which the orchestrator or
  the user must allow, and the mailbox's guide, which needs the user's yes to the words.
- The record's session form (`provider:uuid`) gains OpenCode's by addition only, because mailboxes of different ages
  share the file. OpenCode's ids are case-sensitive, and the mailbox lowercases ids today. The
  phase's design says what an older mailbox does with it, how the mailbox reaches the server and its password, and what
  happens when no server runs.
- Touches: `packages/coding-mailbox/`, `src/opencode/`, `src/mailbox-log.ts`, `src/orchestrator.ts`, the graph and
  `tools/structure.json`. About 700 lines.
- Exit conditions and evidence: stand-in tests for sending, receiving, status, a question to the user, an
  unknown caller refused, no message sent
  twice, claiming the role and one full handover; both checks pass; with the user's yes, one real message each way.

## Requirement-to-phase map

| Requirement | Phase | Evidence |
|---|---|---|
| Listing, titles, working or idle, history | 1 | Tests on an invented database; the user opens a session |
| Relay's and subagents' sessions stay out | 1 | Listing tests; the app opens only the user's own store |
| An unsupported version says so | 1 | Tests on an older and a 2.x store |
| Start, send, stop, the three modes | 2 | Stand-in tests; real round trip |
| Approvals and questions | 2 | Stand-in tests |
| Turns survive an app restart | 2 | Stand-in tests; restart in the real round trip |
| No message sent twice; a failed send keeps the draft | 2 | Stand-in tests |
| No Send into a session busy in another program | 2 | Stand-in tests |
| Server password, stop and update rules | 2 | Stand-in tests |
| Model, effort and mode change | 3 | Stand-in tests; a real change |
| Mailbox messages, status, questions, orchestrator role, handover | 4 | Stand-in tests; one real message each way |

## Excluded

- Later, if the user asks: other devices, attachments, queued messages, OpenCode 2.x, OpenCode workers started by an
  orchestrator.
- Not planned: account usage (the user's providers bill it) and OpenCode as the page assistant.

## What is known

From OpenCode's public source at 1.18.32:

- `opencode serve` offers start, send, abort, an event stream, open approvals and questions and their answers, and rules
  per session. `opencode acp` forwards no questions, which is why the server was chosen.
- The default rules allow everything except folders outside the project, repeated identical calls and `.env` files, which
  ask. A session's own rules come last and win. A subagent's session gets its parent's "deny" and outside-folder rules,
  not its "ask" rules.
- Without `OPENCODE_SERVER_PASSWORD` the server is open to every local program. Which session runs, and which approvals
  wait, is held in each process's memory, not in the database.
- The model list comes from the connected providers and the models.dev catalog; no model is called for it.

From the one look the user allowed (2026-12-30): `--version` says 1.18.32, and `opencode.db` has the tables that source
describes.

Licence and terms, checked 2026-12-30: OpenCode's code is under the MIT licence. Its
[terms](https://opencode.ai/legal/terms-of-service) (effective 2026-11-25) cover the hosted services, leave software the
user runs to its own licence, and do not name third-party interfaces.

The real round trip (2026-12-31) confirmed that the server runs on in a process of its own, that the app finds it again after a
restart, and that the database showed `opencode run` at work in the same folder.

**The providers' terms**, read on 2026-12-31 on their own pages, for driving OpenCode from this app:

- Allowed: your own API keys (Anthropic, OpenAI, Google), signing in with ChatGPT, GitHub Copilot, Google AI Ultra through
  OpenCode's own option (a pilot until 2027-01-09), and OpenCode Zen and Go.
- Not allowed: a Claude Pro or Max login held by OpenCode, and an Antigravity login used in OpenCode.
- No page says clearly whether one local app may drive another. OpenCode's terms for its hosted services (from 2026-11-25)
  bar processes that run while you are not logged in to them; how that applies to a program on your own computer is unclear.

## Open decisions

None.

## Next

- Phase 1: after a deploy the user opens one of their sessions.
- Phase 3: after a deploy the user changes the model and the mode of a real session.
- Phase 4: its third slice, the orchestrator role, goes live with the next restart of the app. Then the user adds the plugin
  and sends one real message each way.
- A real OpenCode runs only with a new yes from the user.
- Not yet observed with a real OpenCode: the npm wrapper of `opencode` passing on a stop signal, the stop after 10 quiet
  minutes, Stop during a turn, a question, a file edit's card, a subagent's request, a turn that ends in an error, OpenCode
  shortening a session by itself, Plan, a model that is gone, a mode change by the app itself, the server's new start for the
  model list, and the screen itself.
- Changes to the guides need the user's yes to the exact words.
