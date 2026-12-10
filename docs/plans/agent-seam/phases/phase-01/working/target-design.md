# Agent seam: target design

Working note for the [agent seam refactor](../../../master-plan.md). It is
deleted when the plan closes. Line numbers are those of main at `f1f2bd7`.

## Slice 1: what the tests pin

All tests go through HTTP (`createCodingApp`, `tests/fixture.ts`) against the
stand-ins. Before writing a test, look for an existing one that already pins
the item, and name it in the baseline note instead of writing a second one.

Part A guards slices 2 and 3 and comes first.

- The whole `session` object of `GET /api/conversations/:agent/:id`, compared
  as a value, for each agent and state:
  - Claude Code: a background job idle, in a turn and at a prompt; an
    interactive session in its terminal; a stopped conversation; with a saved
    model and effort; with no saved model and a latest reply's model
    (`lastUsed`); with a listed name and namesakes; with the keep-running
    state; with a held permission request.
  - Codex: one this app's connection follows and one it does not; with an
    approval request on its step; with an open follow-up question; with a
    question the user set aside; with the model list.
- A conversation's sidebar row and its page give the same status and
  `asking`, for each agent, before and after **Not waiting**.
- A Codex row this app's connection follows, quiet for a long time, has
  `active: true`. (`tests/workspaces.test.ts:322` checks only the workspace
  `working` lists.)
- The workspace activity counts include a conversation beyond the listed
  rows.
- The Claude Code settings route refuses a model outside the picker's list
  with its 400 text and accepts `default`.
- `conversation-changed` arrives for a saved-setting change, a held
  permission request and a Codex status change.

Part B pins the rest of the seam. Slices 2 and 3 do not edit it; the user
approved these tests for the work that follows this refactor.

- Sidebar: the 30-row cutoff, a pinned conversation beyond it, the warning
  when Claude Code's list fails, and Codex's indexed name
  (`session_index.jsonl`) and a change of it.
- The permission mode sent for a draft's Start and for **+**, per agent.
- Every 400 text of both start forms.
- Both choices bodies, and the 502 text when Codex's model list fails.
- The 400s for an action sent to the wrong agent.
- The large body limit on both messages routes.
- Relay's operations schema and the `parseTargets` error text.

## Slice 2: the contract

```ts
// src/agent-conversations.ts (new, types only, at the top of src/)
import type { Block } from "./blocks.ts";
import type { Conversation, SessionActivity, Transcript } from "./transcripts.ts";

/** What each agent defines of its conversations for the sidebar and the conversation page. server.ts holds one
    entry per agent in its agents table, the only place that picks an agent's rule. Listing, history, watches,
    start, send and stop are not here: they still branch on the agent in server.ts and transcripts.ts. */
export interface AgentConversations {
  /** What the conversation is doing: one answer for its sidebar row, the workspace counts and its page.
      `running`: its row shows as active. Reads only the conversation given and what this app already holds. */
  activity(conversation: Conversation): SessionActivity & { running: boolean };
  /** The agent's part of the conversation's snapshot, from the transcript just read. Starts and attaches
      nothing. State it cannot read is left out; it does not reject for it. */
  page(transcript: Transcript): Promise<ConversationPage>;
}

/** The agent's part of a snapshot (docs/api.md). The route adds what this app knows: the conversation's name,
    its workspace place and the transcript's cursor. */
export interface ConversationPage {
  /** The transcript's page as blocks, with the agent's open requests on their steps. */
  blocks: Block[];
  contextUsed?: number;
  /** The same answer `activity` gives for this conversation. */
  activity: SessionActivity;
  /** What Not waiting would set aside: the question or reply the page shows as waiting for the user. */
  asked?: string;
  turnStartedAt?: number;
  /** False while only the agent's own terminal takes this conversation's input. */
  canSend: boolean;
  /** The header's model, effort and permission mode. Null: nothing reports it, or the agent shows it in `own`. */
  model: string | null; effort: string | null; permissionMode: string | null;
  /** What the composer offers for each. */
  choices: { models: { id: string; label: string }[]; efforts: readonly string[]; permissionModes: { id: string; label: string }[] };
  /** The session fields only this agent has, as docs/api.md names them, in the form the screen gets. The route
      spreads them under the common fields, so one named like a common field is not sent. */
  own?: object;
}
```

