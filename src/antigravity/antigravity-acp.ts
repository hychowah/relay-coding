// Antigravity conversations driven through `agy acp`, agy's Agent Client Protocol server: one child process per
// conversation this app acts on, over the shared JSON-RPC peer (json-rpc.ts). Only a user's start, send, stop, answer
// or reply on the screen, or a start or stop by an app they allowed (`startApps`), calls this module; reading a
// conversation reads agy's files (antigravity-transcript.ts) and calls none of it. server.ts checks the screen's input;
// this module trusts the conversation id, folder, mode and model it is given, and checks what agy sends.
//
// The process is started with `spawn` and an argument list, `shell: false`: the named exception to execFile, which
// buffers a command's output and so cannot carry a long-lived stream. Its environment is the service's own with
// `~/.local/bin` on PATH (`agentEnvironment`), without this app's own settings and the markers of whatever launched
// this server (`userEnvironment`, as for the user's terminal), so the commands agy runs take neither; nothing is set
// or removed for agy's sign-in.
//
// Nothing here writes a message twice on its own: a send is written once more only at the user's next press of it, and
// only when nothing of it reached agy. A send counts as sent only once agy wrote a typed step with the same text after
// the send's baseline, or answered its prompt. An uncertain send keeps its text in the draft or queue. One
// rule (`stateOf`) reads a send's facts for its own outcome and for a press of it again. Requests agy asks this process
// for its conversation are held until the user answers one, the user's Stop cancels them, or the process ends, when
// they are dropped unanswered. Any other request of agy's gets method not found, never an allow or accept.
//
// Observed and Assumed. Observed: on 2026-12-12, in the user's round trip on the running app (the installed agy). Only
// the items marked Observed were seen; the rest are Assumed, from hapi's recordings (agy 1.5.2 and 1.5.3 fixtures,
// agent/backends/acp/__fixtures__/agy-*.json) and hapi's code (AcpSdkBackend.ts, AcpPermissionHandler.ts,
// agy/agyAcpRemoteLauncher.ts, agyQuestion.ts, agyToolCards.ts and their tests), and each says what would confirm it
// (docs/development.md, "What a real round trip should still show"). Driving agy was
// accepted on the user's word ("Send fine"), not on a full round trip.
// - Observed in part: `agy acp` speaks ACP on standard input and output, one JSON-RPC message a line (inferred: a start
//   and a send worked under the service). On SIGTERM it exits: the idle close ended this app's process ten minutes after
//   the conversation's last write (2026-12-12), though a process named `agy acp` was still listed some two minutes later
//   and gone a minute after that. That it exits when its input ends is Assumed (hapi's code).
// - Assumed: `agy acp --dangerously-skip-permissions` is accepted and skips agy's approvals; a refusal ends the process
//   before it answers `initialize`. hapi passes the flag only to `agy -p`. A short start in Always proceed would confirm it.
// - Observed: `initialize` answers `agentInfo.version` as major.minor.patch, and the version was accepted.
// - Observed: `session/new {cwd, mcpServers}` answers `{sessionId}`, the id agy's list and transcript use (the page opened).
// - Assumed: `session/resume {sessionId, cwd, mcpServers}` reopens a conversation without replaying it. hapi's launcher.
//   A send after the process ended would confirm it.
// - Observed: `session/set_mode {sessionId, modeId}` took `default`. `accept-edits` and `plan` are Assumed (hapi's
//   launcher); a start or a send in each would confirm them.
// - Assumed: `session/set_model {sessionId, modelId}`, with an id from `agy models`, answers `{}` and sets the
//   conversation's model for its next prompts; an error answer leaves the model unchanged. hapi's code only
//   (AcpSdkBackend.setModel, and the agy launcher's applyTurnConfig, which sends it before a turn) and hapi's mocks; no
//   recording shows it. A send after a model change on the screen, running in that model as agy itself shows the
//   conversation, would confirm it.
// - Assumed: sending `set_mode` and `set_model` before every prompt writes no step that a send's confirmation could
//   take for the prompt: agy puts its settings blocks inside the next USER_INPUT, beside <USER_REQUEST> (seen on
//   2026-12-11 for a request typed into agy itself). A send confirmed after a setting changed would confirm it.
// - Assumed: a process this app ended for a change into or out of Always proceed leaves nothing that refuses the next
//   process's `session/resume`, even while an `agy acp` of the old one is still listed for minutes (seen 2026-12-12
//   after an idle close). The next send waits only for this app's own child to exit. A send right after
//   such a change would confirm it.
// - Assumed: a model set once with `set_model` stays the conversation's model across a resume, and with it after this
//   app stops choosing one (a null model sends no `set_model`, so agy keeps the conversation's current model). If agy
//   instead went back to its own default on a resume, a conversation whose model this app chose would run in it only
//   until its process ended, while the page still showed the chosen model; and one this app stopped choosing
//   for would run in agy's default rather than the model last set. A send after a resume, with agy itself showing the
//   conversation's model, would confirm it.
// - Observed: `session/prompt {sessionId, prompt: [{type: "text", text}]}` was taken for the first prompt; a later send
//   was confirmed. That it answers `{stopReason}` when the turn ends, and that an error answer means agy took nothing, are Assumed
//   (the 1.5.2 and 1.5.3 fixtures); a refused prompt would confirm the second.
// - Observed in part: a send was confirmed (a typed step with the same text, or the prompt's answer; which one was not
//   recorded). That agy writes the prompt to transcript_full.jsonl as a USER_INPUT step, its text unchanged inside
//   <USER_REQUEST>, within seconds of the prompt, is Assumed; on 2026-12-11 that wrapping was seen for a request
//   typed into agy itself. The log line for a send saying which confirmation fired would confirm it.
// - Assumed: agy keeps no prompt it never wrote to its transcript, and a resume never replays one. Not
//   observable without a crash.
// - Observed in part: `session/cancel {sessionId}` makes agy answer the open prompt. One Stop on a running
//   turn (2026-12-12) logged "agy answered the cancel" three seconds after that turn's send, and the next send was
//   confirmed. The stopReason it answered with was not recorded (`cancelled` is Assumed, hapi's launcher), and the hard
//   stop for an agy that ignores the cancel was not needed.
// - Assumed: `session/request_permission {sessionId, toolCall: {toolCallId, title, kind, rawInput}, options: [{optionId,
//   name, kind}]}` with kinds `allow_once`, `allow_always`, `reject_once`, answered `{outcome: {outcome: "selected",
//   optionId}}` or `{outcome: {outcome: "cancelled"}}`. A command is kind `execute` with rawInput `CommandLine`, `Cwd`,
//   `WaitMsBeforeAsync` and `toolSummary`. hapi's code and tests. hapi's recordings show `WaitMsBeforeAsync` on every
//   command; if agy always sends it, a command rarely gets the command card and shows its whole input instead, the safe
//   reading. An approval on a real command would confirm it.
// - Observed in part: `elicitation/create {sessionId, toolCallId, mode: "form", message, requestedSchema}` asks a question as one
//   string property `qN` with `oneOf: [{const, title}]` and an optional free-text `qN_other`, answered `{action:
//   "accept", content}`, `{action: "decline"}` or `{action: "cancel"}`; free text goes in `qN_other` alone (the fixture
//   sent it beside a chosen option). A real question (agy 1.5.29, 2026-12-12) showed its card with its three options,
//   but the user's reply never reached agy, so the answers are Assumed, from the 1.5.3 question fixture. A real answer
//   would confirm them.
// - Assumed: ending the process drops the requests it held and stops its background work. The idle close
//   with work in the background would confirm it.
// - Observed in part: agy sets its list row's last_modified_time when a turn starts, not only when it ends, and marks the
//   row idle a few seconds after it answers the prompt; so a working row last modified at or before `ownEndedAt` can be
//   this app's own turn. Seen: the row was idle and not active about 40 seconds after the last write, so no
//   other-program state then. Not seen: the first seconds after the turn; if the other-program notice shows then, agy
//   writes that time later than assumed.
// - Assumed (stand-in only): immediately after end_turn the row is idle or its working timestamp is no
//   later than ownEndedAt. A newer working row stops queued delivery as another program's turn. Sending
//   two queued messages in a real conversation would check this first instant after each reply.
// - Assumed: agy starts a turn only for a prompt: it starts none on its own (a wakeup or a background task finishing)
//   inside this app's process. From 1.5.10 agy streams its own wakeups (hapi's code), one reason this app drives no
//   older one. A turn it did start so would show on the page as another program's, with Stop hidden, since this app
//   holds no prompt for it. Watching the page while agy works in the background would confirm it.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ATTACHMENT_LIMITS, isMedia, discardAttachments, stageAttachments, type Staged } from "../attachments.ts";
import { cardOf, REQUEST_SHOWN, type Asks, type Request } from "../blocks.ts";
import { agentEnvironment, UUID, needFolder, userEnvironment, type MessageFile, type StartOutcome } from "../config.ts";
import { childLink, openPeer, RpcRefused, RpcUnavailable, RpcUnconfirmed, type Link, type Peer, type RequestId } from "../json-rpc.ts";
import type { AntigravityRuns } from "../store.ts";
import { watchTranscript } from "../transcripts.ts";
import { attachedText, summaries, transcriptPath, transcriptSize, typedSince } from "./antigravity-transcript.ts";

