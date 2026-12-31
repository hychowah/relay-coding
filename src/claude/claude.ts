// Claude Code's own command: its list of running sessions, and the background sessions this app starts, resumes
// without a prompt and stops, only on the user's action or what the user allowed: a start and stop by another app
// (`startApps`), a handover (orchestrator.ts), the page assistant (claude-sealed.ts), and the coding mailbox's messages
// and starts (claude-delivery.ts). Every call is execFile with an argument list, never a shell, and the user's text is
// one argument. A running background session gets the message through its daemon's control socket instead.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { cliControl } from "../cli-control.ts";
import type { SendReceipt } from "../send-log.ts";
import { weeklyWindow } from "../usage.ts";
import { discardAttachments } from "../attachments.ts";
import { stageClaudeAttachments } from "./claude-attachments.ts";
import { settleStaleRecords } from "./claude-claims.ts";
import { claudeConfig } from "./claude-config.ts";
import { inOwnScope, needFolder, type MessageFile, type StartOutcome } from "../config.ts";

const run = promisify(execFile);

const controlArgs = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--no-session-persistence", "--strict-mcp-config", "--permission-mode", "default", "--settings", JSON.stringify({ disableAllHooks: true })];
const request = (id: string, body: object) => ({ type: "control_request", request_id: id, request: body });

export function weeklyUsage(command: string) {
  return cliControl(command, [...controlArgs, "--setting-sources", "user"], homedir(), request("init", { subtype: "initialize" }), (message, send) => {
    if (message?.type !== "control_response") return;
    const response = message.response;
    if (response?.request_id === "init") {
      if (response.subtype !== "success") return null;
      send(request("usage", { subtype: "get_usage", skip_behaviors: true }));
    }
    if (response?.request_id !== "usage") return;
    if (response.subtype !== "success") return null;
    const week = response.response?.rate_limits?.seven_day;
    return weeklyWindow(week?.utilization, Date.parse(week?.resets_at));
  });
}

/** Claude Code's permission modes, as `claude --help` lists them, with the names the screen shows and whether
    each skips approvals. A session this app starts always gets one. */
export const PERMISSION_MODES = {
  acceptEdits: { label: "Accept Edits", skipsPermissions: false },
  auto: { label: "Auto", skipsPermissions: false },
  bypassPermissions: { label: "Yolo", skipsPermissions: true },
  manual: { label: "manual", skipsPermissions: false },
  dontAsk: { label: "dontAsk", skipsPermissions: false },
  plan: { label: "Plan Mode", skipsPermissions: false },
} satisfies Record<string, { label: string; skipsPermissions: boolean }>;
export type PermissionMode = keyof typeof PERMISSION_MODES;
export const isPermissionMode = (mode: unknown): mode is PermissionMode => typeof mode === "string" && Object.hasOwn(PERMISSION_MODES, mode);
export const DEFAULT_MODE: PermissionMode = "auto";
/** Claude Code's model aliases and effort levels, as its `--model` and `--effort` flags and its /model and /effort pickers take them. */
export const MODEL_ALIASES = ["opus", "fable", "sonnet", "haiku"];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
/** The aliases as the screen's model choices: an alias is its own label. */
export const MODEL_CHOICES = MODEL_ALIASES.map((id) => ({ id, label: id }));

/**
 * A model name read from Claude Code's files, such as an alias (`opus`, `sonnet[1m]`), a full model id or a provider's
 * id, or nothing for any other value. It is still untrusted text, shown only as text.
 */
export const claudeModelId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-z0-9][a-z0-9._:/@+[\]-]{0,159}$/i.test(value) ? value : undefined;

/**
 * A running Claude Code session. `terminal`: an interactive one, which takes input only in its own terminal.
 * `blocked`: a prompt waits for an answer in its terminal; `atPermissionPrompt` when that prompt asks to use a tool.
 * `asking`: idle, its last reply asks the user something. `listedAt`: when Claude Code was asked for the list (ms).
 */
