// Tool permission requests from Claude Code background sessions, held open until the user answers one on this app's
// screen. Claude Code runs the PermissionRequest hook (`claude-permission-hook.ts`) alongside its own permission
// prompt; the hook passes the request here and prints what this module writes back. Whichever answers first, the
// screen or Claude Code's own prompt, decides; Claude Code ignores a later answer.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { backgroundWorker, PERMISSION_MODES, roster } from "./claude.ts";

/**
 * A request shown on the screen. All of it is untrusted text, shown whole: `tool` is Claude Code's tool name, `input`
 * the tool's input as indented JSON, `always` what Always allow applies, one line per rule, absent when Claude Code
 * suggested nothing that this app can describe.
 */
export interface HeldPermission { requestId: string; tool: string; input: string; always?: string[] }
export type PermissionDecision = "approve" | "deny" | "always";

export interface ClaudePermissions {
  /** The conversation's oldest held request: the screen shows one at a time, in the order they came. */
  held(conversationId: string): HeldPermission | undefined;
  /** The user's answer on the screen. `gone`: that request is no longer held. `no-rule`: Always allow has nothing to apply. */
  answer(conversationId: string, requestId: string, decision: PermissionDecision): "answered" | "gone" | "no-rule";
  /** Calls `onChange` when the conversation's held request comes, goes or changes, until the returned stop. */
  watch(conversationId: string, onChange: () => void): () => void;
  close(): Promise<void>;
}

// Claude Code's prompts for these carry more than yes or no. The screen answers its questions from the job file.
const RELEASED_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const REQUEST_BYTES = 256 * 1024, INPUT_SHOWN = 16 * 1024, RULE_LINE = 2048, RULES = 10, HELD_PER_CONVERSATION = 8;
// How often a held request is checked against Claude Code's list: one answered in Claude Code's own prompt leaves its
// hook running, so a session no longer at a permission prompt has nothing to answer here.
const CHECK_EVERY = 2_000; // ms
const PLACES: Record<string, string> = { session: "for this session", localSettings: "in this project's local settings",
  projectSettings: "in this project's settings", userSettings: "in your user settings" };

// `thread`: the subagent that asked (the hook's `agent_id`), or "" for the session's own thread. `arrived`: the
// request's place in the order requests came, taken before reading Claude Code's list, since those reads may end in
// any order.
interface Held extends HeldPermission { socket: Socket; thread: string; arrived: number; heldAt: number; suggestions?: unknown[] }

/**
 * Listens on a Unix socket at `socketPath`, in a folder only this user can open, for the PermissionRequest hook. A
 * request is held only when it comes from a background session that Claude Code's list shows as that conversation's
 * own worker. Any other request, and any it cannot read, is closed with no answer at once, so Claude Code's own
 * prompt decides. A held request is released, also with no answer, when its hook's connection closes, a newer
 * request of the same thread comes, or Claude Code's list no longer shows the session at a permission prompt. A
 * conversation holds at most eight; a request beyond them, or older than its thread's held one, closes at once.
 * Only `answer`, for the user's press on the screen, decides one. It never changes the tool's input.
 *
 * One thread asks one request at a time: Claude Code starts the hook for a second tool call of the same turn only once
 * the first is answered. A request answered in Claude Code's own prompt leaves its hook running, so a thread's newer
 * request replaces its older one. Subagents that run side by side ask at the same time, under the session's id; their
 * requests are all held, in the order they came.
 */
