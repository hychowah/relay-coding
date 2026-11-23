// Conversations started outside hapi, read from Claude Code's and Codex's own transcript files. Their file
// formats stay in this module; hapi's own line schema and Codex converter (bundled by build.ts) read them,
// and the messages come out in hapi's shapes for conversation.ts.
import { execFile } from "node:child_process";
import { watch as watchFile } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createCodexEventConverter, RawJSONLinesSchema, unwrapClaudePastedText } from "../build/hapi-cli.js";
import type { Agent } from "./config.ts";

/** A conversation as the list shows it. Titles are untrusted text. */
export interface Conversation {
  agent: Agent;
  id: string;
  title: string;
  folder: string;
  lastWriteAt: number; // ms
  running: boolean; // Claude Code: in its list of background conversations; Codex: written in the last minute
  busy: boolean; // working now; for Codex, read only with its messages
  blocked: boolean; // Claude Code: waiting for input in its own terminal
}

export interface Transcript extends Conversation {
  startedAt: number;
  messages: unknown[]; // hapi-shaped, oldest first
  earlier: boolean; // the file has older messages than these
}

const MESSAGES_SHOWN = 200;
const WINDOW = 256 * 1024; // bytes read from each end for a folder and title (hapi's own), and the first tail read
const CODEX_RECENT = 60_000;
/** Claude Code's and Codex's conversation ids, the only names of a transcript the screen may give. */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLLOUT = new RegExp(`(?:^|/)rollout-[^/]*-(${CONVERSATION_ID.source.slice(1, -1)})\\.jsonl$`);
const run = promisify(execFile);

// The tools' own locations.
const claudeProjects = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
const codexHome = () => process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");

interface File { agent: Agent; id: string; path: string; mtime: number; size: number }
const info = async (agent: Agent, id: string, path: string): Promise<File | undefined> =>
  stat(path).then(({ mtimeMs, size }) => ({ agent, id, path, mtime: mtimeMs, size }), () => undefined);

/** Root Claude Code transcripts; subagent logs are a level deeper. */
async function claudeFiles(): Promise<File[]> {
  const root = claudeProjects();
  const projects = await readdir(root).catch(() => []);
  return present((await Promise.all(projects.map(async (project) => (await readdir(join(root, project)).catch(() => []))
    .filter((name) => name.endsWith(".jsonl") && CONVERSATION_ID.test(name.slice(0, -6)))
    .map((name) => info("claude", name.slice(0, -6), join(root, project, name)))))).flat());
}

/** Codex rollouts. */
async function codexFiles(): Promise<File[]> {
  const root = join(codexHome(), "sessions");
  return present((await readdir(root, { recursive: true }).catch(() => [] as string[]))
    .map((name) => [name, ROLLOUT.exec(name)?.[1]]).filter(([, id]) => id).map(([name, id]) => info("codex", id!, join(root, name!))));
}

/** The files that still exist, newest first. */
const present = async (files: Promise<File | undefined>[]) =>
  (await Promise.all(files)).filter((file) => file !== undefined).sort((a, b) => b.mtime - a.mtime);

/** The newest file of a conversation whose id the caller has checked. */
async function find(agent: Agent, id: string) {
  if (agent === "codex") return (await codexFiles()).find((file) => file.id === id);
  const root = claudeProjects();
  return (await present((await readdir(root).catch(() => [])).map((project) => info(agent, id, join(root, project, `${id}.jsonl`)))))[0];
}