export interface Running { pid: number; ambiguous?: boolean; id: string; name: string; terminal: boolean; busy: boolean; blocked: boolean;
  waitingFor?: string; atPermissionPrompt: boolean; asking: boolean; listedAt: number }
/** Running sessions by conversation id. */
export type Roster = Map<string, Running>;

// `claude agents` takes about half a second, and a shown conversation is read again at each write of its transcript.
const ROSTER_FRESH = 5_000; // ms
/**
 * Claude Code's list: running sessions, and the conversations it names without a process id. Those are parked jobs
 * whose worker has exited, or, for a moment, jobs whose worker is starting.
 */
interface Listing { running: Roster; withoutProcess: Set<string> }
let last: { at: number; answer: Promise<Listing> } | undefined;

/**
 * Claude Code's running sessions, from its own list. Readers share one
 * call, and its answer for ROSTER_FRESH; an action asks `fresh`. A failed call is not kept.
 */
export function roster(claudePath: string, fresh = false): Promise<Roster> {
  return listing(claudePath, fresh).then(({ running }) => running);
}

function listing(claudePath: string, fresh = false): Promise<Listing> {
  if (fresh || !last || Date.now() - last.at >= ROSTER_FRESH) {
    const entry = { at: Date.now(), answer: ask(claudePath) };
    last = entry;
    entry.answer.catch(() => { if (last === entry) last = undefined; });
  }
  return last.answer;
}

/** After an answer that lets a session go on, so that the next reader does not get the list that still has it waiting. */
export function forgetList() { last = undefined; }

const LIST_TIMEOUT = 10_000; // ms

/**
 * Why Claude Code's list gave no answer, as a phrase to show. Node's own message names only the command, so a list
 * that took too long and one that exited with nothing on stderr read the same. Only stderr is quoted: stdout is the
 * list itself.
 */
export function listFailure(error: { killed?: boolean; signal?: string | null; code?: unknown; stderr?: string; message: string }) {
  const list = "Claude Code's list of sessions (`claude agents --json`)";
  if (error.killed) return `${list} did not answer within ${LIST_TIMEOUT / 1000} seconds`;
  if (error.signal) return `${list} was ended by ${error.signal}`;
  if (typeof error.code !== "number") return error.message;
  const said = error.stderr?.trim();
  return `${list} exited with code ${error.code}${said ? `: ${phrase(said)}` : " and printed no reason"}`;
}

async function ask(claudePath: string): Promise<Listing> {
  const listedAt = Date.now();
  const { stdout } = await run(claudePath, ["agents", "--json"], { timeout: LIST_TIMEOUT, maxBuffer: 2 * 1024 * 1024 })
    .catch((error) => { throw new Error(listFailure(error), { cause: error }); });
  const running: Roster = new Map(), withoutProcess = new Set<string>();
  const sessionClaims = new Map<string, number>(), addressClaims = new Map<string, number>();
  for (const agent of JSON.parse(stdout)) {
    if (agent?.kind !== "background" && agent?.kind !== "interactive") continue;
    // The daemon can list a job's address before it lists the worker's PID.
    if (typeof agent.id === "string") addressClaims.set(agent.id, (addressClaims.get(agent.id) ?? 0) + 1);
    if (typeof agent.sessionId !== "string") continue;
    sessionClaims.set(agent.sessionId, (sessionClaims.get(agent.sessionId) ?? 0) + 1);
    if (!Number.isInteger(agent.pid) || agent.pid <= 0) { withoutProcess.add(agent.sessionId); continue; }
    try { process.kill(agent.pid, 0); } catch { continue; }
    // Only status "waiting" (with `waitingFor`) is a prompt in the terminal. Claude Code also marks an idle session's
    // state "blocked" when its last reply asks something, or after API errors; that one still takes a message.
    const waiting = agent.status === "waiting";
    const waitingFor: string | undefined = waiting && typeof agent.waitingFor === "string" ? agent.waitingFor : undefined;
    const row: Running = { pid: agent.pid, id: typeof agent.id === "string" ? agent.id : "", name: typeof agent.name === "string" ? agent.name : "",
      terminal: agent.kind === "interactive", busy: agent.status === "busy", blocked: waiting, waitingFor: waitingFor?.slice(0, 240),
      // Claude Code 2.1.340 lists a tool's permission prompt as "permission prompt" (and a question as "input needed");
      // 2.1.348 lists it as "approve <tool>: <what>", such as "approve Bash: npm test".
      atPermissionPrompt: waitingFor === "permission prompt" || /^approve ./.test(waitingFor ?? ""),
      asking: !waiting && agent.state === "blocked", listedAt };
    running.set(agent.sessionId, row);
  }
  for (const [sessionId, row] of running)
    row.ambiguous = (sessionClaims.get(sessionId) ?? 0) > 1 || (addressClaims.get(row.id) ?? 0) > 1;
  return { running, withoutProcess };
}

