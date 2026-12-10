# Agent seam refactor

Status: active

## Goal

Give each agent's conversation page and activity rule one definition in that
agent's own module, and put the agent files in a folder per agent. This is a
refactor: the code's structure changes and its behavior stays the same. The
screen's API ([docs/api.md](../../api.md)), every snapshot field, every error
text and every status code stay as they are.

The design is in
[phases/phase-01/working/target-design.md](phases/phase-01/working/target-design.md).

## Why

- Which activity rule applies to which agent is chosen in four places: the
  sidebar's rows (`src/session-list.ts`), the conversation route
  (`src/server.ts`), `src/codex-conversations.ts` and `conversationActivity`
  in `src/transcripts.ts`.
- The Codex page has one definition (`codexConversations.page`). The Claude
  Code page is assembled inline in the conversation route from five modules.
- With a third member added to `Agent`, the type check reports one error
  (`agentNames` in `src/config.ts`). Every other place that tests the agent
  still compiles and treats the new agent as one of the two existing ones.
- `src/` holds 34 TypeScript files at one level; 15 of them are one agent's
  own (11 for Claude Code, 4 for Codex).

## Decided with the user

- A third coding agent beside Claude Code and Codex is expected within months.
  Which one is not known.
- Build only what helps upkeep and growth; avoid over-engineering.
- Scope: slices 1 to 3 below. A wider design was planned and set aside: each
  agent owning its listing, history, watches, start and stop behind the
  contract, with `src/transcripts.ts` agent-neutral. It is not part of this
  refactor.
- The folder move covers the two agent folders only. File names keep their
  prefixes. The other files in `src/` stay where they are.
- Slice 2 adds a compile-time check that `Agent` has exactly two members to
  the files that still tell the agents apart with a silent else or a list
  written by hand: `src/server.ts`, `src/transcripts.ts`, `src/store.ts` and
  `src/relay.ts`.
- Slice 1 also pins the parts of the seam that slices 2 and 3 do not edit
  (part B of its pin list), for the work that follows this refactor.
- The key order inside a snapshot's `session` object may change. Its keys and
  values may not.

## Done measures

| Measure | Before | Done |
|---|---|---|
| Places that choose the activity rule by agent | 4 | 1, the agents table |
| Definitions of the Claude Code page | none: inline in the route | 1, in Claude Code's conversations module |
| Expressions in the snapshot route that test the agent or the Codex page (`agent === "claude"`, `claude ?`, `claude &&`, `codexPage?`) | 11 | 0 |
| Type errors with a scratch third member of `Agent` | 1, in `src/config.ts` | also at least 1 in each of `src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts` |
| Agent files at the top of `src/` | 15 | 1 (`claude-permission-hook.ts`) |
| Structure rule between the agent folders | none | the two folders do not import each other, and the check passes |
| Behavior | the baseline slice 1 records | every baseline test passes; slice 1's tests are not edited |

The map ([docs/architecture.md](../../architecture.md)) matches the code
after each slice.

## Slices

One worker at a time, in this order. Each slice follows the refactor rules its
brief carries and marks itself done here. Slices 2 and 3 update the map for
what they land; slice 1 lands nothing the map describes.

| # | Slice | Status | Commit |
|---|---|---|---|
| 1 | Safety net | done | `5bc6105..b2fa9d0` |
| 2 | Pilot: one page definition and one activity rule per agent | done | |
| 3 | Agent folders | not started | |
| 4 | Close | not started | |

### 1. Safety net

Tests through HTTP (`createCodingApp`) that pin what slices 2 and 3 can break
(part A) and the rest of the seam (part B). No product code changes. The pin
list is in the target design.

- Exits: each item on the pin list has a test; the baseline note
  (`phases/phase-01/working/baseline.md`) holds the pass count and test names,
  taken from the test runner's output by a command; one pinned behavior was
  broken on purpose, a test failed, and the break was reverted.
- Check: `npm test`, `npm run check`, `npm run test:browser`,
  `python3 tools/check_structure.py`; the diff touches only `tests/` and this
  plan folder.
