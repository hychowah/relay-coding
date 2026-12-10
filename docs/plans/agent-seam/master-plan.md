# Agent seam refactor

Status: complete

## What it did

A conversation's page and its activity rule (what the conversation is doing: working, waiting for the user, idle or stopped) now have one definition per agent, in that agent's own module. A small contract, `src/agent-conversations.ts`, describes what each module answers. One agents table in `src/server.ts` is the one place that picks an agent's page or activity rule. Each agent's files also sit in a folder of their own, `src/claude/` and `src/codex/`.

This was a refactor: the screen's API, every snapshot field, every error text and every status code stayed as they were. The reason was a third coding agent, which the user expects within months. Before this work, a new agent would have compiled with almost no complaint and then been treated as one of the two old ones.

## Decided with the user

- A third coding agent is expected, but which one is not known. Build only what helps upkeep and growth, and avoid over-engineering.
- The scope was slices 1 to 4 below. The folder move was added at the user's request, and it covers the two agent folders only: file names keep their prefixes and the other files in `src/` stayed where they were.
- A wider design was planned and set aside (see "What is left").
- The user asked to continue until the refactor was finished, without stopping at the end of each phase.
- The order of keys inside a snapshot's `session` object may change. Its keys and values may not.
- The repository has no records policy, so this one initiative keeps its summary here. The working notes were deleted when it closed.

## Done measures

| Measure | Before | After | How it was checked |
|---|---|---|---|
| Places that choose the activity rule by agent | 4 | 1: the agents table | Search of `src/` for the rule's callers, and a break of each branch of the old rule in scratch, which failed a test each time |
| Definitions of the Claude Code page | none (inline in the route) | 1, `page` in `src/claude/claude-conversations.ts` | Search |
| Expressions in the snapshot route that test the agent or the Codex page | 11 | 0 | Pattern search of the route |
| Type errors with a scratch third member of `Agent` | 1, in `src/config.ts` | 8, in `src/config.ts`, `src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts` | Add a third name to the `Agent` type in `src/config.ts`, run `npx tsc`, then revert |
| Agent files at the top of `src/` | 15 | 1: `src/claude-permission-hook.ts`, whose path the user's Claude Code settings hold | Listing |
| Structure rule between the agent folders | none | two rules, one each way; a scratch import across the folders fails each | `python3 tools/check_structure.py` with the scratch import |
| Behavior | the 162 tests of slice 1 | the same 162 tests pass, with the same names | `npm test` |

Since slice 1 recorded its tests, test files changed in two ways only: one constructor call in `tests/claude-attachments.test.ts` (slice 2) and 12 import paths and two comments (slice 3). The browser suite passed 42 of 42 on the last code commit of each of slices 1, 2 and 3, run once by the slice's worker and again by the merge reviewer, one run at a time. The close changes no code and did not run it. All of this was verified against the stand-in `claude` command and the stand-in Codex daemon. No real Claude Code or Codex was used.

## Slices and commits

| # | Slice | Commits |
|---|---|---|
| 1 | Safety net: tests through HTTP that pin the seam, with no product code changed | `5bc6105..b2fa9d0` |
| 2 | Pilot: the contract, the agents table, one page definition and one activity rule per agent, and a compile-time check that `Agent` has two members | `5b83727..eb6f956` |
| | The orchestrator's change to the PTY host rule in `tools/structure.json` | `22e7379` |
| 3 | Agent folders: the moves, the two structure rules and the paths in the docs | `64cd8c2..82b4446` |
| 4 | Close: this summary, and the map's records | the commit that rewrote this plan as a summary and deleted the working notes |

## What is left

Listing, history, watches, start, send and stop still tell the agents apart. The map's Known debt entry describes this and how to find each place.

Not done on purpose:

- The wider design: each agent owning its listing, history, watches, start and stop behind the contract, with `src/transcripts.ts` neutral. If the third agent is named, first check whether it keeps one transcript file per conversation, because the design assumes it does.
- The sidebar reads Codex subagent rollouts again at every listing. Changing that changes behavior.
- Folders for the other files in `src/`.
- How the browser screen works out "working" and "waiting" from a snapshot.

Odd behavior that the tests pin as it is. A refactor changes no behavior, so these were left alone. Each is a candidate for a separate fix, not a decision.

- A Claude Code session running in a terminal ignores the saved model and effort but still reads the keep-running pin. (`tests/conversation-snapshot.test.ts`, the Claude Code snapshot test.)
- A Codex conversation with open follow-up questions waits and asks, but its snapshot sets no `asked`. The screen shows Not waiting only when the snapshot has `asked`, so it is not offered there; a follow-up question has its own dismissal. The same holds for a followed Codex conversation that Codex says is asking. (`tests/conversation-snapshot.test.ts`, the two Codex tests on questions.)
- A Codex row that this app's connection follows stays active however long it has been quiet, even while Codex says it is idle. (`tests/workspaces.test.ts`.)
- Claude Code's settings route checks the model before it looks the conversation up. A bad model for an unknown conversation answers 400, and a good one answers 404. (`tests/claude-conversations.test.ts`.)
- When Codex cannot list its models, the snapshot offers no models, but the + form's choices answer 502 with Codex's reason. (`tests/conversation-snapshot.test.ts` and `tests/drafts.test.ts`.)

Limits to know:

- The two-agent check line sees a new member of `Agent`. It stays silent when a member is removed.
- The build version's walk of the agent folders has no test of its own. It was checked by hand in slice 3.
- A merge that moves a file the server starts by path needs a restart of the server with it. See [development](../../development.md).

## Where to look now

The [architecture map](../../architecture.md) says where code goes and how to add an agent.
