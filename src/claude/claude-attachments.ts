// The text that gives Claude Code a message's staged files (attachments.ts), and the screen's reading of it back.
import { stagedFolder, stageAttachments } from "../attachments.ts";
import type { MessageFile } from "../config.ts";

const label = "Attached file ";
const readAt = "Read the attached file at ";
// A caption may mention files deliberately. The uploaded filename is just a label.
const quote = (text: string) => JSON.stringify(text).replaceAll("@", "\\u0040");

/**
 * Stage one message's checked files for the text-only daemon. Accepted or unconfirmed turns may read them later. The
 * text has one `Attached file` / `Read the attached file at` pair per file, then a blank line and the caption. A
 * one-file message is the format this app sent before it took several files, so older transcripts read back the same way.
 */
export async function stageClaudeAttachments(root: string, files: MessageFile[], caption: string) {
  const staged = await stageAttachments(root, files);
  const references = staged.files.map(({ filename, path }) => {
    // A normal mention can load the file automatically. The Read instruction also covers files
    // over Claude's mention size limit and paths its mention parser cannot represent.
    const reference = /["#\\\x00-\x1f\x7f]/.test(path) ? quote(path) : `@"${path}"`;
    return `${label}${quote(filename)}\n${readAt}${reference}`;
  });
  return { id: staged.id, text: references.join("\n") + (caption ? `\n\n${caption}` : ""), directory: staged.directory };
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
      const folder = stagedFolder(root, path, at / 2);
      if (!folder || (id ?? folder) !== folder) return;
      id = folder;
      filenames.push(filename);
    }
  } catch { return; /* Ordinary transcript text may resemble an attachment. */ }
  if (!id) return;
  return { text: end < 0 ? "" : text.slice(end + 2), attachment: { id, filenames } };
}
