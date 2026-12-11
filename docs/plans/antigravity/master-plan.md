# Antigravity as the third agent

Status: agreed 2026-12-11; phase 1 done 2026-12-11 (main e1a2a6d, deployed with a9f2cdd); phase 2 done 2026-12-12 (main b95683d, deployed 03:52:19 HKT); phase 3 done 2026-12-12 (S1 f48996b, S2 4e2e963 and 1f70535, then this close-out; not deployed; account usage not built)

## Outcome

Google Antigravity conversations (the `agy` CLI) work on this screen as Claude Code and Codex ones do. You
can see them in the sidebar, open their history, start one with **+** or from a draft, send, stop, answer
approvals and questions, and choose a model (with its effort) and a permission mode.

Scenarios:

- You ran `agy` in a terminal in a workspace. Its conversation shows in that workspace's sidebar under
  agy's own title, and opening it shows its history as blocks.
- You start one with **+**: choose Antigravity, a mode and a model, type a prompt and watch it work. When
  agy asks to run a command, an approval card offers Approve or Deny. When agy asks a question
  (`ask_question`), the question card shows.
- Stop ends the running turn. Your next message continues the same conversation.

Disappointing results to avoid: a turn that hangs with no card; a message sent twice; agy running a
command that you never approved because this app answered for you.

## Decided with the user

- Full support, delivered in the three phases below.
- The sidebar lists every agy conversation on this machine whose workspace matches, wherever it was
  started, as it does for the other agents.
- Modes: **Default** (agy asks as its own `toolPermission` setting says), **Accept edits**, **Plan** and
  **Always proceed**. Always proceed is agy's own `agy acp --dangerously-skip-permissions`: agy skips its
  prompts itself, and this app never answers an approval for the user. hapi answers approvals itself; this
  plan does not.
- This app's server owns `agy acp` (decided 2026-12-11): one process per active conversation, closed when idle.
  A service restart ends a running Antigravity turn, and the next Send resumes the conversation. No separate
  host process.
- The format probe uses a conversation the user runs with `agy` by hand. The agent reads the result's
  layout read-only and copies no conversation text into the repository. Test data is synthetic.
- A draft's Start may choose Antigravity (decided 2026-12-11, phase 2's design), since the Relay draft operation takes its
  agents from the same list; a Relay operation only creates the draft, and only the user's Start on the screen starts it.
- Terms, checked 2026-12-11 on Antigravity's Terms (clause 6) and FAQ: wrapping the unmodified harness
  in a third-party interface through ACP, and headless `agy -p`, are permitted. Using Antigravity's
  credentials or OAuth tokens directly in other software is not. This app never reads
  `~/.gemini/antigravity-cli/antigravity-oauth-token`.

## What is known

- agy (1.5.27 on this machine) has no shared daemon to attach to. Its control channel is `agy acp`,
  JSON-RPC over the standard input and output of a child process. The ACP session id is the conversation
  id, a UUID, and `session/resume` continues a conversation without replaying it.
- Each conversation has a folder, `~/.gemini/antigravity-cli/brain/<id>/`, whose
  `.system_generated/logs/transcript_full.jsonl` holds its steps, one per line. `conversation_summaries.db` (SQLite)
  lists conversations with their title, `workspace_uris`, status and times. What was observed of that format on agy
  1.5.27, and what is assumed, is in the header of `src/antigravity/antigravity-transcript.ts`.
- hapi supports agy in about 18k lines, much of it working around agy bugs: turns agy wakes on its own,
  history replayed twice after a resume, and a Stop that agy ignores (hapi restarts the process). agy
  1.5.10 streams its own wakeups, which removes the largest workaround. This plan supports agy 1.5.10 and
  later only.

## Phases

### 1. Read

Antigravity conversations in the sidebar and on the conversation page. This phase starts, attaches and
sends nothing.

- Prerequisite: the user runs one short agy conversation in a scratch folder, and its files confirm, or
  correct, the transcript fields and the listing source.
- Outcome: each workspace lists its agy conversations with their titles and working or idle state, and
  opening one shows its history (messages, replies and tool steps) as blocks. The composer does not offer
  Send for them yet, and says why.
- Exit conditions and evidence:
  - Tests over a synthetic `brain/` folder and summaries database: listing per workspace, titles, history
    blocks and paging, working/idle state, a missing store showing nothing without an error, and an unreadable one
    showing the sidebar's warning and answering an opened conversation and its history with that reason.
  - `npm test` and `npm run check` pass.
  - The user sees the probe conversation in the sidebar of its workspace on the running app and opens it.
- Result (2026-12-11): the tests and checks passed at merge. On the running app the user found the probe
  conversation under All projects, since its folder is not a workspace, so the workspace part of the last exit was met
  with a second agy conversation the user ran in a workspace: it was listed there, showed Working while agy worked,
  updated its open page on its own and settled to Idle. See `docs/development.md`.

### 2. Drive

Start, send, stop, approvals and questions.

- Prerequisite: the process decision (settled 2026-12-11, under Decided with the user).
- Outcome: **+** and a draft's Start start an Antigravity conversation in the chosen mode, always sent
  explicitly. Send continues one and Stop ends its turn. Approval and question cards show what agy asks
  and are answered only by the user's choice. A message is never sent twice, and a send that fails keeps
  the draft.
- Exit conditions and evidence:
  - Tests against a stand-in `agy acp`: start in each mode, send, resume after the process ended, stop,
    approve, deny, answer a question, and an approval left open when the process ends.
  - `npm test` and `npm run check` pass. AGENTS.md states the agy rules (argument lists only, the token
    never read, approvals only from the user).
  - One real round trip, approved by the user: start, an approval, Stop and a follow-up message.
