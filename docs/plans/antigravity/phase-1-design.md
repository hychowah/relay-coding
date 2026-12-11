# Phase 1 design: Read

Working record for phase 1 of [the master plan](master-plan.md); deleted when the phase closes. Written by an
independent planner (/strategic-design-plan) on 2026-12-11. The user chose option B ("refactor first") and a probe read
once after the user's own agy run (no polling during a turn).

## Design

**Goal.** Make Antigravity (agy ≥ 1.5.10) a third `Agent` whose conversations show in each workspace's sidebar with
agy's title and a working/idle state, and open as blocks with paging and live updates, while starting, attaching and
sending nothing, in the structure a three-agent app would have had from the start, and that phase 2 (drive over
`agy acp`) and phase 3 (settings, usage) extend without reshaping. No plug-in layer.

The seam plan's check: agy does keep one transcript per conversation (`brain/<id>/.system_generated/logs/transcript.jsonl`),
but its folder, title and status live outside it, in a SQLite index (`conversation_summaries.db`, WAL mode).
`~/.gemini/antigravity-cli/conversations/` also exists (in hapi, `<id>.db` protobuf trajectories).

### Options

- **A. A third branch in `src/transcripts.ts`.** agy's knowledge lands in about 9 places of a file that already
  changes for two agents; agy's busy rule in `transcripts.ts` while its activity rule sits in its own module (one
  decision in two files); locks in stat-and-byte-offset for an unverified format.
- **B. Each agent owns its conversations behind the contract; the shared code keeps only rules and engines.**
  `AgentConversations` answers `candidates()`, `read(id)`, `history(id, before)`, `watch(id, onChange)`. The sidebar's
  cut rule runs once in `session-list.ts` over every agent's candidates. `transcripts.ts` becomes a neutral JSONL
  engine. agy is one folder plus a line in the agents table.
- **C. agy on a side path** special-cased by `session-list` and the routes. Rejected: special–general mixture.

### Chosen: B

Simplest common-case interface: `createSessionList(agents, pins, names)` loses `claudePath` and `codexFollowed`; the
routes stop testing the agent for reading; `activity(conversation)` and the shared `Transcript` type with Claude- and
Codex-only fields leave the contract and become private to each agent. Robust to the probe: the cursor is a position
each agent defines. It moves existing code behind an interface with three real implementations, held in a fixed table.

#### Boundaries

`src/agent-conversations.ts` (contract, types only):

```ts
/** What each agent answers about its conversations. server.ts holds one entry per agent in its agents table, the only
    place that picks an agent. Start, send and stop are not here; they branch on DrivenAgent in server.ts. */
export interface AgentConversations {
  /** Every conversation the sidebar may show, in any order, each with when it was last written and whether it may run
      or ask now wherever it is. Reads no transcript. `warning`: agent state that could not be read; the candidates
      that could be read still come. Throws nothing. */
  candidates(): Promise<{ candidates: Candidate[]; warning?: string }>;
  /** The conversation's snapshot parts: its row, its start, the agent's page and the position before that page.
      Undefined when it has no transcript here. Starts and attaches nothing. */
  read(id: string): Promise<Opened | undefined>;
  /** The page before `before` (a position from `read` or `history`) as blocks; undefined when nothing is there. */
  history(id: string, before: number): Promise<{ blocks: Block[]; before: number | null } | undefined>;
  /** Calls `onChange` once it watches and whenever what `read` answers may have changed, until the stop. */
  watch(id: string, onChange: () => void): Promise<() => void>;
}
/** One conversation as the sidebar orders and cuts it, read without opening its transcript. */
export interface Candidate {
  id: string; lastWriteAt: number; mayRun: boolean;
  /** Its row. `accept` is given while the sidebar still lists by folder, and `listed` says whether it took this folder.
      A row not listed comes back only while it runs or asks (it counts in its workspace's activity). A row the sidebar
      never shows (a subagent's) never comes back. */
  look(accept?: (folder: string) => boolean): Promise<{ row: Listed; listed: boolean } | undefined>;
}
export interface Listed { id: string; title: string; folder: string; lastWriteAt: number; replyRevision: number;
  activity: SessionActivity & { running: boolean } }
export interface Opened { listed: Listed; startedAt: number; before: number | null; page: ConversationPage }
```

