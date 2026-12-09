import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { MessageFile } from "./config.ts";

export const claudeAttachmentRoot = (dataDir: string) => resolve(dataDir, "claude-attachments");
const label = "Attached file ";
const readAt = "Read the attached file at ";
// A caption may mention files deliberately. The uploaded filename is just a label.
const quote = (text: string) => JSON.stringify(text).replaceAll("@", "\\u0040");
const imageExtensions = new Map([["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"], ["image/webp", ".webp"]]);

// One message's files share one folder, `file-XXXXXX/`, named by the message's attachment id. Its files are
// `attachment.ext`, `attachment-2.ext` … in the user's order. The text the daemon gets has one `Attached file` / `Read
// the attached file at` pair per file, then a blank line and the caption. A one-file message is the format this app
// sent before it took several files, so older transcripts read back the same way.
const fileName = (index: number, suffix: string) => `attachment${index ? `-${index + 1}` : ""}${suffix}`;

/** Stage one message's checked files for the text-only daemon. Accepted or unconfirmed turns may read them later. */
export async function stageClaudeAttachments(root: string, files: MessageFile[], caption: string) {
  let directory: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, "file-"));
    const references: string[] = [];
    for (const [index, file] of files.entries()) {
      const extension = extname(file.filename);
      const suffix = /^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : imageExtensions.get(file.mimeType) ?? "";
      const path = join(directory, fileName(index, suffix));
      await writeFile(path, Buffer.from(file.content, "base64"), { mode: 0o600, flag: "wx" });
      // A normal mention can load the file automatically. The Read instruction also covers files
      // over Claude's mention size limit and paths its mention parser cannot represent.
      const reference = /["#\\\x00-\x1f\x7f]/.test(path) ? quote(path) : `@"${path}"`;
      references.push(`${label}${quote(file.filename)}\n${readAt}${reference}`);
    }
    return { id: basename(directory), text: references.join("\n") + (caption ? `\n\n${caption}` : ""), directory };
  } catch {
    if (directory) await discardClaudeAttachment(directory);
    throw new Error("The attachments could not be saved. Your draft is still here");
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

/** Recover the caption and filenames from this app's attachment reference without reading the files. */
export function displayedClaudeAttachments(root: string, text: string) {
  if (!text.startsWith(label)) return;
  const end = text.indexOf("\n\n");
  const lines = text.slice(0, end < 0 ? undefined : end).split("\n");
  if (lines.length % 2) return;
  const filenames: string[] = [];
  let id: string | undefined;
  try {
    for (let at = 0; at < lines.length; at += 2) {
      const [named, reference] = [lines[at]!, lines[at + 1]!];
      if (!named.startsWith(label) || !reference.startsWith(readAt)) return;
      const filename = JSON.parse(named.slice(label.length));
      const path = JSON.parse(reference.slice(readAt.length).replace(/^@/, ""));
      if (typeof filename !== "string" || typeof path !== "string") return;
      const directory = dirname(path), folder = basename(directory);
      if (dirname(directory) !== root || !/^file-[a-z0-9]{6}$/i.test(folder) || (id ?? folder) !== folder
        || !new RegExp(`^${fileName(at / 2, "")}(?:\\.[a-z0-9]{1,16})?$`, "i").test(basename(path))) return;
      id = folder;
      filenames.push(filename);
    }
  } catch { return; /* Ordinary transcript text may resemble an attachment. */ }
  if (!id) return;
  return { text: end < 0 ? "" : text.slice(end + 2), attachment: { id, filenames } };
}