- Result (2026-12-12): the stand-in tests and checks passed at merge, and AGENTS.md states the agy rules. The last exit was
  met in part and closed on the user's word ("Send fine"; "I think just fine. I don't want to be a tester"). On the
  running app one conversation was started from the screen in Default, three later sends were confirmed, one Stop
  ended a running turn (agy answered the cancel) with a confirmed follow-up after it, `agy acp` ran under the service,
  its row settled to idle, and the idle close ended the process ten minutes after its last write. An approval, a
  question, Stop's hard stop, a resume after the process ended, the second-press rule, the other-program guard with a
  real second program, Always proceed and a turn agy starts on its own were not exercised, or not observed, and stay
  verified only against the stand-in. See
  `docs/development.md` and the Assumed list in `src/antigravity/antigravity-acp.ts`.

### 3. Settings and extras

- Outcome: model and effort pickers from agy's model list; a mode change during a conversation; agy's
  account usage in the usage bar.
- Exit conditions and evidence: tests against the stand-in; on a real conversation, the user changes the
  model and the mode, and sees usage.
- Result (2026-12-12): built in two slices, against the stand-in `agy` only.
  - **Model:** one Model menu of agy's own entries, read from `agy --output-format=json models`, with the effort inside
    each entry's label ("Gemini 3.8 Flash (Low)"). This is the orchestrator's decision D1 (one Model menu of agy's
    entries instead of a model menu plus an Effort select), made while the user asked not to be waited for, and
    recorded for the user's review. A separate Effort select can be added inside `src/antigravity/antigravity-models.ts`
    if the user wants one.
    - That means splitting each id into a model and an effort by suffix: hapi's family regex `gemini-|claude-|gpt-oss-`
      and the suffixes `-low|medium|high|xhigh|max`, with a model adjustable only when it has two or more variants.
    - The split is hapi's inference from id names; agy's list does not state it.
    - It also needs a rule for which effort a model change takes. agy's list order is arbitrary (hapi's capture and
      its mirror disagree), so any such rule is invented.
    - The routes would then accept `effort` for agy (`AGY_EFFORT` in `src/server.ts` refuses it now), and the Effort
      select in `src/view/session.js` would show again.
  - **Applying settings:** the model is chosen at **+** or in the composer, and "Keep Antigravity’s current model" stops
    this app choosing one. The chosen mode and model are sent before every prompt (`session/set_mode`, then
    `session/set_model`) and apply from the next message.
  - **Mode change during a conversation:** among Default, Accept edits and Plan it is recorded only. Into or out of
    Always proceed it also ends this app's idle process, and it is refused while a turn runs or a request is held.
  - **Account usage: not built.** No source this app may use was observed. ACP has no account usage. hapi's
    `agy -p /usage` has no recording, and whether it starts a conversation or a model turn is unknown. The token and
    Google's services are excluded by the terms. What would unlock it: one run of `agy --output-format json -p /usage` by
    hand in a scratch folder, with the user's approval, showing its output, whether agy's list gained a conversation,
    and whether a model turn ran (and optionally `agy --help`, for a `usage` subcommand).
    - Why the source is unsafe to guess: hapi's payload is hand-written, with `session_id` where the real envelope has
      `conversation_id`, and ACP's `usage_update` is per-conversation context, not the account.
    - What running it could cost: a headless `/usage` might create a conversation, listed under All projects at every
      read and leaving a `brain/` folder, or send "/usage" to the model as a turn that costs quota.
    - Until it is observed, never run it, and never guess another agy command.
    - A later slice would add `usage()` beside `list()` in `antigravity-models.ts`, extracting the shared one-shot
      runner then. It would add `antigravity` to `AccountUsage` and `/api/usage` as windows per model group (5h and
      weekly), and make `src/view/bar.js`'s hard-coded `['claude', 'codex']` follow the reading's own entries.
  - **Not verified on the real install:** the model list, `set_model`, and both kinds of mode change. The user reviews
    all phases together later. See `docs/development.md` and the Assumed lists in `src/antigravity/antigravity-acp.ts`
    and `src/antigravity/antigravity-models.ts`.

## Requirement-to-phase map

| Requirement | Phase | Evidence |
|---|---|---|
| Listing, titles, working/idle | 1 | Listing tests; probe conversation in the sidebar |
| History | 1 | History tests; probe conversation opens |
| Start (**+**, draft), send, stop | 2 | Stand-in tests; real round trip |
| Approvals and questions | 2 | Stand-in tests; real approval |
| Permission modes | 2 | Start tests in each mode |
| Model and effort (effort in agy's model entries) | 3 | Stand-in tests; real change not run |
| Mode change mid-conversation | 3 | Stand-in tests; real change not run |
| Account usage | 3 | Not built: needs an observation (see phase 3's Result) |

## Excluded

Steering (a message into a running turn), `/swarm`, agy's older stream-json transport, agy below 1.5.10,
and attachments.

## Open decisions

- D1 (one Model menu of agy's entries, with the effort inside each label) was decided by the orchestrator while the user
  asked not to be waited for. The user confirms it, or asks for a separate Effort select, at the review.

## Next

Deploy phase 3 when the user gives the word (the restart ends running Claude Code background sessions), then the
user's review of all three phases together: what to try is in `docs/development.md` under "What a real round trip
should still show". After that, the usage observation, if the user wants usage.