/** The permission modes this app offers for Antigravity. Each is agy's session mode, sent before every prompt;
    Always proceed is agy's own `--dangerously-skip-permissions`, given when the process starts. */
export const MODES = {
  default: { label: "Default", modeId: "default", skipsPermissions: false },
  "accept-edits": { label: "Accept edits", modeId: "accept-edits", skipsPermissions: false },
  plan: { label: "Plan", modeId: "plan", skipsPermissions: false },
  "always-proceed": { label: "Always proceed", modeId: "default", skipsPermissions: true },
} as const satisfies Record<string, { label: string; modeId: string; skipsPermissions: boolean }>;
export type Mode = keyof typeof MODES;
export const isMode = (mode: unknown): mode is Mode => typeof mode === "string" && Object.hasOwn(MODES, mode);
export const DEFAULT_MODE: Mode = "default";
/** The modes as the screen's choices, each with the name it shows. */
export const MODE_CHOICES = Object.entries(MODES).map(([id, { label }]) => ({ id, label }));

/** What this app knows of a conversation's run now: the open turn's start (from the prompt's write until agy answers
    it or the process ends); the requests its process holds by this app's request id; and when this app's own turn or
    process for it last ended (`ownEndedAt`). A turn ends when agy answers its prompt, Stop ends it or the process
    ends, not for a prompt agy refused, which started no turn; that time is kept in memory. A process ends at a stop,
    an exit or a service restart, which the run records outlive (a run mark left over at load becomes its end). agy
    marks the conversation idle in its list a few seconds after it answers a prompt, which this time lets the
    conversations module allow for (see the Assumed list above). */
export interface AntigravityLive {
  preparing?: true;
  process?: true; // this app keeps an agy process for it, which takes its next message
  messageQueue?: { queued: { requestId: string; text: string }[]; sending?: string; error?: string };
  turnStartedAt?: number; requests: Map<string, Request>; ownEndedAt?: number;
}

/** Recheck the conversation before each prompt. Only a new process needs the workspace lookup. */
type Guard = () => Promise<Place>;
type Place = () => Promise<{ folder: string; workspaceMode?: string }>;

/**
 * Antigravity conversations driven through `agy acp`: one child process per conversation this app acts on. A process
 * is spawned only by a user's start or send, or a start by an app they allowed, with an argument list, in the
 * conversation's folder. It closes once it has had no turn, no held request and nothing from agy for 10 minutes, and
 * agy's list shows the conversation idle with nothing left running in the background. A process that fails to start or resume never serves a later send.
 * Reading a conversation calls none of this.
 */
/** A user's change: a mode, or a model entry (null: stop choosing), with `over` when it was worked out from the
    recorded model (undefined: none was recorded). */
export type SettingsChange = { mode: Mode } | { model: string | null; over?: string | undefined };

