// Claude Code's and Codex's conversations, read from their own transcript files: the list, a page of
// entries from the end, a conversation's status and watches. Each tool's file format stays in its own module
// (claude-transcript.ts, codex-transcript.ts), which decodes its records into blocks.ts entries.
import { watch as watchFile, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { Entry } from "./blocks.ts";
import * as claudeTranscript from "./claude-transcript.ts";
import { listedName, pendingPrompt, roster, type PendingPrompt, type Roster } from "./claude.ts";
import * as codexTranscript from "./codex-transcript.ts";
import type { Agent } from "./config.ts";
import { lineBatches, WINDOW, type Line } from "./jsonl.ts";

export { QUESTION_LENGTH } from "./codex-transcript.ts";

// This file tells the agents apart with tests whose else takes every other agent for one of these two, and lists
// the two by hand in places (search for "claude" and "codex"). A new member of Agent fails the type check on the
// next line: decide each of those tests and lists for it, then name it here. The line does nothing at run time.
(undefined as unknown as Exclude<Agent, "claude" | "codex">) satisfies never;

/** What a conversation is doing, as the list and the screen show it. */
export interface SessionActivity {
  status: "running" | "idle" | "waiting" | "blocked" | "stopped";
  asking?: boolean; // an explicit request for the user's reply
}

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
  followUps?: string[]; // Codex: the ids of the follow-up questions still open in the newest part of its rollout
}

/** A conversation and its newest page: entries for `pageBlocks`, oldest first, and the cursor of the page before it. */
export interface Transcript extends Conversation {
  prompt?: PendingPrompt;
  listedName?: ReturnType<typeof listedName>; // Claude Code: its name in Claude Code's list, from the same list read
  startedAt: number;
  entries: Entry[];
  before: number | null; // the byte offset of the page's first record, when records come before it
  codex?: codexTranscript.Latest; // Codex: its latest settings, turn start and open follow-up questions
}

const ENTRIES_SHOWN = 200;
const CODEX_RECENT = 60_000;
const CODEX_TURN = 15 * 60_000;
const TRANSCRIPT_RETRY = 3_000; // ms between looks for a watched transcript that does not exist yet
const CODEX_ASKING = 3 * 24 * 60 * 60_000; // how far back an unlisted Codex conversation's question still counts

interface File { agent: Agent; id: string; path: string; mtime: number; size: number }

/** The files that exist, newest first. */
async function present(agent: Agent, places: { id: string; path: string }[]): Promise<File[]> {
  const found = await Promise.all(places.map(({ id, path }) =>
    stat(path).then(({ mtimeMs, size }) => ({ agent, id, path, mtime: mtimeMs, size }), () => undefined)));
  return found.filter((file) => file !== undefined).sort((a, b) => b.mtime - a.mtime);
}

const files = async (agent: Agent) => present(agent, await (agent === "claude" ? claudeTranscript.files() : codexTranscript.files()));

/** The newest file of a conversation whose id the caller has checked. */
async function find(agent: Agent, id: string) {
  if (agent === "codex") return (await files("codex")).find((file) => file.id === id);
  return (await present(agent, (await claudeTranscript.places(id)).map((path) => ({ id, path }))))[0];
}

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** A conversation's folder, start and title, or none for a subagent's. `titles` holds Codex's own names. */
async function describe(file: File, titles: Map<string, string>) {
  const about = file.agent === "claude" ? await claudeTranscript.describe(file.path, file.size)
    : await codexTranscript.describe(file.path, file.size, titles.get(file.id));
  return about && { ...about, title: oneLine(about.title, 200) };
}

// A Codex conversation runs while its rollout was written in the last minute, or, while its turn is open, in the last
// 15 minutes: a long command writes nothing until it ends.
const codexRuns = (file: File, turn?: codexTranscript.Turn) =>
  file.agent === "codex" && Date.now() - file.mtime < (turn === "working" ? CODEX_TURN : CODEX_RECENT);

function conversation(file: File, about: { folder: string; title: string }, running: Roster, replyRevision: number, turn?: codexTranscript.Turn,
  followUps?: string[]): Conversation {
  const live = file.agent === "claude" ? running.get(file.id) : undefined;
  const runs = codexRuns(file, turn);
  return { agent: file.agent, id: file.id, title: oneLine(live?.name || about.title, 200), folder: about.folder, lastWriteAt: file.mtime, replyRevision,
    running: !!live || runs, busy: !!live?.busy || (runs && turn === "working"),
    blocked: !!live?.blocked, asking: !!live?.asking || typeof turn === "object", terminal: !!live?.terminal,
    ...(typeof turn === "object" ? { question: turn.question } : live?.asking && replyRevision ? { question: claudeAsk(replyRevision) } : {}),
    ...(followUps?.length ? { followUps } : {}) };
}

