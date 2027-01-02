// Codex's rollout files: where they are, a conversation's folder, title and turn, and its records as entries for the
// screen (blocks.ts).
// A rollout holds each reply twice, as the model's raw message and as Codex's completed item;
// only the completed item is read, so no reply waits for its copy. Rollouts from before Codex wrote completed items
// show their tool steps only.
import { open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { oneLine, promptTitle } from "../agent-shared.ts";
import { outputText, type Entry, type Part } from "../blocks.ts";
import { UUID, QUESTION_LENGTH } from "../config.ts";
import { lineBatches, lines, parse, WINDOW, type Line } from "../jsonl.ts";

const home = () => process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
const ROLLOUT = new RegExp(`(?:^|/)rollout-[^/]*-(${UUID.source.slice(1, -1)})\\.jsonl$`);
// Codex's context window when a record names none, less headroom.
const DEFAULT_WINDOW = 258_400 - 10_000;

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

/**
 * The client name this app's private app-server for a device's conversations initializes with (codex-remote.ts).
 * Codex records it as a new conversation's `originator`, so a rollout itself shows that the conversation ran on
 * another device, even where this app's record of which device is missing (the coding mailbox, a lost data folder).
 */
export const DEVICE_CLIENT = "relay_coding_sessions_device";
/** The same of the page assistant that this app once had. Its old conversations run nowhere, because the shared app-server would give them tools. */
export const ASSISTANT_CLIENT = "relay_coding_sessions_assistant";

// A title read can end inside a large image. Keep the complete text parts before it without
// reading the image into memory. Only use this abbreviated record to recover a user prompt.
function promptRecord(text: string) {
  const image = text.search(/,\s*\{\s*"type"\s*:\s*"input_image"/);
  if (image < 0) return;
  const record = parse(text.slice(0, image) + "]}}");
  if (record?.type === "response_item") return record;
}

function firstRequest(record: any) {
  const payload = record?.payload;
  let said = "";
  if (record?.type === "response_item" && payload?.type === "message" && payload.role === "user") {
    // Codex places an image label and its staged path in a separate text part beside the image.
    said = textOf(payload.content).split("<image name=[Image #", 1)[0];
    if (said.startsWith("# AGENTS.md instructions") || said.startsWith("<environment_context>")) return "";
  } else if (record?.type === "event_msg") {
    if (payload?.type === "user_message") said = textOf(payload.message);
    if (payload?.type === "item_completed" && payload.item?.type === "UserMessage") said = textOf(payload.item.content);
  }
  // Only the title omits the app's staged paths. The transcript still shows exactly what was sent.
  return said.replace(/^(?:Attached file "(?:[^"\\\n]|\\.)*" at "(?:[^"\\\n]|\\.)*"\n)+\n/, "").trim();
}

// Listing and device routing must see the same session metadata, even with long instructions.
// Stop as soon as the caller has what it needs, usually in the first batch.
async function* openingRecords(path: string, size: number) {
  const end = Math.min(size, 4 * WINDOW);
  const handle = await open(path, "r");
  try {
    for await (const batch of lineBatches(handle, 0, end)) for (const { at, text } of batch) {
      const record = parse(text);
      if (record) yield record;
      else if (size > end && at + Buffer.byteLength(text) === end) yield promptRecord(text);
    }
  } finally { await handle.close(); }
}

/**
 * A conversation's folder, start and title (a supplied name, else its first prompt, with `sent` as `promptTitle` says), and whether it ran on another
 * device (`onDevice`) and whether a script started it (`byScript`, with `codex exec`); none for a subagent's.
 */
export async function describe(path: string, size: number, name: string | undefined) {
  let folder = "", startedAt = 0, prompt: ReturnType<typeof promptTitle> = { title: "" }, onDevice = false, byScript = false;
  for await (const record of openingRecords(path, size)) {
    if (record?.type === "session_meta") {
      const payload = record.payload;
      if (payload?.source?.subagent !== undefined || payload?.parent_thread_id) return;
      folder ||= typeof payload?.cwd === "string" ? payload.cwd : "";
      onDevice ||= payload?.originator === DEVICE_CLIENT;
      byScript ||= payload?.originator === "codex_exec" || payload?.source === "exec";
      startedAt ||= Date.parse(payload?.timestamp ?? record.timestamp) || 0;
    } else if (!prompt.title) prompt = promptTitle(firstRequest(record), (words) => oneLine(words.slice(0, 80), 80));
    if (folder && prompt.title) break;
  }
  return folder ? { folder, startedAt, ...prompt, title: name || prompt.title || basename(folder), onDevice, byScript } : undefined;
}

/** Whether a rollout does not begin with its `session_meta`, which Codex writes first. */
export async function startGone(path: string, size: number) {
  for await (const record of openingRecords(path, size)) return record?.type !== "session_meta";
  return false;
}

/**
 * Which of this app's private app-servers a rollout, a subagent's included (Codex gives a subagent its parent's
 * originator), records as its originator, if any.
 */
export async function privateOrigin(path: string, size: number) {
  for await (const record of openingRecords(path, size)) {
    if (record?.type !== "session_meta") continue;
    const originator = record.payload?.originator;
    return originator === DEVICE_CLIENT ? "device" as const : originator === ASSISTANT_CLIENT ? "assistant" as const : undefined;
  }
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

/**
 * Codex's approval policy, approvals reviewer and sandbox as the rollout last recorded them, in its own terms and
 * unchecked. A turn context records a sandbox policy; a settings record, only a permission profile.
 */
export interface RecordedPolicy { approval: unknown; reviewer: unknown; sandbox: RecordedSandbox | null }
/**
 * A sandbox policy's type and its other fields as recorded (such as network access and writable roots), or a
 * permission profile's type and whether it lets Codex read the whole file system with nothing denied.
 */
export type RecordedSandbox = { policy: string | null; options: Record<string, unknown> } | { profile: string | null; readsAll: boolean };

/** A follow-up question Codex asked without waiting, still unanswered. `id` is Codex's own question item id. */
export interface FollowUpQuestion { id: string; text: string; options: string[]; at: number }

/** What the newest part of a rollout says of the conversation now. */
export interface Latest {
  model?: string;
  effort?: string;
  policy?: RecordedPolicy; // nothing when the rollout records no settings
  turnStartedAt?: number; // the latest turn's start, which the status line counts from while it works
  followUps: FollowUpQuestion[]; // oldest first
}

const REPLY_OPEN = "<send_user_message_question_reply>", REPLY_CLOSE = "</send_user_message_question_reply>";

/** The answers a user message gives to follow-up questions, by question item id; none for other text. */
export function followUpReplies(text: string): { id: string; answer: string }[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith(REPLY_OPEN) || !trimmed.endsWith(REPLY_CLOSE)) return [];
  let replies: unknown;
  try { replies = JSON.parse(trimmed.slice(REPLY_OPEN.length, -REPLY_CLOSE.length)); } catch { return []; }
  return (Array.isArray(replies) ? replies : [replies]).flatMap((reply) =>
    isObject(reply) && typeof reply.questionItemId === "string" && typeof reply.answer === "string" ? [{ id: reply.questionItemId, answer: reply.answer }] : []);
}

/** The message that answers a follow-up question, in the form Codex's own reply takes. */
export const followUpReply = (question: FollowUpQuestion, answer: string) =>
  `${REPLY_OPEN}\n${JSON.stringify([{ answer, question: question.text, questionItemId: question.id }])}\n${REPLY_CLOSE}`;

/**
 * The latest settings and turn start, walking back from the end of the rollout to the newest full turn context and
 * turn start, and the open follow-up questions from the newest WINDOW bytes: a follow-up asked before that is no
 * longer offered.
 */
export async function latest(path: string, size: number): Promise<Latest> {
  const changes: Record<string, any>[] = []; // settings records, newest first, back to the newest full turn context
  let full = false, started = false, turnStartedAt: number | undefined, newest: { text: string }[] | undefined;
  let end = size, window = WINDOW;
  while (end > 0 && !(full && started)) {
    const start = Math.max(0, end - window);
    const tail = await lines(path, start, end);
    if (!newest && tail.length) newest = tail;
    for (let i = tail.length - 1; i >= 0 && !(full && started); i--) {
      const record = parse(tail[i].text), payload = record?.payload;
      if (!isObject(payload)) continue;
      const settings = record.type === "turn_context" ? payload : payload.type === "thread_settings_applied" && isObject(payload.thread_settings) ? payload.thread_settings : undefined;
      if (settings && !full) { changes.push(settings); full = record.type === "turn_context"; }
      if (!started && record.type === "event_msg" && payload.type === "task_started") { started = true; turnStartedAt = Date.parse(record.timestamp) || undefined; }
    }
    if (!start) break;
    if (tail.length) { end = tail[0].at; window = WINDOW; }
    else window *= 2; // One line spans the entire window.
  }
  let model: string | undefined, effort: string | undefined, policy: RecordedPolicy | undefined;
  for (const settings of changes.reverse()) {
    model = nonEmpty(settings.model) ?? model;
    effort = nonEmpty(settings.effort ?? settings.reasoning_effort) ?? effort;
    policy = { approval: settings.approval_policy ?? policy?.approval, reviewer: settings.approvals_reviewer ?? policy?.reviewer,
      sandbox: isObject(settings.sandbox_policy) ? sandboxOf(settings.sandbox_policy)
        : isObject(settings.permission_profile) ? profileOf(settings.permission_profile) : policy?.sandbox ?? null };
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(policy ? { policy } : {}),
    ...(turnStartedAt ? { turnStartedAt } : {}), followUps: followUpsIn(newest ?? []) };
}

function sandboxOf({ type, ...options }: Record<string, unknown>): RecordedSandbox {
  return { policy: nonEmpty(type) ?? null, options };
}

// A permission profile, described: its type, and whether its file system entries let Codex read the whole file
// system: a root it may read or write, and no entry that takes access away.
function profileOf(profile: Record<string, any>): RecordedSandbox {
  const files = isObject(profile.file_system) ? profile.file_system : undefined;
  const entries: any[] = files?.type === "restricted" && Array.isArray(files.entries) ? files.entries : [];
  const readsAll = files?.type === "unrestricted" || entries.some((entry) => entry?.path?.type === "special" && entry.path.value?.kind === "root"
    && (entry.access === "read" || entry.access === "write")) && entries.every((entry) => entry?.access === "read" || entry?.access === "write");
  return { profile: nonEmpty(profile.type) ?? null, readsAll };
}

/** The follow-up questions still open in the newest WINDOW bytes of a rollout, oldest first. */
export async function followUps(path: string, size: number): Promise<FollowUpQuestion[]> {
  return followUpsIn(await lines(path, Math.max(0, size - WINDOW), size));
}

function followUpsIn(records: { text: string }[]): FollowUpQuestion[] {
  const asked = new Map<string, FollowUpQuestion>();
  for (const { text } of records) {
    const record = parse(text), payload = record?.payload;
    if (record?.type !== "event_msg" || !isObject(payload) || payload.type !== "item_completed" || !isObject(payload.item)) continue;
    const item = payload.item;
    if (item.type === "AgentMessage" && item.delivery === "async" && Array.isArray(item.questions) && typeof item.id === "string") {
      item.questions.forEach((question: unknown, index: number) => {
        const title = isObject(question) ? nonEmpty(question.title)?.trim() : undefined;
        if (!title) return;
        // Codex's own identity for a question: its message item and its place in the batch.
        const id = JSON.stringify(["request_user_input_async", item.id, index]);
        if (id.length > QUESTION_LENGTH) return;
        const options = isObject(question) && Array.isArray(question.options) ? question.options.filter((option: unknown) => typeof option === "string" && option.trim()) : [];
        asked.set(id, { id, text: title, options, at: Date.parse(record.timestamp) || 0 });
      });
    }
    if (item.type === "UserMessage") for (const reply of followUpReplies(textOf(item.content))) asked.delete(reply.id);
  }
  return [...asked.values()];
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
 *
 * `byScript`: a script started the conversation. Codex records every message as the user's, also one that `codex exec`
 * sent. But this app and Codex's own terminal give each message an id, which the record keeps as `client_id`, and
 * `codex exec` gives none. So there a message without an id is `unsigned`. Read in Codex's source (docs/development.md).
 */
export function decoder(byScript = false) {
  return ({ at, text }: Line): Entry | undefined => {
    const record = parse(text), payload = record?.payload;
    if (!isObject(payload)) return;
    const time = Date.parse(record.timestamp) || 0;
    const entry = (parts: Part[], extra: Partial<Entry> = {}): Entry => ({ time, unread: false, parts, ...extra });
    if (record.type === "event_msg" && payload.type === "token_count") {
      const used = isObject(payload.info) ? context(payload.info) : undefined;
      return used && entry([], { context: used });
    }
    // `task_complete` names the turn's answer, and none after a turn that failed first. No message of its own, so it has no time.
    if (record.type === "event_msg" && ["task_complete", "turn_aborted", "task_failed"].includes(payload.type))
      return { time: 0, unread: false, parts: [], replied: payload.type === "task_complete" && !!nonEmpty(payload.last_agent_message) && !payload.error };
    if (record.type === "event_msg" && payload.type === "item_completed" && isObject(payload.item)) {
      const item = payload.item, type = typeof item.type === "string" ? item.type.toLowerCase().replace(/[\s_-]/g, "") : "";
      const said = textOf(item.content ?? item.message ?? item.text);
      if (type === "usermessage") {
        // An answer to a follow-up question is shown as the answer the user gave.
        const answers = followUpReplies(said).map((reply) => reply.answer).join("\n").trim();
        return said ? entry([{ type: "user", id: `${at}`, text: answers || said, ...(byScript && !nonEmpty(item.client_id) ? { origin: "unsigned" as const } : {}) }]) : undefined;
      }
      if (type === "agentmessage") {
        // A proposed plan inside a reply is shown as its plan item.
        const reply = said.replace(/(?:^|\n)<proposed_plan>[\s\S]*?<\/proposed_plan>(?=\n|$)/gi, "\n").trim();
        return reply ? entry([{ type: "text", id: `${at}`, text: reply }], { unread: true }) : undefined;
      }
      const plan = type === "plan" && nonEmpty(item.text);
      if (plan && plan.trim() && nonEmpty(payload.turn_id ?? payload.turnId)) {
        const id = `codex-proposed-plan:${at}`;
        return entry([{ type: "call", id, name: "ExitPlanMode", input: { plan } }, { type: "result", id, output: "", error: false }], { plan: true });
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