`ConversationPage` keeps its fields except two. `activity` goes: `listed.activity` carries the same answer, and the
snapshot route reads it there. `canSend: boolean` becomes `cannotSend?: string`: why the screen
cannot send now, a phrase shown as text, absent when sending works. Claude Code's terminal case moves into Claude's page
("To type here, run /bg in its terminal."); agy's says this app reads Antigravity conversations but does not send to
them yet. The snapshot carries `cannotSend` in place of `canSend`.

- **`src/session-list.ts`** owns the sidebar rule once: merge all agents' candidates newest first; a candidate is
  listable while fewer than `LISTED_SESSIONS` rows are taken or when pinned; skip one neither listable nor `mayRun`
  before any transcript is read; else `look(listable ? accept : undefined)`; apply this app's names and pins, join
  warnings. Titles are bounded inside each agent with the one `oneLine` helper, where the old code bounded them, so the
  snapshot's title is bounded too and a name this app saved is not cut again.
- **`src/transcripts.ts`** (neutral, imports no agent): `TranscriptFile`, `present(places)`,
  `page(file, decoder, {before, bodies})` unchanged, `watchTranscript(find, onChange)` (the existing
  retry-until-it-appears watch, given a path finder), and in increment 1 nothing else; increment 3 adds the listing-cache
  helper (below). Its two-agent check line is deleted.
- **Beside the contract.** `SessionActivity` is a type in `src/agent-conversations.ts`. `src/agent-shared.ts` holds
  what every agent's module uses: `stillAsks`, `oneLine` and `watchAll(starts)`: start watches in order; if one fails,
  start no more and give the stop of the ones already started (pinned by the follow tests).
- **`src/conversation-follow.ts`** takes `watch(conversation, onChange)` and keeps one follow at a time and none left
  after close, and nothing else. Claude Code's order (saved settings, then live, then transcript) and its comment move to Claude's `watch`.
- **Claude and Codex.** `claude-conversations.ts` and `codex-conversations.ts` take what `transcripts.ts` held for each
  (Claude: roster, `claudeAsk`, prompt, `listedName`, the attachment decoder, `claudeSendContext`; Codex: `codexRuns`
  and its constants, turn and follow-ups, the title index, `codexLatest`, "followed"), each with its own description
  cache. File formats stay in `*-transcript.ts`. `QUESTION_LENGTH` moves to `config.ts`.
- **`src/antigravity/antigravity-transcript.ts`** (agy's format, as built in increment 2 after the probe's notes):

  ```ts
  // Antigravity's own files (read from agy 1.5.27 only; the header lists what was observed and what is assumed): the
  // conversation list in conversation_summaries.db, read only,
  // and each conversation's steps in brain/<id>/.system_generated/logs/transcript_full.jsonl, decoded into blocks.ts
  // entries. Opens only these names under agy's data folder, by fixed name and a checked id. It never lists that
  // folder, so agy's OAuth token beside them is never opened.
  export interface Summary { id: string; title: string; folder: string; working: boolean; modifiedAt: number }
  /** agy's top-level conversations that have a file: workspace. With no store: none. With a store it cannot read:
      none, plus `unreadable`. */
  export function summaries(root: string): { summaries: Summary[]; unreadable?: true };
  export const databaseFiles: (root: string) => string[];          // the database and its -wal, for the watch
  export const transcriptPath: (root: string, id: string) => string; // from a checked id only
  export async function describe(path: string, size: number): Promise<{ startedAt: number; prompt: string }>;
  export function decoder(): (line: Line) => Entry | undefined;      // one entry per step
  ```

  `root` is the injected data root (agy has no data-root variable). `working`: agy's status is not
  `CASCADE_RUN_STATUS_IDLE`; `modifiedAt`: the row's `last_modified_time`, for the 15-minute bound. Decoding:
  `USER_INPUT` → a user part, only the text inside `<USER_REQUEST>`; `PLANNER_RESPONSE` → thinking, text (`unread`),
  then one call per `tool_calls[k]` with its plain JSON args; the `GENERIC` step that follows → its result (error when
  `status === "ERROR"`, a `RUNNING` one shown as its content, leading "Created At:"/"Completed At:" lines stripped);
  `SYSTEM_MESSAGE` → an event note. Call/result ids from step indexes (call k of planner step n is `n+1+k`), stable on
  every page. `run_command` {CommandLine} maps onto `bash` {command} and `read_file` {Path} onto `read` {file_path};
  others keep their name. `blocks.ts` unchanged.