export async function listenForClaudePermissions(socketPath: string, claudePath: string): Promise<ClaudePermissions> {
  const holding = new Map<string, Held[]>(), watchers = new Set<{ id: string; onChange: () => void }>();
  const changed = (id: string) => { for (const watcher of watchers) if (watcher.id === id) watcher.onChange(); };
  let checking: NodeJS.Timeout | undefined, asking = false, arrivals = 0;

  const release = (id: string, held: Held, text = "") => {
    const list = holding.get(id) ?? [], index = list.indexOf(held);
    if (index < 0) return;
    list.splice(index, 1);
    if (!list.length) holding.delete(id);
    held.socket.end(text);
    changed(id);
    if (!holding.size) { clearInterval(checking); checking = undefined; }
  };
  // One list read at a time. It judges only requests held a full interval before it was asked for, since Claude
  // Code may list the session at its prompt a little after it starts the hook.
  const check = async () => {
    if (asking) return;
    asking = true;
    const asked = Date.now();
    const workers = await roster(claudePath, true).catch(() => undefined);
    asking = false;
    if (!workers) return;
    for (const [id, list] of holding) {
      if (backgroundWorker(workers, id)?.atPermissionPrompt) continue;
      for (const held of [...list]) if (held.heldAt <= asked - CHECK_EVERY) release(id, held);
    }
  };

  async function receive(socket: Socket, bytes: Buffer) {
    const request = decode(bytes), arrived = ++arrivals;
    const workers = request && await roster(claudePath, true).catch(() => undefined);
    if (!request || !workers || socket.destroyed || !backgroundWorker(workers, request.sessionId)) return socket.end();
    const { sessionId, thread } = request;
    const earlier = holding.get(sessionId)?.find((held) => held.thread === thread);
    if (earlier && earlier.arrived > arrived) return socket.end();
    if (earlier) release(sessionId, earlier);
    const list = holding.get(sessionId) ?? [];
    if (!request.shown || list.length >= HELD_PER_CONVERSATION) return socket.end();
    const held: Held = { requestId: randomUUID(), socket, thread, arrived, heldAt: Date.now(), ...request.shown };
    const after = list.findIndex((other) => other.arrived > arrived);
    list.splice(after < 0 ? list.length : after, 0, held);
    holding.set(sessionId, list);
    socket.on("close", () => release(sessionId, held));
    checking ??= setInterval(() => void check(), CHECK_EVERY).unref();
    changed(sessionId);
  }

  // The hook sends the request's length in bytes, a newline and the request, then waits on the open connection for
  // the answer. Its end, or Claude Code ending the hook, closes the connection.
  const server = createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());
    const read = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const newline = got.indexOf(10), length = Number(got.subarray(0, newline).toString("latin1"));
      if (newline < 0 ? got.length > 16 : !Number.isSafeInteger(length) || length < 0 || length > REQUEST_BYTES) return socket.destroy();
      if (newline < 0 || got.length < newline + 1 + length) return;
      socket.off("data", read);
      void receive(socket, got.subarray(newline + 1, newline + 1 + length)).catch(() => socket.destroy());
    };
    socket.on("data", read);
  });
  const folder = dirname(socketPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  await rm(socketPath, { force: true }); // left by an earlier run of this app
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(socketPath, () => { server.off("error", fail); done(); }); });

  return {
    held(id) {
      const held = holding.get(id)?.[0];
      return held && { requestId: held.requestId, tool: held.tool, input: held.input, ...(held.always ? { always: held.always } : {}) };
    },
    answer(id, requestId, decision) {
      const held = holding.get(id)?.find((candidate) => candidate.requestId === requestId);
      if (!held?.socket.writable) return "gone";
      if (decision === "always" && !held.suggestions) return "no-rule";
      const verdict = decision === "deny" ? { behavior: "deny", message: "The user denied this request." }
        : { behavior: "allow", ...(decision === "always" ? { updatedPermissions: held.suggestions } : {}) };
      release(id, held, JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: verdict } }));
      return "answered";
    },
    watch(id, onChange) {
      const watcher = { id, onChange };
      watchers.add(watcher);
      return () => { watchers.delete(watcher); };
    },
    async close() {
      clearInterval(checking);
      for (const [id, list] of holding) for (const held of [...list]) release(id, held);
      await new Promise((done) => server.close(done));
    },
  };
}

/** The hook's input, or nothing for one that is not Claude Code's PermissionRequest. `shown`: absent when not held. */
function decode(bytes: Buffer): { sessionId: string; thread: string; shown?: Omit<Held, "requestId" | "socket" | "thread" | "arrived" | "heldAt"> } | undefined {
  let input: any;
  try { input = JSON.parse(bytes.toString("utf8")); } catch { return; }
  if (input?.hook_event_name !== "PermissionRequest" || typeof input.session_id !== "string") return;
  const tool = input.tool_name, sessionId = input.session_id, thread = typeof input.agent_id === "string" ? input.agent_id : "";
  if (typeof tool !== "string" || !tool || tool.length > 200 || RELEASED_TOOLS.has(tool)) return { sessionId, thread };
  const shown = JSON.stringify(input.tool_input ?? {}, null, 2);
  if (shown.length > INPUT_SHOWN) return { sessionId, thread };
  const suggestions = input.permission_suggestions;
  const always = Array.isArray(suggestions) && suggestions.length && suggestions.length <= RULES ? suggestions.map(describe) : [];
  const described = always.length && always.every((line): line is string => !!line && line.length <= RULE_LINE);
  return { sessionId, thread, shown: { tool, input: shown, ...(described ? { always, suggestions } : {}) } };
}

/** One Always allow rule, as Claude Code suggested it, in words; nothing for one this app does not know. */
function describe(entry: any): string | undefined {
  const place = typeof entry?.destination === "string" ? PLACES[entry.destination] : undefined;
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === "string" && item);
  if (!place) return;
  if (entry.type === "addRules" && entry.behavior === "allow" && Array.isArray(entry.rules) && entry.rules.length
    && entry.rules.every((rule: any) => typeof rule?.toolName === "string" && rule.toolName && (rule.ruleContent === undefined || typeof rule.ruleContent === "string")))
    return `Allow ${entry.rules.map((rule: any) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName).join(", ")} ${place}`;
  if (entry.type === "addDirectories" && strings(entry.directories)) return `Allow access to ${entry.directories.join(", ")} ${place}`;
  if (entry.type === "setMode" && PERMISSION_MODES.includes(entry.mode)) return `Switch to ${entry.mode} mode ${place}`;
}