export interface AntigravityAcp {
  readonly attachmentRoot: string;
  /** A new conversation in `folder`, in `settings.mode`, and in `settings.model` when given (agy's own default
      otherwise), with the user's first message. Its id is agy's session id, and the mode and model are recorded once
      agy names it. Refused: nothing was created, or agy refused the mode, the model or the message (its process then
      ends). Unknown: the message was written and is not confirmed. */
  start(folder: string, text: string, settings: { mode: Mode; model?: string; files?: MessageFile[] }): Promise<StartOutcome>;
  /**
   * The user's message. One send per conversation at a time, from its start until agy answers its prompt or the
   * process ends. During a turn it accepts up to ten text messages as "queued". Before each delivery
   * guard() rechecks ownership and supplies a place if a process needs starting: the folder and the workspace's
   * mode, from which `next` gives the mode of a conversation with none recorded, which is then recorded. It is
   * confirmed when agy writes a typed step whose text equals the text sent after the send's baseline, or when agy
   * answers the prompt.
   * A requestId seen before is never written again while that earlier send may still reach agy. It is checked
   * again: confirmed means sent; a prompt still open, or a process that ended after agy typed something else, means
   * unconfirmed. Only when nothing of it reached agy (agy refused its prompt, or its process ended with no typed step
   * after its baseline) is the text written once more, as the user's own resend.
   * Throws RpcUnavailable or RpcRefused when nothing reached agy (a full or stopped queue, files while busy, a request
   * held, agy too old or unreadable, start or resume refused, the mode, the model or the prompt refused). Throws
   * RpcUnconfirmed when the message was written and is not confirmed.
   */
  send(id: string, message: { text: string; requestId: string; files?: MessageFile[]; onSent?: () => void; onDelivered?: () => void }, guard: Guard): Promise<void | "queued">;
  /** Remove a waiting or halted entry. A send already in progress needs Stop. */
  withdraw(id: string, requestId: string): "unwritten" | "written" | false;
  /** Halt the queue and cancel preparation, or end a running turn with session/cancel, then the held requests answered as cancelled (the
      user's Stop), then the process ended if agy has not answered the prompt within 10 s. RpcUnavailable when no
      process of this app's runs a turn for the conversation. */
  stop(id: string): Promise<void>;
  /** The user's Approve (agy's one-time allow option, never an always option) or Deny (its reject option, else
      cancelled). "gone" when not held; an unreadable card is never approved. Deny on a question declines it. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone" | { unreadable: string };
  /** The user's reply to a held question (one of its options, else free text where agy offers it), or decline. */
  reply(id: string, requestId: string, answer: { text: string } | { decline: true }): "done" | "gone" | { refused: string };
  /** Why this app starts and sends nothing in Antigravity now, a phrase: its record of each conversation's mode is damaged. */
  readonly unreadable: string | undefined;
  /** The mode and model the conversation's next prompt runs with, the one rule for the page and for a send: the
      recorded mode, else `workspaceMode` when that is an agy mode other than Always proceed, else Default; and the
      recorded model, else none: this app sends no `set_model`, and agy keeps the conversation's current model, which
      this app does not read. */
  next(id: string, workspaceMode?: string): { mode: Mode; model?: string };
  /**
   * The user's choice of mode or model, recorded for the conversation's next prompts; a model of null clears the
   * recorded one, so this app stops choosing: no `set_model` is sent, and agy keeps the conversation's current model.
   * The turn running now keeps what it started with. Before every prompt the mode is sent (`session/set_mode`), and then, once one is recorded, the model
   * (`session/set_model`); agy refusing either refuses that send, with nothing written. A change into or out of Always
   * proceed changes the flag a process starts with. So, while this app's process for the conversation runs, it is
   * refused when a turn is open (from a send's start) or a request is held; otherwise it is recorded and that process is
   * ended, and the next send starts one with the new flag. A running process's flag therefore always matches the
   * recorded mode. A model worked out from the recorded one (`over`: that model, or undefined for none) is refused when
   * the record changed since, as by a change from another screen. "done", or the reason it was refused; throws
   * RpcUnavailable when the record cannot be saved.
   */
  setSettings(id: string, change: SettingsChange): "done" | { refused: string };
  live(id: string): AntigravityLive | undefined;
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}

/**
 * Every method this app calls on agy, and its one notification. Any other (such as session/load, which replays a
 * conversation) is never sent.
 */
type Method = "initialize" | "session/new" | "session/resume" | "session/set_mode" | "session/set_model" | "session/prompt";
/** agy's connection: the shared peer, with only `Method` and `session/cancel` ever sent. */
interface AcpChannel extends Omit<Peer, "request" | "notify"> {
  request<T = any>(method: Method, params: object, options?: { wait?: number | null }): Promise<T>;
  notify(method: "session/cancel", params: object): void;
}

/** How long, in ms, a send waits for its confirmation, Stop for agy's answer to the cancel, and a process with nothing
    to do before it may close. The defaults are the product's; the tests pass shorter ones. */
export interface Waits { confirm: number; stop: number; idle: number }
const WAITS: Waits = { confirm: 30_000, stop: 10_000, idle: 10 * 60_000 };
const REPLY_WAIT = 60_000; // ms agy has to answer initialize, session/new, session/resume, session/set_mode and session/set_model
const SENDS_KEPT = 64; // settled send records kept for a second press
const SKIP_PERMISSIONS = "--dangerously-skip-permissions";
const OLDEST_VERSION = [1, 5, 10];
const METHOD_NOT_FOUND = -32601;
// The keys of a command's rawInput that a command card shows whole: the command, its folder, and the summary agy shows
// beside it. Any other key (such as WaitMsBeforeAsync, which sends the command to the background) shows the whole input.
const COMMAND_KEYS = new Set(["CommandLine", "Cwd", "toolSummary"]);
// The keys of a question's property this app can show and answer; any other (an enum, a pattern) shows Deny only.
const QUESTION_KEYS = new Set(["type", "title", "description", "oneOf"]);

const BUSY = "Antigravity is still on this conversation's last message. Wait for it, or stop it, before sending another";
const HALTED = "Queue stopped. Copy any messages you want to keep before removing them.";
const UNSAVED = "This app could not save its record of this conversation's run";
const HELD = "Antigravity is waiting for an answer in this conversation. Answer it before sending another message";
const NO_TURN = "No turn of this app's runs in this conversation";
const CLOSING = "Antigravity is closing";
const MODEL_CHANGED = "This conversation's model was changed meanwhile, perhaps on another screen. Choose again.";
const FLIP_WORKING = "Antigravity is working on this conversation. Change to or from Always proceed once its turn ends, or stop it first.";
const FLIP_ASKING = "Antigravity is waiting for an answer in this conversation. Answer it before changing to or from Always proceed.";
const NO_ONE_TIME = "Antigravity offers no one-time approval for this request, so it can only be denied here.";
const NOT_A_QUESTION = "This request is not a question this app can answer. Deny it instead";
const A_QUESTION = "This is a question. Answer it, or decline it";

type Approval = { kind: "approval"; nativeId: RequestId; allowOnce?: string; rejectOnce?: string; request: Request };
type Question = { kind: "question"; nativeId: RequestId; form?: Form; request: Request };
// One question: its key, its free-text key when agy offers one, and its choices by the label shown.
interface Form { key: string; otherKey?: string; choices: { label: string; value: string }[] }