- **`src/antigravity/antigravity-conversations.ts`** behind the contract (as built in increment 3): `candidates()` = one
  `summaries(root)` read plus `present()` on each transcript, `lastWriteAt` the transcript's mtime, `mayRun` = `working`
  and agy's row or the transcript written within 15 minutes (the later of `modifiedAt` and the mtime); `look` checks the
  folder before reading the transcript, rows from the summary, title agy's else preview else first prompt else
  "Antigravity conversation", `replyRevision` through the shared listing cache; `read`/`history` = `page()` with agy's
  decoder; `watch` = `watchAll` over `watchTranscript` of the database, its `-wal` and then the transcript (the notes'
  U8: a turn's end shows only in the database; `watchTranscript` now looks again for a file deleted or replaced under
  its watch, since SQLite deletes the `-wal` when its last connection closes); activity `running` while it may run else `idle`; page with empty
  `choices`, null model/effort/mode and `cannotSend` "This app reads Antigravity conversations but does not send to them
  yet." The listing cache is `listingCache<About, Kept>()` in `transcripts.ts` (each call starts a listing and answers
  its `describe(file, read, key?)`; `Listing<About, Kept>` names it) with `replyRevision(entry, file, decoder)`, used by
  all three agents; Codex's key is its indexed title, and it keeps its turn and follow-ups on the entry.
- **Names and types.** `Agent = "claude" | "codex" | "antigravity"`, `agentNames.antigravity = "Antigravity"`.
  `DrivenAgent = Exclude<Agent, "antigravity">` in `config.ts`, commented as the agents this app starts, sends to and
  stops; `Target.agents`, `Draft.agent`, `start`, `modeOf`, `/api/choices` and the action routes are typed
  `DrivenAgent`. The check lines in `server.ts`, `relay.ts`, `store.ts` become `Exclude<DrivenAgent, "claude" | "codex">`;
  phase 2 deletes the `Exclude` and the compiler points at every start/send/stop place. (Later replaced: the agents this app drives are one list, `DRIVEN_AGENTS` in `config.ts`, from which `DrivenAgent` and `isDriven` derive; only `server.ts` keeps a check line.)

#### Error model

- **`server.ts`, once:** conversation middleware: agent a key of `agentNames` and id matches `CONVERSATION_ID`, else 404.
  One `driven(agent)` check for `messages`, `stop`, `settings`, `approvals`, `questions`, `resume`, `keep-running`:
  400 "This app does not act on Antigravity conversations yet." (built as one middleware over every POST under a
  conversation except `pin`, `rename` and `not-waiting`, so a new action route is refused by default; `driven` names
  the driven agents, and the message names the agent from `agentNames`). Inside those routes the agent is a `DrivenAgent`.
  `pin`, `rename` and `not-waiting` take any agent. The cursor is checked as today; agent modules trust id and cursor.
- **agy reader, at its own edge:** skip a summary whose id is not a UUID, whose workspace is not a `file:` URL (the first
  `file:` one is used), or that is a child conversation. Each line parsed alone; a malformed one skipped. A missing data
  folder or db: no candidates, no warning. A db that exists but cannot be opened or queried (busy past a short timeout,
  schema changed): no candidates and the listing warning "Antigravity's conversation list could not be read." A missing
  transcript drops the candidate; `read` gives undefined → 404. A db that cannot be read makes `read` and `history` throw
  `Unreadable` (agent-shared.ts) with the listing's reason, which the snapshot and history routes answer as 502 (added
  at the merge review, so a busy list is not taken for a missing conversation).
