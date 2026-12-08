// Conversations started outside hapi, read from Claude Code's and Codex's own transcript files. Their file
// formats stay in this module; hapi's own line schema and Codex converter (bundled by build.ts) read them,
// and the messages come out in hapi's shapes for conversation.ts.
import { randomUUID } from "node:crypto";
import { watch as watchFile, type FSWatcher } from "node:fs";
import { open, readdir, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createCodexEventConverter, RawJSONLinesSchema, unwrapClaudePastedText } from "../build/hapi-cli.js";
import { hasUnreadMessageContent } from "../build/hapi-chat.js";
import { displayedClaudeAttachments } from "./claude-attachments.ts";
import { listedName, pendingPrompt, roster, type PendingPrompt, type Roster } from "./claude.ts";
import type { SessionActivity } from "./conversation.ts";
import type { Agent } from "./config.ts";

/** A conversation as the list shows it. Titles are untrusted text. */
export interface Conversation {
  agent: Agent;
  id: string;
  title: string;
  folder: string;
  lastWriteAt: number; // ms
  replyRevision: number; // byte position of the latest readable agent output, or zero
  running: boolean; // Claude Code: in its list of running sessions; Codex: see codexRuns
  busy: boolean; // working now
  blocked: boolean; // Claude Code: a prompt waits for an answer in its own terminal
  asking: boolean; // Claude Code asks for a reply, or Codex has an unanswered synchronous question
  question?: string; // what it asks: Codex's question call id, bounded, or the position of Claude Code's asking reply
  terminal: boolean; // Claude Code: running interactively in a terminal, which alone takes its input
}

export interface Transcript extends Conversation {
  prompt?: PendingPrompt;
  listedName?: ReturnType<typeof listedName>; // Claude Code: its name in Claude Code's list, from the same list read
  startedAt: number;
  messages: unknown[]; // hapi-shaped, oldest first
  before: TranscriptPosition | null;
}

/** The first source record kept by the newer page and where that page began decoding. */
export interface TranscriptPosition { at: number; start: number }

const MESSAGES_SHOWN = 200;
const WINDOW = 256 * 1024; // bytes read from each end for a folder and title (hapi's own), and the first tail read
const BATCH = 256 * 1024; // bytes decoded at a time, so a long read holds one batch and the page it keeps, not all its lines
const CODEX_RECENT = 60_000;
const CODEX_TURN = 15 * 60_000;
const TRANSCRIPT_RETRY = 3_000; // ms between looks for a watched transcript that does not exist yet
export const CODEX_ASKING = 3 * 24 * 60 * 60_000; // how far back an unlisted Codex conversation's question still counts
/** Claude Code's and Codex's conversation ids, the only names of a transcript the screen may give. */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLLOUT = new RegExp(`(?:^|/)rollout-[^/]*-(${CONVERSATION_ID.source.slice(1, -1)})\\.jsonl$`);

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

interface Line { at: number; text: string }

/**
 * The nonblank lines in bytes [start, end), each with its byte offset, read BATCH bytes at a time. A nonzero `start`
 * drops everything through the first newline, even a line that begins at `start`; a last line without a newline is
 * kept. A line that spans batches is joined as bytes before it is decoded, so a character split between them survives.
 */
async function* lineBatches(handle: FileHandle, start: number, end: number): AsyncGenerator<Line[]> {
  const buffer = Buffer.allocUnsafe(Math.max(0, Math.min(BATCH, end - start)));
  const partial: Buffer[] = [];
  let skipping = start > 0, at = start;
  for (let pos = start; pos < end;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - pos), pos);
    if (!bytesRead) break;
    const bytes = buffer.subarray(0, bytesRead), batch: Line[] = [];
    for (let from = 0; from < bytesRead;) {
      const newline = bytes.indexOf(10, from);
      if (newline < 0) {
        if (!skipping) partial.push(Buffer.from(bytes.subarray(from)));
        break;
      }
      if (!skipping && pos + newline > at)
        batch.push({ at, text: partial.length ? Buffer.concat([...partial, bytes.subarray(from, newline)]).toString() : bytes.toString("utf8", from, newline) });
      skipping = false;
      partial.length = 0;
      from = newline + 1;
      at = pos + from;
    }
    pos += bytesRead;
    if (batch.length) yield batch;
  }
  if (partial.length) yield [{ at, text: Buffer.concat(partial).toString() }];
}