// A process's life: it serves sends while running; once this app ended it (`retire`), it serves none, and a send
// waits for it to exit before it starts another.
interface Proc {
  peer: AcpChannel; link: Link; kill: (signal: NodeJS.Signals) => void;
  id?: string; // the conversation, once bound
  media: { image: boolean; audio: boolean; embedded: boolean };
  skips: boolean; // started with --dangerously-skip-permissions (Always proceed)
  state: "running" | "retiring" | "ended";
  held: Map<string, Approval | Question>;
  heard: number; // when agy last wrote to it, or this app last finished something with it
  idle?: NodeJS.Timeout;
  closed: Promise<void>;
}
// A conversation's open turn: from a send's start until agy answers its prompt or the process ends. `startedAt` is the
// prompt's write; `ended` settles when the turn ends.
interface Turn { record: SendRecord; interrupted?: boolean; startedAt?: number; ended: Promise<void>; end: () => void }
interface Conversation {
  proc?: Proc; turn?: Turn; lastTurnEndedAt?: number;
  messageQueue?: { queued: (SendRecord & { requestId: string; guard: Guard })[]; error?: string };
}
/** A prompt's fate: open, answered by agy, refused by agy (it took nothing), or lost when the process ended after the write. */
type Prompt = "open" | "answered" | "refused" | "lost";
// One send, under its key (conversation and request id; none for a start's first message): the text, a press of it
// under way, and the facts of its last write: the baseline, the prompt's fate and agy's refusal.
interface SendRecord { key?: string; text: string; onDelivered?: () => void; pending?: Promise<void | "queued">; baseline?: number; prompt?: Prompt; refusal?: RpcRefused }

// Only include native blocks the process advertised. agy added embedded video and PDF in 1.5.27.
// Other files travel by staged path alone. A rejected media prompt gets no automatic retry.
function mediaBlocks(media: Proc["media"], staged?: Staged) {
  const blocks: object[] = [];
  // Reserve space for media first. A PDF outside the remaining allowance still has its staged reference.
  const files = staged?.files ?? [];
  let remaining = ATTACHMENT_LIMITS.mediaBytes;
  for (const file of files) if (isMedia(file.mimeType)) remaining -= file.size;
  for (const { mimeType, content, path, size } of files) {
    if (mimeType === "application/pdf") {
      if (size > ATTACHMENT_LIMITS.fileBytes || size > remaining) continue;
      remaining -= size;
    }
    if (media.image && mimeType.startsWith("image/")) blocks.push({ type: "image", mimeType, data: content });
    else if (media.audio && mimeType.startsWith("audio/")) blocks.push({ type: "audio", mimeType, data: content });
    else if (media.embedded && (mimeType === "application/pdf" || mimeType.startsWith("video/")))
      blocks.push({ type: "resource", resource: { uri: pathToFileURL(path).href, mimeType, blob: content } });
  }
  return blocks;
}

