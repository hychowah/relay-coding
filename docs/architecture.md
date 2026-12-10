# Architecture

Update this map when a change adds, moves or removes an area.

## Areas

| Area | Files | Owns | Uses |
|---|---|---|---|
| HTTP and screen actions | `src/server.ts`, `src/send-log.ts`, `src/screen-files.ts` | HTTP routes, input validation, session start and action coordination, identifier-only send records, the agents table (each agent's conversations module, the one place that picks an agent's activity rule or page), screen snapshots built from the agent's page, event streams, and serving the built screen (hashed files kept for good, gzipped, and gzipped JSON) | Relay operations, app modules and the screen build |
| Agent conversations contract | `src/agent-conversations.ts` | What each agent's conversations module answers for the sidebar and the conversation page, types only: `activity` (status, asking and whether its row shows as active) and `page` (`ConversationPage`: the agent's part of a snapshot) | The block and transcript types |
| Session listings | `src/session-list.ts` | The sidebar's Claude Code and Codex conversations with this app's names and pins and each one's activity as its agent's entry in the agents table answers it, over the transcript reader's listing and its recent cutoff; working and waiting sessions per workspace over all conversations | Transcript reader, the agents table's activity rules, names, pins and which Codex conversations this app's connection follows (the listing keeps those however long they have been quiet) |
| Claude Code conversations | `src/claude-conversations.ts` | Behind the agent conversations contract, a Claude Code conversation's activity rule and its page: the blocks, Claude Code's own session fields (name and namesakes, saved model and effort, keep-running state, prompt, held permission request) and the picker's model list. Its actions: ordering for send (resuming first for **Resume and send**, or restarting an idle worker left on an earlier Claude Code build), **Resume**, stop and settings changes, and send retries | Claude Code adapters (commands, daemon, picker), saved job state, held permission requests, the set-aside questions, the block fold and transcript lookup |
| Relay operations | `src/relay.ts` | Manifest, operation inputs, configured target summaries and draft creation and status | Target types and the draft store interface |
| Codex conversations | `src/codex.ts`, `src/codex-rpc.ts`, `src/codex-conversations.ts` | Codex's shared app-server (`codex app-server daemon`): its checked socket, starting it in a scope of its own on a user action, the JSON-RPC channel over WebSocket (and over a short-lived app-server's standard input and output, for the model list and account usage), and for conversations: start, send (loading or joining first), stop, settings, the approvals Codex asks this connection as what each asks, and Codex's own status; in `codex-conversations.ts`, behind the agent conversations contract, a conversation's activity rule and its page (the blocks with its requests on their steps, its settings and choices), and the policy it loads in and follow-up answers | `ws`, attachment staging, transcript reading, the dismissal stores, agent-neutral contracts in `config.ts`, `blocks.ts` and `agent-conversations.ts` |
| Agent connections | `src/claude.ts`, `src/claude-retention.ts`, `src/claude-claims.ts`, `src/claude-version.ts`, `src/claude-permissions.ts`, `src/claude-permission-hook.ts`, `src/claude-picker.ts`, `src/claude-picker-host.ts`, `src/usage.ts`, `src/cli-control.ts` | Claude Code commands, permission modes and daemon, Claude Code's session-only model and effort picker (driven for one change through a `claude attach` client in a PTY host of its own), saved native background job state (idle pins, and the saved model and effort with their watch) and stale process records left by a restart, each behind its own Claude Code version list and the shared version gate, tool permission requests that Claude Code's PermissionRequest hook holds for the screen (the hook command only passes bytes to this server's socket), account usage and CLI control transport | Agent configuration types, conversation helpers and, for Codex's account usage, the Codex transport's short-lived app-server (`codex-rpc.ts`); `@lydell/node-pty` and `@xterm/headless` in the picker host only |
| Attachments | `src/attachments.ts`, `src/claude-attachments.ts` | Private file staging for Claude Code and Codex, one folder per message under each agent's own folder, and deletion of staged files after 7 days; in `claude-attachments.ts`, the text reference used by Claude Code's daemon, with caption and filename recovery for display | Checked screen files and the app data directory |
| Conversation data | `src/blocks.ts`, `src/transcripts.ts`, `src/claude-transcript.ts`, `src/codex-transcript.ts`, `src/jsonl.ts`, `src/conversation-follow.ts`, `src/diff.ts` | the screen's block contract, a page of transcript entries folded into blocks and how a tool call shows as a step, the one check of whether an approval's request can be shown whole (`cardOf`) and the latest reply's model, the transcript list, paging by byte offset and watches, Claude Code's and Codex's file formats decoded into entries (and a Codex rollout's latest settings, turn start and open follow-up questions), reading JSON lines files by byte range, the conversation an update stream follows (its watches, changed one at a time, none left once the stream closes), diff formatting | Claude Code's roster, prompt state and model-name check, and the watches the server gives it |
| Workspaces and local data | `src/workspace.ts`, `src/config.ts`, `src/store.ts` | Git worktree discovery and changes, app settings and the contracts agents share, drafts, added folders, names, pins, set-aside questions and dismissed Codex follow-ups | Git, the file system and shared diff formatting |
| Terminals | `src/terminal.ts`, `src/terminal-host.ts` | The user's login shell in a checked folder through a PTY held only by a host process per terminal (the only PTY besides the picker host's): its environment, key and output flow control, hangup and exit | `@lydell/node-pty` in the host only; `config.ts` builds the launch it is given |
| Code reads | `src/code-browser.ts` | Bounded directory/file reads, no-follow path access, protected-file exclusion, literal filename/text search | File system and Git file listing; checked roots/paths from the server |
| Browser screen | `src/view/` | Navigation and refresh in `main.js` and `refresh.js`, the one update stream per shown screen in `updates.js`, Relay presentation in `bridge.js`, each workspace's activity and this browser's finished flags in `workspace-activity.js`, and rendering and interaction in the feature modules | Same-origin screen API, browser modules and the libraries `build.ts` bundles with them |
| Code browser and layout | `src/view/code-browser.js`, `src/view/code-view.js`, `src/view/workbench.js`, `src/view/code.css` | Worktree-owned tabs/search/explorer and file presentation state, Markdown preview, read-only CodeMirror view, controlled pane layout and the worktree's terminal dock, opened only by the user | Screen API, local code library, safe document Markdown policy in `ui.js`, existing diff renderer, composer insertion callback; `main.js` owns layout selection and sidebar Focus navigation |
| Conversation history | `src/view/conversation.js`, `src/view/session-history.js` | The visible message range, scroll restoration, conversation blocks and tool controls, and the fetched history for the open conversation | Screen snapshots and older pages, shared Markdown and diff rendering, composer follow-ups |
| Existing-session composer | `src/view/composer.js` | Draft text, attachments, replies to questions, retry state and session settings controls, explicit selected-code draft insertion, and its fold behind a button on a phone | Screen snapshots, the same-origin API and reload state |
| Session controls | `src/view/session-controls.js` | Session heading, its fold to the title row on a phone, rename and Not waiting; one Stop callback with confirmation and errors scoped to the current navigation lifetime, shared by the header and composer; other running sessions under the same Claude Code name, each with a confirmed Stop | Same-origin screen API, snapshots and reload state; `main.js` coordinates the shared controls and `workbench.js` composes the single header |
| Build | `build.ts` | The screen bundle under `build/view`: files named by a hash of their contents, separate chunks for the code view and the terminal, and the manifest of what the page loads | The screen's modules and pinned Preact, markdown-it, xterm and CodeMirror packages at build time |
| Tests | `tests/fixture.ts`, `tests/*.test.ts` | Stand-ins and focused suites for the screen, drafts, transcripts, the update stream's conversation follow (with stand-in watches), conversation actions, workspaces, the terminal (with a stand-in shell), the Claude Code picker (with a stand-in `claude attach`, `tests/claude-attach-stand-in.cjs`), Codex (with a stand-in daemon and `codex` command, `tests/codex-stand-in.ts`) and usage | App entry points and shared test fixtures |

