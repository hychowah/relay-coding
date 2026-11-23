// Claude Code's own command: its list of running sessions, and the background sessions this app starts, wakes with
// the user's message and stops, only on the user's action. Every call is execFile with an argument list, never a
// shell, and the user's text is one argument.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { StartOutcome } from "./hapi.ts";

const run = promisify(execFile);

/** Claude Code's permission modes, as `claude --help` lists them. A session this app starts always gets one. */
export const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
export const DEFAULT_MODE = "auto";

/**
 * A running Claude Code session. `terminal`: an interactive one, which takes input only in its own terminal.
 * `blocked`: a prompt waits for an answer in its terminal. `asking`: idle, its last reply asks the user something.
 */
export interface Running { id: string; name: string; terminal: boolean; busy: boolean; blocked: boolean; asking: boolean }
/** Running sessions by conversation id. */
export type Roster = Map<string, Running>;

// `claude agents` takes about half a second, and a shown conversation is read again at each write of its transcript.
const ROSTER_FRESH = 5_000; // ms
let last: { at: number; answer: Promise<Roster> } | undefined;

/**
 * Claude Code's running sessions, from its own list (as hapi cli/src/claude/existing.ts reads it). Readers share one
 * call, and its answer for ROSTER_FRESH; an action asks `fresh`. A failed call is not kept.
 */
export function roster(claudePath: string, fresh = false): Promise<Roster> {
  if (fresh || !last || Date.now() - last.at >= ROSTER_FRESH) {
    const entry = { at: Date.now(), answer: ask(claudePath) };
    last = entry;
    entry.answer.catch(() => { if (last === entry) last = undefined; });
  }
  return last.answer;
}

async function ask(claudePath: string) {
  const { stdout } = await run(claudePath, ["agents", "--json"], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
  const running: Roster = new Map();
  for (const agent of JSON.parse(stdout)) {
    if ((agent?.kind !== "background" && agent?.kind !== "interactive") || typeof agent.sessionId !== "string" || !Number.isInteger(agent.pid)) continue;
    try { process.kill(agent.pid, 0); } catch { continue; }
    // Only status "waiting" (with `waitingFor`) is a prompt in the terminal. Claude Code also marks an idle session's
    // state "blocked" when its last reply asks something, or after API errors; that one still takes a message.
    const waiting = agent.status === "waiting";
    running.set(agent.sessionId, { id: typeof agent.id === "string" ? agent.id : "", name: typeof agent.name === "string" ? agent.name : "",
      terminal: agent.kind === "interactive", busy: agent.status === "busy", blocked: waiting, asking: !waiting && agent.state === "blocked" });
  }
  return running;
}

/** Runs Claude Code and answers what it printed. `late`: it was ended for taking too long, so it may have acted. */
async function cli(claudePath: string, args: string[], cwd?: string) {
  last = undefined; // the list changes
  try {
    const { stdout, stderr } = await run(claudePath, args, { cwd, timeout: 30_000, maxBuffer: 1024 * 1024 });
    return { ok: true, late: false, said: `${stdout}\n${stderr}`.trim() };
  } catch (error: any) {
    return { ok: false, late: error.killed === true, said: `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim() || error.message as string };
  }
}
// Claude Code's own words, such as its folder-trust message, as a phrase to show.
const phrase = (said: string) => said.slice(0, 500).replace(/\.$/, "");

/** `claude --bg` in `folder` with the user's text, and the short id it printed, if any. `--` keeps text that starts with "-" an argument. */
async function background(claudePath: string, folder: string, args: string[], text: string) {
  const ran = await cli(claudePath, ["--bg", ...args, ...(text.startsWith("-") ? ["--"] : []), text], folder);
  return { ...ran, id: /backgrounded · ([\w-]+)/.exec(ran.said)?.[1] };
}

/** Starts a background session in `folder` and answers its conversation id once Claude Code's list shows it. */
export async function start(claudePath: string, folder: string, text: string,
  { permissionMode, model, effort, name }: { permissionMode: string; model?: string; effort?: string; name?: string }): Promise<StartOutcome> {
  const ran = await background(claudePath, folder, ["--permission-mode", permissionMode, ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []), ...(name ? ["--name", name] : [])], text);
  if (!ran.id) return ran.late ? { kind: "unknown", reason: "Claude Code did not answer in time" } : { kind: "refused", reason: phrase(ran.said) };
  // A new session joins Claude Code's list (with its process id) a moment after `--bg` returns.
  for (const end = Date.now() + LIST_WAIT; ; await new Promise((resolve) => setTimeout(resolve, 250))) {
    const listed = [...(await roster(claudePath, true).catch(() => new Map() as Roster))].find(([, running]) => running.id === ran.id);
    if (listed) return { kind: "started", sessionId: listed[0] };
    if (Date.now() >= end) return { kind: "unknown", reason: `Claude Code started session ${ran.id}, but its list does not show it` };
  }
}
const LIST_WAIT = 5_000; // ms

export const WORKING = "Claude is working — send when it is idle";
export const BLOCKED = "Waiting for input in its terminal — answer there";

/**
 * Sends the text to a conversation: an idle background session is stopped, then woken with the text under the same
 * id (waking one that still runs would start a copy); one not running is only woken. Throws a phrase safe to show.
 */
export async function send(claudePath: string, conversationId: string, folder: string, text: string) {
  const running = (await roster(claudePath, true)).get(conversationId);
  if (running?.terminal) throw new Error("it runs in a terminal; to type here, run /bg in it");
  if (running?.busy) throw new Error(WORKING);
  if (running?.blocked) throw new Error(BLOCKED);
  if (running) await halt(claudePath, running.id);
  const ran = await background(claudePath, folder, ["--resume", conversationId], text);
  if (!ran.id) throw new Error(ran.late ? "Claude Code did not answer in time; check the conversation before sending again" : phrase(ran.said));
  // Claude Code's short id is the start of the conversation id.
  if (ran.id !== conversationId.slice(0, 8)) throw new Error(`Claude Code started a copy (${ran.id}) instead of continuing this conversation`);
}

/** Stops a conversation's background session; its conversation stays, and a later send wakes it. */
export async function stop(claudePath: string, conversationId: string) {
  const running = (await roster(claudePath, true)).get(conversationId);
  if (running?.terminal) throw new Error("it runs in a terminal; stop it there");
  if (running) await halt(claudePath, running.id);
}

async function halt(claudePath: string, id: string) {
  const ran = await cli(claudePath, ["stop", id]);
  if (!ran.ok) throw new Error(phrase(ran.said));
}