export function createAntigravityAcp({ command, root, attachmentRoot, runs, waits = WAITS }:
  { command: string; root: string; attachmentRoot: string; runs: AntigravityRuns; waits?: Waits }): AntigravityAcp {
  const conversations = new Map<string, Conversation>(), procs = new Set<Proc>(), listeners = new Map<string, Set<() => void>>();
  const records = new Map<string, SendRecord>(), settled = new Set<string>();
  let closing = false;
  const conversation = (id: string) => conversations.get(id) ?? conversations.set(id, {}).get(id)!;
  const changed = (id: string | undefined) => { if (id) for (const listener of listeners.get(id) ?? []) listener(); };

  // A send reserves its turn before checking the destination, even for an unknown UUID.
  function forgetEmpty(id: string, known: Conversation) {
    if (!known.turn && !known.proc && !known.messageQueue && known.lastTurnEndedAt === undefined) conversations.delete(id);
  }

  // The one rule for the mode and model a conversation's next prompt runs with (see `next` on the interface).
  function next(id: string, workspaceMode?: string): { mode: Mode; model?: string } {
    const { mode, model } = runs.get(id) ?? {};
    return { mode: isMode(mode) ? mode : isMode(workspaceMode) && workspaceMode !== "always-proceed" ? workspaceMode : DEFAULT_MODE,
      ...(typeof model === "string" ? { model } : {}) };
  }

  /** Starts `agy acp` in `folder` and initializes it; one agy too old or unreadable is ended and refused. */
  async function launch(folder: string, mode: Mode): Promise<Proc> {
    if (closing) throw new RpcUnavailable(CLOSING);
    const skips = MODES[mode].skipsPermissions;
    const child = spawn(command, ["acp", ...(skips ? [SKIP_PERMISSIONS] : [])],
      { cwd: folder, env: userEnvironment(agentEnvironment()), shell: false, stdio: ["pipe", "pipe", "ignore"] });
    const link = childLink(child);
    const proc = { link, skips, state: "running", held: new Map(), heard: Date.now(), kill: (signal) => { child.kill(signal); } } as Proc;
    proc.peer = openPeer(link, {
      onNotification() { heard(proc); },
      onRequest(nativeId, method, params) { heard(proc); asked(proc, nativeId, method, params); },
    }, { wait: REPLY_WAIT, name: "Antigravity" });
    proc.closed = proc.peer.closed.then(() => ended(proc));
    procs.add(proc);
    let answer: any;
    try {
      answer = await proc.peer.request("initialize", { protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
        clientInfo: { name: "relay_coding_sessions", title: "Coding sessions", version: "1" } });
    } catch (error) {
      retire(proc);
      throw error instanceof RpcRefused ? error : new RpcUnavailable("Antigravity did not start");
    }
    const version = answer?.agentInfo?.version;
    if (!recent(version)) {
      retire(proc);
      throw new RpcUnavailable(typeof version === "string"
        ? `Antigravity ${version.slice(0, 40)} is older than 1.5.10, the first version this app drives` : "This app could not read Antigravity's version");
    }
    const caps = answer?.agentCapabilities?.promptCapabilities;
    proc.media = { image: caps?.image === true, audio: caps?.audio === true,
      embedded: caps?.embeddedContext === true && recent(version, [1, 5, 27]) };
    return proc;
  }

  // Ends a process: from now on it serves no send, and its conversation's next send waits for it to exit.
  function retire(proc: Proc, signal: NodeJS.Signals = "SIGTERM") {
    if (proc.state === "ended") return;
    proc.state = "retiring";
    clearTimeout(proc.idle);
    proc.kill(signal);
  }

  // The process now runs `id`, so agy's requests for it are held, and its run mark is set until it ends. A mark that
  // cannot be saved ends the process.
  function bind(proc: Proc, id: string) {
    proc.id = id;
    conversation(id).proc = proc;
    arm(proc);
    changed(id);
    try { saved(() => runs.started(id, Date.now())); } catch (error) { retire(proc); throw error; }
  }

  function ended(proc: Proc) {
    proc.state = "ended";
    procs.delete(proc);
    clearTimeout(proc.idle);
    proc.held.clear();
    const id = proc.id;
    if (!id) return;
    const known = conversations.get(id);
    if (known?.proc === proc) known.proc = undefined;
    // A mark that cannot be saved now stays set, and the next load takes it for this end.
    try { runs.ended(id, Date.now()); } catch { /* kept as it was */ }
    changed(id);
  }

  function heard(proc: Proc) { proc.heard = Date.now(); }
  // A run record written for a send or start: one that cannot be saved refuses it.
  function saved(save: () => void) { try { save(); } catch { throw new RpcUnavailable(UNSAVED); } }

  // The idle close: no turn, no held request, nothing from agy for `waits.idle`, and agy's list shows the conversation
  // settled. Looked at again after another wait while any of these does not hold.
  function arm(proc: Proc, wait = waits.idle) {
    clearTimeout(proc.idle);
    if (proc.state !== "running") return;
    proc.idle = setTimeout(() => {
      const id = proc.id!, quiet = Date.now() - proc.heard;
      if (conversations.get(id)?.turn || proc.held.size) return arm(proc);
      if (quiet < waits.idle) return arm(proc, waits.idle - quiet);
      if (summaries(root).summaries.find((summary) => summary.id === id)?.settled) retire(proc);
      else arm(proc);
    }, wait);
    proc.idle.unref();
  }

  // A request of agy's: held when it is a permission request or a question for this process's conversation; anything
  // else is refused as unknown.
  function asked(proc: Proc, nativeId: RequestId, method: string, params: any) {
    const id = proc.id;
    if (!id || params?.sessionId !== id || method !== "session/request_permission" && method !== "elicitation/create")
      return proc.peer.respondError(nativeId, METHOD_NOT_FOUND, "Method not found");
    const requestId = randomUUID(), at = Date.now();
    proc.held.set(requestId, method === "session/request_permission" ? approval(nativeId, requestId, at, params) : question(nativeId, requestId, at, params));
    changed(id);
  }

  function respond(proc: Proc, held: Approval | Question, result: object) {
    proc.held.delete(held.request.requestId);
    proc.peer.respond(held.nativeId, result);
    heard(proc);
    arm(proc);
    changed(proc.id);
  }

  // The held request `requestId` of the conversation's process.
  function holding(id: string, requestId: string) {
    const proc = conversations.get(id)?.proc, held = proc?.held.get(requestId);
    return proc && held && { proc, held };
  }

  // Ends a process that this app ended and that has not exited within `waits.stop`.
  async function gone(proc: Proc) {
    if (!await within(proc.closed, waits.stop)) {
      retire(proc, "SIGKILL");
      await proc.closed;
    }
  }

  // Prepares a running process to take the conversation's next prompt; the caller holds its turn. One this app is
  // ending is waited for (`gone`); with none running, one is started and resumes the conversation, bound before the
  // resume.
  async function ready(id: string, guard: Guard) {
    const place = await guard();
    if (conversation(id).turn?.interrupted) throw new RpcUnavailable("The send was stopped");
    let proc = conversations.get(id)?.proc;
    if (proc && proc.state !== "running") {
      await gone(proc);
      proc = undefined;
    }
    if (!proc) {
      const { folder, workspaceMode } = await place();
      await needFolder(folder);
      const { mode } = next(id, workspaceMode);
      const started = proc = await launch(folder, mode);
      bind(started, id);
      try {
        await started.peer.request("session/resume", { sessionId: id, cwd: folder, mcpServers: [] });
      } catch (error) {
        retire(started);
        throw error instanceof RpcRefused ? error : new RpcUnavailable("Antigravity could not resume this conversation");
      }
      if (started.state !== "running") throw new RpcUnavailable("Antigravity ended before it resumed this conversation");
      if (!isMode(runs.get(id)?.mode)) {
        try { saved(() => runs.setMode(id, mode)); } catch (error) { retire(started); throw error; }
      }
    }
    await configure(proc, id);
    return proc;
  }

  // The one place a prompt's settings are sent, before every prompt: the recorded mode, then the recorded model once
  // the user chose one. A refusal of either is agy's own error, and the prompt is not written. It reads `next(id)`
  // without the workspace's mode because the mode is recorded before it runs: `start` records it before `bind`, and
  // `ready` records the fallback after the resume when none was; a flip since then retired the process, and `ready`
  // started one with the recorded flag.
  async function configure(proc: Proc, id: string) {
    const { mode, model } = next(id);
    await proc.peer.request("session/set_mode", { sessionId: id, modeId: MODES[mode].modeId });
    if (model !== undefined) await proc.peer.request("session/set_model", { sessionId: id, modelId: model });
  }

  /**
   * The one rule for a send's state, from the facts of its last write. Sent: agy answered its prompt, or typed a step of
   * its text after the baseline. Unconfirmed: its prompt is still open, or its process ended after agy typed something
   * else. Writable: nothing of it reached agy (never written, refused by agy, or lost with nothing typed after it).
   */
  async function stateOf(id: string, record: SendRecord): Promise<"sent" | "unconfirmed" | "writable"> {
    if (record.prompt === undefined) return "writable";
    const typed = await typedSince(root, id, record.baseline!, record.text).catch(() => false);
    // Read once, after the await: only an open prompt changes, and agy may have answered it meanwhile.
    const prompt = record.prompt;
    if (prompt === "answered" || typed) return "sent";
    if (prompt === "open") return "unconfirmed";
    if (prompt === "refused") return "writable";
    return await typedSince(root, id, record.baseline!).catch(() => true) ? "unconfirmed" : "writable";
  }

  /**
   * Opens the conversation's turn and writes `record`'s text as its prompt, once ready. Settles by `stateOf` when the
   * prompt settles or the transcript changes: sent; refused (agy's own error) when agy took nothing; unconfirmed when its
   * process ended with nothing of its text typed, or when the wait for its confirmation ran out. The turn stays open
   * until agy answers the prompt or the process ends.
   */
  async function write(id: string, record: SendRecord, prepare: () => Promise<Proc>, files: MessageFile[] = []): Promise<void> {
    // Everything up to `known.turn = turn` runs before the first await, so the turn is open from the call on:
    // setSettings' flip guard relies on it to refuse while a send starts or resumes its process, and start relies on
    // it to open the turn right after `bind`, with no gap for a flip.
    if (closing) throw new RpcUnavailable(CLOSING);
    const known = conversation(id);
    if (known.turn) throw new RpcUnavailable("A send is already in progress");
    if (known.proc?.held.size) throw new RpcUnavailable(HELD);
    let end!: () => void;
    const turn: Turn = { record, ended: new Promise<void>((done) => { end = done; }), end: () => end() };
    known.turn = turn;
    changed(id);
    const close = (completed = false) => {
      if (known.turn !== turn) return;
      known.turn = undefined;
      if (turn.startedAt && record.prompt !== "refused") known.lastTurnEndedAt = Date.now(); // a turn agy took
      turn.end();
      const queue = known.messageQueue;
      forgetEmpty(id, known);
      if (queue && !queue.error) {
        if (!completed || turn.interrupted || closing) queue.error = HALTED;
        else {
          // Reserve the next turn before its ownership check awaits anything.
          const head = queue.queued[0];
          void track(head, write(id, head, () => ready(id, head.guard))).catch((error) => {
            if (queue.queued[0] !== head) return;
            queue.error = error instanceof RpcUnconfirmed
              ? "Delivery uncertain. Check the conversation before sending again."
              : "Queue stopped. " + (error as Error).message;
            changed(id);
          });
        }
      }
      changed(id);
    };
    let proc: Proc, baseline: number, staged: Staged | undefined;
    try {
      proc = await prepare();
      if (files.length) staged = await stageAttachments(attachmentRoot, files);
      baseline = await transcriptSize(root, id);
      if (proc.state !== "running" || !proc.link.open()) throw new RpcUnavailable("Antigravity's process ended before the message was written");
      if (turn.interrupted) throw new RpcUnavailable("The send was stopped");
      if (proc.held.size) throw new RpcUnavailable(HELD); // asked while it resumed
    } catch (error) {
      close();
      if (staged) await discardAttachments(staged.directory);
      throw error instanceof RpcUnconfirmed ? new RpcUnavailable(error.message) : error;
    }
    if (staged) record.text = attachedText(staged, record.text);
    const prompt = [{ type: "text", text: record.text }, ...mediaBlocks(proc.media, staged)];
    const answer = proc.peer.request<{ stopReason?: string }>("session/prompt", { sessionId: id, prompt }, { wait: null });
    Object.assign(record, { baseline, prompt: "open", refusal: undefined });
    turn.startedAt = Date.now();
    changed(id);
    // The prompt may settle after the screen's wait ends. Keep only the directory for cleanup, never the bytes.
    const directory = staged?.directory;
    // Confirmation can precede the end of the turn. Only the latter releases the next entry.
    const confirmed = () => {
      delivered(record);
      const queue = known.messageQueue;
      if (queue?.queued[0] !== record) return;
      queue.queued.shift();
      if (queue.error) queue.error = HALTED; // a late confirmation clears only this entry
      if (!queue.queued.length) known.messageQueue = undefined;
      changed(id);
    };
    let completed = false;
    const settled = answer.then((result) => {
      record.prompt = "answered";
      completed = result?.stopReason === "end_turn";
      confirmed();
    }, async (error) => {
      if (!(error instanceof RpcRefused)) { record.prompt = "lost"; return; }
      if (directory && !await typedSince(root, id, baseline, record.text).catch(() => true))
        await discardAttachments(directory);
      Object.assign(record, { prompt: "refused", refusal: error });
    }).finally(() => {
      keep(record);
      close(completed);
      heard(proc);
      arm(proc);
    });
    return new Promise<void>((sent, failed) => {
      let done = false, stopWatch: (() => void) | undefined;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stopWatch?.();
        if (error) {
          turn.interrupted = true;
          if (known.turn === turn && known.messageQueue && !known.messageQueue.error) {
            known.messageQueue.error = HALTED;
            changed(id);
          }
          failed(error);
        } else { confirmed(); sent(); }
      };
      const look = () => void stateOf(id, record).then((state) => {
        if (state === "sent") { delivered(record); finish(); }
        else if (record.prompt === "refused") finish(record.refusal);
        else if (record.prompt === "lost") finish(new RpcUnconfirmed("Antigravity's process ended before it confirmed the message"));
      });
      const timer = setTimeout(() => finish(new RpcUnconfirmed(`Antigravity did not confirm it within ${waits.confirm / 1000} seconds`)), waits.confirm);
      void watchTranscript(async () => transcriptPath(root, id), look).then((stop) => { if (done) stop(); else stopWatch = stop; });
      void settled.then(look); // after the handler above has recorded the prompt's fate
    });
  }

  // New presses and safe retries make the same decision. Waiting records retain neither files
  // nor the request body. They stay outside the settled-record eviction list until dispatched.
  async function admit(id: string, record: SendRecord, requestId: string, guard: Guard, files?: MessageFile[]) {
    const known = conversations.get(id);
    if (!known?.turn) return write(id, record, () => ready(id, guard), files);
    if (files?.length) throw new RpcUnavailable("Attach files once the turn ends");
    if (known.turn.interrupted || known.messageQueue?.error) throw new RpcUnavailable(known.messageQueue ? HALTED : BUSY);
    const queue = known.messageQueue ??= { queued: [] };
    if (queue.queued.length >= 10) throw new RpcUnavailable("The queue is full");
    queue.queued.push(Object.assign(record, { requestId, guard }));
    changed(id);
    return "queued" as const;
  }

  // agy has the message: tells its sender once, however late that is known and whether it was sent directly or queued.
  function delivered(record: SendRecord) {
    const tell = record.onDelivered;
    record.onDelivered = undefined;
    tell?.();
  }

  // Keeps a send record whose prompt is no longer open among the settled ones, the oldest dropped past SENDS_KEPT.
  function keep(record: SendRecord) {
    const key = record.key;
    if (key === undefined || records.get(key) !== record || record.pending || record.prompt === "open") return;
    settled.delete(key);
    settled.add(key);
    while (settled.size > SENDS_KEPT) {
      const oldest = settled.values().next().value!;
      settled.delete(oldest);
      records.delete(oldest);
    }
  }

  // A press's outcome on its record. A record never written is dropped when its press is refused.
  function track(record: SendRecord, outcome: Promise<void | "queued">) {
    const key = record.key!;
    record.pending = outcome;
    settled.delete(key);
    outcome.catch(() => {
      if (record.prompt === undefined && records.get(key) === record) records.delete(key);
    }).finally(() => {
      if (record.pending !== outcome) return;
      record.pending = undefined;
      if (record.prompt !== undefined) keep(record);
    });
    return outcome;
  }

  return {
    attachmentRoot,
    get unreadable() { return runs.unreadable; },
    async start(folder, text, { mode, model, files }) {
      if (runs.unreadable) return { kind: "refused", reason: runs.unreadable };
      let proc: Proc, id: unknown;
      try {
        proc = await launch(folder, mode);
      } catch (error) { return { kind: "refused", reason: (error as Error).message }; }
      try {
        id = (await proc.peer.request<any>("session/new", { cwd: folder, mcpServers: [] }))?.sessionId;
      } catch (error) {
        retire(proc);
        return error instanceof RpcUnconfirmed ? { kind: "unknown", reason: error.message } : { kind: "refused", reason: (error as Error).message };
      }
      if (typeof id !== "string" || !UUID.test(id)) {
        retire(proc);
        return { kind: "unknown", reason: "Antigravity did not name the new conversation" };
      }
      if (proc.state !== "running") return { kind: "unknown", reason: "Antigravity ended as it created the conversation" };
      const conversationId = id;
      try {
        saved(() => runs.setMode(conversationId, mode));
        if (model !== undefined) saved(() => runs.setModel(conversationId, model));
        bind(proc, conversationId);
      } catch (error) {
        // agy has the conversation but not the message: its process ends, and the draft may start again.
        retire(proc);
        return { kind: "refused", reason: (error as Error).message };
      }
      const record: SendRecord = { text };
      try {
        await write(conversationId, record, async () => {
          await configure(proc, conversationId);
          return proc;
        }, files);
      } catch (error) {
        if (error instanceof RpcUnconfirmed) return { kind: "unknown", reason: error.message };
        retire(proc);
        return { kind: "refused", reason: (error as Error).message };
      }
      return { kind: "started", conversationId };
    },

    async send(id, { text, requestId, files, onSent, onDelivered }, guard) {
      if (runs.unreadable) throw new RpcUnavailable(`${runs.unreadable}. Nothing was sent`);
      // Only a fresh direct delivery reports work. Replaying an earlier receipt does not reopen the session.
      const submit = async (record: SendRecord) => {
        const result = await admit(id, record, requestId, guard, files);
        if (result !== "queued") onSent?.();
        return result;
      };
      const key = JSON.stringify([id, requestId]), prior = records.get(key);
      const queue = conversations.get(id)?.messageQueue;
      const waiting = queue?.queued.find((item) => item.requestId === requestId);
      if (waiting) {
        if (queue?.error || waiting.text !== text || files?.length) throw new RpcUnavailable("Check the queued message first");
        return "queued";
      }
      if (!prior) {
        const record: SendRecord = { key, text, onDelivered };
        records.set(key, record);
        return track(record, submit(record));
      }
      prior.onDelivered = onDelivered;
      if (prior.pending) return prior.pending;
      return track(prior, stateOf(id, prior).then((state) => {
        if (state === "sent") return delivered(prior);
        if (state === "unconfirmed") throw new RpcUnconfirmed("Antigravity has not confirmed the earlier send of this message");
        // Nothing reached agy. Restage from this press, never cache the upload in SendRecord.
        prior.text = text;
        prior.prompt = undefined;
        return submit(prior);
      }));
    },

    withdraw(id, requestId) {
      const known = conversations.get(id), queue = known?.messageQueue;
      if (!known || !queue) return false;
      const entry = queue.queued.find((item) => item.requestId === requestId);
      if (!entry || entry === known.turn?.record) return false;
      queue.queued.splice(queue.queued.indexOf(entry), 1);
      if (!queue.queued.length) known.messageQueue = undefined;
      if (entry.prompt === undefined) records.delete(entry.key!);
      forgetEmpty(id, known);
      changed(id);
      return entry.prompt === undefined ? "unwritten" : "written";
    },

    async stop(id) {
      const known = conversations.get(id), proc = known?.proc, turn = known?.turn;
      if (!turn) throw new RpcUnavailable(NO_TURN);
      turn.interrupted = true;
      if (known?.messageQueue) known.messageQueue.error = HALTED;
      changed(id);
      if (!turn.startedAt) return;
      if (!proc || proc.state !== "running") throw new RpcUnavailable(NO_TURN);
      proc.peer.notify("session/cancel", { sessionId: id });
      for (const held of [...proc.held.values()])
        respond(proc, held, held.kind === "approval" ? { outcome: { outcome: "cancelled" } } : { action: "cancel" });
      const answered = await within(turn.ended, waits.stop);
      if (!answered) {
        retire(proc, "SIGKILL");
        await proc.closed;
      }
      // Identifier only: whether agy answered the cancel, for the round trip's record.
      console.info(JSON.stringify({ event: "antigravity-stop", at: new Date().toISOString(), conversationId: id,
        ended: answered ? "agy answered the cancel" : "the process was ended" }));
    },

    answer(id, requestId, decision) {
      const found = holding(id, requestId);
      if (!found) return "gone";
      const { proc, held } = found;
      if (held.kind === "question") {
        if (decision === "approve") return { unreadable: held.form ? A_QUESTION : unreadable(held.request) };
        respond(proc, held, { action: "decline" });
        return "done";
      }
      if (decision === "approve") {
        const card = held.request.card;
        if (!held.allowOnce || !card || "unreadable" in card) return { unreadable: unreadable(held.request) };
        respond(proc, held, { outcome: { outcome: "selected", optionId: held.allowOnce } });
      } else respond(proc, held, held.rejectOnce ? { outcome: { outcome: "selected", optionId: held.rejectOnce } } : { outcome: { outcome: "cancelled" } });
      return "done";
    },

    reply(id, requestId, answer) {
      const found = holding(id, requestId);
      if (!found) return "gone";
      const { proc, held } = found;
      if (held.kind !== "question") return { refused: NOT_A_QUESTION };
      if ("decline" in answer) { respond(proc, held, { action: "decline" }); return "done"; }
      const form = held.form;
      if (!form) return { refused: NOT_A_QUESTION };
      const text = answer.text.trim(), choice = form.choices.find((option) => option.label.trim() === text);
      const content = choice ? { [form.key]: choice.value } : form.otherKey ? { [form.otherKey]: text } : !form.choices.length ? { [form.key]: text } : undefined;
      if (!content) return { refused: "Choose one of the question's options: it takes no other answer" };
      respond(proc, held, { action: "accept", content });
      return "done";
    },

    next,

    setSettings(id, change) {
      if (runs.unreadable) return { refused: runs.unreadable };
      if ("model" in change) {
        const { model } = change;
        // The check and the save run with no await between them.
        if ("over" in change && runs.get(id)?.model !== change.over) return { refused: MODEL_CHANGED };
        saved(() => model === null ? runs.clearModel(id) : runs.setModel(id, model));
        return "done";
      }
      // The flip check, the save and the end of the process run with no await between them, and a send opens its turn
      // before its first await (`write`), so no send slips in between; a send still starting or resuming its process
      // holds the turn too, so it refuses a flip before its process is bound. A conversation with no recorded mode never
      // runs in Always proceed (`next`), so it flips only into it.
      // The guards test the record, not a process: a send that is starting one has none bound yet, and the record is
      // what that send will launch with. The retire tests `Proc.skips`, the flag the running process actually has; with
      // the guards above and every launch taking its flag from the record, the two agree whenever no turn is open.
      const known = conversations.get(id), skips = MODES[change.mode].skipsPermissions;
      const flips = (runs.get(id)?.mode === "always-proceed") !== skips;
      if (flips && known?.turn) return { refused: FLIP_WORKING };
      if (flips && known?.proc?.held.size) return { refused: FLIP_ASKING };
      saved(() => runs.setMode(id, change.mode));
      const proc = known?.proc;
      // The next send waits for it to exit (`ready`), then starts one with the new flag.
      if (proc?.state === "running" && proc.skips !== skips) retire(proc);
      return "done";
    },

    live(id) {
      const known = conversations.get(id);
      const ends = [known?.lastTurnEndedAt, runs.endedAt(id)].filter((at) => at !== undefined);
      const queue = known?.messageQueue;
      if (!known?.proc && !known?.turn && !ends.length && !queue) return;
      return { ...(known?.turn?.startedAt ? { turnStartedAt: known.turn.startedAt } : {}),
        ...(known?.turn && !known.turn.startedAt ? { preparing: true as const } : {}),
        ...(known?.proc?.state === "running" ? { process: true as const } : {}),
        ...(queue ? { messageQueue: {
          queued: queue.queued.map(({ text, requestId }) => ({ text, requestId })),
          sending: queue.queued.find((entry) => entry === known?.turn?.record)?.requestId, error: queue.error,
        } } : {}),
        requests: new Map([...known?.proc?.held.values() ?? []].map(({ request }) => [request.requestId, request])),
        ...(ends.length ? { ownEndedAt: Math.max(...ends) } : {}) };
    },

    watch(id, onChange) {
      const set = listeners.get(id) ?? listeners.set(id, new Set()).get(id)!;
      set.add(onChange);
      return () => { set.delete(onChange); if (!set.size) listeners.delete(id); };
    },

    close() {
      closing = true;
      for (const proc of procs) retire(proc);
    },
  };
}

