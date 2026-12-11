# Phase 2 design: Drive

Working record for phase 2 of [the master plan](master-plan.md); deleted when the phase closes. Written by an
independent planner (/strategic-design-plan, opus) on 2026-12-11 and printed here unchanged apart from formatting, then revised by the same planner for the orchestrator's review points
(listed at the end).

## Design

### Goal

Let the user drive an agy conversation from this app's screen. **+** and a draft's Start begin one in a chosen mode.
Send continues it, Stop ends its turn, and approval and question cards are answered only by the user. Phase 1's reader
stays the only source of what the page draws. Phase 2 adds a command channel (`agy acp`, one child process per
conversation this app acts on) and agy's live state: the open turn and the held requests. The design keeps three
properties:

- A message reaches agy at most once.
- A send that is not confirmed keeps the draft.
- No approval or question is answered except by the user's own action.

### Options

**A. An ACP driver beside the reader, built like Codex (chosen).**

- New `src/antigravity/antigravity-acp.ts` owns `agy acp`: spawn, protocol, process lifetime, the mode each
  conversation runs in, held requests and send confirmation. It is the Antigravity counterpart of `codex.ts`.
- `antigravity-conversations.ts` folds the driver's live state into the existing contract (activity, page, watch). Like
  `codex-conversations.ts`, it adds only `send`, because only `send` needs the conversation's folder and its workspace's mode.
- `server.ts` checks input and picks the agent with exhaustive `switch` statements.
- The JSON-RPC peer inside `codex-rpc.ts` moves to `src/json-rpc.ts`, so both agents share one definition of
  "unconfirmed".
- The common-case interface the server sees:
  - `antigravity.start(folder, text, mode)`
  - `antigravityConversations.send(id, {text, requestId})`
  - `antigravity.stop(id)`
  - `antigravity.answer(id, requestId, decision)`
  - `antigravity.reply(id, requestId, answer)`

**B. An agent-actions contract first.** Put `start/send/stop/answer/reply` behind one `AgentActions` interface for
all three agents in the agents table, so routes stop naming agents, then implement it for agy.

- The common-case `send` would carry the union of every agent's options: Claude's `answerTo`, `resume`,
  `clearStaleClaim` and files; Codex's files and load policy; agy's text only. That is overexposure.
- The per-agent input checks must stay in `server.ts` (the "check once" rule), so routes would still branch on the
  agent, and the new layer would only forward calls (a shallow pass-through).
- It refactors Claude and Codex before agy gains anything, and it is the "general plug-in layer" the user ruled out.

**C. Vertical feature slices** (start+send, stop, approvals, questions), each cutting through driver, routes and
screen. Rejected: each later slice would reopen the driver's internals (stop changes held requests, and held requests
change process lifetime). That gives conjoined slices ordered by time, not by knowledge. A's slices each hand back an
interface that the next slice uses without opening it.

**A wins.** Its common-case interface mirrors Codex's, so a reader's first guess is right. Each agent's quirks stay in
its own module, and the only shared code added is the one piece that is truly shared (the JSON-RPC peer).

### Chosen design

**Boundaries**

| Module | Owns | Does not own |
|---|---|---|
| `src/json-rpc.ts` (new, shared) | A JSON-RPC 2.0 peer over a line or frame link: request ids, replies, waits, the peer's own requests and notifications, `respond`, `respondError`, `notify`; the three outcomes of a request; `childLink` (one message per line on a child's stdin/stdout) | Any method name, handshake or agent |
| `src/codex/codex-rpc.ts` | Unchanged except that it builds on the peer: socket check, daemon start, `spawnCodex`, the `Method` allow-list, `initialize` | |
| `src/antigravity/antigravity-acp.ts` (new) | Everything agy's ACP knows: the argument list and environment, `initialize` with the version gate (agy 1.5.10 or later), `session/new`, `session/resume`, `session/set_mode` before every prompt, `session/prompt`, `session/cancel`, the mode each conversation runs in (`MODES`, recorded through the store), send confirmation, held permission requests and questions (`asks`/`cardOf` and the question form, decided once, when held), the hard stop, the idle close, and the live state | Rendering, listing, workspace modes |
| `src/antigravity/antigravity-transcript.ts` | Still the only opener of agy's files. Gains `typedSince(root, id, offset, text?)` (whether a typed `USER_INPUT` step, equal to `text` when given, starts at or after `offset`), the transcript's size, for confirmation, and `Summary.settled` (status idle and `not_fully_idle` 0), for the idle close | |
| `src/antigravity/antigravity-conversations.ts` | Activity, page and watch now include `live(id)`. Gains `send`, which supplies the conversation's folder (from agy's list) and its workspace's mode (from which the driver's `nextMode` gives the fallback), and the other-program guard. `CANNOT_SEND` becomes the other-program `cannotSend` | Starting processes |
| `src/store.ts` | Gains `AntigravityRuns` (`data/antigravity-runs.json`, written synchronously): each conversation's mode, the only record of Always proceed, which agy does not keep, and `processSince` while a process of this app's runs it | |
| `src/server.ts` | Input checks. A `MODES` table (`Record<DrivenAgent, {is, default, choices}>`) replaces the binary mode tests. Start, send, stop, approvals, questions, settings and choices become exhaustive `switch` statements over `DrivenAgent`. The check line stays and names `antigravity` | |
| `src/config.ts` | `DRIVEN_AGENTS` gains `antigravity`; `AGY_PATH` becomes a setting (`agyPath`, default `agy`); `agentEnvironment()`, moved from `codex-rpc.ts`'s `codexEnvironment`, serves Codex and agy | |

