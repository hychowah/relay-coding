# Phase 2 design: Drive

Working record for phase 2 of [the master plan](master-plan.md); deleted when the phase closes. Written by an
independent planner (/strategic-design-plan, opus) on 2026-12-11 and printed here unchanged apart from formatting.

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
  `codex-conversations.ts`, it adds only `send`, because only `send` needs the conversation's folder and fallback mode.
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
| `src/antigravity/antigravity-transcript.ts` | Still the only opener of agy's files. Gains `typedSince(root, id, offset)` (whether a `USER_INPUT` step with typed text starts at or after `offset`) and the transcript's size, for confirmation | |
| `src/antigravity/antigravity-conversations.ts` | Activity, page and watch now include `live(id)`. Gains `send`, which supplies the conversation's folder (from agy's list) and its fallback mode (the workspace's, else Default). Loses `CANNOT_SEND` | Starting processes |
| `src/store.ts` | Gains `AntigravityModes` (conversation id to mode, `data/antigravity-modes.json`, written synchronously). It is the only record of Always proceed, which agy does not keep | |
| `src/server.ts` | Input checks. A `MODES` table (`Record<DrivenAgent, {is, default, choices}>`) replaces the binary mode tests. Start, send, stop, approvals, questions, settings and choices become exhaustive `switch` statements over `DrivenAgent`. The check line stays and names `antigravity` | |
| `src/config.ts` | `DRIVEN_AGENTS` gains `antigravity`; `AGY_PATH` becomes a setting (`agyPath`, default `agy`) | |

**The driver's interface** (its comments are deliverables):

```ts
/** The permission modes this app offers for Antigravity. Each is agy's session mode, sent before every prompt;
    Always proceed is agy's own `--dangerously-skip-permissions`, given when the process starts. */
export const MODES = { default: {label:"Default", modeId:"default"}, "accept-edits": {label:"Accept edits", modeId:"accept-edits"},
  plan: {label:"Plan", modeId:"plan"}, "always-proceed": {label:"Always proceed", modeId:"default", skipsPermissions:true} };

/** What this app's process knows of a conversation now: its open turn's start, the requests it holds by this app's
    request id, and when this app's last process for it ended (agy leaves its list saying it works when it is ended
    mid-turn). */
export interface AntigravityLive { turnStartedAt?: number; requests: Map<string, Request>; endedAt?: number }

/**
 * Antigravity conversations driven through `agy acp`: one child process per conversation this app acts on, spawned
 * only by a user's start or send, with an argument list in the conversation's folder, and closed after 10 minutes
 * with no turn, no held request and nothing from agy. A process that fails to start or resume never serves a later
 * send. Reading a conversation calls none of this.
 */
export interface AntigravityAcp {
  /** A new conversation in `folder`, in `mode`, with the user's first message. Its id is agy's session id, and its
      mode is recorded once agy names it. Refused: nothing was created, or agy refused the message. Unknown: the
      message was written and not confirmed. */
  start(folder: string, text: string, mode: Mode): Promise<StartOutcome>;
  /** The user's message, written to agy at most once per requestId; a repeat answers that send's outcome. Starts and
      resumes a process when none runs, using `place()`: the folder, and the mode for a conversation with none
      recorded, which is then recorded. Confirmed once agy wrote it to its transcript or answered the prompt. Throws
      RpcUnavailable or RpcRefused when nothing reached agy (a turn open, a request held, agy too old, start or
      resume refused, the prompt refused); RpcUnconfirmed when it was written and is not confirmed. */
  send(id: string, message: { text: string; requestId: string }, place: () => Promise<{ folder: string; mode: Mode }>): Promise<void>;
  /** Ends the turn this app's process runs: session/cancel, the held requests answered as cancelled (the user's
      Stop), then the process ended if agy has not answered the prompt within 10 s. RpcUnavailable when no process
      of this app's has the conversation. */
  stop(id: string): Promise<void>;
  /** The user's Approve (agy's one-time allow option, never an always option) or Deny (its reject option, else
      cancelled). "gone" when not held; an unreadable card is never approved. Deny on a question declines it. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone" | { unreadable: string };
  /** The user's reply to a held question (one of its options, else free text where agy offers it) or decline. */
  reply(id: string, requestId: string, answer: { text: string } | { decline: true }): "done" | "gone" | { refused: string };
  mode(id: string): Mode | undefined;
  live(id: string): AntigravityLive | undefined;
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}
```

**Process and protocol**

- **Command:** `spawn(agyPath, ["acp", ...(skipsPermissions ? ["--dangerously-skip-permissions"] : [])], {cwd: folder,
  shell: false, stdio: ["pipe","pipe","ignore"]})`. A long-lived stream cannot use `execFile`, which buffers output,
  so the AGENTS.md bullet names this exception.
- **Environment:** `process.env` without this app's own settings and without `SSH_CLIENT`, `SSH_CONNECTION` and
  `SSH_TTY`, plus `GEMINI_FORCE_FILE_STORAGE=true` (hapi's recorded need; see U6).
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
- **Approval card:**
  - A command card when `toolCall.kind` is `execute` and `rawInput` is `CommandLine` plus only keys that grant
    nothing (`Cwd`, `WaitMsBeforeAsync`, `toolSummary`, listed in one place).
  - Otherwise `{input: {title, kind, rawInput}}`, shown whole through `cardOf`.
  - Without an `allow_once` option, the card is unreadable and offers Deny only.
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

1. After `set_mode` is answered, and just before writing the prompt, the driver takes the transcript's size as a
   baseline (0 if absent).
2. The send is confirmed by whichever comes first:
   - (a) `typedSince(baseline)`, checked on every transcript change (`watchTranscript`): agy recorded a typed message.
   - (b) agy answers `session/prompt` (any `stopReason`). That answer comes only at the end of the turn, so the prompt
     request itself has no wait.
3. An error answer to the prompt before confirmation is RpcRefused: nothing was sent.
4. With no confirmation within 30 s, the send is RpcUnconfirmed. The turn may still run, and the page shows it if it
   does.
5. If the process ends after the write and before confirmation, the driver reads the transcript once more:
   - a typed step after the baseline means sent;
   - otherwise RpcUnconfirmed, and the screen says "Antigravity did not confirm the message (…). Check the
     conversation before sending it again."
6. If the process ends before the write, the result is RpcUnavailable: nothing was sent, and the draft can be sent
   again.
7. Nothing ever re-sends:
   - a resume never carries the message;
   - a restarted process is never given an earlier prompt;
   - the same `requestId` is never written twice (keyed `[id, requestId]`, as `claude-conversations.ts` does).

**Activity rule** (in the conversations module, one rule for row, counts and page):

- A held question: waiting and asking.
- A held approval: waiting.
- An open turn: running.
- Otherwise phase 1's rule from agy's list, except that a "working" status agy wrote before `live.endedAt` counts as
  idle.
- `mayRun` is also true while `live(id)` exists.
- `watch` is the driver's watch, then phase 1's watches, through `watchAll`.
- `page.permissionMode` is `acp.mode(id) ?? null`. The choices stay empty in phase 2.
- `cannotSend` is never set (on the screen it hides both the composer and Stop). A send during an open turn or while
  a request is held is refused by the server instead (409), and the draft stays.

**Modes**

- At start, the mode is the **+** form's choice, or for a draft its target's mode when that is an agy mode, else
  Default. The driver records it when `session/new` answers.
- On resume, the mode is the recorded one. For a conversation this app never started, it is the workspace's mode,
  else Default, recorded at its first send here.
- `set_mode` is sent before every prompt, so agy's own mode switches never outlast a turn.
- **For phase 3:** a mode change into or out of Always proceed changes the process's arguments. It becomes
  `modes.set` plus ending the idle process, so that the next send starts in the new mode. Changes among the other
  three are only a `set_mode`. That is one new driver method, and no caller changes.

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

- The driver throws the three `json-rpc.ts` outcomes and nothing else.
- `server.ts` maps them once for Codex and agy: Unavailable or Refused means "not sent" (502); Unconfirmed uses the
  agent-named phrase.
- Start returns `StartOutcome`, as for the other agents.
- A draft goes back to `draft` only on `refused` (spawn, `initialize`, `session/new` or the prompt refused).

**Drafts.** A draft's Start may choose Antigravity: `DRIVEN_AGENTS` gains it, so the targets file, the Relay draft enum
and drafts accept it.

- A Relay operation only creates a draft. Only the user's Start on the screen starts it, under the same rule as
  Claude Code and Codex.
- A second list ("draftable agents") would keep one decision in two places, with no safety gain.
- The Relay texts that say "Claude Code or Codex" are built from `agentNames` over `DRIVEN_AGENTS`.

**Kept deliberately:** the `isDriven` route guard. It never refuses now, but it stays the one place that would
refuse actions on an agent this app only reads: a boundary check with callers, not an option.

**Split of work and sequence.** S1, S2 and S3 in order, then the phase close. S1 can start before the agy probe (P1)
reports.

- **S1 hands S2:** `src/json-rpc.ts`.
- **S2 hands S3:** `AntigravityAcp`, `createAntigravityAcp({command, root, modes})`, `MODES`, `MODE_CHOICES`,
  `isMode`, `DEFAULT_MODE`, `AntigravityLive`, `AntigravityModes`, and the stand-in `tests/agy-stand-in.ts`.
- **S3 hands the close:** the routes as written in `docs/api.md`, and AGENTS.md.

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
  - `src/antigravity/antigravity-acp.ts` (the interface above).
  - `typedSince` and the size helper in `antigravity-transcript.ts`.
  - `AntigravityModes` in `store.ts`.
  - `tests/agy-stand-in.ts`: a stand-in `agy` executable that records its argv, cwd and the relevant environment, and
    relays its stdin and stdout lines to a Unix socket the test serves. On the test side:
    - default answers: `initialize` with version 1.5.27; `session/new` gives a fresh UUID; `session/resume` and
      `set_mode` answer `{}`; `session/prompt` appends a `USER_INPUT` step to the synthetic store (`antigravityStore`),
      then either answers `end_turn` or holds until `finish()`;
    - it records `calls`, `responses` and `spawns`;
    - helpers `ask`, `notify` and `exit()`.
  - The module's header lists, as phase 1's did, what was **Observed** (from P1) and what is **Assumed** (hapi's
    recorded shapes).
  - The architecture row: Antigravity's files gain the driver, and "read only" goes.
  - The AGENTS.md agy bullet (below).
  - Timers in tests through `t.mock.timers`. Only if that cannot drive them alongside real IO, a `waits` option
    documented as the tests'.
- **Exit:** stand-in tests for each of these.
  - Start in each of the four modes: the flag only for Always proceed; `set_mode` with its `modeId` before the prompt;
    the mode recorded.
  - Send on a live process (no new spawn).
  - Resume after the process ended (a new spawn, `session/resume {sessionId, cwd, mcpServers:[]}`, the recorded mode).
  - Confirmation by the transcript, and by the prompt's answer.
  - A prompt error is refused; a process exit after the write is unconfirmed; the same `requestId` gives one prompt; a
    send during an open turn or with a request held is refused; agy below 1.5.10 is refused.
  - Stop: cancel, held requests answered cancelled, the prompt answered `cancelled`. When agy ignores the cancel, the
    process ends after 10 s, its requests go, and `endedAt` is set.
  - Approve sends `allow_once`'s `optionId`; Deny sends `reject_once`, else cancelled; an unreadable card, or no
    one-time option, offers Deny only.
  - Questions: a reply by option sends its `const`; free text goes to `_other`; text that matches no option is refused
    where there is no other field; decline; a multi-question form offers Deny only, and Deny declines.
  - An approval left open when the process ends: no longer held, and nothing answered.
  - An unknown request from agy gets -32601.
  - The idle close after 10 minutes.
  - `npm test` and `npm run check` pass.
- **Merge:** S2 may merge on its own. It is inert until S3 constructs it, and it starts nothing until called.
- **Not built:** model or effort, a mode change mid-conversation, `session/set_model`, attachments, steering,
  `/swarm`, stream-json, rendering from `session/update` (the transcript is the only source the screen draws from),
  and history replay handling (no update is rendered, so a replay is invisible).

### S3. Driving from the screen (touches what is sent: routes and input checks)

- **Delivers:**
  - `DRIVEN_AGENTS` gains `antigravity`, and the check line names it.
  - `AGY_PATH` is read into settings, and `createCodingApp` gets `antigravity: AntigravityAcp`.
  - `server.ts`:
    - the `MODES` table;
    - exhaustive `switch` statements at start, the `/api/sessions` validation, messages (`withSendLog`, method
      `antigravity`, added to `SendReceipt`), stop, approvals, questions (`dismiss` declines), settings (refused: "This
      app cannot change an Antigravity conversation's settings yet") and `/api/choices/:agent{claude|codex|antigravity}`
      (no models, no efforts, the four modes, Default);
    - the agent-named "unconfirmed" phrase.
  - `antigravity-conversations.ts`: `send`, and live state in activity, page and watch; `CANNOT_SEND` removed.
  - `relay.ts` texts built from agent names.
  - `config.ts`: the `parseTargets` message lists agents with commas.
  - Screen:
    - `src/view/ui.js` gains `AGENT_NAMES` beside `MARKS`, which `session.js` uses in place of its hand-written names;
    - nothing else on the screen changes: cards, follow-ups, Stop and the drafts flow already work from the snapshot.
  - AGENTS.md:
    - the "check input" bullet: no leading `/` for Antigravity;
    - the "permission mode" bullet: the Antigravity mode rule above;
    - the "start path" bullet: Antigravity's refused cases.
  - Docs:
    - `docs/api.md`: routes, snapshot fields, errors.
    - `docs/using.md`: driving agy, the modes, Dismiss declining an agy question, Stop's 10-second end.
    - `docs/setup.md`: `AGY_PATH`, and that targets may list `antigravity` and agy modes.
    - `docs/development.md`: what is verified only against the stand-in.
    - The master plan's open decision, closed.
- **Exit:** route tests through the stand-in for each of these.
  - **+** in each mode.
  - A draft for Antigravity created by the Relay operation, then started by Start; a refused start returns it to
    `draft`.
  - Send confirmed (200); refused or unconfirmed (502 or 409, so the screen keeps the draft); files and a leading `/`
    refused.
  - Resume after the process ended, through Send.
  - Stop.
  - Approve and Deny.
  - A question answered and declined.
  - The snapshot shows a held approval card (`cardOf`) and a question follow-up; the status is waiting.
  - After the process ends, the card is gone and the status is idle.
  - Settings refused; choices answered.
  - `npm test` and `npm run check` pass. The structure check notes that `server.ts` is over 800 lines; that note is no
    reason to split it.

### Phase close (no code)

One real round trip, run with the user's approval after S3 is deployed (deploying kills Claude Code background
sessions; wait until they are idle): start, an approval, Stop and a follow-up message. The evidence goes into
`docs/development.md` and the master plan.

### AGENTS.md agy bullet (an S2 deliverable; replaces the read-only part of today's bullet, keeps its file rules)

"An Antigravity (`agy`) conversation is driven only through `agy acp`, a child process of this server per conversation
it acts on, in `src/antigravity/antigravity-acp.ts` over `src/json-rpc.ts`. It is spawned with an argument list
(`acp`, plus `--dangerously-skip-permissions` only for a conversation in Always proceed), never a shell, in the
conversation's folder. Only the user's start, send, stop or answer on the screen starts one. It closes after 10 idle
minutes, and a service restart ends it. Every prompt follows the conversation's mode (`session/set_mode`). A message
goes as one `session/prompt`, at most once per send, never repeated by a resume or restart, and counts as sent only
once agy wrote it to its transcript or answered it. Hold only the permission requests and questions agy asks that
process for its conversation. Answer one only with the user's Approve (agy's one-time option, never an always
option), Deny, reply or decline. Cancel them all only on the user's Stop, and drop them when the process ends. Any
other request of agy's gets a method-not-found error. An approval shows what it asks whole (`cardOf`) or offers only
Deny. Never read, list or open `antigravity-oauth-token`; agy reads its own sign-in."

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

## Unknowns

One throwaway Node script, **P1**, retires all the agy facts.

- **Where:** `$HOME/scratch/agy-acp-probe/`, outside the repository.
- **Who and when:** the user runs it by hand, with their approval, against a scratch folder, before S2's details are
  fixed. S1 runs meanwhile.
- **What it records:** message shapes only (method names, keys, option ids and kinds, the format of
  `agentInfo.version`, and timing relative to the transcript's size and the list database's row). It copies no
  conversation text.
- **Afterwards:** the findings go into the Observed/Assumed header of `antigravity-acp.ts`, and the script is deleted
  when S2 merges.
- **If the user declines:** S2 builds on hapi's recorded shapes, the header marks them assumed, and the real round
  trip checks them.

| # | Unknown | Changes | P1 step |
|---|---|---|---|
| U1 | When agy writes the typed `USER_INPUT` step, and the list row, after `session/prompt` (and whether `session/new` alone writes either) | The confirmation basis. If the step comes late, the transcript check gives way to the prompt's answer, or the wait grows. If the row comes late, `read` must fall back to the live folder so a page just started is not a 404 | Prompt; poll the transcript's size and the list row every 100 ms |
| U2 | Real `session/request_permission` shapes for `run_command` and a file edit (title, kind, `rawInput` keys, option ids and kinds); `elicitation/create` for one and for several questions; whether an answer with free text only, without `qN`, is accepted | The command card's allowed keys, the Deny-only rules, the reply mapping | Default mode with `toolPermission` asking; a command, an edit, an `ask_question` |
| U3 | `session/cancel`: whether agy answers the prompt promptly, and whether it expects the client's cancelled outcome for open requests | The stop sequence and its 10 s hard stop | Cancel during a turn, and during an open approval |
| U4 | Closing stdin, or SIGTERM to `agy acp`: what happens to a background command and to the list's status and `killed` column | `endedAt`, kept only if agy leaves "working". The idle-close rule: if it kills background work, idle must also wait for the list to say idle | End the process during a background `sleep` |
| U5 | Resuming over ACP a conversation that an `agy` terminal has open | Whether a send needs an "open in another program" guard; the design sends with no guard for now | Resume while the TUI holds it |
| U6 | Authentication under the systemd user service with hapi's environment changes | The environment. Run P1 once through `systemd-run --user --pipe` with the service's environment | The same probe |
| U7 | Whether `agy acp` on 1.5.27 accepts `--dangerously-skip-permissions` | The Always proceed argv | Spawn with the flag; `initialize` |

Not unknowns, because they are decided:

- Matching ACP tool-call ids to transcript steps: held requests are steps of their own.
- agy changing its own mode: `set_mode` is sent every turn.
- Slash commands: refused.

If P1 shows that a wakeup turn can ask outside any prompt, the design already holds that request. If it shows that agy
rejects a prompt during a wakeup, that refusal is an RpcRefused send with the draft kept, and no design change is
needed.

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

## Review points to settle before S2 (orchestrator, 2026-12-11)

Design A is accepted and S1 may start. These change S2 and S3 only; the revised text replaces the sections above
before S2's brief goes out.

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