/** All of `lineBatches` at once, for the bounded windows read for a title or a turn. */
async function lines(path: string, start: number, end: number) {
  const handle = await open(path, "r");
  try {
    const found: Line[] = [];
    for await (const batch of lineBatches(handle, start, end)) for (const line of batch) found.push(line);
    return found;
  } finally { await handle.close(); }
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
  return folder ? { folder, startedAt, title: oneLine(title, 200) } : undefined;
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

type CodexTurn = "working" | "idle" | { question: string };
// A Codex conversation runs while its rollout was written in the last minute, or, while its turn is open, in the last
// 15 minutes: a long command writes nothing until it ends.
const codexRuns = (file: File, turn?: CodexTurn) =>
  file.agent === "codex" && Date.now() - file.mtime < (turn === "working" ? CODEX_TURN : CODEX_RECENT);

function conversation(file: File, about: { folder: string; title: string }, running: Roster, replyRevision: number, turn?: CodexTurn): Conversation {
  const live = file.agent === "claude" ? running.get(file.id) : undefined;
  const runs = codexRuns(file, turn);
  return { agent: file.agent, id: file.id, title: oneLine(live?.name || about.title, 200), folder: about.folder, lastWriteAt: file.mtime, replyRevision,
    running: !!live || runs, busy: !!live?.busy || (runs && turn === "working"),
    blocked: !!live?.blocked, asking: !!live?.asking || typeof turn === "object", terminal: !!live?.terminal,
    ...(typeof turn === "object" ? { question: turn.question } : live?.asking && replyRevision ? { question: claudeAsk(replyRevision) } : {}) };
}

// The position of Claude Code's latest reply names the reply that asks. Only its next reply changes it: Claude Code
// also appends titles, costs, modes and summaries to an idle transcript.
const claudeAsk = (replyRevision: number) => `reply:${replyRevision}`;
/** The longest `Conversation.question`: a Codex call id is cut to it, and a Claude Code reply's name is shorter. */
export const QUESTION_LENGTH = 200;

/**
 * `dismissed` is the question the user said no longer needs them, or undefined; asking only that, the conversation is
 * idle. Every status of a conversation outside hapi comes from here, so none skips the user's choice.
 */
export function conversationActivity(conversation: Conversation, dismissed: string | undefined): SessionActivity {
  if (conversation.blocked) return { status: "blocked" };
  const asking = conversation.asking && (conversation.question === undefined || conversation.question !== dismissed);
  if (conversation.agent === "codex" && asking) return { status: "waiting", asking: true };
  if (conversation.busy) return { status: "running" };
  return { status: conversation.running || conversation.agent === "codex" ? "idle" : "stopped", ...(asking ? { asking: true } : {}) };
}

// A sidebar refresh can pass many older transcripts looking for one workspace. Keep only their
// display metadata between listings. The Claude Code roster is applied anew on every request.
type Description = Awaited<ReturnType<typeof describe>>;
let descriptions = new Map<string, { size: number; mtime: number; indexedTitle?: string; about: Description; turn?: CodexTurn; replyRevision?: number }>();

/**
 * The `limit` most recently written conversations whose folder `accept`s, plus older pins, newest first. `live` holds the
 * other conversations that may be running, in any folder: Claude Code's running ones, recently written Codex ones and
 * Codex ones from the last 3 days that ask the user something.
 * Throws nothing; `warning` says when Claude Code could not say which of its conversations run.
 */
export async function list(claudePath: string, limit: number, accept: (folder: string) => boolean, isPinned: (agent: Agent, id: string) => boolean) {
  const [claude, codex, titles, running] = await Promise.all([claudeFiles(), codexFiles(), codexTitles(),
    roster(claudePath).then((map) => ({ map }), () => ({ map: new Map(), failed: true }))]);
  const conversations: Conversation[] = [], live: Conversation[] = [];
  const scanned: typeof descriptions = new Map();
  const older = new Set<string>();
  for (const file of [...claude, ...codex].sort((a, b) => b.mtime - a.mtime)) {
    const listable = conversations.length < limit || isPinned(file.agent, file.id);
    // A Codex conversation waiting for an answer stops writing, so one from the last 3 days is read for its turn.
    const mayRun = file.agent === "claude" ? running.map.has(file.id) : Date.now() - file.mtime < CODEX_ASKING;
    if (!listable) older.add(`${file.agent}:${file.id}`);
    if (!listable && !mayRun) continue;
    const cached = descriptions.get(file.path), indexedTitle = titles.get(file.id);
    const entryMetadata = cached && cached.size === file.size && cached.mtime === file.mtime && cached.indexedTitle === indexedTitle
      ? cached : { size: file.size, mtime: file.mtime, indexedTitle, about: await describe(file, titles).catch(() => undefined) };
    const { about } = entryMetadata;
    if (!about) continue;
    scanned.set(file.path, entryMetadata);
    const accepted = listable && accept(about.folder);
    if (!accepted && !mayRun) continue;
    if (file.agent === "codex") entryMetadata.turn ??= await codexTurn(file).catch(() => undefined);
    const readReply = async () => entryMetadata.replyRevision ??= await messagePage(file, { bodies: false }).then((page) => page.replyRevision, () => undefined);
    if (!accepted) {
      // Only an asking Claude Code conversation needs its reply here, to tell whether the user set that reply aside.
      if (file.agent === "claude" || codexRuns(file, entryMetadata.turn) || typeof entryMetadata.turn === "object")
        live.push(conversation(file, about, running.map, running.map.get(file.id)?.asking ? await readReply() ?? 0 : 0, entryMetadata.turn));
      continue;
    }
    await readReply();
    conversations.push(conversation(file, about, running.map, entryMetadata.replyRevision ?? 0, entryMetadata.turn));
  }
  descriptions = scanned;
  return { conversations, live, older, ...("failed" in running ? { warning: "Claude Code could not say which of its conversations are running (claude agents --json failed)." } : {}) };
}

/** One conversation and its newest visible messages, or nothing when it has no transcript. */
export async function read(claudePath: string, agent: Agent, id: string, attachmentRoot: string): Promise<Transcript | undefined> {
  const asked: Promise<Roster> = agent === "claude" ? roster(claudePath).catch(() => new Map()) : Promise.resolve(new Map());
  const file = await find(agent, id);
  const about = file && await describe(file, agent === "codex" ? await codexTitles() : new Map());
  if (!file || !about) return;
  const page = await messagePage(file, { attachmentRoot });
  const running = await asked;
  const listed = conversation(file, about, running, page.replyRevision, agent === "codex" ? await codexTurn(file) : undefined);
  const prompt = listed.blocked ? await pendingPrompt(id, running.get(id), claudeQuestionTurn(page.messages)) : undefined;
  return { ...listed, prompt, listedName: listedName(running, id), startedAt: about.startedAt, ...page };
}

/** Read older messages from the checked conversation without consulting live agent state. */
export async function readHistory(agent: Agent, id: string, before: TranscriptPosition, attachmentRoot: string) {
  const file = await find(agent, id);
  const about = file && await describe(file, new Map());
  if (!file || !about || before.at >= file.size) return;
  return { folder: about.folder, ...await messagePage(file, { before, attachmentRoot }) };
}

// Codex can buffer a final reply until a later record confirms it. An older page
// includes the boundary record to recover replies from outside the newer decode window.
// Each window is decoded a batch at a time into a PageTail, so memory follows the page, not the window.
// Without `bodies` (a listing, which needs only the reply revision), the page keeps no message content.
async function messagePage(file: File, { before, attachmentRoot, bodies = true }: { before?: TranscriptPosition; attachmentRoot?: string; bodies?: boolean } = {}) {
  const cutoff = before?.at ?? file.size;
  const end = before && file.agent === "codex" ? await lineEnd(file, cutoff) : cutoff;
  const handle = await open(file.path, "r");
  try {
    let start = cutoff, decodedFrom = cutoff, page = new PageTail(bodies);
    for (let window = WINDOW; start > 0 && page.count <= MESSAGES_SHOWN; window *= 2) {
      const from = start = Math.max(0, cutoff - window);
      let first: number | undefined;
      const range = (to: number) => lineBatches(handle, from, to);
      const decoded = (async function* () {
        for await (const batch of range(end)) { first ??= batch[0].at; yield batch; }
      })();
      const tail = page = new PageTail(bodies);
      if (file.agent === "claude") await claudeMessages(decoded, (message) => tail.add(message), attachmentRoot);
      else {
        await codexMessages(decoded, range, (message) => {
          if (!before || message.source < cutoff) return tail.add(message);
          // A mirror produces a semantic message at the boundary itself and was
          // already counted. Only recover raw replies the newer decode could not see.
          if (message.position <= before.start) return tail.add({ ...message, source: message.position - 1 });
        }, !before);
      }
      decodedFrom = first ?? cutoff;
    }
    const { messages, replyRevision, earlier } = page.page();
    // Usage records do not flush Codex's buffered replies. Put the cursor at
    // the first visible action when leading usage records precede that action.
    const at = messages.find((message) => !message.contextOnly)?.source ?? messages[0]?.source;
    return { replyRevision, messages, before: (start > 0 || earlier) && at > 0 ? { at, start: Math.min(decodedFrom, at) } : null };
  } finally { await handle.close(); }
}

/**
 * The newest page of one decode, kept as its messages arrive: the last MESSAGES_SHOWN, and before them the rest of the
 * first one's source record, because one Codex record can emit several messages and they stay on one side of the cursor.
 * Older messages are dropped in steps, so it holds at most about twice a page.
 */
class PageTail {
  count = 0; // messages decoded
  private kept: PageEntry[] = [];
  private bodies: boolean;
  constructor(bodies: boolean) { this.bodies = bodies; }

  add(message: TranscriptMessage): PageEntry {
    const entry = { message: this.bodies ? message : { ...message, content: null }, unread: hasUnreadMessageContent(message.content) };
    this.count++;
    if (this.kept.push(entry) >= 2 * MESSAGES_SHOWN) this.kept.splice(0, this.first());
    return entry;
  }

  // A later message only moves the page's first record forward, so dropping what lies before it now loses nothing.
  private first() {
    let first = Math.max(0, this.kept.length - MESSAGES_SHOWN);
    while (first > 0 && this.kept[first - 1].message.source === this.kept[first].message.source) first--;
    return first;
  }

  page() {
    const shown = this.kept.slice(this.first());
    return { messages: shown.map((entry) => entry.message), replyRevision: shown.findLast((entry) => entry.unread)?.message.position ?? 0,
      earlier: this.count > shown.length };
  }
}
interface PageEntry { message: TranscriptMessage; unread: boolean }

async function lineEnd(file: File, offset: number) {
  const handle = await open(file.path, "r");
  const buffer = Buffer.alloc(16 * 1024);
  try {
    for (let at = offset; at < file.size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, file.size - at), at);
      if (!bytesRead) return at;
      const newline = buffer.subarray(0, bytesRead).indexOf(10);
      if (newline >= 0) return at + newline + 1;
      at += bytesRead;
    }
    return file.size;
  } finally { await handle.close(); }
}