**The driver's interface** (its comments are deliverables):

```ts
/** The permission modes this app offers for Antigravity. Each is agy's session mode, sent before every prompt;
    Always proceed is agy's own `--dangerously-skip-permissions`, given when the process starts. */
export const MODES = { default: {label:"Default", modeId:"default"}, "accept-edits": {label:"Accept edits", modeId:"accept-edits"},
  plan: {label:"Plan", modeId:"plan"}, "always-proceed": {label:"Always proceed", modeId:"default", skipsPermissions:true} };

/** What this app knows of a conversation's run now: the open turn's start (from the prompt's write until agy answers
    it or the process ends); the requests its process holds by this app's request id; whether a process of this app's
    runs it (`processRuns`, also while this app is ending one); when this app's last turn for it ended
    (`lastTurnEndedAt`: agy answered the prompt, Stop ended it, or the process ended; not a prompt agy refused, which
    started no turn; in memory, so none after a service restart); and when this app's last process for it ended
    (`endedAt`: a stop, an exit, or a service restart, which the run records outlive). agy marks the conversation idle
    in its list a few seconds after it answers a prompt, which these times let the conversations module allow for. */
export interface AntigravityLive {
  turnStartedAt?: number; requests: Map<string, Request>; processRuns: boolean; lastTurnEndedAt?: number; endedAt?: number;
}

/** Where a conversation runs when a send must start its process: its folder, and its workspace's mode, unchecked. */
export type Place = () => Promise<{ folder: string; workspaceMode?: string }>;

/**
 * Antigravity conversations driven through `agy acp`: one child process per conversation this app acts on. A process
 * is spawned only by a user's start or send, with an argument list, in the conversation's folder. It closes once it
 * has had no turn, no held request and nothing from agy for 10 minutes, and agy's list shows the conversation idle
 * with nothing left running in the background. A process that fails to start or resume never serves a later send.
 * Reading a conversation calls none of this.
 */
export interface AntigravityAcp {
  /** A new conversation in `folder`, in `mode`, with the user's first message. Its id is agy's session id, and the
      mode is recorded once agy names it. Refused: nothing was created, or agy refused the message. Unknown: the
      message was written and is not confirmed. */
  start(folder: string, text: string, mode: Mode): Promise<StartOutcome>;
  /**
   * The user's message. One send per conversation at a time, from its start until agy answers its prompt or the
   * process ends. It starts and resumes a process when none runs, using `place()`: the folder, and the workspace's
   * mode, from which `nextMode` gives the mode of a conversation with none recorded, which is then recorded. It is
   * confirmed when agy writes a typed step whose text equals the text sent after the send's baseline, or when agy
   * answers the prompt.
   * A requestId seen before is never written again while that earlier send may still reach agy. It is checked
   * again: confirmed means sent; a prompt still open, or a process that ended after agy typed something else, means
   * unconfirmed. Only when nothing of it reached agy (agy refused its prompt, or its process ended with no typed step
   * after its baseline) is the text written once more, as the user's own resend.
   * Throws RpcUnavailable or RpcRefused when nothing reached agy (another send under way, a turn open, a request
   * held, agy too old or unreadable, start or resume refused, the prompt refused). Throws RpcUnconfirmed when the
   * message was written and is not confirmed.
   */
  send(id: string, message: { text: string; requestId: string }, place: Place): Promise<void>;
  /** Ends the turn this app's process runs: session/cancel, then the held requests answered as cancelled (the
      user's Stop), then the process ended if agy has not answered the prompt within 10 s. RpcUnavailable when no
      process of this app's runs a turn for the conversation. */
  stop(id: string): Promise<void>;
  /** The user's Approve (agy's one-time allow option, never an always option) or Deny (its reject option, else
      cancelled). "gone" when not held; an unreadable card is never approved. Deny on a question declines it. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone" | { unreadable: string };
  /** The user's reply to a held question (one of its options, else free text where agy offers it), or decline. */
  reply(id: string, requestId: string, answer: { text: string } | { decline: true }): "done" | "gone" | { refused: string };
  /** The mode the conversation's next send runs in, the one rule for the page and for a send: its recorded mode, else
      `workspaceMode` when that is an agy mode other than Always proceed, else Default. */
  nextMode(id: string, workspaceMode?: string): Mode;
  live(id: string): AntigravityLive | undefined;
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}
```

`AntigravityRuns` in `store.ts` has this interface comment: "What this app records of each Antigravity conversation
it runs: the mode it runs in (agy keeps no record of Always proceed), and since when a process of this app's runs it
(`processSince`, cleared when that process ends). On load, a mark left by a process that a service restart ended
becomes that conversation's `endedAt`."