## Where new code goes

- Keep screen input validation, authorization and route wiring in `src/server.ts`. Give stateful workflows a module that receives checked input. Keep draft Start and **+** on the shared start path.
- Put what one agent's conversation is doing (`activity`) and its part of a snapshot (`page`) in that agent's conversations module (`src/claude-conversations.ts`, `src/codex-conversations.ts`), behind `src/agent-conversations.ts`. `src/server.ts` and `src/session-list.ts` ask the agents table for both and do not test the agent for either, and `src/transcripts.ts` keeps only the part every agent's rule shares: whether a conversation still asks, given what the user set aside (`stillAsks`). Listing, history, watches, start, send and stop still branch on the agent in `src/server.ts` and `src/transcripts.ts`.
- To add an agent, add it to `Agent` in `src/config.ts` and follow the type check. It stops at `agentNames` there, at the agents table in `src/server.ts`, which needs the agent's conversations module, and at a check line in `src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts`: these four test the agent with an else that would take the new agent for an old one, or list the agents by hand, so decide each such place, then name the agent on the line. `src/view/` is JavaScript, so its tests of the agent stay silent: search it for `claude` and `codex`.
- Extend the matching agent adapter for new protocol calls: Codex's app-server methods in `src/codex.ts`, after adding them to the allow-list in `src/codex-rpc.ts`. Decode Claude Code's and Codex's transcript formats in `src/claude-transcript.ts` and `src/codex-transcript.ts`, into the entries `src/blocks.ts` folds.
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

## Structure window

The [agent seam refactor](plans/agent-seam/master-plan.md) owns the structure
of these files until its slice 3 merges: `src/server.ts`,
`src/session-list.ts`, `src/transcripts.ts`, `src/agent-conversations.ts`,
every `src/claude*.ts` except `src/claude-permission-hook.ts`, and every
`src/codex*.ts`; from slice 3 also
`tools/structure.json` and the file paths in `AGENTS.md` and this map. A
change that must edit one makes the smallest edit and is brought up to date
after each slice. The plan holds the slices and their status.

## Known debt

None.

## Checks

The pre-commit hook runs `python3 tools/check_structure.py --staged`. It fails
on an import that breaks a rule above: fix the import; allowing it is the
orchestrator's or the user's decision. It only notes a file over `maxLines`
in `tools/structure.json`, and `--report` lists them. `AGENTS.md` says when to
restructure.
