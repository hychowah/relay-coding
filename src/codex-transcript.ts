// Codex's rollout files: where they are, a conversation's folder, title and turn, and its records as entries for the
// screen (blocks.ts).
// A rollout holds each reply twice, as the model's raw message and as Codex's completed item;
// only the completed item is read, so no reply waits for its copy. Rollouts from before Codex wrote completed items
// show their tool steps only.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { outputText, type Entry, type Part } from "./blocks.ts";
import { CONVERSATION_ID } from "./config.ts";
import { lines, parse, WINDOW, type Line } from "./jsonl.ts";

const home = () => process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
const ROLLOUT = new RegExp(`(?:^|/)rollout-[^/]*-(${CONVERSATION_ID.source.slice(1, -1)})\\.jsonl$`);
// Codex's context window when a record names none, less headroom (hapi's web/src/chat/modelConfig.ts).
const DEFAULT_WINDOW = 258_400 - 10_000;
/** The longest question id a turn names. */
export const QUESTION_LENGTH = 200;

/** Every rollout, by conversation id. */
export async function files() {
  const root = join(home(), "sessions");
  return (await readdir(root, { recursive: true }).catch(() => [] as string[]))
    .flatMap((name) => { const id = ROLLOUT.exec(name)?.[1]; return id ? [{ id, path: join(root, name) }] : []; });
}

/** Codex's own conversation names, the latest for each id. */
export async function titles() {
  const titles = new Map<string, string>(), latest = new Map<string, string>();
  const index = await readFile(join(home(), "session_index.jsonl"), "utf8").catch(() => "");
  for (const line of index.split("\n")) {
    const record = parse(line);
    if (typeof record?.id !== "string" || typeof record.thread_name !== "string" || !record.thread_name.trim()) continue;
    if ((latest.get(record.id) ?? "") <= String(record.updated_at ?? "")) {
      latest.set(record.id, String(record.updated_at ?? ""));
      titles.set(record.id, record.thread_name.trim());
    }
  }
  return titles;
}

/** A conversation's folder, start and title (Codex's own name, else its first prompt); none for a subagent's. */
export async function describe(path: string, size: number, name: string | undefined) {
  let folder = "", startedAt = 0, prompt = "";
  for (const { text } of await lines(path, 0, Math.min(size, WINDOW))) {
    const record = parse(text), payload = record?.payload;
    if (record?.type === "session_meta") {
      if (payload?.source?.subagent !== undefined || payload?.parent_thread_id) return;
      folder ||= typeof payload?.cwd === "string" ? payload.cwd : "";
      startedAt ||= Date.parse(payload?.timestamp ?? record.timestamp) || 0;
    } else if (record?.type === "response_item" && payload?.type === "message" && payload.role === "user" && !prompt) {
      const said = (Array.isArray(payload.content) ? payload.content : []).map((part: any) => typeof part?.text === "string" ? part.text : "").join(" ").trim();
      if (said && !said.startsWith("# AGENTS.md instructions") && !said.startsWith("<environment_context>")) prompt = said;
    }
    if (folder && prompt) break;
  }
  return folder ? { folder, startedAt, title: name || prompt.slice(0, 80) || basename(folder) } : undefined;
}

/** Whether the latest turn works, is over, or waits for the answer to a question call. */
export type Turn = "working" | "idle" | { question: string };

// Walk the newest turn backwards. An output encountered after a question answers only that call.
export async function turn(path: string, size: number): Promise<Turn> {
  const answered = new Set<string>();
  let sawUserMessage = false;
  let end = size, window = WINDOW;
  while (end > 0) {
    const start = Math.max(0, end - window);
    const tail = await lines(path, start, end);
    for (let i = tail.length - 1; i >= 0; i--) {
      const record = parse(tail[i].text);
      const payload = record?.payload;
      if (record?.type === "response_item" && typeof payload?.call_id === "string") {
        if (payload.type === "function_call_output") answered.add(payload.call_id);
        if (payload.type === "function_call" && payload.name === "request_user_input" && !answered.has(payload.call_id)) return { question: payload.call_id.slice(0, QUESTION_LENGTH) };
      }
      if (record?.type !== "event_msg") continue;
      switch (payload?.type) {
        case "task_started": return "working";
        case "user_message": sawUserMessage = true; break;
        case "task_complete": case "turn_aborted": case "task_failed": return sawUserMessage ? "working" : "idle";
      }
    }
    if (!start) break;
    if (tail.length) { end = tail[0].at; window = WINDOW; }
    else window *= 2; // One line spans the entire window.
  }
  return sawUserMessage ? "working" : "idle";
}