**Process and protocol**

- **Command:** `spawn(agyPath, ["acp", ...(skipsPermissions ? ["--dangerously-skip-permissions"] : [])], {cwd: folder,
  shell: false, stdio: ["pipe","pipe","ignore"]})`. A long-lived stream cannot use `execFile`, which buffers output,
  so the AGENTS.md bullet names this exception.
- **Environment (review points 5 and 7):** `agentEnvironment()` in `config.ts`, moved from `codex-rpc.ts`'s
  `codexEnvironment`, used by Codex and agy alike. agy's then goes through `userEnvironment()` in `config.ts`, as the
  user's terminal does: without this app's own settings and the launcher markers (the merge review of S2).
  - It gives `process.env` with `~/.local/bin` appended to `PATH`, so agy is found under the service with no change to
    the unit file. `AGY_PATH` overrides the command, as `CODEX_PATH` does for Codex.
  - It sets no `GEMINI_FORCE_FILE_STORAGE` and drops no SSH variables. Only hapi's note about its own launch suggests
    either; setting one would change how agy finds its own sign-in, which this app does not touch, and the service
    starts with no SSH variables.
  - If the round trip shows agy cannot sign in under the service, the user decides the change, and it goes into
    AGENTS.md and `docs/setup.md`, which state today's choice.
- **`initialize`:** `{protocolVersion:1, clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},
  terminal:false, elicitation:{form:{}}}, clientInfo}`. agy below 1.5.10, or an unreadable version, is refused.
- **`mcpServers`** is always `[]`.
- **Methods sent** (an allow-list type, as for Codex): `initialize`, `session/new`, `session/resume`,
  `session/set_mode`, `session/prompt`, and the notification `session/cancel`. Never `session/load` or
  `session/set_model` (phase 3).
- **agy's requests:**
  - `session/request_permission` and `elicitation/create` that name this process's session are held.
  - Anything else gets JSON-RPC error -32601: a protocol refusal, never an allow or accept, so no turn hangs on a
    capability this app never advertised.
- **Approval card (review point 6):**
  - A command card `{command: CommandLine, folder: Cwd}` (`cardOf` shows "in <Cwd>" whenever agy gives `Cwd`) when
    `toolCall.kind` is `execute` and `rawInput` holds only `CommandLine`, `Cwd` and the display-only `toolSummary`.
    That list is kept in one place.
  - Any other key, including `WaitMsBeforeAsync` (it sends the command to the background), makes the card the whole
    `{title, kind, rawInput}` through `cardOf`.
  - Without an `allow_once` option, the card is unreadable and offers Deny only.
  - Every shape here is hapi's recording, marked assumed. An unknown shape falls back to the whole-input card, or to
    Deny only.
- **Question form:**
  - One string property `qN`, with optional `oneOf` choices and an optional `qN_other`, becomes a `followUp`. The reply
    maps an option's title to its `const`, and other text to `qN_other` (or to `qN` itself for a free-text question).
    With no free-text field and no matching option, the reply is refused.
  - Several questions, or a multi-select one, are held as a Deny-only request. The unreadable reason lists the
    questions as text, bounded, and Deny declines.
- **Held requests show as their own steps at the end of the page.** `pageBlocks` already appends pending requests
  that match no step. agy's ACP tool-call ids are not in the transcript (phase 1 saw `tool_calls [{name,args}]`), so
  no mapping is attempted.

**How a send is confirmed, and what happens if the process dies.**

1. **One send at a time per conversation (review point 8).** A send counts as an open turn from when it begins
   (spawn, resume, `set_mode`) until agy answers its prompt or the process ends. A send with another requestId in that
   window is refused, and nothing is written. The page shows the turn running from the prompt's write.
2. **Baseline.** After `set_mode` is answered, just before the prompt is written, the driver takes the transcript's
   size as the baseline (0 when there is no file yet).
3. **Confirmation (review point 2).** Whichever comes first:
   - (a) a `USER_INPUT` step after the baseline whose typed text equals the sent text, trimmed
     (`typedSince(root, id, offset, text)`), checked on every transcript change; another program's message does not
     match;
   - (b) agy answers that `session/prompt` (any `stopReason`).
4. **Refused.** An error answer to the prompt before confirmation is RpcRefused: nothing was sent.
5. **Unconfirmed after 30 s.** With no confirmation within 30 s, the send is RpcUnconfirmed. Its prompt stays open, so
   the turn stays open (rule 1).
6. **The process ends after the write.** If the process ends after the write and before confirmation, the driver
   checks the transcript once more. A matching typed step means sent; otherwise RpcUnconfirmed.
