# Architecture

Update this map when a change adds, moves or removes an area.

## Areas

| Area | Files | Owns | Uses |
|---|---|---|---|
| HTTP and screen actions | `src/server.ts`, `src/send-log.ts`, `src/screen-files.ts` | HTTP routes, input validation, session start and action coordination, identifier-only send records, screen snapshots, event streams, and serving the built screen (hashed files kept for good, gzipped, and gzipped JSON) | Relay operations, app modules, the generated hapi bundle and the screen build |
| Session listings | `src/session-list.ts` | Reconcile hapi sessions and native transcripts, pins, Codex's own status for the conversations this app's connection follows and recent cutoff; working and waiting sessions per workspace over all sessions | hapi, transcript reader, the Codex client's status, names, pins and set-aside questions |
| Claude Code conversation actions | `src/claude-conversations.ts` | Ordering for send (resuming first for **Resume and send**, or restarting an idle worker left on an earlier Claude Code build), **Resume**, stop and settings changes, and send retries | Claude Code adapters (commands, daemon, picker) and transcript lookup |
| Relay operations | `src/relay.ts` | Manifest, operation inputs, configured target summaries and draft creation and status | Target types and the draft store interface |
| Codex conversations | `src/codex.ts`, `src/codex-rpc.ts`, `src/codex-conversations.ts` | Codex's shared app-server (`codex app-server daemon`): its checked socket, starting it in a scope of its own on a user action, the JSON-RPC channel over WebSocket (and over a short-lived app-server's standard input and output, for the model list and account usage), and for conversations: start, send (loading or joining first), stop, settings, the approvals Codex asks this connection as what each asks, and Codex's own status; in `codex-conversations.ts`, the rules the screen and sidebar share: a conversation's activity, its page's requests and settings, the policy it loads in, and follow-up answers | `ws`, attachment staging, transcript reading, the dismissal stores, agent-neutral contracts in `config.ts` and `blocks.ts` |
| Agent connections | `src/hapi.ts`, `src/claude.ts`, `src/claude-retention.ts`, `src/claude-claims.ts`, `src/claude-version.ts`, `src/claude-permissions.ts`, `src/claude-permission-hook.ts`, `src/claude-picker.ts`, `src/claude-picker-host.ts`, `src/usage.ts`, `src/cli-control.ts` | hapi HTTP and event stream, Claude Code commands and daemon, Claude Code's session-only model and effort picker (driven for one change through a `claude attach` client in a PTY host of its own), saved native background job state (idle pins, and the saved model and effort with their watch) and stale process records left by a restart, each behind its own Claude Code version list and the shared version gate, tool permission requests that Claude Code's PermissionRequest hook holds for the screen (the hook command only passes bytes to this server's socket), account usage and CLI control transport | Agent configuration types, conversation helpers, the generated hapi bundle and, for Codex's account usage, the Codex transport's short-lived app-server (`codex-rpc.ts`); `@lydell/node-pty` and `@xterm/headless` in the picker host only |
| Attachments | `src/attachments.ts`, `src/claude-attachments.ts` | Private file staging for Claude Code and Codex, one folder per message under each agent's own folder, and deletion of staged files after 7 days; in `claude-attachments.ts`, the text reference used by Claude Code's daemon, with caption and filename recovery for display | Checked screen files and the app data directory |
| Conversation data | `src/blocks.ts`, `src/conversation.ts`, `src/transcripts.ts`, `src/claude-transcript.ts`, `src/codex-transcript.ts`, `src/jsonl.ts`, `src/conversation-follow.ts`, `src/diff.ts` | the screen's block contract, a page of transcript entries folded into blocks and how a tool call shows as a step, the one check of whether an approval's request can be shown whole (`cardOf`; hapi's permission forms in `conversation.ts`), hapi message conversion into screen blocks and the latest reply's model, the transcript list, paging by byte offset and watches, Claude Code's and Codex's file formats decoded into entries without hapi's code (and a Codex rollout's latest settings, turn start and open follow-up questions), reading JSON lines files by byte range, the conversation an update stream follows (its watches, changed one at a time, none left once the stream closes), diff formatting | Generated hapi adapters, Claude Code's roster, prompt state and model-name check, and the watches the server gives it |
| Workspaces and local data | `src/workspace.ts`, `src/config.ts`, `src/store.ts` | Git worktree discovery and changes, app settings and the contracts agents share, drafts, added folders, names, pins, set-aside questions and dismissed Codex follow-ups | Git, the file system and shared diff formatting |
| Terminals | `src/terminal.ts`, `src/terminal-host.ts` | The user's login shell in a checked folder through a PTY held only by a host process per terminal (the only PTY besides the picker host's): its environment, key and output flow control, hangup and exit | `@lydell/node-pty` in the host only; `config.ts` builds the launch it is given |
| Code reads | `src/code-browser.ts` | Bounded directory/file reads, no-follow path access, protected-file exclusion, literal filename/text search | File system and Git file listing; checked roots/paths from the server |
| Browser screen | `src/view/` | Navigation and refresh in `main.js` and `refresh.js`, the one update stream per shown screen in `updates.js`, Relay presentation in `bridge.js`, each workspace's activity and this browser's finished flags in `workspace-activity.js`, and rendering and interaction in the feature modules | Same-origin screen API, browser modules and the libraries `build.ts` bundles with them |
| Code browser and layout | `src/view/code-browser.js`, `src/view/code-view.js`, `src/view/workbench.js`, `src/view/code.css` | Worktree-owned tabs/search/explorer and file presentation state, Markdown preview, read-only CodeMirror view, controlled pane layout and the worktree's terminal dock, opened only by the user | Screen API, local code library, safe document Markdown policy in `ui.js`, existing diff renderer, composer insertion callback; `main.js` owns layout selection and sidebar Focus navigation |
| Conversation history | `src/view/conversation.js`, `src/view/session-history.js` | The visible message range, scroll restoration, conversation blocks and tool controls, and the fetched history for the open conversation | Screen snapshots and older pages, shared Markdown and diff rendering, composer follow-ups |
| Existing-session composer | `src/view/composer.js` | Draft text, attachments, replies to questions, retry state and session settings controls, explicit selected-code draft insertion, and its fold behind a button on a phone | Screen snapshots, the same-origin API and reload state |
| Session controls | `src/view/session-controls.js` | Session heading, its fold to the title row on a phone, rename and Not waiting; one Stop callback with confirmation and errors scoped to the current navigation lifetime, shared by the header and composer; other running sessions under the same Claude Code name, each with a confirmed Stop | Same-origin screen API, snapshots and reload state; `main.js` coordinates the shared controls and `workbench.js` composes the single header |
| Build | `build.ts` | The generated hapi chat bundle (`build/hapi-chat.js`), and the screen bundle under `build/view`: files named by a hash of their contents, separate chunks for the code view and the terminal, and the manifest of what the page loads | hapi source, the screen's modules and pinned Preact, markdown-it, xterm and CodeMirror packages at build time |
| Tests | `tests/fixture.ts`, `tests/*.test.ts` | Stand-ins and focused suites for the screen, drafts, transcripts, the update stream's conversation follow (with stand-in watches), conversation actions, workspaces, the terminal (with a stand-in shell), the Claude Code picker (with a stand-in `claude attach`, `tests/claude-attach-stand-in.cjs`), Codex (with a stand-in daemon and `codex` command, `tests/codex-stand-in.ts`) and usage | App entry points and shared test fixtures |

