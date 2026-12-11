// Transcript files as JSON lines, for any agent that keeps one per conversation: which of them exist, a page of
// entries from the end, a watch that waits for a file to appear, and the shared part of every agent's activity rule.
// Each agent's conversations module finds its own files and decodes them with its own format module into blocks.ts
// entries; this file knows no agent.
import { watch as watchFile, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { Entry } from "./blocks.ts";
import { lineBatches, WINDOW, type Line } from "./jsonl.ts";

/** What a conversation is doing, as the list and the screen show it. */
export interface SessionActivity {
  status: "running" | "idle" | "waiting" | "blocked" | "stopped";
  asking?: boolean; // an explicit request for the user's reply
}

const ENTRIES_SHOWN = 200;
const TRANSCRIPT_RETRY = 3_000; // ms between looks for a watched transcript that does not exist yet

/** A conversation's transcript file as it is now. */
export interface TranscriptFile { id: string; path: string; mtime: number; size: number }

/** The files that exist, newest first. */
export async function present(places: { id: string; path: string }[]): Promise<TranscriptFile[]> {
  const found = await Promise.all(places.map(({ id, path }) =>
    stat(path).then(({ mtimeMs, size }) => ({ id, path, mtime: mtimeMs, size }), () => undefined)));
  return found.filter((file) => file !== undefined).sort((a, b) => b.mtime - a.mtime);
}

/** Untrusted text as one line of at most `max` characters. */
export const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Whether the conversation still asks for the user's reply. `dismissed` is the question the user said no longer needs
 * them, or undefined; asking only that, it no longer asks. Each agent's activity rule takes its asking from here, so
 * none skips the user's choice.
 */
export function stillAsks(conversation: { asking: boolean; question?: string }, dismissed: string | undefined): boolean {
  return conversation.asking && (conversation.question === undefined || conversation.question !== dismissed);
}

type Paged<E extends Entry> = E & { source: number; position: number };

/**
 * The last ENTRIES_SHOWN entries before byte `before` (the end by default), decoded from a window at the end that
 * doubles until it holds more or reaches the start, a batch at a time, so memory follows the page, not the window. The
 * reply revision is the position of the page's latest unread entry. Without `bodies` (a listing, which needs only the
 * reply revision), the page keeps no parts. `before` in the answer is the byte offset of the page's first record, when
 * records come before it.
 */
export async function page<E extends Entry>(file: TranscriptFile, decoder: () => (line: Line) => E | undefined,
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

/**
 * Calls `onChange` when the watch of the transcript `find` names starts, or when the transcript appears, and on later
 * writes, until the returned stop. `find` answers the path of the conversation's transcript, or nothing while it has none.
 */
export async function watchTranscript(find: () => Promise<string | undefined>, onChange: () => void) {
  let stopped = false, watcher: FSWatcher | undefined, timer: NodeJS.Timeout | undefined;
  // A conversation just started may have no transcript yet: it is looked for again until it appears.
  const start = async () => {
    const path = await find().catch(() => undefined);
    if (stopped) return;
    try {
      if (path) watcher = watchFile(path, onChange).on("error", () => {});
    } catch { /* It went away before the watch started. */ }
    if (!watcher) { timer = setTimeout(start, TRANSCRIPT_RETRY); return; }
    // The transcript may have appeared or changed before the watch could start.
    onChange();
  };
  await start();
  return () => { stopped = true; clearTimeout(timer); watcher?.close(); };
}