// A repeated AskUserQuestion has a new tool-use id even when its wording is identical.
// For questions shown only in the job file, use the latest assistant message as the turn.
function claudeQuestionTurn(messages: TranscriptMessage[]) {
  let latestAssistant: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i].content as ReturnType<typeof projectClaude>;
    if (latestAssistant && entry.role === "user") break;
    const line = entry.content;
    if (line.type !== "output" || line.data?.type !== "assistant") continue;
    latestAssistant ??= messages[i].id;
    const parts = line.data.message?.content;
    const ask = Array.isArray(parts) && parts.findLast((part: any) => part?.type === "tool_use" && part.name === "AskUserQuestion");
    if (ask?.id) return String(ask.id);
  }
  return latestAssistant;
}

/** The folder for a resume and the transcript turn needed to check a direct Claude reply. */
export async function claudeSendContext(id: string, answering: boolean) {
  const file = await find("claude", id);
  const about = file && await describe(file, new Map());
  if (!file || !about) return;
  return { folder: about.folder, questionTurn: answering ? claudeQuestionTurn((await messagePage(file)).messages) : undefined };
}

/** Calls `onChange` when the transcript watch starts, or when the transcript appears, and on later writes, until the returned stop. */
export async function watch(agent: Agent, id: string, onChange: () => void) {
  let stopped = false, watcher: FSWatcher | undefined, timer: NodeJS.Timeout | undefined;
  // A conversation just started may have no transcript yet: it is looked for again until it appears.
  const start = async () => {
    const file = await find(agent, id).catch(() => undefined);
    if (stopped) return;
    try {
      if (file) watcher = watchFile(file.path, onChange).on("error", () => {});
    } catch { /* It went away before the watch started. */ }
    if (!watcher) { timer = setTimeout(start, TRANSCRIPT_RETRY); return; }
    // The transcript may have appeared or changed before the watch could start.
    onChange();
  };
  await start();
  return () => { stopped = true; clearTimeout(timer); watcher?.close(); };
}