/**
 * Whether a listed worker is the conversation's own background worker, which the daemon socket and `claude attach`
 * both reach by the conversation's short id: `own` when it is listed once, under that short id, and not a terminal;
 * `unclear` when the listing does not name it alone (checked first); `terminal` when it runs in a terminal.
 */
export function standing(worker: Running, conversationId: string): "own" | "terminal" | "unclear" {
  if (worker.ambiguous) return "unclear";
  if (worker.terminal) return "terminal";
  return worker.id === conversationId.slice(0, 8) ? "own" : "unclear";
}

/** The conversation's own background worker (see `standing`), if it is listed. */
export function backgroundWorker(running: Roster, conversationId: string): Running | undefined {
  const worker = running.get(conversationId);
  return worker && standing(worker, conversationId) === "own" ? worker : undefined;
}

/** Another running Claude Code session listed under the same name as a conversation; `id` is its conversation id. */
export interface Namesake { id: string; status: "running" | "blocked" | "idle"; terminal: boolean }

/**
 * The name Claude Code lists for a running conversation, which is how other sessions reach it: SendMessage
 * addresses a session only by its name. `namesakes` are the other running sessions listed under the same name;
 * while any runs, the name does not reliably reach any of them. Nothing when Claude Code does not list the
 * conversation running or lists it without a name. Names compare in full, exactly as listed; only the returned
 * name is cut, to 200 characters ending in an ellipsis.
 */
export function listedName(roster: Roster, conversationId: string): { name: string; namesakes: Namesake[] } | undefined {
  const name = roster.get(conversationId)?.name;
  if (!name) return;
  const namesakes: Namesake[] = [];
  for (const [id, other] of roster) if (id !== conversationId && other.name === name)
    namesakes.push({ id, status: other.busy ? "running" : other.blocked ? "blocked" : "idle", terminal: other.terminal });
  return { name: name.length > 200 ? `${name.slice(0, 199)}…` : name, namesakes };
}

/**
 * Runs Claude Code and answers what it printed. `late`: it was ended for taking too long, so it may have acted.
 * `--bg` starts Claude Code's daemon when none runs, and the daemon and every background session it runs stay in that
 * command's control group, so the command runs in a scope of its own (`inOwnScope`) that this service's restart leaves.
 */