7. **The process ends before the write.** The send is RpcUnavailable: nothing was sent.
8. **A second press with the same requestId (review point 1).** `drafts.js` keeps the requestId while the text is
   unchanged. The driver keeps each send's record, keyed `[id, requestId]`, with its baseline and process:
   - a send still under way returns its own outcome;
   - an unconfirmed one is checked again:
     - a matching typed step after its baseline answers sent, with nothing written;
     - a prompt still open, or that process still running, answers unconfirmed, with nothing written;
     - only when that process has ended with no typed step of any text after the baseline is the text written once
       more, as the user's own resend (agy recorded nothing of it, and a resume never replays a prompt);
     - a typed step with other text after the baseline answers unconfirmed: the user checks the conversation.
   - Records are bounded as in `claude-conversations.ts`: refused sends are dropped; settled ones are kept up to
     `SENDS_KEPT` and evicted oldest first; a record whose prompt can still confirm is never evicted.
   - Records live in memory. Should the service restart between a write and its confirmation, the "check the
     conversation before sending it again" message the user already saw is the guard. `docs/using.md` says so.
9. **Nothing else re-sends.** A resume never carries the message, and a restarted process is never given an earlier
   prompt.

**Activity rule** (in the conversations module, one rule for row, counts and page):

- A held question: waiting, and asking.
- A held approval: waiting.
- An open turn of this app's process: running.
- Otherwise phase 1's rule from agy's list. A "working" status agy last wrote at or before the later of
  `live.lastTurnEndedAt` and `live.endedAt` counts as idle: that is a turn this app's process ran and that turn or
  process ended, including at a restart, since the run marks outlive it. agy writes the row's `last_modified_time`
  when a turn starts and marks the row idle a few seconds after it answers, so without `lastTurnEndedAt` those seconds
  after this app's own turn would read as another program's. So no other-program notice shows after this app's own
  turn. If that assumption is wrong (agy writes `last_modified_time` after the turn ends, not when it starts), the user
  sees the other-program notice for those seconds after this app's own turn, and Send is refused until agy marks the
  row idle. Round trip 2 checks it.
- **Another program runs it (review point 3).** If agy's list says working (by phase 1's rule), the status is not stale
  by the rule above, and this app's process runs no turn, then:
  - the page sets `cannotSend: "Antigravity is working on this conversation in another program. Send to it or stop it
    there."`, which hides both the composer and Stop, as Claude Code's terminal case does;
  - `send` refuses the same case with that reason, and nothing is written;
  - Stop is offered only for a turn this app's process runs.

  The decided restart case still holds: after a restart the next Send resumes even while agy's list says working,
  because that status predates the recorded `endedAt`. The guard is one function in the conversations module, used by
  both the page and `send`.
- `mayRun` is also true while this app's process holds an open turn or a request, or runs the conversation (S2's
  question 2: not merely while `live(id)` answers, which it does after a process ended too, for `endedAt`).