// The position of Claude Code's latest reply names the reply that asks. Only its next reply changes it: Claude Code
// also appends titles, costs, modes and summaries to an idle transcript.
const claudeAsk = (replyRevision: number) => `reply:${replyRevision}`;

/**
 * `dismissed` is the question the user said no longer needs them, or undefined; asking only that, the conversation is
 * idle. Every status of a conversation comes from here, so none skips the user's choice.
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
let descriptions = new Map<string, { size: number; mtime: number; indexedTitle?: string; about: Description; turn?: codexTranscript.Turn;
  followUps?: string[]; replyRevision?: number }>();

/**
 * The `limit` most recently written conversations whose folder `accept`s, plus older pins, newest first. `live` holds the
 * other conversations that may be running, in any folder: Claude Code's running ones, recently written Codex ones and
 * Codex ones from the last 3 days that ask the user something.
 * Throws nothing; `warning` says when Claude Code could not say which of its conversations run.
 */
export async function list(claudePath: string, limit: number, accept: (folder: string) => boolean, isPinned: (agent: Agent, id: string) => boolean,
  isFollowed: (id: string) => boolean = () => false) {
  const [claude, codex, titles, running] = await Promise.all([files("claude"), files("codex"), codexTranscript.titles(),
    roster(claudePath).then((map) => ({ map }), () => ({ map: new Map(), failed: true }))]);
  const conversations: Conversation[] = [], live: Conversation[] = [];
  const scanned: typeof descriptions = new Map();
  for (const file of [...claude, ...codex].sort((a, b) => b.mtime - a.mtime)) {
    const listable = conversations.length < limit || isPinned(file.agent, file.id);
    // A Codex conversation waiting for an answer stops writing, so one from the last 3 days is read for its turn. One
    // this app's Codex connection follows may run however long it has been quiet.
    const followed = file.agent === "codex" && isFollowed(file.id);
    const mayRun = file.agent === "claude" ? running.map.has(file.id) : followed || Date.now() - file.mtime < CODEX_ASKING;
    if (!listable && !mayRun) continue;
    const cached = descriptions.get(file.path), indexedTitle = titles.get(file.id);
    const entryMetadata = cached && cached.size === file.size && cached.mtime === file.mtime && cached.indexedTitle === indexedTitle
      ? cached : { size: file.size, mtime: file.mtime, indexedTitle, about: await describe(file, titles).catch(() => undefined) };
    const { about } = entryMetadata;
    if (!about) continue;
    scanned.set(file.path, entryMetadata);
    const accepted = listable && accept(about.folder);
    if (!accepted && !mayRun) continue;
    if (file.agent === "codex") {
      entryMetadata.turn ??= await codexTranscript.turn(file.path, file.size).catch(() => undefined);
      entryMetadata.followUps ??= (await codexTranscript.followUps(file.path, file.size).catch(() => [])).map((question) => question.id);
    }
    const readReply = async () => entryMetadata.replyRevision ??= await page(file, decoderOf(file), { bodies: false }).then((page) => page.replyRevision, () => undefined);
    if (!accepted) {
      // Only an asking Claude Code conversation needs its reply here, to tell whether the user set that reply aside.
      if (file.agent === "claude" || followed || codexRuns(file, entryMetadata.turn) || typeof entryMetadata.turn === "object" || entryMetadata.followUps?.length)
        live.push(conversation(file, about, running.map, running.map.get(file.id)?.asking ? await readReply() ?? 0 : 0, entryMetadata.turn, entryMetadata.followUps));
      continue;
    }
    await readReply();
    conversations.push(conversation(file, about, running.map, entryMetadata.replyRevision ?? 0, entryMetadata.turn, entryMetadata.followUps));
  }
  descriptions = scanned;
  return { conversations, live, ...("failed" in running ? { warning: "Claude Code could not say which of its conversations are running (claude agents --json failed)." } : {}) };
}