- Rollback: discard the branch, or revert the commit. No product code depends
  on it.

### 2. Pilot

The contract for a conversation's page and activity, an agents table in
`src/server.ts`, the Claude Code page built in Claude Code's conversations
module, and the two-agent check. The worker writes the playbook
(`phases/phase-01/working/playbook.md`): the steps it took, the traps and the
check commands.

- Exits: the done measures in rows 1 to 4 hold; slice 1's tests pass
  unedited; no option, mode or parameter beyond the target design was added.
- Check: the four commands above; the type-check probe with a scratch third
  member of `Agent`; a search of `src/server.ts` for the names the target
  design removes.
- Rollback: revert the slice's commits. Slice 1's tests stay.

### 3. Agent folders

Pure renames into `src/claude/` and `src/codex/`, the import paths that
follow, the build version walking the folders, the new structure rule, and
the paths in the docs.

- Before it starts: the orchestrator changes the PTY host rule in
  `tools/structure.json` to cover `src/claude/claude-picker-host.ts` as well
  as today's path, because the check refuses a worker's change to an existing
  rule. After it merges, the orchestrator drops the old path.
- Exits: the done measures in rows 5 and 6 hold; a change to a file in an
  agent folder changes the build version; the PTY hosts still start; no file
  content changes beyond import paths and the version walk; a scratch app
  import in the moved host fails the check, and a scratch import across the
  folders fails each new rule.
- Check: the four commands above; `git diff --stat -M` shows renames; a
  scratch edit under `src/claude/` changes the build version the server
  reports.
- Rollback: revert the slice's commit. Renames revert cleanly while no later
  commit edits the moved files.

### 4. Close

Marked upkeep. Removes the structure window note from the map, records what
is left, rewrites this file as a summary with `Status: complete` and deletes
the working notes.

## Structure window

Until slice 3 merges, this refactor owns the structure of these files. Other
work that must edit them makes the smallest edit and is brought up to date
after each slice.

- `src/server.ts`, `src/session-list.ts`, `src/transcripts.ts`,
  `src/agent-conversations.ts`
- every `src/claude*.ts` except `src/claude-permission-hook.ts`
- every `src/codex*.ts`
- from slice 3: `tools/structure.json`, and the file paths in `AGENTS.md` and
  `docs/architecture.md`

Slice 1 touches only `tests/` and this plan folder.

## Pause points

The main agent stops and reports to the user:

- after slice 1 merges, because the area holds a contract the screen shares;
- after slice 2 merges, so the user can look at its diff and the playbook;
- after two failed slices in a row.

## Not now

- The wider design above. If the third agent is named, check first whether it
  keeps one transcript file per conversation.
- The sidebar reading Codex subagent rollouts again at every listing. That is
  a behavior change.
- Folders for the other files in `src/`.
- How the browser screen derives "working" and "waiting" from a snapshot.

## Project limits

- `AGENTS.md` is binding. Screen input is checked once, in `src/server.ts`;
  modules behind it trust their input.
- Tests run against the stand-ins only, never a real Claude Code or Codex.
- `src/claude-permission-hook.ts` keeps its path: the user's Claude Code
  settings name it ([docs/setup.md](../../setup.md)). `src/server.ts` keeps
  its path: `npm start` runs it. `src/relay.ts`, `src/config.ts` and
  `src/store.ts` stay beside each other: the Relay structure rule allows only
  those two imports.
- A change to the structure config's rules is the orchestrator's decision.
  Slice 3's hand-back asks for the path change and the new rule.
- Nothing is pushed or deployed.

## Next

Slices 1 and 2 are done. The baseline is
[phases/phase-01/working/baseline.md](phases/phase-01/working/baseline.md) and
the method is in
[phases/phase-01/working/playbook.md](phases/phase-01/working/playbook.md). The
main agent pauses to report to the user, then slice 3, the agent folders, which
first needs the orchestrator's change to the PTY host rule.
