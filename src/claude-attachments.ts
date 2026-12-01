import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { MessageFile } from "./hapi.ts";

export const claudeAttachmentRoot = (dataDir: string) => resolve(dataDir, "claude-attachments");
const label = "Attached file ";
const readAt = "Read the attached file at ";
// A caption may mention files deliberately. The uploaded filename is just a label.
const quote = (text: string) => JSON.stringify(text).replaceAll("@", "\\u0040");
const imageExtensions = new Map([["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"], ["image/webp", ".webp"]]);

/** Stage a checked file for the text-only daemon. Accepted or unconfirmed turns may read it later. */
export async function stageClaudeAttachment(root: string, file: MessageFile, caption: string) {
  let directory: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, "file-"));
    const extension = extname(file.filename);
    const suffix = /^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : imageExtensions.get(file.mimeType) ?? "";
    const path = join(directory, "attachment" + suffix);
    await writeFile(path, Buffer.from(file.content, "base64"), { mode: 0o600, flag: "wx" });
    // A normal mention can load the file automatically. The Read instruction also covers files
    // over Claude's mention size limit and paths its mention parser cannot represent.
    const reference = /["#\\\x00-\x1f\x7f]/.test(path) ? quote(path) : `@"${path}"`;
    return { id: basename(directory), text: `${label}${quote(file.filename)}\n${readAt}${reference}${caption ? `\n\n${caption}` : ""}`, directory };
  } catch {
    if (directory) await discardClaudeAttachment(directory);
    throw new Error("The attachment could not be saved. Your draft is still here");
  }
}

export async function discardClaudeAttachment(directory: string) {
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

// A staged file is needed until the turn that takes the message reads it; the screen shows an old attachment from
// the reference text alone. A week covers a send queued behind a long turn or left unconfirmed.
export const CLAUDE_ATTACHMENT_RETENTION = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL = 24 * 60 * 60 * 1000;

/** Remove this app's staged attachment folders last written before the retention period. */
export async function pruneClaudeAttachments(root: string, now = Date.now()) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^file-[a-z0-9]{6}$/i.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const stats = await lstat(directory).catch(() => undefined);
    if (stats?.isDirectory() && now - stats.mtimeMs > CLAUDE_ATTACHMENT_RETENTION) await discardClaudeAttachment(directory);
  }
}

/** Prune now and then once a day, for the life of the server. */
export function keepClaudeAttachmentsPruned(root: string) {
  const prune = () => void pruneClaudeAttachments(root);
  prune();
  setInterval(prune, PRUNE_INTERVAL).unref();
}

/** Recover the caption and filename from this app's attachment reference without reading the file. */
export function displayedClaudeAttachment(root: string, text: string) {
  if (!text.startsWith(label)) return;
  const first = text.indexOf("\n"), end = text.indexOf("\n\n", first + 1);
  if (first < 0) return;
  const reference = text.slice(first + 1, end < 0 ? undefined : end);
  if (!reference.startsWith(readAt)) return;
  try {
    const filename = JSON.parse(text.slice(label.length, first));
    const path = JSON.parse(reference.slice(readAt.length).replace(/^@/, ""));
    if (typeof filename !== "string" || typeof path !== "string") return;
    const directory = dirname(path), id = basename(directory);
    if (dirname(directory) !== root || !/^file-[a-z0-9]{6}$/i.test(id) || !/^attachment(?:\.[a-z0-9]{1,16})?$/i.test(basename(path))) return;
    return { text: end < 0 ? "" : text.slice(end + 2), attachment: { id, filename } };
  } catch { /* Ordinary transcript text may resemble an attachment. */ }
}