- **Untrusted text:** titles through one `oneLine` helper; step text rendered as today.

#### Fits later phases

Phase 2 adds agy's send, stop and approvals on `DrivenAgent`; its ACP live state joins agy's `watch` and `read`;
`cannotSend` disappears for agy. Phase 3 adds choices and usage. Process ownership is untouched.

## Plan

Increment 1 can start now; increment 2 waits for the probe; increment 3 needs both. One browser suite at a time, only
when the 1-minute load average is below about 8.

0. **Probe (before increment 2).** The user runs a short `agy` conversation. Findings, field names and enumerations
   only, go in `docs/plans/antigravity/phase-1-notes.md` (deleted at phase close). If agy writes no JSONL transcript
   (only `conversations/<id>.db`), stop and return to the user. Increment 1 stands either way.
1. **Each agent owns its conversations (refactor, behavior unchanged).** The contract above, the neutral
   `transcripts.ts`, the sidebar rule in `session-list.ts`, `watchAll`, and `cannotSend`. Claude and Codex implement
   the contract with code moved from `transcripts.ts`, `session-list.ts`, `conversation-follow.ts` and `server.ts`.
   Routes ask the agents table; `isConversation` reads the keys of `agentNames`. The `cannotSend` reshape changes the
   screen (composer, session-controls, workbench) and the snapshot field: the only visible change, the same text now
   from Claude's page. Tests: HTTP suites unchanged except `canSend` → `cannotSend`; `transcripts.test.ts` imports
   `watchTranscript`; the three-watch ordering test moves from `conversation-follow.test.ts` to
   `claude-conversations.test.ts`, with a Codex counterpart in `codex.test.ts` over Codex's real `watch`, and the
   follow tests run against `watchAll`. `npm test`, `npm run check`, one
   browser-suite run.
2. **agy's format reader.** `src/antigravity/antigravity-transcript.ts` from the probe's findings, importing only
   `../blocks.ts`, `../jsonl.ts`, `../config.ts` and `node:sqlite`. `tools/structure.json`: each agent folder forbids
   both others. `tests/fixture.ts` gains `antigravityStore(root)` (synthetic db with the probe's schema plus transcript
   lines). `tests/antigravity-transcript.test.ts`: decoding cases and summaries edge cases listed in the error model.