- `watch` is the driver's watch, then phase 1's watches, through `watchAll`.
- **The mode in the snapshot (review point 4).** `page.permissionMode` is the mode the next send uses: the recorded
  mode, else the fallback below (both the driver's `nextMode`). `choices.permissionModes` are the four modes. `own: { settingsUnavailable: "This app
  does not change an Antigravity conversation's mode yet." }` keeps the header's select disabled with that note (the
  settings route refuses too).

**Modes**

- **At start:** the **+** form's choice, or for a draft its target's mode when that is an agy mode (Always proceed
  included, as the user chose it), else Default. The driver records it when `session/new` answers.
- **On a later send:** the recorded mode.
- **The fallback, for a conversation this app never ran:** the workspace's mode when it is an agy mode other than
  Always proceed, else Default. It is never Always proceed, so never looser than asking, as for Codex. It is recorded
  at the conversation's first send here.
- **The flag:** `--dangerously-skip-permissions` is passed only for Always proceed. If agy refuses it, the start or
  send is refused with the fixed phrase "Antigravity did not start" (S2's question 1: no stderr is captured), never
  silently run without it.
- `set_mode` is sent before every prompt.
- **For phase 3:** a change into or out of Always proceed becomes a record update plus ending the idle process; a
  change among the other three is a `set_mode`. That is one new driver method, and no caller changes.

**Where each input is checked**

- **`server.ts`** checks the screen's input once:
  - the agent and id (existing);
  - text not blank, and for Antigravity not starting with `/` (agy's ACP runs slash commands, and `/swarm` is excluded);
  - no `files`, `answerTo` or `resume` for Antigravity ("Antigravity takes text only here");
  - `requestId` is a string;
  - the mode is in `MODES[agent]`;
  - the worktree (existing);
  - the decision is approve or deny, and the request id is a UUID;
  - a question reply is non-blank text or `dismiss` (which declines for Antigravity);
  - settings for Antigravity are refused in phase 2.
- **The driver checks agy's untrusted input:**
  - the `initialize` version;
  - `session/new`'s `sessionId` matches `CONVERSATION_ID`, otherwise the start is "unknown";
  - request shapes;
  - text bounds (`cardOf`'s 4000 characters; question texts bounded and shown as text);
  - agy's error messages, at most 300 characters.
- The driver trusts the conversation id, folder and mode it is given.

**Error model**

- The driver throws only the three `json-rpc.ts` outcomes.
- `server.ts` maps them once for Codex and agy:
  - Unavailable or Refused: not sent, 502 with the reason (another send under way, a turn open, a request held,
    another program, agy refused or too old);
  - Unconfirmed: 502 with the agent-named phrase "… did not confirm the message (…). Check the conversation before
    sending it again."

  The draft stays in every case.
- Start returns `StartOutcome`. A draft goes back to `draft` only on `refused`.

**Drafts.** A draft's Start may choose Antigravity: `DRIVEN_AGENTS` gains it, so the targets file, the Relay draft enum
and drafts accept it.

- A Relay operation only creates a draft. Only the user's Start on the screen starts it, under the same rule as
  Claude Code and Codex.
- A second list ("draftable agents") would keep one decision in two places, with no safety gain.
- The Relay texts that say "Claude Code or Codex" are built from `agentNames` over `DRIVEN_AGENTS`.

**Kept deliberately:** the `isDriven` route guard. It never refuses now, but it stays the one place that would
refuse actions on an agent this app only reads: a boundary check with callers, not an option.

**Split of work and sequence.** S1, S2 and S3 in order, then the phase close. No probe comes first.

- **S1 hands S2:** `src/json-rpc.ts`.
- **S2 hands S3:**
  - `AntigravityAcp` and `createAntigravityAcp({command, root, runs})`;
  - `MODES`, `MODE_CHOICES`, `isMode`, `DEFAULT_MODE`;
  - `AntigravityLive`, `AntigravityRuns`, `agentEnvironment`;
  - the stand-in `tests/agy-stand-in.ts`.
- **S3 hands the close:** the routes as written in `docs/api.md`, AGENTS.md's agy rules, and the list of observations
  the round trip must make.

S1, S2 and S3 all touch what is sent, so each gets a bug review.

## Plan

### S1. The shared JSON-RPC peer (touches what is sent: Codex's channel)

- **Delivers:** `src/json-rpc.ts` with:
  - `openPeer(link, handlers, {wait, name}) → Peer {request(method, params, {wait?: number|null}), notify, respond,
    respondError, close, closed}`;
  - `Link` and `childLink(child)`;
  - `RpcUnavailable` (nothing written), `RpcRefused` (the peer's own error, at most 300 characters) and
    `RpcUnconfirmed` (written, no answer: the link closed or the wait ran out).
  - Its header states the rule: a request written and not answered is unconfirmed, because the peer may have acted on
    it.
- **Codex changes:**
  - `codex-rpc.ts`'s `initialized()` becomes `openPeer` plus `initialize`.
  - `CodexChannel` narrows `request` to `Method`.
  - The `Codex*` errors are renamed `Rpc*` at all 41 uses.
  - `name: "Codex"` keeps today's messages word for word.
- **Structure:** a new rule in `tools/structure.json`: `src/json-rpc.ts` imports no agent folder.
- **Architecture map:** the peer joins the Agent connections row.
- **Exit:**
  - Codex's tests pass, changed only by the renames.
  - The Codex stand-in records the same frames as before.
  - `tests/json-rpc.test.ts` covers an answer and an error, a close leaving a request unconfirmed, a timeout leaving
    one unconfirmed, a closed link giving unavailable, a request with no wait, `notify` and `respondError`.
  - `npm test` and `npm run check` pass.
- **Not built:** reconnection, batching, cancelling requests.

### S2. The Antigravity driver (touches what is sent: agy's channel; highest risk)

- **Delivers:**
  - `src/antigravity/antigravity-acp.ts` (the interface above). Its header lists what is **Assumed** from hapi's
    recordings (agy 1.5.2 and 1.5.3 fixtures, and hapi's code): message shapes, option kinds, the version field, cancel
    behaviour, and the moment agy writes the typed step. Each item names the round-trip observation that would
    confirm it. Nothing is listed as Observed until then.
  - `antigravity-transcript.ts`:
    - `typedSince(root, id, offset, text?)`: whether a typed `USER_INPUT` step, equal to `text` when one is given,
      starts at or after `offset`;
    - the transcript's size;
    - `Summary.settled` (status idle and `not_fully_idle` 0), which the idle close reads.
  - `AntigravityRuns` in `store.ts`.
  - `agentEnvironment()` in `config.ts`, which Codex now uses in place of `codexEnvironment`.
  - `tests/agy-stand-in.ts`: a stand-in `agy` executable that records its argv, cwd and the relevant environment, and
    relays its stdin and stdout lines to a Unix socket the test serves. On the test side:
    - default answers: `initialize` with version 1.5.27; `session/new` gives a fresh UUID; `session/resume` and
      `set_mode` answer `{}`; `session/prompt` appends a `USER_INPUT` step to the synthetic store (`antigravityStore`),
      then either answers `end_turn` or holds until `finish()`;
    - it records `calls`, `responses` and `spawns`;
    - helpers `ask`, `notify` and `exit()`.
  - The architecture row: Antigravity gains the driver, and "read only" goes.
  - One identifier-only log line when Stop ends a process: whether agy answered the cancel or the process was ended.
    The round trip uses it.
  - Timers through `t.mock.timers`, else a `waits` option documented as the tests'.
  - No AGENTS.md change: the driver is unreachable until S3, so the agy bullet moves there (review point 8).
- **Exit:** stand-in tests for each of these.
  - Start in each of the four modes: the flag only for Always proceed; `set_mode` before the prompt; the mode
    recorded; a refused flag gives a refused start.
  - Send on a live process (no new spawn); resume after the process ended (a new spawn, `session/resume`, the recorded
    mode); a first send's fallback is never Always proceed.
  - Confirmation by a typed step with equal text, and by the prompt's answer; a typed step with other text does not
    confirm.
  - A prompt error is refused; an exit after the write is unconfirmed; a send under way or an open turn refuses a
    second requestId.
  - A repeated requestId:
    - confirmed later answers sent;
    - with its prompt still open answers unconfirmed, with no second prompt;
    - with its process ended and no typed step: exactly one more prompt;
    - with a typed step of other text: no prompt.
  - Send records are bounded.
  - Run marks: set while a process runs, cleared at its end; a mark left over at load becomes `endedAt`.
  - Stop: cancel, held requests answered cancelled, the prompt answered `cancelled`. When agy ignores the cancel, the
    process ends after 10 s and `endedAt` is set.
  - Approve sends `allow_once`; Deny sends `reject_once`, else cancelled.
  - Cards: a command card shows `Cwd`; `WaitMsBeforeAsync` makes it the whole input; an unreadable card, or no one-time
    option, offers Deny only.
  - Question replies and decline; a multi-question form offers Deny only.
  - An approval left open when the process ends: no longer held, and nothing answered.
  - An unknown request from agy gets -32601.
  - The idle close: not before 10 quiet minutes; not while agy's list shows the conversation unsettled; then the
    process ends.
  - Codex's tests pass with `agentEnvironment`.
  - `npm test` and `npm run check` pass.
- **Merge:** S2 may merge on its own. It is inert until S3 constructs it, and it starts nothing until called.
- **Not built:** model or effort, a mode change mid-conversation, `session/set_model`, attachments, steering,
  `/swarm`, stream-json, rendering from `session/update` (the transcript is the only source the screen draws from),
  history replay handling (no update is rendered, so a replay is invisible), and any environment change for agy's
  sign-in.

### S3. Driving from the screen (touches what is sent: routes and input checks)

- **Delivers:**
  - `DRIVEN_AGENTS` gains `antigravity`, and the check line names it.
  - `AGY_PATH` is read into settings, and `createCodingApp` gets `antigravity: AntigravityAcp`.
  - `server.ts`:
    - the `MODES` table;
    - exhaustive `switch` statements at start, the `/api/sessions` validation, messages (`withSendLog`, method
      `antigravity`, added to `SendReceipt`), stop, approvals, questions (`dismiss` declines), settings (refused) and
      `/api/choices/:agent{claude|codex|antigravity}` (no models, no efforts, the four modes, Default);
    - the agent-named "unconfirmed" phrase.
  - `antigravity-conversations.ts`: `send` with the other-program guard; the activity rule above;
    `page.permissionMode` as the next send's mode, the four choices, and `own.settingsUnavailable`; `CANNOT_SEND`
    replaced by the other-program `cannotSend`.
  - `relay.ts` texts built from agent names; `config.ts`'s `parseTargets` message lists agents with commas.
  - Screen: `src/view/ui.js` gains `AGENT_NAMES` beside `MARKS`, which `session.js` uses in place of its hand-written
    names. Nothing else on the screen changes: cards, follow-ups, Stop and the drafts flow already work from the
    snapshot.
  - AGENTS.md: the agy bullet below (moved from S2), and the "check input" (no leading `/` for Antigravity),
    "permission mode" (the Antigravity mode rule) and "start path" (Antigravity's refused cases) bullets.
  - Docs:
    - `docs/api.md`: routes, snapshot fields, errors.
    - `docs/setup.md`: `AGY_PATH`; agy found through `PATH` plus `~/.local/bin`; the environment is the service's own
      without this app's settings and the launcher markers (`userEnvironment`), with no `GEMINI_FORCE_FILE_STORAGE` and
      no SSH variables dropped; the agy modes a target may name.
    - `docs/using.md`: the modes and the fallback; one send at a time; what a second press does, and that if agy did
      receive the first copy the resend can show the message twice; the other-program notice, and that a conversation
      a crashed agy terminal left as working shows it for up to 15 minutes; Dismiss declines a question; Stop ends the
      process after 10 s if agy keeps working; the restart caveat.
    - `docs/development.md`: what is verified only against the stand-in, and the hapi-recorded shapes still assumed.
    - The master plan's open decision, closed.
- **Exit:** route tests through the stand-in for each of these.
  - **+** in each mode.
  - A draft for Antigravity created by the Relay operation, then started by Start; a refused start returns it to
    `draft`.
  - Send confirmed, refused and unconfirmed (502, the draft kept); files and a leading `/` refused.
  - Resume after the process ended, through Send.
  - Stop, Approve, Deny, a question answered and declined.
  - The snapshot shows a held approval card (`cardOf`) and a question follow-up; the status is waiting.
  - After the process ends, the card is gone and the status is idle.
  - The snapshot shows the next send's mode, both recorded and fallback.
  - A conversation agy's list shows working with no process of this app's: the snapshot has the other-program
    `cannotSend`, and Send is refused.
  - The same list status written before a recorded `endedAt` (a restart simulated by reloading `AntigravityRuns` with
    a mark left over): idle, and Send resumes.
  - A turn of this app's ends while agy's list still says working, last modified before that end: no other-program
    notice, and Send is allowed.
  - Settings refused; choices answered.
  - `npm test` and `npm run check` pass. The structure check notes that `server.ts` is over 800 lines; that note is no
    reason to split it.

### Phase close (no code)

There is no probe. The real round trip replaces it, with the user's approval, after S3 is deployed (deploying ends
Claude Code background sessions; wait until they are idle). Its observations go into `docs/development.md`, and each
confirmed item moves from Assumed to Observed in `antigravity-acp.ts`'s header. The round trip must observe:

1. **The process under the service (U6, U7, review points 5 and 7).** `agy acp` starts under the service with its own
   environment, `initialize` reports a version this app reads as 1.5.10 or later, and agy signs in.
2. **Confirmation (U1, review point 2).** After **+** in Default, the draft and form clear within seconds, so the typed
   step is written promptly with the text unchanged. The page opens with no 404, so agy's list has the row by then. If
   it does not open, the follow-up is a named fallback that reads a conversation this app's process runs by its live
   folder. agy's list row gets its `last_modified_time` when the turn starts, before agy answers, and shows idle a few
   seconds after the answer (the driver's `lastTurnEndedAt`). So no other-program notice shows after this app's own
   turn: right after the reply, the page still offers Send. If the notice ("Antigravity is working on this
   conversation in another program") shows for a few seconds after this app's own turn, agy writes that time later
   than assumed, and the guard's rule (Activity rule) needs another signal.
3. **The approval card (U2, review point 6).** A command's approval shows, as a command card with `Cwd` or as the whole
   input when `WaitMsBeforeAsync` is present, and Approve runs it.
4. **Stop (U3).** Stop ends the turn within 10 s. The log line says whether agy answered the cancel or the process was
   ended, and the row settles to Idle.
5. **The follow-up (review point 1).** The follow-up message resumes or continues and confirms. No message appears
   twice in the transcript.
6. **The idle close (U4).** About 10 minutes after the last turn, with nothing in the background, the `agy` process is
   gone.

Optional, if the user chooses: a short start in Always proceed (the flag accepted), and a question (only the
stand-in verifies questions otherwise).

### AGENTS.md agy bullet (an S3 deliverable; replaces the read-only part of today's bullet, keeps its file rules)

"An Antigravity (`agy`) conversation is driven only through `agy acp`, a child process of this server per conversation
it acts on, in `src/antigravity/antigravity-acp.ts` over `src/json-rpc.ts`.
- It is spawned with an argument list (`acp`, plus `--dangerously-skip-permissions` only for a conversation in Always
  proceed), never a shell. It runs in the conversation's folder, with the service's own environment and
  `~/.local/bin` on `PATH` (`agentEnvironment`), without this app's settings and the launcher markers `src/config.ts`
  lists (`userEnvironment`), and nothing set or removed for agy's sign-in.
- Only the user's start, send, stop or answer on the screen starts one. It closes after 10 quiet minutes, once agy's
  list shows the conversation idle with nothing in the background, and a service restart ends it.
- Every prompt follows the conversation's mode (`session/set_mode`). A conversation this app did not start runs in its
  workspace's mode, never Always proceed, else Default.
- One send at a time per conversation, from its start until agy answers its prompt. A message counts as sent only
  once agy wrote it to its transcript with the same text, or answered its prompt.
- A message is never written twice by this app: not by a resume, a restart or a retry. A second press of the same send
  is written again only after that send's process ended with nothing typed after it.
- No send is made while agy's list shows another program running the conversation.
- Hold only the permission requests and questions agy asks that process for its conversation. Answer one only with the
  user's Approve (agy's one-time option, never an always option), Deny, reply or decline. Cancel them all only on the
  user's Stop, and drop them when the process ends. Any other request of agy's gets a method-not-found error.
- An approval shows what it asks whole (`cardOf`), its folder included, or offers only Deny.
- Never read, list or open `antigravity-oauth-token`; agy reads its own sign-in."

### Deletes

- **`src/codex/codex-rpc.ts`:** `initialized()`, `Link`, the pending-request machinery, `RequestId`, and the classes
  `CodexUnavailable`, `CodexRefused` and `CodexUnconfirmed` (moved to `json-rpc.ts` and renamed at every use in
  `src/codex/*`, `src/server.ts` and `tests/codex*.test.ts`). The protocol tests in `tests/codex-rpc.test.ts` move to
  `tests/json-rpc.test.ts`; the socket and daemon tests stay.
- **`src/server.ts`:**
  - the Codex-only `unconfirmed` phrase;
  - the binary mode tests in `modeOf` and `/api/sessions`;
  - the `agent === "claude" ? … : codex` branches at start, messages, approvals and stop (replaced by switches);
  - the Codex-only guard in the questions route.
- **`src/antigravity/antigravity-conversations.ts`:** `CANNOT_SEND`, `cannotSend` on its page, and "Starts, attaches
  and sends nothing" in its header.
- **`src/config.ts`:** the `DRIVEN_AGENTS` comment "It only reads Antigravity's conversations so far."
- **`src/relay.ts`:** the three hand-written "Claude Code or Codex" texts.
- **`src/view/session.js`:** `name === 'codex' ? 'Codex' : 'Claude Code'`.
- **`tests/antigravity.test.ts`:** the `cannotSend` expectation and the refused-routes test ("does not act on
  Antigravity conversations yet").
- **`docs/api.md`:** the row "Actions under an Antigravity conversation … answer 400", the Antigravity clause in
  `cannotSend`, and "An Antigravity snapshot has no model, effort, mode or choices" (it now has a mode).
- **`docs/using.md`:** "read only for now" and the read-only parts of the Antigravity bullet.
- **`docs/architecture.md`:** "read only" and "It starts, attaches and sends nothing" in the Antigravity row; text like
  "It only reads Antigravity's conversations so far" in "Where new code goes"; the Known debt paragraph, rewritten
  (the switches now fail the type check at each place).
- **`AGENTS.md`:** "every action route refuses an Antigravity conversation" and "is only read".
- **`docs/plans/antigravity/master-plan.md`:** the open decision about drafts.
- **`src/codex/codex-rpc.ts`:** `codexEnvironment` (moved to `config.ts` as `agentEnvironment`, every call renamed).

## Unknowns

No probe runs: the user chose not to run one by hand. The rules above are safe without knowing, and the round trip
(Phase close, items 1 to 6) confirms or corrects each one. These remain open:

| # | Unknown | Safe rule taken now | Confirmed by |
|---|---|---|---|
| U1 | When agy writes the typed step and the list row, and with what text | Confirm only on equal text or the prompt's answer; after 30 s unconfirmed, the draft kept; a second press checks again | Round trip 2 |
| U2 | Real permission and question shapes | A command card only for `CommandLine`, `Cwd` and `toolSummary`; anything else whole, or Deny only; question forms as hapi recorded them on 1.5.3 | Round trip 3; questions stay stand-in only unless the optional step runs |
| U3 | Whether agy answers `session/cancel` | The process ends after 10 s; held requests cancelled by the user's Stop | Round trip 4 |
| U4 | What ending `agy acp` does to background work | Close only after 10 quiet minutes with agy's list settled; a stuck flag keeps one idle process until a restart | Round trip 6 |
| U5 | Two agy programs on one conversation | Refuse sends while agy's list shows another program working, except a status that predates this app's own recorded end; Stop only for this app's turn | Not observed in phase 2; `docs/using.md` says so |
| U6 | Sign-in under the service | The service's own environment, its sign-in variables unchanged | Round trip 1 |
| U7 | Whether `agy acp` accepts the flag, and the version field | A refused flag refuses the start; an unreadable version refuses | Round trip 1 and the optional Always proceed start |
| U8 | Whether agy keeps a prompt it never typed into its transcript, and replays it on resume | A second press resends only when nothing at all was typed after the baseline | Not observable without a crash; assumed in the header |

Decided, so not unknowns: matching ACP tool-call ids to transcript steps (held requests are steps of their own); agy
changing its own mode (`set_mode` is sent every turn); slash commands (refused).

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

## S2's questions (session antigravity-support-deliver, 2026-12-11), settled

1. A refused `--dangerously-skip-permissions` keeps the fixed phrase "Antigravity did not start", with no stderr
   capture; the Modes bullet says so. It never runs without the flag.
2. `mayRun` comes from an open turn, a held request or a running process of this app's, not from `live(id)` merely
   existing (Activity rule).
3. The idle close stays as built: it waits for agy's list to show the conversation settled.
4. A quick follow-up send is refused until agy answers the previous prompt ("Antigravity is still on this
   conversation's last message…"); the screen keeps the draft, and `docs/using.md` says so.

## Review points (orchestrator, 2026-12-11), settled above

The orchestrator accepted the revision on 2026-12-11, point 1's resend included (U8 stays assumed in the header).

Design A is accepted and S1 may start. These change S2 and S3 only; the planner's revision settles each in the
sections above, without a probe.

1. A second press of Send after "did not confirm" (drafts.js keeps the request id while the text is unchanged, and agy
   does not dedupe): say what it does, and how long a send's record lives.
2. Confirmation compares the typed step's text with the text sent, so another program's message does not confirm it.
3. U5 decides a guard before S3 merges: whether a send is refused while another program holds the conversation and
   Stop is offered only for a turn this app's process runs, keeping the decided restart case (agy's list may say
   working for 15 minutes with no process; the next Send resumes).
4. A first send's fallback mode never gives Always proceed (no looser, as for Codex), and the snapshot shows the mode
   the next send will use.
5. `GEMINI_FORCE_FILE_STORAGE` and dropping the SSH variables only if U6 shows they are needed, said in AGENTS.md and
   docs/setup.md.
6. The command card shows `Cwd` (at least when it is not the conversation's folder); only display-only keys drop.
7. Finding `agy` under the service: add `~/.local/bin` as Codex does (`codexEnvironment`); the unit file is the
   user's.
8. The AGENTS.md agy bullet moves to S3, or S2's wording is true at both commits; a send written and not yet
   confirmed counts as an open turn.