/** Whether `settled` settles within `ms`. */
async function within(settled: Promise<unknown>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const intime = await Promise.race([settled.then(() => true), new Promise<false>((late) => { timer = setTimeout(() => late(false), ms); })]);
  clearTimeout(timer);
  return intime;
}

// agy's version, major.minor.patch with an optional pre-release (which sorts below its release), at least 1.5.10.
function recent(version: unknown, minimum = OLDEST_VERSION) {
  const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const order = parts.map((part, index) => Math.sign(part - minimum[index])).find((sign) => sign !== 0) ?? 0;
  return order > 0 || order === 0 && !match[4];
}

const unreadable = (request: Request) => request.card && "unreadable" in request.card ? request.card.unreadable : NO_ONE_TIME;
const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionOf = (options: unknown, kind: string) => (Array.isArray(options) ? options : [])
  .find((option) => isObject(option) && option.kind === kind && typeof option.optionId === "string")?.optionId as string | undefined;

/**
 * A permission request as what it asks: a plain command, with the folder agy names, when its rawInput holds only
 * COMMAND_KEYS; else the whole of its title, kind and rawInput. Decided once, here, with its card; one without a one-time
 * allow option can only be denied.
 */
function approval(nativeId: RequestId, requestId: string, at: number, params: any): Approval {
  const call = isObject(params.toolCall) ? params.toolCall : {}, raw = call.rawInput;
  const command = call.kind === "execute" && isObject(raw) && typeof raw.CommandLine === "string"
    && Object.keys(raw).every((key) => COMMAND_KEYS.has(key)) && (raw.Cwd === undefined || typeof raw.Cwd === "string");
  const asks: Asks = command ? { command: raw.CommandLine, ...(raw.Cwd ? { folder: raw.Cwd } : {}) }
    : { input: { title: call.title, kind: call.kind, rawInput: raw } };
  const allowOnce = optionOf(params.options, "allow_once"), rejectOnce = optionOf(params.options, "reject_once");
  return { kind: "approval", nativeId, allowOnce, rejectOnce,
    request: { requestId, state: "pending", at, asks, card: allowOnce ? cardOf(asks) : { unreadable: NO_ONE_TIME } } };
}

