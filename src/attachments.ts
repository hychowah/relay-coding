// A message's files, staged where the agent that gets the message can read them, for the agents that take files. Each
// agent has its own root in the data folder; each message gets one private folder there, `file-XXXXXX/` (0700), its
// id. Its files (0600) are `attachment.ext`, `attachment-2.ext` … in the user's order, keeping a short extension of
// the uploaded name, else the image type's. Each agent writes its own reference text from the staged paths.
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { Agent, MessageFile } from "./config.ts";

// Documents travel by path. Media and embedded copies (including PDFs) keep the smaller limits.
const MiB = 1024 * 1024;
export const ATTACHMENT_LIMITS = { files: 10, fileBytes: 8 * MiB, documentBytes: 32 * MiB, mediaBytes: 32 * MiB, messageBytes: 100 * MiB };
export const isMedia = (mimeType: string) => /^(image|audio|video)\//i.test(mimeType);

/** Where an agent's staged files are kept. */
export const attachmentRoot = (dataDir: string, agent: Agent) => resolve(dataDir, `${agent}-attachments`);

export interface Staged {
  id: string; // the message's folder name
  directory: string;
  files: (MessageFile & { path: string })[]; // in the user's order
}

const imageExtensions = new Map([["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"], ["image/webp", ".webp"]]);
const FOLDER = /^file-[a-z0-9]{6}$/i;
const fileName = (index: number, suffix: string) => `attachment${index ? `-${index + 1}` : ""}${suffix}`;

/** Stage one message's checked files in a new folder of its own. Nothing is left behind when one cannot be written. */
export async function stageAttachments(root: string, files: MessageFile[]): Promise<Staged> {
  let directory: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, "file-"));
    const staged: Staged["files"] = [];
    for (const [index, file] of files.entries()) {
      const extension = extname(file.filename);
      const suffix = /^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : imageExtensions.get(file.mimeType) ?? "";
      const path = join(directory, fileName(index, suffix));
      await writeFile(path, Buffer.from(file.content, "base64"), { mode: 0o600, flag: "wx" });
      staged.push({ ...file, path });
    }
    return { id: basename(directory), directory, files: staged };
  } catch {
    if (directory) await discardAttachments(directory);
    throw new Error("The attachments could not be saved. Your draft is still here");
  }
}

/** The staged message folder that `path` is file number `index` of, under `root`; nothing for any other path. */
export function stagedFolder(root: string, path: string, index: number) {
  const directory = dirname(path), folder = basename(directory);
  return dirname(directory) === root && FOLDER.test(folder)
    && new RegExp(`^${fileName(index, "")}(?:\\.[a-z0-9]{1,16})?$`, "i").test(basename(path)) ? folder : undefined;
}

export async function discardAttachments(directory: string) {
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

// A staged file is needed until the turn that takes the message reads it; the screen shows an old attachment from
// the reference text alone. A week covers a send queued behind a long turn or left unconfirmed.
export const ATTACHMENT_RETENTION = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL = 24 * 60 * 60 * 1000;

/** Remove the staged message folders under `root` last written before the retention period. */
export async function pruneAttachments(root: string, now = Date.now()) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !FOLDER.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const stats = await lstat(directory).catch(() => undefined);
    if (stats?.isDirectory() && now - stats.mtimeMs > ATTACHMENT_RETENTION) await discardAttachments(directory);
  }
}

/** Prune now and then once a day, for the life of the server. */
export function keepAttachmentsPruned(root: string) {
  const prune = () => void pruneAttachments(root);
  prune();
  setInterval(prune, PRUNE_INTERVAL).unref();
}