3. **Antigravity as the third agent, read-only.** `antigravity-conversations.ts` ("Antigravity conversations as this
   app reads them: listing, snapshot, history and watch from agy's own files (antigravity-transcript.ts). Starts,
   attaches and sends nothing."); `Agent`, `agentNames`, `DrivenAgent`, check lines, `driven()`, the agents-table entry;
   the data root from agy's own variable if the probe finds one, else an `antigravityRoot` option of `createCodingApp`
   that `main` sets to `~/.gemini/antigravity-cli`. Screen: `main.js` agent list, `ui.js` `AgentMark` third mark and
   CSS, composer shows `session.cannotSend`. Docs: AGENTS.md reading rule for agy (two fixed names, read only, never the
   token, starts nothing; every action route refuses it) and the transcript-formats line; architecture.md (row, data
   row, To add an agent, Known debt); api.md (agent values, `cannotSend`, cursor as an agent-defined position);
   using.md (read-only for now); setup.md (data root); development.md (verified only against the synthetic store);
   README one line. agy's listing cache reuses one helper pulled into `src/transcripts.ts` from the one Claude's and
   Codex's modules now each repeat (generation swap, size and mtime check, `replyRevision`), not a third copy.
   `tests/antigravity.test.ts` through HTTP: listing per workspace and all projects, title and
   fallback, snapshot blocks, `before` and `/history` paging, working vs idle with the 15-minute bound, missing store
   (other agents' rows still come, no warning), unreadable store (warning; snapshot and history 502 with the reason), a transcript append firing
   `conversation-changed`, every action route 400, the snapshot's `cannotSend`.
4. **Exit evidence and close.** The user sees the probe conversation in its workspace's sidebar on the running app and
   opens it (a restart needs the user's go-ahead). Then update the master plan's status and delete this file and the
   notes.

Deliberately not built: reading `conversations/<id>.db`, `history.jsonl` or older agy formats; asking/waiting states for
agy; context meter, header model, usage; subagent (swarm) conversations; a warning for a missing store; generic agent
registration; generalizing `Conversation`'s Claude- and Codex-only fields (they become private in increment 1).

**Deletes** (with their increment):

- `src/transcripts.ts`: `list`, `read`, `readHistory`, `codexLatest`, `claudeSendContext`, agent-aware `watch`, `find`,
  `files`, `describe`, `decoderOf`, `conversation`, `codexRuns`, `claudeAsk`, the `descriptions` cache, `Transcript`,
  the `QUESTION_LENGTH` re-export, the check line, its claude and codex imports (moved, not copied). `SessionActivity`,
  `stillAsks` and `oneLine` leave it for `agent-conversations.ts` and `agent-shared.ts`.
- `src/agent-conversations.ts`: `activity` and `page(transcript)` in the contract, `ConversationPage.activity`, `canSend`, the comment "Listing,
  history… are not here".
- `src/session-list.ts`: the `claudePath` and `codexFollowed` parameters and the `list` import.
- `src/conversation-follow.ts`: `ConversationWatches` and the Claude-specific ordering comment.
- `src/server.ts`: the `read`, `readHistory` and `watch` imports; `conversationWatches` and its `agent === "claude"`
  live branch; the hand-written agent list in `isConversation`; the history route's `pageBlocks` call.
- `src/view/composer.js`: the hard-coded "To type here, run /bg in its terminal."
- `tests/conversation-follow.test.ts`: the three-watch ordering test (moved).
- `docs/architecture.md`: the Known-debt paragraph on listing, history and watches, and `transcripts.ts` in the
  check-line list.
- `docs/plans/agent-seam/master-plan.md`: the "What is left" bullet on the wider design, which this completes.

## Unknowns (answered by the probe, read once after the user's run)

| # | Unknown | Changes |
|---|---|---|
| U1 | Does agy 1.5.27 write `brain/<id>/…/transcript.jsonl` for a terminal run, or only `conversations/<id>.db`? | Whether increment 2 exists as planned |
| U2 | Step fields and values: `source`/`type`/`status` values, `tool_calls` arg encoding, tool names and keys, whether action steps directly follow their planner step, `USER_INPUT` wrapping, `created_at` format | The decoder and tool mapping |
| U3 | Is `transcript_full.jsonl` a complete copy or only the truncated rows? | Which file is paged |
| U4 | Summaries db: `workspace_uris` shape, `status`/`not_fully_idle` values after an interrupted turn, time formats, parent id, whether a terminal run writes a row | Listing source, `working`, folder |
| U5 | Does a read-only `DatabaseSync` on the WAL db see current rows, or hit SQLITE_BUSY? | Busy timeout and warning policy (not probed live: the user chose after-the-fact reading) |
| U6 | Does agy honor a data-root variable? | Env variable or injected root |
| U7 | Is the transcript appended step by step, or replaced? | Whether watching the file is enough |
| U8 | Does agy's summary status change after the last transcript write (turn end)? | If yes, agy's `watch` also covers the summaries file, or the design says how an open page learns that the turn ended |

## Worker rules

Implement the plan's interfaces and nothing else. A part the plan does not name is complexity its design did not
account for.

- Remove everything on the plan's **Deletes** list in the same change. Fix the imports, links and docs that pointed at it.
- Add no option, layer, mode, compatibility path, fallback or helper that the plan does not name. When one seems
  necessary, ask the requester before adding it.
- Check each input once, at the boundary the plan's error model names. Code inside that boundary trusts it.
- Put probes and experiments where the plan says, outside the product tree.
- Tests: one fast behavior test for each new or changed behavior, through the public interface. Leave private internals
  untested and slow tests out of the default run. Delete the tests of code that this change deletes.
- Docs: update the standing docs that this change makes wrong. File process notes only where the repository's records
  policy says.

In the hand-back (deliver-change's format), list under the deviations **every addition that is not in the plan and the
reason for it**, and anything on the Deletes list that you could not remove and why.
