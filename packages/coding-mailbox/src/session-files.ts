// Files a session gives the user to read, on the app's screen: which ones it may show, the private copy made at once,
// and how long that is kept. This file alone writes the session_files table and the copies in `files/` beside the
// mailbox. The Relay app reads both.
//
// The rule of place stops a session, or text that steers it, from naming a private file directly, and from passing a
// link or a file swapped after the check. It does not stop an agent with a shell, which can copy any file it reads to
// where this accepts it. The copies go to the user's own screen only.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readChecked } from "../../../src/claude/claude-delivery.ts";
import { atomically, type Address } from "./message-log.ts";
import { isPrivateFolder } from "./private-store.ts";
import { callerProject } from "./roles.ts";

const DAY = 24 * 60 * 60 * 1000; // ms
/** How long the user can open a file: from when it was shown, and with a question from when that closed. */
export const KEPT_DAYS = 1;
const TOLD = 30 * DAY; // how long a row still says that its file is gone
const UNCLAIMED = 60 * 60 * 1000; // ms after which a copy without a row is what a stopped process left

const MiB = 1024 * 1024;
const SESSION_FILES = 30, SESSION_BYTES = 256 * MiB, ALL_BYTES = 2048 * MiB;

const starts = (...bytes: (number | string)[]) => (file: Buffer) => file.subarray(0, 16).indexOf(Buffer.concat(bytes.map(part => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from([part])))) === 0;
const isText = (file: Buffer) => {
  if (file.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(file); return true; } catch { return false; }
};
const png = { type: "png", what: "a PNG picture", limit: 32 * MiB, holds: starts(0x89, "PNG\r\n", 0x1a, "\n") };
const jpeg = { type: "jpeg", what: "a JPEG picture", limit: 32 * MiB, holds: starts(0xff, 0xd8, 0xff) };
const html = { type: "html", what: "UTF-8 text", limit: 8 * MiB, holds: isText };
const markdown = { type: "markdown", what: "UTF-8 text", limit: MiB / 2, holds: isText };
const text = { type: "text", what: "UTF-8 text", limit: MiB / 2, holds: isText };
/** What a file may be, by its name. Its bytes must agree. An SVG can hold scripts, so it is none of these. */
const KINDS: Record<string, { type: string; what: string; limit: number; holds: (file: Buffer) => boolean }> = {
  ".pdf": { type: "pdf", what: "a PDF", limit: 32 * MiB, holds: file => file.subarray(0, 1024).includes("%PDF-") },
  ".png": png, ".jpg": jpeg, ".jpeg": jpeg,
  ".gif": { type: "gif", what: "a GIF picture", limit: 32 * MiB, holds: file => starts("GIF87a")(file) || starts("GIF89a")(file) },
  ".webp": { type: "webp", what: "a WebP picture", limit: 32 * MiB, holds: file => starts("RIFF")(file) && file.toString("latin1", 8, 12) === "WEBP" },
  ".html": html, ".htm": html, ".md": markdown, ".markdown": markdown, ".txt": text, ".log": text,
};

