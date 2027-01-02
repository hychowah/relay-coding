// Transcript files as JSON lines, read for any agent that keeps one per conversation: which of them exist, a page of
// entries from the end, a watch that waits for a file to appear, and the display metadata each agent keeps between
// sidebar listings. Each agent's conversations module finds its own
// files and decodes them with its own format module into blocks.ts entries; this file knows no agent.
import { watch as watchFile, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { FirstPrompt } from "./agent-conversations.ts";
import { oneLine } from "./agent-shared.ts";
import type { Entry } from "./blocks.ts";
import { lineBatches, lines, WINDOW, type Line } from "./jsonl.ts";
import { endsWithQuestion } from "./reply-questions.ts";
import { askerOf, type Asker } from "./writers.ts";

const ENTRIES_SHOWN = 200;
const LISTED_WINDOW = WINDOW / 8;
const TRANSCRIPT_RETRY = 3_000; // ms between looks for a watched transcript that does not exist yet

/** A conversation's transcript file as it is now. */
export interface TranscriptFile { id: string; path: string; mtime: number; size: number }

/** The files that exist, newest first. */
export async function present(places: { id: string; path: string }[]): Promise<TranscriptFile[]> {
  const found = await Promise.all(places.map(({ id, path }) =>
    stat(path).then(({ mtimeMs, size }) => ({ id, path, mtime: mtimeMs, size }), () => undefined)));
  return found.filter((file) => file !== undefined).sort((a, b) => b.mtime - a.mtime);
}

/** What `title` calls each conversation of `files` (newest first), by its newest file, without one it has no title for or cannot read. */
export async function titlesOf(files: TranscriptFile[], title: (file: TranscriptFile) => Promise<string | undefined>): Promise<Map<string, string>> {
  const newest = new Map<string, TranscriptFile>(), titles = new Map<string, string>();
  for (const file of files) if (!newest.has(file.id)) newest.set(file.id, file);
  await Promise.all([...newest.values()].map(async (file) => {
    const called = await title(file).catch(() => undefined);
    if (called !== undefined) titles.set(file.id, called);
  }));
  return titles;
}

const REPLY_SHOWN = 300;
const replyLine = ({ parts }: Entry) => oneLine(parts.flatMap((part) => part.type === "text" || part.type === "note" ? [part.text] : []).join(" "), REPLY_SHOWN);

/**
 * Follows a conversation's entries in order, each at its position, and says what the latest reply among them is and
 * whether it asks (`LatestReply`): the one rule for every agent. `from` leaves out a reply or a time before that position.
 * `whole`: the entries begin with the conversation, so a turn's start is among them.
 */
export function replyTracker(whole = false) {
  let reply: Entry | undefined, replyAt = 0, answered = false, worked = false, time = 0, timeAt = 0;
  // Who wrote in the current turn, once `started` says that its start was seen, and what that made of the latest reply.
  let started = whole, askers = new Set<Asker>(), askedBy: Asker | undefined, replied: boolean | undefined, open = false;
  return {
    take(entry: Entry, position: number) {
      const prompts = entry.parts.flatMap((part) => part.type === "user" ? [part] : []);
      if (entry.unread) {
        reply = entry; replyAt = position; answered = worked = false; replied = undefined;
        askedBy = askers.has("user") ? "user" : !started ? undefined : askers.has("session") ? "session" : askers.has("script") ? "script" : "user";
      } else if (prompts.length) {
        // The first prompt after a reply that ended its turn starts the next one. An error or a stop ended
        // nothing: what was asked before it still waits.
        if (!answered && !worked && replied !== false && reply?.parts.some((part) => part.type === "text")) { started = true; askers = new Set(); }
        for (const { text, origin } of prompts) askers.add(askerOf(text, origin));
        answered = true;
      } else if (entry.parts.some((part) => part.type === "note" && part.note === "event")) askers.add("user"); // a command the user typed, or its output
      if (!entry.plan && entry.parts.some((part) => part.type === "call" || part.type === "result")) worked = true;
      if (entry.command) { /* A turn that had ended still has. */ }
      else if (prompts.length || entry.parts.some((part) => part.type === "call" || part.type === "result")) open = true;
      else if (entry.unread) open = false;
      if (entry.replied !== undefined) { replied = entry.replied; open = false; }
      if (entry.time) { time = entry.time; timeAt = position; }
    },
    reply(from = 0): LatestReply {
      const latest = replyAt >= from ? reply : undefined;
      return { replyRevision: latest ? replyAt : 0, lastReply: latest ? replyLine(latest) : "", answered,
        hasText: !!latest?.parts.some((part) => part.type === "text"),
        endsAsking: !!latest && !worked && endsWithQuestion(latest.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n")),
        ...(latest && askedBy ? { askedBy } : {}), ...(open ? { open: true as const } : {}), lastEntryAt: timeAt >= from ? time : 0 };
    },
  };
}

type Paged<E extends Entry> = E & { source: number; position: number };

/**
 * The last ENTRIES_SHOWN entries before byte `before` (the end by default), decoded from a window at the end that
 * doubles until it holds more or reaches the start, a batch at a time, so memory follows the page, not the window. The
 * latest reply is the page's latest unread entry (`LatestReply`).
 * Without `bodies` (a listing, which needs only that reply), the page keeps no parts and starts from a smaller window,
 * which is enough once it holds the reply and the entry before it, which can say that the reply is none. `before` in the answer is the byte
 * offset of the page's first record, when records come before it.
 */
export async function page<E extends Entry>(file: TranscriptFile, decoder: () => (line: Line) => E | undefined,
  { before = file.size, bodies = true }: { before?: number; bodies?: boolean } = {}) {
  const handle = await open(file.path, "r");
  try {
    let start = before, decoded = 0, kept: Paged<E>[] = [], tracker = replyTracker(), replyAt = 0; // counted in entries
    for (let window = bodies ? WINDOW : LISTED_WINDOW; start > 0 && decoded <= ENTRIES_SHOWN && (bodies || replyAt < 2); window *= 2) {
      start = Math.max(0, before - window);
      decoded = 0;
      kept = [];
      tracker = replyTracker(start === 0);
      replyAt = 0;
      const decode = decoder();
      for await (const batch of lineBatches(handle, start, before)) for (const line of batch) {
        const entry = decode(line);
        if (!entry) continue;
        decoded++;
        tracker.take(entry, line.at + 1);
        if (entry.unread) replyAt = decoded;
        if (kept.push({ ...entry, ...(bodies ? {} : { parts: [] }), source: line.at, position: line.at + 1 }) >= 2 * ENTRIES_SHOWN)
          kept.splice(0, kept.length - ENTRIES_SHOWN);
      }
    }
    const entries = kept.slice(-ENTRIES_SHOWN), first = entries[0]?.source;
    return { entries, ...tracker.reply(entries[0]?.position), before: (start > 0 || decoded > entries.length) && first > 0 ? first : null };
  } finally { await handle.close(); }
}

/** What a sidebar listing keeps of one transcript: its size and mtime when its agent described it, the key it was
    described with, the description, and its latest reply once read. Its agent may keep more of the same reads on it. */
interface Described<About> { size: number; mtime: number; key?: string; about: About; reply?: LatestReply;
  checked?: { after: number; found: boolean } }

/**
 * An agent's display metadata between sidebar listings, so a listing reads only the transcripts that changed, whichever
 * listing (another workspace's, or all of them) looked at the rest. Each call starts a listing of `files`, every
 * transcript that exists now, and answers its `describe`: what was kept of a file while its size, mtime and `key` are
 * the same, else what `read` answers now. A file `read` describes as nothing (one the sidebar never shows) is kept as
 * nothing; one that fails to read is read again next time. Listings that overlap share a file's read. What is kept of a
 * file goes once a listing no longer has it.
 */
export function listingCache<About, Kept extends object = {}>() {
  type Entry = Described<About> & Partial<Kept>;
  const kept = new Map<string, Entry | Described<undefined>>();
  const reading = new Map<string, Pick<Described<About>, "size" | "mtime" | "key"> & { entry: Promise<Entry | Described<undefined> | undefined> }>();
  return (files: TranscriptFile[]) => {
    const listed = new Set(files.map((file) => file.path));
    for (const path of kept.keys()) if (!listed.has(path)) kept.delete(path);
    return async function describe(file: TranscriptFile, read: () => Promise<About | undefined>, key?: string): Promise<Entry | undefined> {
      const { size, mtime } = file;
      const current = <T extends { size: number; mtime: number; key?: string }>(one: T | undefined) => one && one.size === size && one.mtime === mtime && one.key === key ? one : undefined;
      let entry = current(kept.get(file.path));
      if (!entry) {
        let under = current(reading.get(file.path));
        if (!under) {
          const own = under = { size, mtime, key, entry: read().then((about) => ({ size, mtime, key, about }) as Entry | Described<undefined>, () => undefined).then((entry) => {
            if (reading.get(file.path) === own) {
              reading.delete(file.path);
              if (entry) kept.set(file.path, entry); else kept.delete(file.path);
            }
            return entry;
          }) };
          reading.set(file.path, own);
        }
        entry = await under.entry;
      }
      return entry?.about === undefined ? undefined : entry as Entry;
    };
  };
}

/** One listing's `describe` (see listingCache). */
export type Listing<About, Kept extends object = {}> = ReturnType<ReturnType<typeof listingCache<About, Kept>>>;

/** Finish records the transcript end. Only check bytes appended since then, independently of the page
 * shown. A shorter or unreadable file cannot confirm the mark. Keep the check with the listing's other
 * reads until the file changes. A new Finish on the same file has its own offset.
 * `firstPrompt` tells the graph of new work after a merge (`FirstPrompt`).
 */
export function messages(entry: Described<unknown>, file: TranscriptFile, decoder: () => (line: Line) => Entry | undefined) {
  // Reads back from the end only as far as `time` or `from`, so what an old and long transcript holds before that costs nothing.
  const firstPrompt: FirstPrompt = async (time, from, counts) => {
    const decode = decoder();
    if (from > file.size) from = 0; // written anew
    let at: number | undefined, next = from, end = file.size, window = LISTED_WINDOW;
    for (let reached = false; end > from && !reached;) {
      const start = Math.max(from, end - window), found = await lines(file.path, start, end);
      // The last line may still be being written, so the next look reads it again, from the newline before it.
      if (end === file.size && found.length) next = Math.max(from, found.at(-1)!.at - 1);
      for (const line of found) {
        const entry = decode(line);
        if (!entry?.time) continue;
        if (entry.time <= time) reached = true;
        // A command in the agent's terminal, or the line a stop leaves, asks nothing of it.
        else if (!entry.command && entry.replied === undefined && entry.parts.some((part) => part.type === "user" && counts(part.text))) at = Math.min(at ?? Infinity, entry.time);
      }
      if (start === from) break;
      // Without a line in it, the window lies within one.
      if (found.length) { end = found[0]!.at; window = WINDOW; } else window *= 2;
    }
    return { ...(at !== undefined ? { at } : {}), end: next };
  };
  return { end: file.size, firstPrompt, async since(after: number) {
    if (after >= file.size) return after > file.size;
    if (entry.checked?.after === after) return entry.checked.found;
    const handle = await open(file.path, "r");
    try {
      const decode = decoder();
      // lineBatches skips through the first newline at nonzero offsets. Include the preceding newline.
      for await (const batch of lineBatches(handle, Math.max(0, after - 1), file.size)) for (const line of batch) {
        const next = decode(line);
        if (next && (next.unread || next.parts.some((part) => part.type === "user"))) {
          entry.checked = { after, found: true };
          return true;
        }
      }
      entry.checked = { after, found: false };
      return false;
    } finally { await handle.close(); }
  } };
}

/** A conversation's latest readable reply: its position, or zero, and the start of its text on one line. With it,
    `lastEntryAt`: when its latest message or step was written (ms), or zero. The file can be written later than that:
    an agent also adds titles, modes and costs to an idle transcript. `answered`: a prompt came after the reply;
    `hasText`: the agent wrote it, so it is not only a notice of an error;
    `endsAsking`: its text ends with a question (reply-questions.ts), and no tool call or result stands beside or after
    it, so it is no remark in the middle of a turn; `askedBy`: who asked for the turn it ends: another session or a script
    when only such messages are in it (`askerOf`), a script only without any session's, and else the user; absent when the entries read do not reach back far
    enough to say (`askerOfReply`); `open`: a prompt or a step came last, with no reply after it and no stop on record. */
export interface LatestReply { replyRevision: number; lastReply: string; lastEntryAt: number; answered: boolean; hasText: boolean; endsAsking: boolean; askedBy?: Asker; open?: true }
export const NO_REPLY: LatestReply = { replyRevision: 0, lastReply: "", lastEntryAt: 0, answered: false, hasText: false, endsAsking: false };

/** A described transcript's latest reply, read once, also by listings that overlap (a failed read counts as none and is
    tried again at the next look). */
export async function latestReply<E extends Entry>(entry: { reply?: LatestReply; replying?: Promise<LatestReply | undefined> }, file: TranscriptFile, decoder: () => (line: Line) => E | undefined) {
  entry.reply ??= await (entry.replying ??= page(file, decoder, { bodies: false }).then(({ entries: _, before: _before, ...reply }) => reply, () => undefined)
    .finally(() => { entry.replying = undefined; }));
  return entry.reply ?? NO_REPLY;
}

/** `askedBy` of a transcript's latest reply, read back as far as its turn goes, for one whose page does not say. */
export async function askerOfReply(file: TranscriptFile, decoder: () => (line: Line) => Entry | undefined) {
  const handle = await open(file.path, "r");
  try {
    for (let window = 2 * WINDOW; ; window *= 2) {
      const start = Math.max(0, file.size - window), tracker = replyTracker(start === 0), decode = decoder();
      for await (const batch of lineBatches(handle, start, file.size)) for (const line of batch) {
        const entry = decode(line);
        if (entry) tracker.take(entry, line.at + 1);
      }
      const { askedBy } = tracker.reply();
      if (askedBy || start === 0) return askedBy;
    }
  } finally { await handle.close(); }
}

/**
 * Calls `onChange` when the watch of the file `find` names starts, or when the file appears, and on later writes, until
 * the returned stop. `find` answers the path of the conversation's transcript (or another file its agent writes), or
 * nothing while it has none. A file deleted or replaced is looked for again, so one written anew is watched too.
 */
export async function watchTranscript(find: () => Promise<string | undefined>, onChange: () => void) {
  let stopped = false, watcher: FSWatcher | undefined, timer: NodeJS.Timeout | undefined;
  // A conversation just started may have no transcript yet: it is looked for again until it appears.
  const start = async () => {
    const path = await find().catch(() => undefined);
    if (stopped) return;
    try {
      if (path) watcher = watchFile(path, (event) => {
        if (event === "rename") { watcher?.close(); watcher = undefined; void start(); }
        onChange();
      }).on("error", () => {});
    } catch { /* It went away before the watch started. */ }
    if (!watcher) { timer = setTimeout(start, TRANSCRIPT_RETRY); return; }
    // The transcript may have appeared or changed before the watch could start.
    onChange();
  };
  await start();
  return () => { stopped = true; clearTimeout(timer); watcher?.close(); };
}