async function cli(claudePath: string, args: string[], cwd?: string) {
  // The list changes. A read begun while the command runs can show the list from before it, so none is kept past it.
  last = undefined;
  try {
    const scoped = inOwnScope("claude", claudePath, args);
    const executing = run(scoped.file, scoped.args, { cwd, timeout: 30_000, maxBuffer: 1024 * 1024 });
    // Background dispatch also reads piped input. The app passes the whole prompt in argv.
    executing.child.stdin?.end();
    const { stdout, stderr } = await executing;
    return { ok: true, late: false, said: `${stdout}\n${stderr}`.trim() };
  } catch (error: any) {
    return { ok: false, late: error.killed === true, said: `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim() || error.message as string };
  } finally {
    last = undefined;
  }
}
// Claude Code's own words, such as its folder-trust message, as a phrase to show.
const phrase = (said: string) => said.slice(0, 500).replace(/\.$/, "");

/** `claude --bg` in `folder`, with a prompt only when the user sent one. */
async function background(claudePath: string, folder: string, args: string[], text?: string) {
  const prompt = text === undefined ? [] : text.startsWith("-") ? ["--", text] : [text];
  const ran = await cli(claudePath, ["--bg", ...args, ...prompt], folder);
  return { ...ran, id: /backgrounded · ([\w-]+)/.exec(ran.said)?.[1] };
}

// The CLI names the scope of its own trust record (a linked worktree can share its repository's root).
async function trustScope(command: string, cwd: string) {
  try {
    const directory = await realpath(cwd);
    const { stdout } = await run(command, ["workspace-trust", "--json"], { cwd: directory, timeout: 10_000, maxBuffer: 64 * 1024 });
    const state = JSON.parse(stdout);
    const root = state.root ?? state.directory;
    if (state.directory === directory && state.trusted === false && !state.unsafe_path && typeof root === "string" && isAbsolute(root)) return root;
  } catch { /* Older versions still provide their terminal instructions. */ }
}

async function recordTrust(command: string, cwd: string, directory: string) {
  const init = request("trust", { subtype: "initialize", workspaceTrust: { accepted: true, directory } });
  return cliControl(command, controlArgs, cwd, init, (message) => {
    if (message?.type !== "control_response" || message.response?.request_id !== "trust") return;
    return message.response.subtype === "success" && message.response.response?.workspace_trust_recorded === true;
  });
}

/** Starts a background session in `folder` and answers its conversation id once Claude Code's list shows it. */
export async function start(claudePath: string, folder: string, text: string,
  { permissionMode, model, effort, name, acceptedDirectory, attachments, flags = [], wanted = () => true }: { wanted?: () => boolean; permissionMode: string; model?: string; effort?: string; name?: string; flags?: string[]; // more of Claude Code's own
    acceptedDirectory?: string; attachments?: { root: string; files: MessageFile[] } }): Promise<StartOutcome> {
  if (acceptedDirectory !== undefined) {
    if (await trustScope(claudePath, folder) !== acceptedDirectory)
      return { kind: "refused", reason: "The workspace trust status changed. Review the folder and press Start again" };
    if (!await recordTrust(claudePath, folder, acceptedDirectory).catch(() => false))
      return { kind: "refused", reason: "Claude Code did not confirm workspace trust. Run `claude` in the selected folder to review trust, then retry" };
  }
  // The first message's files, staged and referenced as a send's are (claude-attachments.ts). A start Claude Code
  // refused leaves nothing that may read them, so they go; the screen still holds them for another Start.
  let staged: Awaited<ReturnType<typeof stageClaudeAttachments>> | undefined;
  if (attachments) {
    try { staged = await stageClaudeAttachments(attachments.root, attachments.files, text); }
    catch { return { kind: "refused", reason: "The attached files could not be saved for Claude Code" }; }
  }
  if (!wanted()) {
    if (staged) await discardAttachments(staged.directory);
    return { kind: "refused", reason: NOT_WANTED };
  }
  const ran = await background(claudePath, folder, ["--permission-mode", permissionMode, ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []), ...(name ? ["--name", name] : []), ...flags], staged?.text ?? text);
  const refused = async (outcome: StartOutcome) => { if (staged) await discardAttachments(staged.directory); return outcome; };
  if (!ran.late && ran.said.startsWith("Workspace not trusted. Run `claude` in "))
    return refused({ kind: "refused", reason: phrase(ran.said), trustDirectory: await trustScope(claudePath, folder) });
  if (!ran.id) return ran.late ? { kind: "unknown", reason: "Claude Code did not answer in time" } : refused({ kind: "refused", reason: phrase(ran.said) });
  const listed = await waitForBackground(claudePath, ran.id);
  return listed ? { kind: "started", conversationId: listed[0] }
    : { kind: "unknown", reason: `Claude Code started session ${ran.id}, but its list does not show it`, short: ran.id };
}
const LIST_WAIT = 5_000; // ms
const RECHECK = 1_000; // ms, before a conversation listed without a process counts as not running

// The worker can join the list with its process id a moment after the command returns.
async function waitForBackground(claudePath: string, short: string, conversationId?: string) {
  for (const end = Date.now() + LIST_WAIT; ; await new Promise((done) => setTimeout(done, 250))) {
    const listed = await roster(claudePath, true).catch((): Roster => new Map());
    const found = [...listed].find(([id, running]) => !running.terminal && running.id === short && (!conversationId || id === conversationId));
    if (found || Date.now() >= end) return found;
  }
}

/** Claude Code's fresh list, to say whether this conversation runs. A starting worker is listed without a process id for
    a moment, so when it stands there like that, the list after RECHECK decides. */
export async function rosterFor(claudePath: string, conversationId: string): Promise<Roster> {
  const { running, withoutProcess } = await listing(claudePath, true);
  if (running.has(conversationId) || !withoutProcess.has(conversationId)) return running;
  await new Promise((done) => setTimeout(done, RECHECK));
  return roster(claudePath, true);
}

/**
 * Makes sure a Claude Code conversation has a worker. A conversation that Claude Code's fresh list shows running
 * (background or terminal) is left as it is. One it names without a process id is looked at once more after
 * RECHECK, because a starting worker is listed that way for a moment; a worker that appears is used. Otherwise the
 * job is parked and is resumed under its own id with `claude --bg --resume` and no prompt or other flags: a saved
 * background conversation keeps its launch settings, and extra flags would start a copy. Roster absence does not
 * prove the worker stopped: Claude Code can answer with a copy instead, as it did for every resume of a conversation
 * that was running when the computer restarted, hours later too. That copy got no prompt and is stopped at once, and
 * the call fails saying so. The resume counts only after a clean exit that names this conversation and its listing.
 * Before it, on a Claude Code version whose records were read, a record left by a process from before the computer's
 * restart, which makes Claude Code start that copy, stops the resume with StaleClaim; `clearStaleClaim`, the user's
 * confirmation, removes it instead and resumes.
 * Answers the conversation's worker. A failed list throws, and nothing is resumed.
 */
export async function resume(claudePath: string, conversationId: string, folder: string,
  { clearStaleClaim = false, onResumed }: { clearStaleClaim?: boolean; onResumed?: () => void } = {}): Promise<Running> {
  const listed = (await rosterFor(claudePath, conversationId)).get(conversationId);
  if (listed) return listed;
  await needFolder(folder);
  await settleStaleRecords(claudePath, conversationId, clearStaleClaim);
  const ran = await background(claudePath, folder, ["--resume", conversationId]);
  // A copy that printed its id is stopped even after a failed or slow exit.
  if (ran.id && ran.id !== conversationId.slice(0, 8)) {
    try { await halt(claudePath, ran.id); }
    catch (error) {
      throw new CannotContinue(`Claude Code started a copy (${ran.id}) instead of continuing this conversation, and did not stop it: ${(error as Error).message}`);
    }
    throw new CannotContinue("Claude Code started a copy instead of continuing this conversation, so the app stopped the copy before anything "
      + "reached it. Trying again is likely to do the same: Claude Code has done this for every resume of a conversation that "
      + "was running when the computer restarted");
  }
  if (ran.late) throw new Error("Claude Code did not answer in time. Check the conversation before trying again");
  if (!ran.ok || !ran.id) throw new Error(ran.id
    ? `Claude Code exited with an error while resuming ${ran.id}. Check the conversation before trying again` : phrase(ran.said));
  const started = await waitForBackground(claudePath, ran.id, conversationId);
  if (!started) throw new Error("Claude Code has not confirmed the resume. Check the conversation before trying again");
  onResumed?.();
  return started[1];
}

interface Question { id: string; text: string; options: { label: string; description?: string }[] }
interface QuestionGroup { id: string; questions: Question[] }
export interface PendingPrompt { reason: string; question?: Question; group?: QuestionGroup }

/** Read only the selected conversation's prompt. The job file also contains private launch settings. */
export async function pendingPrompt(id: string, running: Running | undefined, questionTurn: string | undefined): Promise<PendingPrompt | undefined> {
  if (!running?.blocked) return;
  const fallback = { reason: running.waitingFor || "Claude Code is waiting for input." };
  const short = id.slice(0, 8);
  if (running.terminal || running.id !== short) return fallback;
  try {
    const job = JSON.parse(await readFile(claudeConfig("jobs", short, "state.json"), "utf8"));
    if (job?.sessionId !== id || job.tempo !== "blocked") return fallback;
    const reason = typeof job.needs === "string" && job.needs.trim() ? job.needs.slice(0, 4096) : fallback.reason;
    const raw = job.block?.questions;
    if (!Array.isArray(raw) || !raw.length || raw.length > 4) return { reason };
    const key = createHash("sha256").update(JSON.stringify([id, questionTurn, job.block])).digest("hex");
    const questions: Question[] = [];
    for (const q of raw) {
      if (typeof q?.question !== "string" || !q.question.trim() || q.question.length > 4096 || q.multiSelect) return { reason };
      if (!Array.isArray(q.options) || q.options.length > 20) return { reason };
      const options: Question["options"] = [];
      for (const option of q.options) {
        if (typeof option?.label !== "string" || !option.label.trim() || option.label.length > 500) return { reason };
        options.push({ label: option.label, ...(typeof option.description === "string" ? { description: option.description.slice(0, 2048) } : {}) });
      }
      questions.push({ id: raw.length === 1 ? key : `${key}-${questions.length}`, text: q.question, options });
    }
    return questions.length === 1 ? { reason, question: questions[0] } : { reason, group: { id: key, questions } };
  } catch { return fallback; }
}

export class UnconfirmedSend extends Error {}
/** This conversation cannot go on, now or later: Claude Code starts a copy of it instead. */
export class CannotContinue extends Error {}
/** Claude Code's fresh list shows no worker for the conversation; nothing was written. */
export class NoWorker extends Error {}
/**
 * The daemon refused a new turn, before delivery, because this worker runs another Claude Code build. `restartable`:
 * an idle worker that this send did not just resume, which the send may stop and resume once.
 */
export class SkewedWorker extends Error {
  readonly restartable: boolean;
  constructor(message: string, restartable: boolean) { super(message); this.restartable = restartable; }
}
const skewedAndBusy = "This session still runs the earlier Claude Code build and is in a turn, so its daemon refuses new messages. "
  + "Send again when it is idle; Send then restarts it on the current build. Your draft is still here";
export class QuestionAlreadySubmitted extends Error {}
// Sends to one conversation are serialized. Keep its last submitted question while the job file catches up.
const submittedQuestions = new Map<string, string>();

/** Resolves the selected conversation to one address on the daemon socket, immediately before delivery. */
async function workerForSend(claudePath: string, conversationId: string, answerTo?: string, questionTurn?: string) {
  const workers = await roster(claudePath, true);
  const running = workers.get(conversationId);
  if (!running) throw new NoWorker("No running worker was found. Use Resume and send to start it again. Your draft is still here");
  const how = standing(running, conversationId);
  if (how === "unclear") throw new Error("Claude Code could not uniquely identify this background session");
  if (how === "terminal") throw new Error("it runs in a terminal; to type here, run /bg in it");
  if (answerTo) {
    const prompt = await pendingPrompt(conversationId, running, questionTurn);
    if ((prompt?.question?.id ?? prompt?.group?.id) !== answerTo)
      throw new Error("The question changed. Check the current prompt before replying");
    if (submittedQuestions.get(conversationId) === answerTo)
      throw new QuestionAlreadySubmitted("A reply to this question was already submitted. Check the conversation");
  }
  return running;
}

export const NOT_WANTED = "It was paused before anything was sent";

/**
 * A send can only address an existing worker. Neither roster absence nor ENOJOB proves a resume with the user's
 * message is safe, so this never resumes: a caller that may resume (Resume and send, the coding mailbox) calls `resume`
 * first and passes the worker it confirmed as `confirmed`, and delivery goes only to that worker.
 */
export async function send(claudePath: string, conversationId: string, receipt: SendReceipt,
  { text, answerTo, questionTurn, attachments, confirmed, wanted = () => true }: { text: string; answerTo?: string; questionTurn?: string; wanted?: () => boolean;
    attachments?: { root: string; files: MessageFile[] }; confirmed?: Running }) {
  const running = await workerForSend(claudePath, conversationId, answerTo, questionTurn);
  if (confirmed && running.pid !== confirmed.pid)
    throw new Error("Claude Code's worker for this conversation changed after the resume. Your draft is still here");
  const staged = attachments && await stageClaudeAttachments(attachments.root, attachments.files, text);
  receipt.method = "socket";
  const stillCurrent = async () => {
    const current = await workerForSend(claudePath, conversationId).catch(() => undefined);
    return current?.pid === running.pid && wanted();
  };
  if (!wanted()) throw new Error(NOT_WANTED);
  // The job may have changed while the file was being saved.
  const reply = staged && !await stillCurrent() ? "unavailable"
    : await steer(running.id, staged?.text ?? text, !!answerTo, stillCurrent);
  if (staged && (reply === "unavailable" || reply === "skewed")) await discardAttachments(staged.directory);
  if (answerTo && (reply === "ok" || reply === "unconfirmed")) submittedQuestions.set(conversationId, answerTo);
  if (reply === "ok") {
    const status: "queued" | "sent" = !answerTo && (running.busy || running.blocked) ? "queued" : "sent";
    receipt.resultingSessionId = conversationId;
    receipt.outcome = status;
    return { status, ...(staged ? { attachmentId: staged.id } : {}) };
  }
  receipt.outcome = reply === "unconfirmed" ? "unconfirmed" : "refused";
  if (reply === "unconfirmed") throw new UnconfirmedSend("Claude Code did not confirm it; check the conversation before sending again");
  // Claude Code keeps an idle worker on its earlier build while a terminal is attached.
  if (reply === "skewed") {
    if (confirmed) throw new SkewedWorker("Even after the resume, Claude Code's daemon refuses messages to this session as another build. "
      + "Check the session in Claude Code before trying again. Your draft is still here", false);
    const busy = running.busy || running.blocked;
    throw new SkewedWorker(busy ? skewedAndBusy : "This session still runs the earlier Claude Code build, so its daemon refuses this message. "
      + "Send it again as a new message. Your draft is still here", !busy && !answerTo);
  }
  if (running.blocked) throw new Error("Claude Code could not accept the message. Check the prompt and try again, or choose Stop run to dismiss it");
  throw new Error("Claude Code's daemon could not deliver to this session. Check the session in Claude Code before trying again");
}

/** The configured daemon credential path; looking it up never reads the credential. */
export function daemonControlKeyPath(): string {
  return claudeConfig("daemon", "control.key");
}

/**
 * Gives a running background session the text through the control socket of Claude Code's daemon, as `claude` does
 * for a reply. A lost or unexpected acknowledgement can follow delivery and must suppress a retry. Claude
 * Code 2.1.330 names the socket's folder by the hash of its config folder. The key is read at each send and goes
 * only to the socket. Text starting with "/" or "!" must not come here: the daemon skips commands.
 */
async function steer(short: string, text: string, answerQuestion: boolean, stillCurrent: () => Promise<boolean>): Promise<"ok" | "unavailable" | "unconfirmed" | "skewed"> {
  const socket = join("/tmp", `cc-daemon-${process.getuid?.() ?? 0}`, createHash("sha256").update(claudeConfig()).digest("hex").slice(0, 8), "control.sock");
  const auth = (await readFile(daemonControlKeyPath(), "utf8").catch(() => "")).trim();
  if (!auth) return "unavailable";
  // Claude routes a regular reply to its pending question. nextTurn explicitly queues a separate user turn.
  const line = JSON.stringify({ proto: 1, op: "reply", short, text, auth, nextTurn: answerQuestion ? undefined : true }) + "\n";
  // The daemon is starting, or restarting after an update: `claude` retries these, 200 ms apart.
  const startedAt = Date.now();
  for (;;) {
    const answer = await daemonCall(socket, line);
    if (typeof answer === "string") return answer;
    // Since 2.1.333 the daemon refuses a new turn for a worker on another build, before delivery.
    if (answer.code === "ESKEW") return "skewed";
    const waitMs = answer.code === "ESTARTING" ? 2_000 : answer.code === "ERESPAWNING" ? 12_000 : 0;
    if (answerQuestion || !waitMs || Date.now() - startedAt >= waitMs) return "unavailable";
    await new Promise(done => setTimeout(done, 200));
    if (!await stillCurrent()) return "unavailable";
  }
}

/**
 * Only an explicit refusal supplies a retry code. After writing, an unclear answer can mean delivery.
 */
function daemonCall(socket: string, line: string): Promise<"ok" | "unavailable" | "unconfirmed" | { code: string }> {
  return new Promise((answer) => {
    let got = "", written = false;
    const connection = createConnection(socket, () => { written = true; connection.write(line); });
    const end = (value?: { ok?: unknown; op?: unknown; code?: unknown }) => {
      connection.destroy();
      if (value?.ok === true && value.op === "reply") answer("ok");
      else if (value?.ok === false && typeof value.code === "string" && value.code.length) answer({ code: value.code });
      else answer(written ? "unconfirmed" : "unavailable");
    };
    connection.setTimeout(STEER_WAIT, () => end());
    connection.on("error", () => end());
    connection.on("end", () => end());
    connection.on("data", (chunk) => {
      got += chunk;
      const newline = got.indexOf("\n");
      if (newline < 0) return;
      try { end(JSON.parse(got.slice(0, newline))); } catch { end(); }
    });
  });
}
const STEER_WAIT = 5_000; // ms

const STOP_WAIT = 10_000; // ms, for a stopped worker to leave Claude Code's list

/**
 * The user's send, refused because an idle worker runs an earlier Claude Code build: stops that worker, waits until
 * Claude Code's list no longer shows its process, and resumes the conversation under its own id without the message,
 * as Resume does. Answers the worker the resume confirmed; the send delivers only to it. A worker that started a turn
 * or a prompt since the refusal keeps its run.
 */
export async function restartOnCurrentBuild(claudePath: string, conversationId: string, folder: string): Promise<Running> {
  const workers = await roster(claudePath, true), listed = workers.get(conversationId);
  if (listed?.busy || listed?.blocked) throw new Error(skewedAndBusy);
  const old = backgroundWorker(workers, conversationId);
  if (old) {
    await needFolder(folder); // it could not be resumed
    await halt(claudePath, old.id);
    for (const end = Date.now() + STOP_WAIT; (await roster(claudePath, true)).get(conversationId)?.pid === old.pid;) {
      if (Date.now() >= end) throw new Error("Claude Code is still stopping the earlier build. Send again in a moment. Your draft is still here");
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  return resume(claudePath, conversationId, folder);
}

/** Stops a conversation's background session; its transcript remains readable. `idleOnly`: not one that works or stands
    at a prompt by now, which is `working`. */
export async function stop(claudePath: string, conversationId: string, idleOnly = false): Promise<"stopped" | "working"> {
  const running = (await rosterFor(claudePath, conversationId)).get(conversationId);
  if (running?.terminal) throw new Error("it runs in a terminal; stop it there");
  if (idleOnly && (running?.busy || running?.blocked)) return "working";
  if (running) await halt(claudePath, running.id);
  return "stopped";
}

/** Stops the background session with this short id. */
export async function halt(claudePath: string, id: string) {
  const ran = await cli(claudePath, ["stop", id]);
  if (!ran.ok) throw new Error(phrase(ran.said));
}