/** One conversation and its newest page, or nothing when it has no transcript. */
export async function read(claudePath: string, agent: Agent, id: string, attachmentRoot: string): Promise<Transcript | undefined> {
  const asked: Promise<Roster> = agent === "claude" ? roster(claudePath).catch(() => new Map()) : Promise.resolve(new Map());
  const file = await find(agent, id);
  const about = file && await describe(file, agent === "codex" ? await codexTranscript.titles() : new Map());
  if (!file || !about) return;
  // A Claude Code page keeps its entries' own type, which answering a question prompt needs.
  const claudePage = agent === "claude" ? await page(file, () => claudeTranscript.decoder(attachmentRoot)) : undefined;
  const newest = claudePage ?? await page(file, decoderOf(file));
  const running = await asked;
  const codex = agent === "codex" ? await codexTranscript.latest(file.path, file.size) : undefined;
  const listed = conversation(file, about, running, newest.replyRevision, agent === "codex" ? await codexTranscript.turn(file.path, file.size) : undefined,
    codex?.followUps.map((question) => question.id));
  const prompt = listed.blocked && claudePage ? await pendingPrompt(id, running.get(id), claudeTranscript.questionTurn(claudePage.entries)) : undefined;
  return { ...listed, prompt, listedName: listedName(running, id), startedAt: about.startedAt, entries: newest.entries, before: newest.before,
    ...(codex ? { codex } : {}) };
}

/** A Codex conversation's folder and latest settings, from its rollout, for an action on it. */
export async function codexLatest(id: string) {
  const file = await find("codex", id);
  const about = file && await describe(file, new Map());
  return file && about ? { folder: about.folder, ...await codexTranscript.latest(file.path, file.size) } : undefined;
}

/** The page before byte `before` of the checked conversation, read without consulting live agent state. */
export async function readHistory(agent: Agent, id: string, before: number, attachmentRoot: string) {
  const file = await find(agent, id);
  const about = file && await describe(file, new Map());
  if (!file || !about || before >= file.size) return;
  const { entries, before: earlier } = await page(file, decoderOf(file, attachmentRoot), { before });
  return { folder: about.folder, entries, before: earlier };
}

type Paged<E extends Entry> = E & { source: number; position: number };
const decoderOf = (file: File, attachmentRoot?: string): () => (line: Line) => Entry | undefined =>
  file.agent === "claude" ? () => claudeTranscript.decoder(attachmentRoot) : codexTranscript.decoder;

/**
 * The last ENTRIES_SHOWN entries before byte `before` (the end by default), decoded from a window at the end that
 * doubles until it holds more or reaches the start, a batch at a time, so memory follows the page, not the window. The
 * reply revision is the position of the page's latest unread entry. Without `bodies` (a listing, which needs only the
 * reply revision), the page keeps no parts.
 */
async function page<E extends Entry>(file: File, decoder: () => (line: Line) => E | undefined,
  { before = file.size, bodies = true }: { before?: number; bodies?: boolean } = {}) {
  const handle = await open(file.path, "r");
  try {
    let start = before, decoded = 0, kept: Paged<E>[] = [];
    for (let window = WINDOW; start > 0 && decoded <= ENTRIES_SHOWN; window *= 2) {
      start = Math.max(0, before - window);
      decoded = 0;
      kept = [];
      const decode = decoder();
      for await (const batch of lineBatches(handle, start, before)) for (const line of batch) {
        const entry = decode(line);
        if (!entry) continue;
        decoded++;
        if (kept.push({ ...entry, ...(bodies ? {} : { parts: [] }), source: line.at, position: line.at + 1 }) >= 2 * ENTRIES_SHOWN)
          kept.splice(0, kept.length - ENTRIES_SHOWN);
      }
    }
    const entries = kept.slice(-ENTRIES_SHOWN), first = entries[0]?.source;
    return { entries, replyRevision: entries.findLast((entry) => entry.unread)?.position ?? 0,
      before: (start > 0 || decoded > entries.length) && first > 0 ? first : null };
  } finally { await handle.close(); }
}

/** The folder for a resume and the transcript turn needed to check a direct Claude reply. */
export async function claudeSendContext(id: string, answering: boolean) {
  const file = await find("claude", id);
  const about = file && await describe(file, new Map());
  if (!file || !about) return;
  return { folder: about.folder, questionTurn: answering ? claudeTranscript.questionTurn((await page(file, () => claudeTranscript.decoder())).entries) : undefined };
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