Who fills it:

- `createClaudeConversations(claudePath, attachmentRoot, dismissed, permissions)`
  returns the contract and its own `send`, `resume`, `stop` and `setSetting`.
  `dismissed` is `Pick<DismissedQuestions, "get">` and `permissions` is
  `Pick<ClaudePermissions, "held">`. Its `page` builds what the route builds
  inline today. It exports `PICKER_MODELS` (today's `nativeClaudeModels`) for
  the settings check at `server.ts:713`. A local `ClaudeSessionFields` type
  lists Claude Code's own fields: `claudeName`, `namesakes`, `claudeSettings`,
  `settingsUnavailable`, `keepRunningWhenIdle`, `keepRunningUnavailable`,
  `prompt` and `permissionRequest`.
- `createCodexConversations` keeps its constructor. Its `page` takes over the
  Codex half of `header`. `followed` becomes private to it.
- `createSessionList(claudePath, agents, pins, names, codexFollowed)`, where
  `agents` is `Record<Agent, Pick<AgentConversations, "activity">>`.
  `codexFollowed` stays because `list` in `transcripts.ts` takes it.
- `src/server.ts`:
  `const agents = { claude: claudeConversations, codex: codexConversations } satisfies Record<Agent, AgentConversations>;`

What the snapshot route keeps: the transcript read and its 404; the title from
this app's names, the transcript or the folder; `placeOf` for `branch`,
`worktree`, `targetId` and `hasGit`; `conversation`, `agent`, `agentName`,
`attachmentLimits`, `folder`, `startedAt`, `replyRevision`; and the `before`
cursor. It builds `session` from `page.own` first, then those, then the page's
activity and other fields, with no test of the agent.

Decisions and their reasons:

- `activity` answers `running` itself: Claude Code gives the conversation's
  `running`, Codex gives `running || followed`. The row needs to know whether
  it shows as active; `followed` is Codex's word.
- Each agent's module owns its whole activity rule, and `src/transcripts.ts`
  keeps only `stillAsks`: whether the conversation still asks, given what the
  user set aside. The shared `conversationActivity` tested the agent twice, so
  the agents table was not the only place that picked a rule (merge review,
  2026-12-10).
- Claude Code's module takes the dismissed-questions store, as Codex's already
  does for the same rule. Its construction in `server.ts` moves from line 86
  to beside Codex's, after the store exists (line 256). Nothing between uses
  it.
- `SessionActivity` and `QUESTION_LENGTH` stay in `src/transcripts.ts`. The
  contract imports `Conversation` and `Transcript` from that file; moving them
  would make the two files import each other.
- `own` is untyped at the contract. One agent has own fields and the route
  only spreads them, so a type parameter would have no reader. Spreading
  `own` first keeps a name clash from changing a common field.
- The contract file is separate so that the agent modules can import it;
  they cannot import `src/server.ts`.

Slice 2 removes:

- `src/server.ts`: the types `ClaudeKnown` and `HeaderSettings`; `header`,
  `claudeSettings` and `nativeClaudeModels`; the snapshot route's locals
  `claude`, `saved`, `codexPage`, `activity`, `turnStartedAt` and `setAside`;
  the imports `keepRunningState`, `savedSelections`, `type SavedSelections`,
  `claudeSettingsUnavailable` and `conversationActivity`.
- `src/session-list.ts`: the `dismissed` and `codexActivity` parameters and
  the branch at line 49.
- `src/codex-conversations.ts`: `CodexPage` and `CodexSettings`.
- `src/claude-conversations.ts`: the export of `claudeSettingsUnavailable`.

The one test edit: `tests/claude-attachments.test.ts:145` passes
`{ get: () => undefined }, { held: () => undefined }` to the constructor. Its
assertions do not change.

The order of independent reads changes: the saved settings and the pin state
are read inside `page`, before `placeOf`. None depends on another.

### The two-agent check

`src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts` each
carry this line with its comment. Each file gets its own line, not a shared
helper, because each file needs its own visit when an agent is added.

```ts
// This file tells the agents apart with tests whose else takes every other agent for one of these two (search
// for "claude" and "codex"). A new member of Agent fails the type check on the next line: decide each of those
// tests for it, then name it here. The line does nothing at run time.
(undefined as unknown as Exclude<Agent, "claude" | "codex">) satisfies never;
```

In `src/store.ts` and `src/relay.ts` the first sentence says the file lists
the agents by hand (`FolderStore.list`; the draft operation's `enum`).
`src/usage.ts` and `src/conversation-follow.ts` do not carry it: a third agent
without a usage reader or a saved-settings watch changes nothing there.

Tried in scratch on `f1f2bd7`: with the line in `src/transcripts.ts` and a
third member of `Agent`, the type check reports `TS1360` in that file beside
the error in `src/config.ts`; with two members it passes.

`src/view/` is JavaScript, so its tests of the agent stay silent. The map's
entry on adding an agent says so.

## Slice 3: the folders

- `src/claude/`: `claude.ts`, `claude-conversations.ts`,
  `claude-transcript.ts`, `claude-attachments.ts`, `claude-retention.ts`,
  `claude-claims.ts`, `claude-version.ts`, `claude-permissions.ts`,
  `claude-picker.ts`, `claude-picker-host.ts`.
- `src/codex/`: `codex.ts`, `codex-rpc.ts`, `codex-conversations.ts`,
  `codex-transcript.ts`.
- `src/agent-conversations.ts` stays at the top: both folders import it.

What depends on the paths:

- **The build version** (`src/server.ts:40`) lists only the files at the top
  of `src/`. It must walk the folders and sort by relative path, in the same
  commit as the move. The version changes once with the move.
- **The PTY host rule** in `tools/structure.json` names
  `src/claude-picker-host.ts`. The check fails a commit that changes an
  existing rule's `files` or `forbid` (`loosening` in
  `tools/check_structure.py`), and a rule whose files match nothing fails
  nothing. So the orchestrator changes that rule's path before the move, to
  cover the new place as well as the old; the worker renames and adds the new
  rules; the orchestrator drops the old path afterwards. The worker never
  edits an existing rule.
- `src/claude/claude-picker.ts` finds its host by a URL beside itself, so the
  two move together. `src/terminal.ts` and its host stay.
- 12 import lines in `tests/` name a moved file.
- Paths in text: `AGENTS.md`, `docs/architecture.md`, `docs/using.md:203`,
  `docs/development.md:87` and `:95`, the `fix` texts of the hook rule and the
  PTY rule, and two comments in `tests/browser/` (`session-history.test.ts:10`,
  `phone-layout.test.ts:10`).

The new rule, as two entries that use the existing rules' import prefix:

- files `src/claude/**/*.ts` forbid a path matching
  `["'](?:\.\.?/)(?:[^"']*/)?codex/`;
- files `src/codex/**/*.ts` forbid the same with `claude/`.

It sees direct imports only. It does not see a path on a different line from
`from`, a `new URL(...)`, or an import that passes through a top-level file.
The folders are not layers: files in both import `../transcripts.ts`, which
imports from both, and `claude/claude.ts` reaches `codex/codex-rpc.ts` through
`../usage.ts`. The map says so.

Exits beyond the plan's: a scratch app import in the moved host fails the
check, and a scratch import across the folders fails each new rule.

## Hidden coupling

- `descriptions` in `src/transcripts.ts` is module state, replaced whole at
  each listing. Slices 2 and 3 do not touch it.
- Tests that import the seam's internals: `tests/transcripts.test.ts`
  (`watch`), `tests/conversation-follow.test.ts`,
  `tests/claude-attachments.test.ts` (`createClaudeConversations`).
- `reply:<n>` in `claudeAsk` is stored in `dismissed-questions.json`. It stays
  byte for byte.
- No test compares a snapshot's raw text, so the key order may change.

## Unknowns

- Whether a third agent keeps one transcript file per conversation. It
  decides whether the wider design fits; nothing in slices 1 to 3 depends on
  it.
- Coverage of the seam is not measured. Slice 1 looks for an existing test
  per pin item.
- In the planning session's runs, the browser suite failed 2 of 32 on
  `dfc64f3` and passed a rerun. Main has two fixes since (`9b171dc`,
  `f1f2bd7`), and one run on `f1f2bd7` passed 42 of 42. One clean run does not
  show the flake is gone. Slice 1's baseline note records its own runs.