## Where new code goes

- Keep screen input validation, authorization and route wiring in `src/server.ts`. Give stateful workflows a module that receives checked input. Keep draft Start and **+** on the shared start path.
- Extend the matching agent adapter for new protocol calls: Codex's app-server methods in `src/codex.ts`, after adding them to the allow-list in `src/codex-rpc.ts`. Decode hapi messages in `src/conversation.ts`, and Claude Code's and Codex's transcript formats in `src/claude-transcript.ts` and `src/codex-transcript.ts`, into the entries `src/blocks.ts` folds.
- Put a screen feature with its own state in `src/view/`. `build.ts` bundles everything `main.js` reaches; a new library gets a name in its `LIBRARIES` table. Draw a large part that most views do not show through `lazy()` in `ui.js`, so it loads when first shown. Draw from the server's snapshots and keep terminal I/O in its tab.
- Add tests to a focused `tests/*.test.ts` and put common stand-ins in `tests/fixture.ts`.

## Import boundaries

The rules in `tools/structure.json` check conventional import statements line
by line. Keep the module path on the same line as `from` for the check to see it.

- Relay operations use `config.ts` and `store.ts` for their local dependencies. Session actions and terminal access belong to the screen API.
- Browser modules import other modules in `src/view/`, or a library by the name `build.ts` gives it. They get server data through the same-origin API.
- Tests can import app code. Test fixtures and helpers stay in `tests/`.
- The PermissionRequest hook command (`src/claude-permission-hook.ts`) imports only Node's own modules: Claude Code runs it in every session on this machine.
- The PTY hosts (`src/terminal-host.ts`, `src/claude-picker-host.ts`) import only Node's own modules, `@lydell/node-pty` and `@xterm/headless`: node-pty leaves the PTY open to every process its owner starts, so a host must not reach app code that starts processes.

## Known debt

| File | Problem | Where its code should go |
|---|---|---|
| `src/server.ts` | A few common snapshot fields (`replyRevision`, `startedAt`, the turn start, `contextUsed`, `canSend`) are built inline in both the hapi session route and the conversation route. Left as it is on purpose: the header and choices already have one definition, and one module over both routes would carry both sources' branches and must keep which failures answer 502 and which 404. | Act when a third snapshot source appears, or when changes again have to edit these fields in both routes. Then one builder for the common fields; input checks, route wiring and status codes stay in `src/server.ts`. |

## Checks

The pre-commit hook runs `python3 tools/check_structure.py --staged`. It fails
on an import that breaks a rule above: fix the import; allowing it is the
orchestrator's or the user's decision. It only notes a file over `maxLines`
in `tools/structure.json`, and `--report` lists them. `AGENTS.md` says when to
restructure.