/**
 * A form question as a follow-up: one string property `qN`, with optional `oneOf` choices and an optional free-text
 * `qN_other`, its texts bounded. Any other form (several questions, a multi-select one, another shape) is held to be
 * declined only, its questions listed as text.
 */
function question(nativeId: RequestId, requestId: string, at: number, params: any): Question {
  const properties = params.mode === "form" && isObject(params.requestedSchema?.properties) ? params.requestedSchema.properties : {};
  const keys = Object.keys(properties), asked = keys.filter((key) => /^q\d+$/.test(key));
  const [key] = asked, property = properties[key];
  const choices = Array.isArray(property?.oneOf) ? property.oneOf : [];
  const readable = asked.length === 1 && isObject(property) && property.type === "string" && typeof property.title === "string"
    && property.title.trim() && Object.keys(property).every((name) => QUESTION_KEYS.has(name)) && keys.every((name) => name === key || name === `${key}_other` && properties[name]?.type === "string")
    && choices.every((choice: unknown) => isObject(choice) && typeof choice.const === "string" && typeof choice.title === "string");
  if (!readable) {
    const titles = asked.map((name) => typeof properties[name]?.title === "string" ? `- ${properties[name].title}` : "").filter(Boolean);
    const reason = (`Antigravity asks ${asked.length > 1 ? "several questions at once" : "a question"} that this app cannot answer here; it can only be declined.`
      + (titles.length ? `\n\n${titles.join("\n")}` : "")).slice(0, REQUEST_SHOWN);
    return { kind: "question", nativeId, request: { requestId, state: "pending", at, asks: { unknown: reason }, card: cardOf({ unknown: reason }) } };
  }
  const bound = (text: string) => text.slice(0, REQUEST_SHOWN);
  const form: Form = { key, ...(`${key}_other` in properties ? { otherKey: `${key}_other` } : {}),
    choices: choices.map((choice: any) => ({ label: bound(choice.title), value: choice.const })) };
  return { kind: "question", nativeId, form, request: { requestId, state: "pending", at,
    followUp: { id: requestId, text: bound(property.title), options: form.choices.map(({ label }) => ({ label })) } } };
}