// Checked in code: agy's schema validator takes only plain patterns.
const oneLine = (value: string) => !/[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u.test(value) && !!value.trim();
export const fileInput = z.strictObject({
  path: z.string().min(1).max(4096).refine(path => isAbsolute(path) && oneLine(path), "Use a full path").describe("The file's full path."),
  title: z.string().min(1).max(120).refine(oneLine, "Use one line of text").describe("What the user sees on the card, on one line."),
});
export interface ShownFile { fileId: string; name: string; type: string; size: number }

/** A private folder of this user: made when `make`, and answered only when it is one. */
function privateFolder(path: string, make: boolean) {
  if (make) mkdirSync(path, { recursive: true, mode: 0o700 });
  return isPrivateFolder(lstatSync(path, { throwIfNoEntry: false })) ? path : undefined;
}
/** The folder a session may copy any other file to, the same for every provider. None when it cannot be a private one. */
function ownFolder(session: Address, make = false) {
  try {
    const shared = privateFolder(join(realpathSync(tmpdir()), `coding-mailbox-${process.getuid?.()}`), make);
    return shared && privateFolder(join(shared, session.replace(":", "-")), make);
  } catch { return undefined; }
}
const copies = (directory: string) => {
  const folder = privateFolder(join(directory, "files"), true);
  if (!folder) throw new Error("The mailbox's folder for files is not a private folder of this user.");
  return folder;
};

/** `path` within `root`, or nothing when it is not under it. */
function within(root: string, path: string) {
  const inside = relative(root, path);
  return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? inside : undefined;
}

/** The folders `session` may show files from, as real paths: the worktrees of its repository, and its own folder. */
async function allowedFolders(session: Address) {
  const home = realpathSync(homedir());
  const worktrees = (await callerProject(session).catch(() => undefined))?.worktrees ?? [];
  // A repository around the whole home folder would allow everything in it. Without `.git` it is a bare one's data.
  const own = ownFolder(session);
  return [...worktrees.filter(root => root !== home && !within(root, home) && lstatSync(join(root, ".git"), { throwIfNoEntry: false })), ...own ? [own] : []];
}

/** Reads one file the session names, once: all that follows is about these bytes. Throws with the reason for a refusal. */
async function read(session: Address, roots: string[], given: string) {
  const path = normalize(given), name = basename(path), kind = KINDS[extname(name).toLowerCase()];
  if (path.split(sep).some(part => part.toLowerCase() === ".git")) throw new Error("This file is never shown.");
  if (!kind) throw new Error("Only PDF, PNG, JPEG, GIF, WebP, HTML, Markdown and text files can be shown. Export an SVG as PNG, or put it in an HTML page.");
  const root = roots.find(root => within(root, path));
  if (!root) {
    const own = ownFolder(session, true);
    throw new Error(`This file is not in a worktree of your repository.${own ? ` Copy it to ${own} and show that copy.` : " Copy it there and show that copy."}`);
  }
  const bytes = await readChecked(root, within(root, path)!, kind.limit);
  if (bytes === "protected") throw new Error("This file is never shown.");
  if (bytes === "too large") throw new Error(`The file is larger than ${kind.limit < MiB ? `${kind.limit / 1024} KiB` : `${kind.limit / MiB} MiB`}.`);
  if (!bytes.length) throw new Error("The file is empty.");
  if (!kind.holds(bytes)) throw new Error(`The file is named ${extname(name)}, but its contents are not ${kind.what}.`);
  return { name, type: kind.type, bytes };
}

/**
 * Copies these files for the user and records them as shown by `session`, all or none. `question` stores the question
 * they belong to in the same transaction and answers its ID. `replaces` is a file of this session that goes, and the new
 * one takes its question.
 */
export async function addFiles(db: DatabaseSync, directory: string, session: Address, files: z.infer<typeof fileInput>[],
  { question, replaces }: { question?: () => string; replaces?: string } = {}): Promise<ShownFile[]> {
  const roots = await allowedFolders(session), folder = copies(directory);
  const found: ({ id: string; title: string } & Awaited<ReturnType<typeof read>>)[] = [];
  for (const { path, title } of files) {
    try { found.push({ id: randomUUID(), title: title.trim(), ...await read(session, roots, path) }); }
    catch (error) { throw new Error(files.length > 1 ? `${basename(path)}: ${(error as Error).message}` : (error as Error).message, { cause: error }); }
  }
  pruneFiles(db, directory);
  try {
    for (const { id, bytes } of found) {
      const copy = openSync(join(folder, id), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(copy, bytes); fsyncSync(copy); } finally { closeSync(copy); }
    }
    atomically(db, () => {
      const old = replaces === undefined ? undefined : shownBy(db, session, replaces);
      if (replaces) take(db, "replaced", replaces);
      const kept = db.prepare("SELECT count(*) AS files, coalesce(sum(size), 0) AS bytes FROM session_files WHERE gone_at IS NULL AND session = ?").get(session)!;
      const all = db.prepare("SELECT coalesce(sum(size), 0) AS bytes FROM session_files WHERE gone_at IS NULL").get()!;
      const added = found.reduce((sum, { bytes }) => sum + bytes.length, 0);
      if (Number(kept.files) + found.length > SESSION_FILES) throw new Error(`A session can show ${SESSION_FILES} files at a time. Take one back with remove_file.`);
      if (Number(kept.bytes) + added > SESSION_BYTES) throw new Error(`A session can show ${SESSION_BYTES / MiB} MiB at a time. Take a file back with remove_file.`);
      if (Number(all.bytes) + added > ALL_BYTES) throw new Error("The files of all sessions fill the 2 GiB kept for them. Most are other sessions' files, which end a day after they were shown or their question closed. Close your own answered questions, or try again tomorrow.");
      const questionId = question?.() ?? old?.question_id ?? null, now = Date.now();
      const insert = db.prepare("INSERT INTO session_files (id, session, question_id, shown_at, title, name, type, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const { id, title, name, type, bytes } of found) insert.run(id, session, questionId, now, title, name, type, bytes.length);
    });
  } catch (error) {
    for (const { id } of found) drop(folder, id);
    throw error;
  }
  if (replaces) drop(folder, replaces);
  return found.map(({ id, name, type, bytes }) => ({ fileId: id, name, type, size: bytes.length }));
}

/** Takes back a file `session` showed. Taking it back again changes nothing. */
export function removeFile(db: DatabaseSync, directory: string, session: Address, id: string) {
  shownBy(db, session, id);
  take(db, "removed", id);
  drop(copies(directory), id);
}

/** Drops the files past their time, what a stopped process left, and the rows that said long enough that a file is gone. */
export function pruneFiles(db: DatabaseSync, directory: string) {
  const now = Date.now(), folder = copies(directory);
  // The row first: a copy without one is dropped below, but a row without its copy would promise a file.
  db.prepare(`
    UPDATE session_files SET gone_at = :now, gone = 'expired' WHERE gone_at IS NULL AND shown_at < :before
      AND NOT EXISTS (SELECT 1 FROM user_questions WHERE id = question_id AND (closed_at IS NULL OR closed_at >= :before))
  `).run({ now, before: now - KEPT_DAYS * DAY });
  db.prepare("DELETE FROM session_files WHERE gone_at < ?").run(now - TOLD);
  const kept = new Set(db.prepare("SELECT id FROM session_files WHERE gone_at IS NULL").all().map(row => row.id));
  const gone = new Set(db.prepare("SELECT id FROM session_files WHERE gone_at IS NOT NULL").all().map(row => row.id));
  for (const id of readdirSync(folder)) {
    if (kept.has(id) || !z.uuid().safeParse(id).success) continue;
    // Without a row, another session may be copying it now.
    const copy = lstatSync(join(folder, id), { throwIfNoEntry: false });
    if (gone.has(id) || (copy && now - copy.mtimeMs > UNCLAIMED)) drop(folder, id);
  }
}

function shownBy(db: DatabaseSync, session: Address, id: string) {
  const row = db.prepare("SELECT question_id FROM session_files WHERE id = ? AND session = ?").get(id, session);
  if (!row) throw new Error("This session showed no file with this ID.");
  return row as { question_id: string | null };
}
const take = (db: DatabaseSync, gone: "removed" | "replaced", id: string) =>
  db.prepare("UPDATE session_files SET gone_at = ?, gone = ? WHERE id = ? AND gone_at IS NULL").run(Date.now(), gone, id);
function drop(folder: string, id: string) {
  try { unlinkSync(join(folder, id)); } catch { /* It is gone, or the next pruning drops it. */ }
}