// hapi's reader of a Claude Code transcript (cli/src/claude/utils/sessionScanner.ts and followClaudeSavedSession in
// cli/src/modules/common/claudeSessions.ts): the root chat's user and assistant lines, once each.
const INJECTED = ["<task-notification>", "<command-name>", "<local-command-caveat>", "<system-reminder>"];
interface TranscriptMessage { position: number; source: number; contextOnly?: boolean; id: string; localId: null; createdAt: number; content: unknown }
async function claudeMessages(found: AsyncIterable<Line[]>, add: (message: TranscriptMessage) => void, attachmentRoot?: string) {
  const seen = new Set<string>();
  for await (const batch of found) for (const { at, text } of batch) {
    let raw = parse(text);
    const queued = raw?.attachment;
    // A prompt typed during a turn is stored as a queued command.
    if (raw?.type === "attachment" && queued?.type === "queued_command" && queued.origin?.kind === "human" && queued.commandMode === "prompt"
      && queued.humanTurn === true && typeof queued.prompt === "string")
      raw = { ...raw, type: "user", uuid: queued.source_uuid ?? raw.uuid, message: { role: "user", content: queued.prompt } };
    // The schema picks its case by `type`, so no other line parses as either. Skipping the parse of the others keeps a
    // long read's garbage, and its peak memory, down.
    if (raw?.type !== "user" && raw?.type !== "assistant") continue;
    const parsed = RawJSONLinesSchema.safeParse(raw);
    const body = parsed.success ? parsed.data : undefined;
    if (!body || (body.type !== "user" && body.type !== "assistant") || body.isSidechain || body.isMeta || body.isCompactSummary || seen.has(body.uuid)) continue;
    seen.add(body.uuid);
    add({ position: at + 1, source: at, id: body.uuid, localId: null, createdAt: Date.parse(body.timestamp) || 0, content: projectClaude(body, attachmentRoot) });
  }
}

