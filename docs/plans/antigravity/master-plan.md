# Antigravity as the third agent

Status: agreed 2026-12-11; phase 1 in progress (increments 1 to 3 built; exit evidence next)

## Outcome

Google Antigravity conversations (the `agy` CLI) work on this screen as Claude Code and Codex ones do. You
can see them in the sidebar, open their history, start one with **+** or from a draft, send, stop, answer
approvals and questions, and choose a model, an effort and a permission mode.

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
- Who owns the `agy acp` process is decided at the start of phase 2 (see Open decisions).
- The format probe uses a conversation the user runs with `agy` by hand. The agent reads the result's
  layout read-only and copies no conversation text into the repository. Test data is synthetic.
- Terms, checked 2026-12-11 on Antigravity's Terms (clause 6) and FAQ: wrapping the unmodified harness
  in a third-party interface through ACP, and headless `agy -p`, are permitted. Using Antigravity's
  credentials or OAuth tokens directly in other software is not. This app never reads
  `~/.gemini/antigravity-cli/antigravity-oauth-token`.

## What is known

- agy (1.5.27 on this machine) has no shared daemon to attach to. Its control channel is `agy acp`,
  JSON-RPC over the standard input and output of a child process. The ACP session id is the conversation
  id, a UUID, and `session/resume` continues a conversation without replaying it.
- Each conversation has a folder, `~/.gemini/antigravity-cli/brain/<id>/`, with
  `.system_generated/logs/transcript.jsonl` (one step per line). `conversation_summaries.db` (SQLite) lists
  conversations with their title, `workspace_uris`, status and times. On this machine both were empty when
  the plan was made, so the line format is known only from hapi's recorded tests.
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

### 2. Drive

Start, send, stop, approvals and questions.

- Prerequisite: the process decision below, settled at this phase's start.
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

### 3. Settings and extras

- Outcome: model and effort pickers from agy's model list; a mode change during a conversation; agy's
  account usage in the usage bar.
- Exit conditions and evidence: tests against the stand-in; on a real conversation, the user changes the
  model and the mode, and sees usage.

## Requirement-to-phase map

| Requirement | Phase | Evidence |
|---|---|---|
| Listing, titles, working/idle | 1 | Listing tests; probe conversation in the sidebar |
| History | 1 | History tests; probe conversation opens |
| Start (**+**, draft), send, stop | 2 | Stand-in tests; real round trip |
| Approvals and questions | 2 | Stand-in tests; real approval |
| Permission modes | 2 | Start tests in each mode |
| Model and effort | 3 | Stand-in tests; real change |
| Mode change mid-conversation | 3 | Stand-in tests; real change |
| Account usage | 3 | Stand-in test; usage bar |

## Excluded

Steering (a message into a running turn), `/swarm`, agy's older stream-json transport, agy below 1.5.10,
and attachments.

## Open decisions

- **Who owns `agy acp`** (due at the start of phase 2). The recommendation is this app's server: one
  process per active conversation, closed when idle. A service restart then ends a running Antigravity
  turn, as it already ends Claude Code background sessions, and the next Send resumes the conversation.
  The alternative is a host process that outlives the server, which is a daemon of this app's own.
- The summaries' `status` value while a turn runs (phase-1-notes.md, U4): the reader takes any status but
  `CASCADE_RUN_STATUS_IDLE` as working.

## Next

Phase 1's exit evidence (phase-1-design.md, step 4): the user sees the probe conversation in its workspace's sidebar on
the running app and opens it, after a restart the user allows.