/** The file's whole lines from byte `start`, each with its byte offset; a line cut by `start` is dropped. */
async function lines(path: string, start: number, end: number) {
  const handle = await open(path, "r");
  const buffer = Buffer.alloc(Math.max(0, end - start));
  try { await handle.read(buffer, 0, buffer.length, start); } finally { await handle.close(); }
  const found: { at: number; text: string }[] = [];
  let from = start ? buffer.indexOf(10) + 1 : 0;
  if (start && !from) return found;
  while (from < buffer.length) {
    let next = buffer.indexOf(10, from);
    if (next < 0) next = buffer.length;
    if (next > from) found.push({ at: start + from, text: buffer.toString("utf8", from, next) });
    from = next + 1;
  }
  return found;
}
const parse = (text: string): any => { try { return JSON.parse(text); } catch { return undefined; } };
const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** A conversation's folder, start and title, as hapi's own lists read them; none for a subagent's. */
async function describe(file: File, codexTitles: Map<string, string>) {
  const head = await lines(file.path, 0, Math.min(file.size, WINDOW));
  let folder = "", startedAt = 0, prompt = "", title = "";
  if (file.agent === "codex") {
    for (const { text } of head) {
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
    title = codexTitles.get(file.id) || prompt.slice(0, 80) || basename(folder);
  } else {
    // A title line anywhere in the two windows, the last one winning; else the first prompt (hapi claudeSessions.ts).
    const tail = file.size > WINDOW ? await lines(file.path, file.size - WINDOW, file.size) : [];
    for (const { text } of [...head, ...tail]) {
      if (!/"(ai-title|custom-title|summary|user)"/.test(text) && folder) continue;
      const record = parse(text);
      if (record?.isSidechain === true) return;
      folder ||= typeof record?.cwd === "string" ? record.cwd : "";
      startedAt ||= Date.parse(record?.timestamp) || 0;
      if (record?.type === "ai-title" && typeof record.aiTitle === "string") title = record.aiTitle;
      if (record?.type === "custom-title" && typeof record.customTitle === "string") title = record.customTitle;
      if (record?.type === "summary" && typeof record.summary === "string") title ||= record.summary;
      const content = record?.message?.content;
      const said = record?.type !== "user" || record.isMeta || record.isCompactSummary ? "" : typeof content === "string" ? content
        : Array.isArray(content) ? content.map((part: any) => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("\n") : "";
      if (said.trim() && !said.trim().startsWith("<")) prompt ||= said.trim();
    }
    title ||= prompt || "Claude conversation";
  }
  return folder ? { folder, startedAt, title } : undefined;
}

/** Codex's own conversation names, the latest for each id. */
async function codexTitles() {
  const titles = new Map<string, string>();
  const index = await readFile(join(codexHome(), "session_index.jsonl"), "utf8").catch(() => "");
  const latest = new Map<string, string>();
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

// `claude agents` takes about half a second, and a shown conversation is read again at each write of its transcript.
const RUNNING_FRESH = 5_000; // ms
type Running = Map<string, { name: string; busy: boolean; blocked?: boolean }>;
let lastRunning: { at: number; answer: Promise<Running> } | undefined;

/**
 * Claude Code's running background conversations, by id, from its own list (as hapi cli/src/claude/existing.ts
 * reads it). Callers share one call, and its answer for RUNNING_FRESH; a failed call is not kept.
 */
function claudeRunning(claudePath: string): Promise<Running> {
  if (!lastRunning || Date.now() - lastRunning.at >= RUNNING_FRESH) {
    const entry = { at: Date.now(), answer: askClaude(claudePath) };
    lastRunning = entry;
    entry.answer.catch(() => { if (lastRunning === entry) lastRunning = undefined; });
  }
  return lastRunning.answer;
}

async function askClaude(claudePath: string) {
  const { stdout } = await run(claudePath, ["agents", "--json"], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
  const running: Running = new Map();
  for (const agent of JSON.parse(stdout)) {
    if (agent?.kind !== "background" || typeof agent.sessionId !== "string" || !Number.isInteger(agent.pid)) continue;
    try { process.kill(agent.pid, 0); } catch { continue; }
    running.set(agent.sessionId, { name: typeof agent.name === "string" ? agent.name : "", busy: agent.status === "busy",
      blocked: agent.state === "blocked" });
  }
  return running;
}

function conversation(file: File, about: { folder: string; title: string }, running: Running): Conversation {
  const live = file.agent === "claude" ? running.get(file.id) : Date.now() - file.mtime < CODEX_RECENT ? { name: "", busy: false } : undefined;
  return { agent: file.agent, id: file.id, title: oneLine(live?.name || about.title, 200), folder: about.folder,
    lastWriteAt: file.mtime, running: !!live, busy: !!live?.busy, blocked: !!live?.blocked };
}

/**
 * The `limit` most recently written conversations whose folder `accept`s, newest first. Throws nothing;
 * `warning` says when Claude Code could not say which of its conversations run.
 */
export async function list(claudePath: string, limit: number, accept: (folder: string) => boolean = () => true) {
  const [claude, codex, titles, running] = await Promise.all([claudeFiles(), codexFiles(), codexTitles(),
    claudeRunning(claudePath).then((map) => ({ map }), () => ({ map: new Map(), failed: true }))]);
  const conversations: Conversation[] = [];
  for (const file of [...claude, ...codex].sort((a, b) => b.mtime - a.mtime)) {
    if (conversations.length >= limit) break;
    const about = await describe(file, titles).catch(() => undefined);
    if (about && accept(about.folder)) conversations.push(conversation(file, about, running.map));
  }
  return { conversations, ...("failed" in running ? { warning: "Claude Code could not say which of its conversations are running (claude agents --json failed)." } : {}) };
}

/** One conversation and its newest visible messages, or nothing when it has no transcript. */
export async function read(claudePath: string, agent: Agent, id: string): Promise<Transcript | undefined> {
  const asked = agent === "claude" ? claudeRunning(claudePath).catch(() => new Map()) : Promise.resolve(new Map());
  const file = await find(agent, id);
  const about = file && await describe(file, agent === "codex" ? await codexTitles() : new Map());
  if (!file || !about) return;
  // Read the tail, twice as much each time, until it holds enough messages or the whole file.
  let start = file.size, read: { messages: unknown[]; turnOpen?: boolean } = { messages: [] };
  for (let window = WINDOW; start > 0 && read.messages.length < MESSAGES_SHOWN; window *= 2) {
    start = Math.max(0, file.size - window);
    const found = await lines(file.path, start, file.size);
    read = agent === "claude" ? { messages: claudeMessages(found) } : codexMessages(found);
  }
  const listed = conversation(file, about, await asked);
  return { ...listed, ...(agent === "codex" ? { busy: listed.running && !!read.turnOpen } : {}), startedAt: about.startedAt,
    messages: read.messages.slice(-MESSAGES_SHOWN), earlier: start > 0 || read.messages.length > MESSAGES_SHOWN };
}

/** Calls `onChange` when the conversation's transcript changes, until the returned stop; nothing when there is none. */
export async function watch(agent: Agent, id: string, onChange: () => void) {
  const file = await find(agent, id);
  if (!file) return;
  const watcher = watchFile(file.path, onChange).on("error", () => {});
  return () => watcher.close();
}

// hapi's reader of a Claude Code transcript (cli/src/claude/utils/sessionScanner.ts and followClaudeSavedSession in
// cli/src/modules/common/claudeSessions.ts): the root chat's user and assistant lines, once each.
const INJECTED = ["<task-notification>", "<command-name>", "<local-command-caveat>", "<system-reminder>"];
function claudeMessages(found: { text: string }[]) {
  const seen = new Set<string>(), messages: unknown[] = [];
  for (const { text } of found) {
    let raw = parse(text);
    const queued = raw?.attachment;
    // A prompt typed during a turn is stored as a queued command.
    if (raw?.type === "attachment" && queued?.type === "queued_command" && queued.origin?.kind === "human" && queued.commandMode === "prompt"
      && queued.humanTurn === true && typeof queued.prompt === "string")
      raw = { ...raw, type: "user", uuid: queued.source_uuid ?? raw.uuid, message: { role: "user", content: queued.prompt } };
    const parsed = RawJSONLinesSchema.safeParse(raw);
    const body = parsed.success ? parsed.data : undefined;
    if (!body || (body.type !== "user" && body.type !== "assistant") || body.isSidechain || body.isMeta || body.isCompactSummary || seen.has(body.uuid)) continue;
    seen.add(body.uuid);
    messages.push({ id: body.uuid, localId: null, createdAt: Date.parse(body.timestamp) || 0, content: projectClaude(body) });
  }
  return messages;
}

// hapi's projectClaudeSessionMessage (cli/src/api/apiSession.ts, which does not bundle on its own): text a person
// typed is a user message, any other line is the agent's output.
function projectClaude(body: any) {
  const content = body.message?.content;
  const parts = Array.isArray(content) ? content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text) : [];
  const typed = body.type !== "user" ? null : typeof content === "string" ? content : parts.length ? parts.join("\n") : null;
  return typed !== null && !INJECTED.some((prefix) => typed.trimStart().startsWith(prefix))
    ? { role: "user", content: { type: "text", text: unwrapClaudePastedText(typed) }, meta: { sentFrom: "cli" } }
    : { role: "agent", content: { type: "output", data: body }, meta: { sentFrom: "cli" } };
}

// hapi's Codex converter, as its local launcher sends it on (cli/src/codex/codexLocalLauncher.ts): a proposed plan
// becomes a plan tool call. Ids come from the line's place in the file, so they stay the same across reads.
// `turnOpen`: the newest turn has not completed, been aborted or failed.
const TURN_ENDS = ["task_complete", "turn_aborted", "task_failed"];
function codexMessages(found: { at: number; text: string }[]) {
  const convert = createCodexEventConverter(), messages: unknown[] = [];
  let turnOpen = false, last = { at: 0, createdAt: 0 };
  const add = (actions: any[], at: number | string, createdAt: number) => actions.forEach((action, index) => {
    const id = `${at}:${index}`, message = action.message;
    if (action.type === "user-message")
      messages.push({ id, localId: null, createdAt, content: { role: "user", content: { type: "text", text: action.message }, meta: { sentFrom: "cli" } } });
    if (action.type !== "agent-message") return;
    const callId = `codex-proposed-plan:${id}`;
    const data = message.type !== "proposed_plan" ? [message] : [{ type: "tool-call", name: "ExitPlanMode", callId, input: { plan: message.plan } },
      { type: "tool-call-result", callId, output: null }];
    data.forEach((entry, part) => messages.push({ id: `${id}:${part}`, localId: null, createdAt,
      content: { role: "agent", content: { type: "codex", data: { ...entry, id: `${id}:${part}` } }, meta: { sentFrom: "cli" } } }));
  });
  for (const { at, text } of found) {
    const raw = parse(text), event = raw?.type === "event_msg" ? raw.payload?.type : undefined;
    if (event === "task_started" || event === "user_message") turnOpen = true;
    if (TURN_ENDS.includes(event)) turnOpen = false;
    last = { at, createdAt: Date.parse(raw?.timestamp) || 0 };
    add(convert(raw), at, last.createdAt);
  }
  // A last answer the converter still holds, as at the end of hapi's own reading.
  add(convert.finalize(), `${last.at}:end`, last.createdAt);
  return { messages, turnOpen };
}