// hapi's projectClaudeSessionMessage (cli/src/api/apiSession.ts, which does not bundle on its own): text a person
// typed is a user message, any other line is the agent's output.
function projectClaude(body: any, attachmentRoot?: string) {
  const content = body.message?.content;
  const parts = Array.isArray(content) ? content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text) : [];
  const typed = body.type !== "user" ? null : typeof content === "string" ? content : parts.length ? parts.join("\n") : null;
  if (typed === null || INJECTED.some((prefix) => typed.trimStart().startsWith(prefix)))
    return { role: "agent", content: { type: "output", data: body }, meta: { sentFrom: "cli" } };
  const text = unwrapClaudePastedText(typed);
  const displayed = attachmentRoot ? displayedClaudeAttachments(attachmentRoot, text) : undefined;
  return { role: "user", content: { type: "text", text: displayed?.text ?? text },
    meta: displayed ? { sentFrom: "webapp", screenAttachment: displayed.attachment } : { sentFrom: "cli" } };
}

// Walk the newest turn backwards. An output encountered after a question answers only that call.
async function codexTurn(file: File): Promise<CodexTurn> {
  const answered = new Set<string>();
  let sawUserMessage = false;
  let end = file.size, size = WINDOW;
  while (end > 0) {
    const start = Math.max(0, end - size);
    const tail = await lines(file.path, start, end);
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
    if (tail.length) { end = tail[0].at; size = WINDOW; }
    else size *= 2; // One line spans the entire window.
  }
  return sawUserMessage ? "working" : "idle";
}

