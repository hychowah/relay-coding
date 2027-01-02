// A file the screen's viewer can show (src/view/file-viewer.js): which kinds there are, how large each may be, and the
// one checked read of one. A file a session shows (the coding mailbox, through claude-delivery.ts) and a file a reply
// links to (server.ts) both come through here, so what the viewer gets is always what its type says.
import { extname } from "node:path";
import { fileBytes, type BrowserFiles } from "./code-browser.ts";

export type ViewerType = "pdf" | "png" | "jpeg" | "gif" | "webp" | "html" | "markdown" | "text" | "code";
interface Kind { type: ViewerType; what: string; limit: number; holds: (file: Buffer) => boolean }

const MiB = 1024 * 1024;
const starts = (...bytes: (number | string)[]) => (file: Buffer) => file.subarray(0, 16).indexOf(Buffer.concat(bytes.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from([part])))) === 0;
const isText = (file: Buffer) => {
  if (file.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(file); return true; } catch { return false; }
};
const png: Kind = { type: "png", what: "a PNG picture", limit: 32 * MiB, holds: starts(0x89, "PNG\r\n", 0x1a, "\n") };
const jpeg: Kind = { type: "jpeg", what: "a JPEG picture", limit: 32 * MiB, holds: starts(0xff, 0xd8, 0xff) };
const html: Kind = { type: "html", what: "UTF-8 text", limit: 32 * MiB, holds: isText };
const markdown: Kind = { type: "markdown", what: "UTF-8 text", limit: MiB / 2, holds: isText };
const text: Kind = { type: "text", what: "UTF-8 text", limit: MiB / 2, holds: isText };
// An SVG can hold scripts, so it is no picture here.
const KINDS: Record<string, Kind> = {
  ".pdf": { type: "pdf", what: "a PDF", limit: 32 * MiB, holds: (file) => file.subarray(0, 1024).includes("%PDF-") },
  ".png": png, ".jpg": jpeg, ".jpeg": jpeg,
  ".gif": { type: "gif", what: "a GIF picture", limit: 32 * MiB, holds: (file) => starts("GIF87a")(file) || starts("GIF89a")(file) },
  ".webp": { type: "webp", what: "a WebP picture", limit: 32 * MiB, holds: (file) => starts("RIFF")(file) && file.toString("latin1", 8, 12) === "WEBP" },
  ".html": html, ".htm": html, ".md": markdown, ".markdown": markdown, ".txt": text, ".log": text,
};
const kindOf = (name: string): Kind | undefined => {
  const ending = extname(name).toLowerCase();
  return Object.hasOwn(KINDS, ending) ? KINDS[ending] : undefined;
};

/** Whether the name's ending says one of the viewer's own kinds. Any other file can only be read as code. */
export const hasViewerKind = (name: string) => kindOf(name) !== undefined;

/**
 * The file at `path`, a relative one the caller checked, under `root`, a real path, by the code browser's rules
 * (`fileBytes`). Its type comes from its name, and the bytes agree with it; a name of no known kind is code, which is any
 * UTF-8 text. `refused` says why the file is not shown, a sentence without a path. Throws as `fileBytes` does when
 * nothing readable is there.
 */
export async function viewerFile(files: BrowserFiles, root: string, path: string): Promise<{ type: ViewerType; bytes: Buffer } | { refused: string }> {
  const { type, what, limit, holds } = kindOf(path) ?? { ...text, type: "code" as const };
  const bytes = await fileBytes(files, root, path, limit);
  if (bytes === "protected") return { refused: "This file is never shown." };
  if (bytes === "too large") return { refused: `The file is larger than ${limit < MiB ? `${limit / 1024} KiB` : `${limit / MiB} MiB`}.` };
  if (!bytes.length) return { refused: "The file is empty." };
  if (!holds(bytes)) return { refused: type === "code" ? "This is not a text file, so it cannot be shown." : `The file is named ${extname(path)}, but its contents are not ${what}.` };
  return { type, bytes };
}
