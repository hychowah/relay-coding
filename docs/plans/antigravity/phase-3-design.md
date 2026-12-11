# Phase 3 design: Settings and extras

This design is a working record for phase 3 of [the master plan](master-plan.md), filed as `docs/plans/antigravity/phase-3-design.md` and deleted when the phase closes. It is planned against main 7457cba (phase 2's close-out). The driver's header there is already split into Observed and Assumed.

An independent planner (/strategic-design-plan, opus) wrote it on 2026-12-12. The orchestrator accepted it, and its decisions are applied in place and listed in "Decisions on review" at the end.

## Design

### Goal

The user can choose the model an agy conversation runs with, at **+** and later from the composer's settings menu, and can change its permission mode during the conversation. Both changes happen only through the user's own action on the screen. A change never disturbs an open turn's send or its confirmation. No message is written twice. A conversation never reaches Always proceed unless the user chose it.

The third outcome, agy's account usage in the usage bar, has no source this design may use without an observation (see Unknowns, K6). So the phase builds models and modes, and records usage as not buildable yet.

### What the evidence supports (hapi, read-only)

**Recordings** (agy's real output captured by hapi):
- `agy --output-format=json models`. `cli/src/modules/common/agyModels.test.ts` calls it a "Real … capture, trimmed". It is one JSON line: `{conversation_id: "", status: "SUCCESS", response, command: {name: "models", data: {models: [{id, label}]}}}`.
  - The ids look like `gemini-3.7-flash-high` and `gpt-oss-120b-medium`, and the labels like `Gemini 3.7 Flash (High)`.
  - `conversation_id` is empty: the command runs no conversation.
  - The agy version of the capture is not stated.
- The two ACP fixtures (`agy-question-turn.json`, `agy-steered-turn.json`, agy 1.5.2 and 1.5.3) contain only `session/prompt`, `session/update` and `elicitation/create` frames.
  - No recording shows `session/new`, `session/resume` or `session/set_model`.
  - Their `source` text names the model "Gemini 3.8 Flash (Low)".

**hapi's code and mocks only** (no recording):
- `session/set_model {sessionId, modelId}`: `AcpSdkBackend.setModel`, and the launcher's `applyTurnConfig`, which sends it before a turn when the model differs.
- `models.currentModelId` in the `session/new` and `session/resume` answers: mocks in `agyAcpRemoteLauncher*.test.ts` and `agyReactiveWakeup.test.ts`, plus a launcher comment that a resumed conversation reports its switched model.
- Effort as an id suffix (`-low|medium|high|xhigh|max`), grouped by a family regex (`gemini-|claude-|gpt-oss-`): `shared/src/agyModels.ts`. This is an inference from the id naming. agy's list does not state it.
- Account usage from `agy -p /usage --output-format json`: `agentQuotas.ts` and `agentQuotas.test.ts`.
  - The test's payload is hand-written. It has `session_id: 's1'`, while the real models capture's envelope uses `conversation_id`, and it is not marked as a capture.
  - hapi says nothing about whether a headless `/usage` creates a conversation or runs a model turn.

### Options

**A. Settings as the conversation's record, applied at the prompt boundary, with a model catalog module (chosen).**
- **New module `src/antigravity/antigravity-models.ts`.** It runs `agy --output-format=json models` with `execFile`, reads agy's list and keeps it.
- **The driver records the user's mode and model** (`AntigravityRuns`) and applies both before every prompt (`set_mode`, then `set_model`), just as phase 2 applies the mode.
  - A change is a record update.
  - A change that flips the Always proceed flag also ends this app's idle process, or is refused while a turn is open or a request is held.
- **Common-case interfaces:**
  - `antigravityModels.list()`
  - `antigravity.start(folder, text, {mode, model?})`
  - `antigravityConversations.setSettings(id, {mode} | {model})`

**B. Live settings on the running process.** Send `set_mode` or `set_model` to the running process when the user changes a setting, track agy's current model (`currentModelId` from the new/resume answers), and send `set_model` only when it differs.
- This needs three things Option A does not:
  - a per-process "current model" state, fed by an unrecorded shape (`models.currentModelId`);
  - a request path outside the prompt that must take the turn lock, so it does not interleave with a send between its `set_mode` and its prompt;
  - an assumption about what agy does with `set_mode` or `set_model` in the middle of a turn, which no recording shows.
- Its interface is the same, but its error surface is larger: mid-turn refusals, stale current-model, a change racing a send's `ready()`.
- It gains nothing a user can see. agy starts a turn only for a prompt (Assumed in phase 2), so a setting applied at the next prompt takes effect at the same moment as one applied at once.

**C. One agent-settings layer** (a `Settings` interface per agent in the agents table, with routes that stop switching). This is phase 2's rejected Option B again.
- The three agents' settings differ in kind:
  - Claude Code: a static picker list, one field at a time, a resume of stopped jobs, and the native PTY picker.
  - Codex: `thread/settings/update` on a loaded thread, with model ids checked by Codex itself.
  - agy: a record plus a flag restart.
- A shared interface would forward calls (shallow) or carry the union of every agent's options (overexposure).

**A wins.** Its common case is a record update, with no new protocol state. Every fact it relies on beyond phase 2 is one recorded output (the models capture) plus one hapi-code method (`set_model`), and a refusal of that method fails safe (the send is refused, with nothing written).

**Pickers: D1, one Model picker of agy's own entries.** Design it twice:
- **M1 (chosen):** `choices.models` are agy's entries as listed (`{id, label}`, for example "Gemini 3.8 Flash (Low)"). `efforts` is `[]`. One id is recorded and sent to `set_model`.
- **M2:** split each id into a model and an effort by suffix, with hapi's rule of "adjustable only with two or more variants".
  - M2 needs a rule for which effort a model change or a **+** with no effort takes. agy's list order is arbitrary (the capture lists High before Medium, hapi's mirror lists Medium before High), so any such rule is invented.
  - M2 also rests on hapi's id inference, not on agy's list.
- **Why M1 wins:** it has the simpler interface, it follows agy's own grain (its protocol takes one id; its labels carry the effort), and it needs no screen change.
- **Constraint named:** the master plan's outcome says "model and effort pickers". M1 meets it in agy's form: the effort is chosen within each model entry.
- **D1 is decided by the orchestrator, not the user** (2026-12-12; the user asked not to be waited for). It is recorded for the user's later review. If the user then wants a separate Effort select, M2's grouping goes into the models module, and the routes take `effort` for agy.

**"One table of what each agent accepts" beside `MODES` in server.ts: not built.**
- The facts this phase changes do not share a kind:
  - Claude Code checks its model against a static picker list, one field at a time.
  - Codex passes its model to Codex unchecked.
  - agy checks against a catalog it reads.
- A table would therefore hold three different functions under one name, every route would still switch, and the switches are already exhaustive (`noCase`). That makes it a shallow pass-through.
- One agent fact does sit outside any switch: the `acceptsFile` regex `(?:claude|codex)` in the `/api/*` middleware. It is not type-checked when an agent's file support changes. This phase does not touch files, so S2 only records it under Known debt in `docs/architecture.md`, for structure upkeep.

### Chosen design

**Boundaries**

| Module | Owns | Does not own |
|---|---|---|
| `src/antigravity/antigravity-models.ts` (new, S1) | Running `agy --output-format=json models` (`execFile`, argument list, home folder, `userEnvironment(agentEnvironment())`, 15 s timeout, bounded output); reading its JSON envelope; checking ids and bounding labels; the kept list (fresh for 10 minutes, a stale one served while one new read runs, no new read for a minute after a failure, one read at a time) | `agy acp`, conversations, routes |
| `src/antigravity/antigravity-acp.ts` | Gains: `set_model` in `Method`; `configure(proc, id)` (set_mode, then set_model when one is recorded), used by both start and `ready()`; `Proc.skips` (the flag the process started with); `setSettings`; `next` (replaces `nextMode`); `start(folder, text, {mode, model?})` | Which models exist (it trusts the id it is given) |
| `src/store.ts` `AntigravityRuns` | Gains `model` and `setModel(id, model)`. Interface comment: "…the mode and the model it runs in (agy keeps no record of Always proceed; the model is the one the user chose on this screen)…" | |
| `src/antigravity/antigravity-conversations.ts` | Gains `setSettings(id, change)` (existence check through agy's list, then the driver). The page gains `model` (the recorded model or null), `choices.models` (from `models.kept()`) and `own.settingsNote`. It drops `own.settingsUnavailable` | Starting `agy models` itself (it asks `kept()`) |
| `src/server.ts` | Checks: **+** (an optional model from `list()`, effort refused, mode required); settings (exactly one of model or permissionMode, effort refused, model from `list()`, mode from `MODES`); `/api/choices/antigravity` (agy's models; an empty list when they cannot be read) | |
| Screen | `composer.js` shows `session.settingsNote`; `session.js` hides the Effort select when the chosen agent's list offers no efforts | |

**The catalog's interface (S1; its comments are deliverables):**

```ts
/** A model agy offers: its own id, which `session/set_model` takes, and its own label, which includes the effort
    ("Gemini 3.8 Flash (Low)"). The label is untrusted text, bounded. */
export interface AgyModel { id: string; label: string }

/**
 * agy's model list, from `agy --output-format=json models`: a short-lived command run with execFile and an argument
 * list in the home folder, with the environment `agy acp` gets. It is never asked anything else and touches no
 * conversation. One read runs at a time. A list read within ten minutes is answered at once; an older one is answered at
 * once while one new read runs. After a failed read, no new read starts for a minute.
 */
export interface AntigravityModels {
  /** The list in agy's order. Waits for a read when none is kept (at most 15 s). Rejects with a fixed phrase when agy
      listed none: it could not start, timed out, exited with an error, or printed no models envelope. */
  list(): Promise<AgyModel[]>;
  /** The kept list at once, [] before the first good read, starting a read when `list` would. For a page, which never
      waits for agy. */
  kept(): AgyModel[];
}
export function createAntigravityModels(options: { command: string; waits?: ModelWaits }): AntigravityModels;
```

- **Id check:** `/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/`. Ids are de-duplicated, and an entry with a bad id is dropped.
- **Label:** `oneLine(label || id, 200)`.
- **Output read:** only stdout is read: the first line that parses to `{command: {name: "models", data: {models: [...]}}}` with at least one valid entry.
- **No text-table fallback:** this app supports agy 1.5.10 and later only. A table output is a failed read, so no model choice is offered.

**The driver's additions (S2):**

```ts
/** The mode and model the conversation's next prompt runs with, the one rule for the page and for a send: the
    recorded mode, else `workspaceMode` when that is an agy mode other than Always proceed, else Default; and the
    recorded model, else none (agy's own model for the conversation, which this app does not read). */
next(id: string, workspaceMode?: string): { mode: Mode; model?: string };

/**
 * The user's choice of mode or model, recorded for the conversation's next prompts. The turn running now keeps what
 * it started with. Before every prompt the mode is sent (`session/set_mode`), and then, once one is recorded, the model
 * (`session/set_model`); agy refusing either refuses that send, with nothing written. A change into or out of Always
 * proceed changes the flag a process starts with. So, while this app's process for the conversation runs, it is
 * refused when a turn is open (from a send's start) or a request is held; otherwise it is recorded and that process is
 * ended, and the next send starts one with the new flag. A running process's flag therefore always matches the
 * recorded mode. Throws RpcUnavailable when refused, or when the record cannot be saved.
 */
setSettings(id: string, change: { mode: Mode } | { model: string }): void;

/** A new conversation in `folder`, in `settings.mode`, and in `settings.model` when given (agy's own default
    otherwise), with the user's first message. Both are recorded once agy names the conversation. Refused/unknown as
    before; agy refusing the mode or model refuses the start, and its process ends. */
start(folder: string, text: string, settings: { mode: Mode; model?: string }): Promise<StartOutcome>;
```

- **One synchronous flip check.** "Flips" means `(recorded mode === "always-proceed") !== (new mode === "always-proceed")`. A conversation with no recorded mode never runs in Always proceed, because the fallback excludes it.
  - The flip check, the `known.turn` and `held` checks, the record save and `retire(proc)` all run with no `await` between them.
  - `write()` sets `known.turn` before its first `await`, so a send cannot slip in between.
  - A send that arrives later sees the process retiring. `ready()` already waits for it (`gone`: until this app's child has exited, else SIGKILL after `waits.stop`), then launches with the new flag.
  - A leftover grandchild listed for minutes after the child exits (seen on 2026-12-12) is not waited for (K4).
- **Model changes.** A model change is never refused for an open turn: it touches no process.
- **Mode changes among Default, Accept edits and Plan.** These are a record update too. The `set_mode` already sent before every prompt applies them, so no request is made in the middle of a turn.
- **`configure(proc, id)`** is the one place a prompt's settings are sent. It replaces both `start`'s inline `set_mode` and the one in `ready()`. The baseline is taken after it, so anything agy writes for a setting precedes the baseline. Its `set_model` request uses `REPLY_WAIT`, as `set_mode` does.
- **`Proc.skips`** is set at launch. It exists so `setSettings` and its test state the fact directly.

**Where each input is checked**

`server.ts` checks the screen's input once:
- **+** for Antigravity:
  - `effort` → 400 "Antigravity's effort is part of its model."
  - `model`, when given, must be in `await antigravityModels.list()`. Not listed → 400 "Not one of Antigravity's models." The list cannot be read → 502 "Antigravity's models could not be listed."
  - A mode is required, as now.
- **Settings for Antigravity:** exactly one of `model` or `permissionMode`, else 400 "Choose an Antigravity model or permission mode." The mode must be in `MODES.antigravity`, and the model is checked as at **+**.
- **A draft's Start** sends no model (targets have none), so agy's default applies.
- **`/api/choices/antigravity`** answers `{models: list.map(({id, label}) => ({id, label, efforts: []})), efforts: [], permissionModes, permissionMode}`. A failed read answers `models: []` rather than 502, so a signed-out or failing `agy models` never blocks **+**.

Inside that boundary:
- The conversations module checks only that the conversation exists (agy's list with a transcript): `"missing"` → 404.
- The driver trusts the id, mode and model. It checks agy's answers, which pass through the peer's three outcomes.
- The catalog checks agy's untrusted output (ids, labels, envelope).

**Error model**

- `antigravityConversations.setSettings(id, change): Promise<"done" | "missing">`. Driver refusals throw RpcUnavailable; the route answers 409 with the reason. Fixed phrases:
  - "Antigravity is working on this conversation. Change to or from Always proceed once its turn ends, or stop it first."
  - "Antigravity is waiting for an answer in this conversation. Answer it before changing to or from Always proceed."
- A refused `set_model` or `set_mode` at a send is RpcRefused, with agy's message bounded at 300 characters. The route answers 502 "The message was not sent: …" and the draft stays. At start it is `refused`: agy created an empty conversation and got no message, as phase 2 already does for a refused `set_mode`, and the draft returns to `draft`.
- `list()` failing is a value at choices (`[]`), a 502 at **+** or settings only when the user named a model, and `[]` on a page.

**Names.** `antigravity-models.ts`, `AntigravityModels`, `AgyModel`, `next` (replaces `nextMode`), `setSettings` (as Codex names it), `setModel` (beside `setMode`), `settingsNote`.

**Split of work and sequence.** Two slices on stacked branches, then the close. S1 is a real dependency, an abstraction S2 uses only through its interface. Both decide what reaches agy: S1 a new agy command line and its lifetime; S2 what is sent before every prompt, a process's arguments and its end on a mode change. Both get the strongest model and a bug review; S2 is the higher risk.

- **S1 hands S2:** `createAntigravityModels`, `AntigravityModels`, `AgyModel`, and the stand-in's one-shot commands.
- **S2 hands the close:** the routes as written in `docs/api.md`, AGENTS.md's updated agy rules, and the Assumed items it added.

## Plan

### S1. agy's model list (strongest model; bug review: a new agy command line and its lifetime)

- **Delivers:**
  - `src/antigravity/antigravity-models.ts` with the interface above. Its header lists, Assumed, with sources:
    - The envelope and its fields. hapi's "real capture, trimmed", version not stated. Confirmed when the user opens **+** for Antigravity and sees agy's own models.
    - The command creates no conversation (`conversation_id: ""` in the capture).
    - It signs in under the service with `agy acp`'s environment. hapi sets `GEMINI_FORCE_FILE_STORAGE` for this command and this app does not; `agy acp` signed in without it on 2026-12-12.
    - 1.5.10 and later print the JSON envelope for `--output-format=json`, a global flag placed before the subcommand in its `=` form (hapi's code and test).
  - A `waits` option (timeout, fresh, retry), documented as the tests', or `t.mock.timers`.
  - `tests/agy-stand-in.ts`: when its argv does not start with `acp`, the stand-in reports argv, cwd and env as now, then prints what the test side answers from `commands` (stdout and an exit code), or never answers (for the timeout). Each such run is recorded in `spawns`, so a test can count reads.
  - `tests/antigravity-models.test.ts`.
- **Not wired:** no route or page uses it yet. It is inert until S2, as phase 2's S1 was. No AGENTS.md change: the agy bullet for the command moves into S2, which makes it reachable.
- **Architecture map:** the Antigravity row names `antigravity-models.ts` (agy's model list from its one-shot command).
- **Exit (stand-in only):**
  - **Command line:** argv is exactly `["--output-format=json", "models"]`, run with execFile and no shell; cwd is the home folder; env has `~/.local/bin` on PATH, none of this app's settings or launcher markers, and no `GEMINI_FORCE_FILE_STORAGE`.
  - **Parsing:** the list is in agy's order. Labels are bounded, and a missing label falls back to the id. Bad and duplicate ids are dropped. A progress line before the envelope is ignored. Table output, an empty list, a non-zero exit and a timeout all reject `list()`.
  - **Caching:**
    - The first `list()` waits; within ten minutes there is no new run.
    - After ten minutes, `list()` and `kept()` answer the old list at once and start exactly one run.
    - Two concurrent calls make one run.
    - A page or **+** opened many times in a row (many `kept()` and `list()` calls) starts one run.
    - After a failure there is no new run for a minute; `kept()` answers `[]` before any good read.
  - `npm test` and `npm run check` pass.
- **Not built:** a text-table fallback, a model-name mirror, sign-in detection, and the effort grouping (unless D1 says otherwise).

### S2. Settings: model and mode for a conversation (strongest model; bug review: what is sent before every prompt, a process's arguments and its end)

- **Delivers:**
  - **Driver (`antigravity-acp.ts`):**
    - `Method` gains `session/set_model`, and the "phase 3's" comment goes.
    - `configure`, `Proc.skips`, `next`, `setSettings`, and `start(folder, text, settings)`, as specified above.
    - The header's Assumed list gains:
      - `session/set_model {sessionId, modelId}` with an id from `agy models` answers `{}` and sets the conversation's model for its next prompts; an error answer leaves it unchanged. hapi's AcpSdkBackend and launcher, and hapi's mocks; no recording. Confirmed when a send after a model change on the screen runs in that model, as agy itself shows the conversation.
      - Sending `set_mode` and `set_model` before every prompt writes no step that the confirmation could mistake for the prompt: agy puts its settings blocks inside the next USER_INPUT, beside `<USER_REQUEST>` (phase 1's observation).
      - A process ended for a flag change leaves nothing that refuses the next process's `session/resume` (K4).
  - **`store.ts`:** `AntigravityRun.model`, `setModel`, and the updated interface comment.
  - **`antigravity-conversations.ts`:**
    - `setSettings`.
    - The page: `model: next.model ?? null`, `effort: null`, `permissionMode: next.mode`, `choices: {models: models.kept(), efforts: [], permissionModes: MODE_CHOICES}`.
    - `own: {settingsNote: "A change applies from your next message. Changing to or from Always proceed restarts Antigravity for this conversation, which ends anything it still runs in the background."}`.
    - `createAntigravityConversations` takes the `AntigravityModels`.
  - **`server.ts`:** the checks above; `start()`'s agy case passes `{mode, model}`; the settings and choices cases; `CodingAppOptions.antigravityModels`, built in main from `settings.agyPath`.
  - **Screen:**
    - `composer.js`: the menu's note is `session.settingsUnavailable || session.settingsNote || (resumes ? …)`.
    - `session.js`: the Effort select shows only when there are efforts to choose.
    - Nothing else changes: the composer and the **+** form already draw models and modes from the snapshot and the choices.
  - **AGENTS.md** (the slice that changes the behaviour):
    - Agy bullet, new sub-bullet: "agy's model list comes from `agy --output-format=json models`, run by this server with execFile and an argument list in the home folder, with `agy acp`'s environment, at most once every ten minutes (a minute after a failed read), for the + form, the settings route and a page's choices. It is never asked anything else and touches no conversation."
    - Agy bullet, replace the mode sub-bullet with: "Every prompt follows the conversation's recorded mode (`session/set_mode`) and, once the user chose one, its recorded model (`session/set_model`, an id from agy's list); a refused one refuses that send, with nothing written. A conversation this app did not start runs in its workspace's mode, never Always proceed, else Default, and in the model agy keeps for it. Only the user's change on the screen sets a conversation's mode or model, from its next prompt. A change into or out of Always proceed also ends this app's process for the conversation, and with it anything that process still runs in the background; it is refused while that process runs a turn (a send under way included) or holds a request."
    - "Check the screen's input" bullet: "for + and settings to an Antigravity conversation, a model from agy's list and no effort; for settings, one change at a time".
    - "Permission mode" bullet: the agy part ends "a later send the mode this app recorded for it, the user's change on the screen included".
    - "Start path" bullet: "or agy refused the first message, its mode or its model".
  - **Docs:**
    - `docs/api.md`: `/api/choices/antigravity` with agy's models; the settings route for Antigravity (body, 400/404/409/502); the snapshot's `model`, `settingsNote`, and no `settingsUnavailable`.
    - `docs/using.md`: the Model menu lists agy's own entries, with the effort in each; Default means this app has not chosen one, so agy uses the conversation's own model; changes apply from the next message; the Always proceed restart, its refusal during a turn, and that it ends background work; with no model list, the menu does not show.
    - `docs/setup.md`: `AGY_PATH` also runs `agy models`, with the same environment.
    - `docs/architecture.md`: the Antigravity row (settings, `next`, the catalog) and the Known debt line about `acceptsFile`.
- **Exit (stand-in tests, through the routes and the driver):**
  - **+ with a model:** `set_mode` then `set_model` with that id, before the prompt; mode and model recorded; the snapshot shows the model. **+** with no model: no `set_model`. A model not listed: 400. Effort: 400. `set_model` refused at start: the start is refused, its process ends, and the draft returns to `draft`.
  - **Model change on an idle conversation:** recorded, no request at once. The next send sends `set_model` before its prompt, and every later prompt sends it again.
    - The same change while a turn runs: accepted. That turn sees no new request, and its confirmation still arrives.
    - A refused `set_model` at a send: 502, nothing written, the draft kept, and a second press after a new model choice sends once.
  - **Mode change among the three:** recorded only. The next prompt's `set_mode` carries it, also while a turn runs (that turn is untouched).
  - **Into Always proceed with an idle process:** that process gets SIGTERM; the next send waits for it, spawns with `--dangerously-skip-permissions`, resumes and confirms. Out of Always proceed: the next spawn has no flag.
  - **A send right after the flag change, with the stand-in's old process slow to exit (K4):** the send waits for the old child, never writes to it, and runs in the new process with the new flag.
  - **Refusals for the flag change:** while a turn runs (including a send still in `ready()`, held by the stand-in at `session/resume`) and while a request is held, the change is refused with its phrase, nothing is recorded, and the process lives. With no process running: recorded only, with no spawn.
  - **Settings validation:** model and mode together, or neither, is 400. A missing conversation is 404. An unsaved record is 409.
  - **Snapshot:** the recorded model, else null; `choices.models` from the kept list (`[]` before the first read, and no page read waits for agy); `settingsNote`; no `settingsUnavailable`.
  - **Choices:** answer agy's models, and `[]` when `agy models` fails.
  - The phase-2 tests that asserted the refused settings and model are rewritten to these.
  - `npm test` and `npm run check` pass. The structure check's size note on `server.ts` is no reason to split it.
- **Not built:**
  - an Effort select (D1);
  - reading agy's current model (`currentModelId`) or showing it for a conversation this app never set;
  - a mid-turn `set_mode` or `set_model`;
  - a model for drafts or targets;
  - a refusal of settings while another program runs the conversation (a record update does not touch agy);
  - the agents-accept table.

### Account usage: not built (recorded for the master plan)

- **Why not:**
  - agy offers no usage source this design may use without an observation.
  - ACP has no account-usage method in any hapi evidence: `usage_update` is per-conversation context, not the account.
  - `agy -p /usage --output-format json` has no recording. hapi's payload is hand-written, with an envelope (`session_id`) unlike the real `conversation_id`.
  - Nothing shows whether a headless `/usage` creates a conversation (it would list under All projects at every read, and leave a `brain/` folder), or whether it sends "/usage" to the model as a turn that costs quota.
- **Safe rule while unknown:** never run it. No other agy command for usage is known (hapi shows none), and guessing one is excluded.
- **What unlocks it:** one by-hand run of `agy --output-format json -p /usage` in a scratch folder by the user, with their approval. Read the output's layout, whether agy's list gained a conversation, and whether a model turn ran. Optionally `agy --help`, for a `usage` subcommand like `models`.
- **Sketch of the later slice** (nothing is built for it now):
  - `usage()` beside `list()`, with the shared one-shot runner extracted then;
  - `AccountUsage` gains `antigravity`, as windows per group: agy's 5h and weekly per model group;
  - `bar.js`'s hard-coded `['claude', 'codex']` becomes the reading's own entries.

### Phase close (no code)

- **`master-plan.md`:**
  - The status line: phase 3 done (main and deploy commits).
  - Phase 3's Result:
    - models and mode change, verified against the stand-in only;
    - the effort is chosen within agy's model entries (D1, the orchestrator's decision, for the user's review);
    - account usage not built, with the observation that would unlock it;
    - the real round trip not run: "not verified on the real install; the user reviews all phases together later".
  - The requirement map's usage row says "not built: needs an observation".
  - Next: the user's review of all phases.
- **`docs/development.md`:**
  - **Verified only against the stand-in:** the model list (the command line, parsing, keeping), `set_model` before every prompt and its refusal, the mode change among three, and the Always proceed flip.
  - **Assumed and not observed:** the models envelope on agy 1.5.x, `set_model`, the flag, K4.
  - **What a real round trip should still show:** **+** lists agy's models; a model change is seen in agy itself; a change to Always proceed restarts with the flag; usage, after K6's observation.
- **The Assumed lists:** in `antigravity-acp.ts`'s and `antigravity-models.ts`'s headers, each item names what would confirm it. Nothing moves to Observed in this phase.
- **Delete** `docs/plans/antigravity/phase-3-design.md`.

### Deletes

- **`src/antigravity/antigravity-acp.ts`:**
  - `nextMode` (replaced by `next`; every caller and test renamed);
  - the `Method` comment "session/set_model, phase 3's";
  - `start`'s inline `session/set_mode` closure and the `set_mode` line in `ready()` (both now `configure`);
  - `start`'s `mode: Mode` parameter (now `settings`).
- **`src/antigravity/antigravity-conversations.ts`:** `SETTINGS_UNAVAILABLE` and `own: { settingsUnavailable }`; `choices.models: []`.
- **`src/server.ts`:**
  - the **+** agy branch "Antigravity takes no model or effort here yet." (replaced by the effort-only refusal and the model check);
  - the settings route's "This app does not change an Antigravity conversation's settings yet.";
  - the choices route's hard-coded `models: [], efforts: []` for Antigravity, and its comment "Antigravity offers only its modes here".
- **`tests/antigravity.test.ts`:** the expectations of refused settings and of no models in "a conversation this app never ran … settings are refused; choices answer" (rewritten), and any `nextMode` use. **`tests/antigravity-acp.test.ts`:** calls to `start(folder, text, mode)`.
- **`docs/api.md`:** "An Antigravity snapshot has no model …" and the Antigravity settings refusal. **`docs/using.md`:** text saying agy's settings cannot be changed yet. **AGENTS.md:** the mode sub-bullet text replaced above.
- **`docs/plans/antigravity/phase-3-design.md`**, at the close.
- I looked for old compatibility branches: none exist for agy models. Codex's `codexEnvironment` is already gone, and `CodexModel` stays (Codex's).

## Unknowns

No probe of the real agy runs in this phase, and no probe code goes into the product tree or a scratch folder. Each unknown has a safe rule now and names what confirms it later.

| # | Unknown | Safe rule taken now | Confirmed by |
|---|---|---|---|
| D1 | Whether the user accepts one Model picker of agy's entries for "model and effort pickers" | M1, decided by the orchestrator; M2's grouping fits inside the models module if the user declines | The user's later review of all phases |
| K1 | `agy --output-format=json models` on the installed agy: the envelope, sign-in under the service without `GEMINI_FORCE_FILE_STORAGE`, no conversation created | Any failure means no model choice (`[]`); never blocks **+**; a 15 s timeout; a minute's backoff | The user's later review (**+** shows agy's models) |
| K2 | `session/set_model`'s shape and effect; ids from `agy models` accepted | A refusal refuses the send or start, with nothing written | A model change seen in agy itself |
| K3 | Settings requests before every prompt leave nothing that confirms or blocks a send | The baseline is taken after `configure`; confirmation reads `<USER_REQUEST>` only | A send after a change, confirmed |
| K4 | A process ended for a flag change, with a leftover agy process still listed for minutes (seen 2026-12-12), and the next `session/resume` | The next send waits for this app's child to exit (`gone`); a refused resume refuses the send, with nothing written | An Always proceed change followed by a send |
| K5 | `agy acp --dangerously-skip-permissions` (phase 2's U7, still Assumed) | A refused flag refuses the start or send ("Antigravity did not start") | A short start or change into Always proceed |
| K6 | A usage source: `agy -p /usage`'s output, whether it creates a conversation or runs a model turn, or another agy command | Not built; never run | The user's by-hand run, with approval; a later slice |
| K7 | What ending the process does to background work (phase 2's U4), which the Always proceed change now relies on | The settings note tells the user it ends that work; the change is the user's own | The idle close or a change with work in the background |

## Worker rules

Implement the plan's interfaces and nothing else.

- Remove everything on the **Deletes** list in the same change.
- Add no option, layer, fallback or helper the plan does not name. Ask the requester first.
- Check each input once, at the boundary the error model names.
- Tests are one fast behaviour test per new or changed behaviour, through the public interface. Use only the stand-in `agy` (now with one-shot commands) and `antigravityStore`.
- Say in `docs/development.md` what is verified only against the stand-in.
- Run one browser suite at a time, only when the 1-minute load is below about 8.
- In the hand-back, list every addition not in the plan and why, and anything on Deletes not removed and why.

## Decisions on review (orchestrator, 2026-12-12)

The orchestrator read the design whole and accepted it. Nothing waits for the user.

1. **D1:** one Model picker of agy's own entries, with the effort inside each entry's label (M1). This is the orchestrator's decision, recorded in this design and the master plan for the user's review, not as the user's.
2. **Usage:** not built. The observation that would unlock it goes into the master plan and `docs/development.md`.
3. **The agents-accept table:** not built. The `acceptsFile` regex is recorded as Known debt.

Points for the briefs, applied above:
- `agy models` is a new command this server runs against the real agy. S1 keeps exactly what this design fixes:
  - execFile with that argument list, in the home folder, with `agy acp`'s environment through `userEnvironment`;
  - a 15 s timeout and bounded output;
  - at most one run per ten minutes, and a minute's pause after a failure;
  - never run by the sidebar listing;
  - any failure gives an empty model list, never a blocked **+** or page.

  S1's exit gains: a page or **+** opened many times in a row starts one run.
- AGENTS.md says reading a conversation starts nothing. S2's new sub-bullet is the stated exception, and keeps the wording that it touches no conversation and is never asked anything else.
- K4: S2's exit for the Always proceed change includes a send right after the change, with the stand-in's old process slow to exit.