const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Text and input or output text parts, joined and trimmed; any other part is left out. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    if (typeof part === "string") return part;
    const type = typeof part?.type === "string" ? part.type.toLowerCase().replace(/[\s_-]/g, "") : undefined;
    return isObject(part) && (!type || type === "text" || type === "inputtext" || type === "outputtext") && typeof part.text === "string" ? part.text : "";
  }).join("").trim();
}

// A tool call's arguments are JSON when they look like it; free-form input stays text.
function argumentsOf(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) try { return JSON.parse(trimmed); } catch { /* shown as text */ }
  return value;
}

const callId = (payload: Record<string, any>) =>
  ["call_id", "callId", "tool_call_id", "toolCallId", "id"].map((key) => nonEmpty(payload[key])).find(Boolean);

// The context in use: the latest request's input (Codex counts cached input in it), of the window the record names.
function context(info: Record<string, any>) {
  const usage = [info.last, info.lastTokenUsage, info.last_token_usage, info.total, info.totalTokenUsage, info.total_token_usage].find(isObject) ?? info;
  const input = count(usage.inputTokens ?? usage.input_tokens), output = count(usage.outputTokens ?? usage.output_tokens);
  if (input === undefined || output === undefined) return;
  return { used: count(info.contextTokens ?? info.context_tokens ?? usage.contextTokens ?? usage.context_tokens) ?? input,
    window: count(info.modelContextWindow ?? info.model_context_window) ?? DEFAULT_WINDOW };
}

/**
 * Decodes a rollout's records in order: a record the screen shows, or one with the context in use, gives one entry.
 * Ids come from the record's place in the file, so they stay the same across reads.
 */
export function decoder() {
  return ({ at, text }: Line): Entry | undefined => {
    const record = parse(text), payload = record?.payload;
    if (!isObject(payload)) return;
    const time = Date.parse(record.timestamp) || 0;
    const entry = (parts: Part[], extra: Partial<Entry> = {}): Entry => ({ time, unread: false, parts, ...extra });
    if (record.type === "event_msg" && payload.type === "token_count") {
      const used = isObject(payload.info) ? context(payload.info) : undefined;
      return used && entry([], { context: used });
    }
    if (record.type === "event_msg" && payload.type === "item_completed" && isObject(payload.item)) {
      const item = payload.item, type = typeof item.type === "string" ? item.type.toLowerCase().replace(/[\s_-]/g, "") : "";
      const said = textOf(item.content ?? item.message ?? item.text);
      if (type === "usermessage") return said ? entry([{ type: "user", id: `${at}`, text: said }]) : undefined;
      if (type === "agentmessage") {
        // A proposed plan inside a reply is shown as its plan item.
        const reply = said.replace(/(?:^|\n)<proposed_plan>[\s\S]*?<\/proposed_plan>(?=\n|$)/gi, "\n").trim();
        return reply ? entry([{ type: "text", id: `${at}`, text: reply }], { unread: true }) : undefined;
      }
      const plan = type === "plan" && nonEmpty(item.text);
      if (plan && plan.trim() && nonEmpty(payload.turn_id ?? payload.turnId)) {
        const id = `codex-proposed-plan:${at}`;
        return entry([{ type: "call", id, name: "ExitPlanMode", input: { plan } }, { type: "result", id, output: "", error: false }]);
      }
      return;
    }
    if (record.type !== "response_item") return;
    const id = callId(payload);
    switch (payload.type) {
      case "function_call": case "custom_tool_call": case "tool_search_call": {
        const name = payload.type === "tool_search_call" ? "ToolSearch" : nonEmpty(payload.name);
        return name && id ? entry([{ type: "call", id, name, input: argumentsOf(payload.type === "custom_tool_call" ? payload.input : payload.arguments) }]) : undefined;
      }
      case "function_call_output": case "custom_tool_call_output":
        return id ? entry([{ type: "result", id, output: outputText(payload.output), error: false }]) : undefined;
      case "tool_search_output":
        return id ? entry([{ type: "result", id, output: outputText({ execution: payload.execution, tools: payload.tools }), error: false }]) : undefined;
      case "web_search_call": {
        const search = `web-search:${at}`, status = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
        return entry([{ type: "call", id: search, name: "WebSearch", input: payload.action ?? {} },
          { type: "result", id: search, output: "", error: status === "failed" || status === "error" }]);
      }
    }
  };
}