// hapi's Codex converter, as its local launcher sends it on (cli/src/codex/codexLocalLauncher.ts): a proposed plan
// becomes a plan tool call. Ids come from the line's place in the file, so they stay the same across reads.
// `found` is the window and `replay(to)` reads it again up to byte `to`; `emit` returns the kept entry of a message it keeps.
async function codexMessages(found: AsyncIterable<Line[]>, replay: (to: number) => AsyncIterable<Line[]>,
  emit: (message: TranscriptMessage) => PageEntry | undefined, latest: boolean) {
  const convert = createCodexEventConverter();
  const responsePositions = new Map<string, number>(), generatedIdPrefix = randomUUID();
  let last = { at: 0, createdAt: 0 }, lastEntry: PageEntry | undefined, lastUnread: PageEntry | undefined;
  const push = (message: TranscriptMessage) => {
    lastEntry = emit(message);
    if (lastEntry?.unread) lastUnread = lastEntry;
  };
  const add = (actions: any[], prefix: number | string) => actions.forEach((action, index) => {
    const message = action.message, { at, createdAt } = last;
    const origin = message?.type === "message" ? responsePositions.get(message.id) : undefined;
    const position = origin ?? at + 1;
    const id = origin === undefined ? `${prefix}:${index}` : `response:${origin}`;
    if (action.type === "user-message")
      push({ position, source: at, id, localId: null, createdAt, content: { role: "user", content: { type: "text", text: action.message }, meta: { sentFrom: "cli" } } });
    if (action.type !== "agent-message") return;
    const callId = `codex-proposed-plan:${id}`;
    const data = message.type !== "proposed_plan" ? [message] : [{ type: "tool-call", name: "ExitPlanMode", callId, input: { plan: message.plan } },
      { type: "tool-call-result", callId, output: null }];
    data.forEach((entry, part) => push({ position, source: at, ...(entry.type === "token_count" ? { contextOnly: true } : {}), id: `${id}:${part}`, localId: null, createdAt,
      content: { role: "agent", content: { type: "codex", data: { ...entry, id: `${id}:${part}` } }, meta: { sentFrom: "cli" } } }));
  });
  const recordAt = (line: Line) => {
    const raw = parse(line.text);
    // The converter carries a response item's id through buffering, including a flush on
    // user input. Supply the otherwise-generated id here so its source byte stays known.
    if (raw?.type === "response_item" && raw.payload?.type === "message" && raw.payload.role === "assistant") {
      if (typeof raw.payload.id !== "string" || !raw.payload.id) raw.payload.id = `${generatedIdPrefix}:${line.at}`;
      responsePositions.set(raw.payload.id, line.at + 1);
    }
    return raw;
  };
  let possibleMirror: { at: number; flushedBefore: number; reply: PageEntry | undefined } | undefined;
  for await (const batch of found) for (const line of batch) {
    const raw = recordAt(line);
    last = { at: line.at, createdAt: Date.parse(raw?.timestamp) || 0 };
    const actions = convert(raw);
    add(actions, line.at);
    if (responsePositions.size && raw?.type === "event_msg" && actions.at(-1)?.message?.type === "message" &&
        (raw.payload?.type === "agent_message" || raw.payload?.type === "item_completed")) {
      possibleMirror = { at: line.at, flushedBefore: actions.length - 1, reply: lastEntry };
    }
  }
  // Only finalize at the live end. At a history boundary a later record may
  // already have flushed these buffered replies on the next page.
  if (!latest) return;
  add(convert.finalize(), `${last.at}:end`);
  if (possibleMirror?.reply && possibleMirror.reply === lastUnread) {
    // At the preceding EOF the converter would show all buffered finals, in order. A
    // semantic event flushes the ones before its match, then emits the semantic copy.
    // If it instead flushed them all, this is a new reply, even if its text repeats.
    const prefix = createCodexEventConverter();
    for await (const batch of replay(possibleMirror.at)) for (const line of batch) prefix(recordAt(line));
    const matched = prefix.finalize()[possibleMirror.flushedBefore];
    possibleMirror.reply.message.position = responsePositions.get(matched?.message.id) ?? possibleMirror.at + 1;
  }
}
