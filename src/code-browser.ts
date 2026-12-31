// The code browser's rules, once for every machine a worktree can be on: paths relative to a checked root, every step
// refused when it is a symbolic link and the path checked again after a read, `.git` never listed, text only when
// UTF-8 and at most 512 KiB (8 MiB for a local working HTML preview), a file's bytes up to the caller's limit, and every search bounded. The machine's own file system comes through `BrowserFiles`:
// this computer's (`localFiles`, which also keeps the agents' keys out by path, by hard-link identity and, for this app's own, by how they begin) or a
// device's worker (remote/remote-workspace.ts). Errors omit file system paths. A device that cannot be reached passes
// through as itself (`DeviceUnavailable`), never as an unavailable path.
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { PRIVATE_PREFIX } from "./config.ts";
import { DeviceUnavailable, readFailure } from "./devices.ts";
import { localGit, type Git } from "./workspaces/worktrees.ts";

export const ENTRY_LIMIT = 2_000, FILE_BYTES = 512 * 1024;
const PREVIEW_BYTES = 8 * 1024 * 1024;
const SCAN_LIMIT = 10_000, MATCH_LIMIT = 200, SEARCH_MS = 5_000, TEXT_BYTES = 16 * 1024 * 1024;
const safe = (file: string) => !file.split('/').some((part) => part === '.git' || part === '..' || !part);
interface FileIdentity { dev: number; ino: number }
export interface Protection { protectedFiles: { paths: string[]; identity: FileIdentity | null }[] }
type DirectoryEntry = { name: string; kind: EntryKind; revision?: string };
export type EntryKind = 'file' | 'directory' | 'link' | 'unavailable';

/**
 * The file system of the machine a worktree is on, as the browser reads it. Paths are absolute there; none of these
 * follows a symbolic link.
 */
export interface BrowserFiles {
  /** Whether `path` is a symbolic link; throws with the code ENOENT when nothing is there. */
  isLink(path: string): Promise<boolean>;
  /** `path` with every link resolved. */
  canonical(path: string): Promise<string>;
  /** The same change indicator as in a directory listing, for one working HTML file. */
  revision(path: string): Promise<string | undefined>;
  /** At most `limit` of a folder's entries, each with its own kind. */
  list(path: string, limit: number, revisionFor?: (name: string) => boolean): Promise<DirectoryEntry[]>;
  /**
   * A regular file's first `limit` + 1 bytes; "too large" when it is known to be larger; "protected" for a file the
   * browser never shows. `recheck` answers the path again, after the file is opened or read; a file that is not the
   * one at that path then is refused (throws).
   */
  read(path: string, limit: number, recheck: () => Promise<string>): Promise<Buffer | 'too large' | 'protected'>;
  /** git on that machine. */
  git: Git;
  /**
   * Where each file read would be a round trip, text search in a Git worktree runs git grep there instead: git with
   * `args` in `folder`, stopped at `within`, answering what it printed until then and whether it was stopped.
   */
  grep?: (folder: string, args: string[], within: { timeout: number; maxBytes: number }) => Promise<{ output: string; truncated: boolean }>;
}

// Resolve the nearest existing ancestor as well: a deleted credential may have used symlinked
// config directories, and its historical Git path still needs protection when its inode is gone.
async function canonicalProtectedPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') || dirname(path) === path)
      throw new Error('Protected file paths could not be checked.');
    return join(await canonicalProtectedPath(dirname(path)), basename(path));
  }
}

/** Build one shared exclusion policy for text, search and diffs using metadata only. A missing
 * credential keeps its configured path protected without making ordinary files unavailable.
 */
export async function protection(protectedPaths: string[]): Promise<Protection> {
  return { protectedFiles: await Promise.all(protectedPaths.map(async (path) => ({
    paths: [resolve(path), await canonicalProtectedPath(resolve(path))], identity: await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw new Error('Protected file identities could not be checked.');
    }),
  }))) };
}

/** Path comparison also excludes deleted credentials from Git diffs; identity excludes hard links. `path` is absolute. */
export function isProtected(scope: Protection, path: string, identity?: FileIdentity | null): boolean {
  return scope.protectedFiles.some((entry) => entry.paths.includes(resolve(path))
    || !!identity && entry.identity?.dev === identity.dev && entry.identity?.ino === identity.ino);
}

/**
 * This computer's file system. A read rechecks physical identity at open, so a renamed directory or a replaced link
 * cannot redirect it, and refuses the protected files by path, then by identity, and any file that begins as this app's own secrets do.
 */
export function localFiles(protectedPaths: () => string[]): BrowserFiles {
  let scope: Promise<Protection> | undefined;
  const revision = async (path: string) => {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || isProtected(await (scope ??= protection(protectedPaths())), path, info)) return;
    // The screen orders designs by the second field, the modification time (docs/api.md).
    return `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  };
  return {
    isLink: async (path) => (await lstat(path)).isSymbolicLink(),
    canonical: (path) => realpath(path),
    revision,
    async list(path, limit, revisionFor) {
      const entries: DirectoryEntry[] = [];
      for await (const item of await opendir(path)) {
        if (entries.length === limit) break;
        const entry: DirectoryEntry = { name: item.name, kind: item.isSymbolicLink() ? 'link' : item.isDirectory() ? 'directory' : item.isFile() ? 'file' : 'unavailable' };
        if (entry.kind === 'file' && revisionFor?.(entry.name)) entry.revision = await revision(join(path, entry.name));
        entries.push(entry);
      }
      return entries;
    },
    async read(path, limit, recheck) {
      const protecting = await (scope ??= protection(protectedPaths()));
      if (isProtected(protecting, path)) return 'protected';
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat(), current = await stat(await recheck());
        if (info.dev !== current.dev || info.ino !== current.ino || !info.isFile()) throw unavailable();
        if (isProtected(protecting, path, info)) return 'protected';
        if (info.size > limit) return 'too large';
        // Bounded even when the file grows after stat.
        const buffer = Buffer.alloc(limit + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
          if (!chunk.bytesRead) break;
          bytesRead += chunk.bytesRead;
        }
        return buffer.subarray(0, PRIVATE_PREFIX.length).equals(Buffer.from(PRIVATE_PREFIX)) ? 'protected' : buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
    },
    git: localGit,
  };
}

/** Nothing is at the path, as opposed to something that cannot be read. */
export class MissingPath extends Error {}
const unavailable = () => new Error('This path is unavailable or is a symbolic link.');
// A failed read is an unavailable path, unless the device it is on cannot be reached.
const closed = (error: unknown) => readFailure(error, unavailable().message);
// A file or folder a search passes over when it cannot be read; a device that cannot be reached ends the search.
const skipped = (error: unknown) => { if (error instanceof DeviceUnavailable) throw error; };

/** Checked relative paths come from server.ts. Every step is refused when it is a link, and the result must be its own canonical path. */
async function locate(files: BrowserFiles, root: string, file: string) {
  let path = root;
  for (const part of file ? file.split('/') : []) {
    path = posix.join(path, part);
    if (await files.isLink(path)) throw unavailable();
  }
  if (await files.canonical(path) !== path) throw unavailable();
  return path;
}

/** One directory, at most 2,000 entries. Links are listed as unavailable; .git is never listed. */
export async function directory(files: BrowserFiles, root: string, folder: string, revisionFor?: (name: string) => boolean) {
  try {
    const path = await locate(files, root, folder);
    // One past the limit shows the listing was cut, and one more stands in for `.git`.
    const all = (await files.list(path, ENTRY_LIMIT + 2, revisionFor)).filter((entry) => entry.name !== '.git');
    await locate(files, root, folder);
    const entries = all.slice(0, ENTRY_LIMIT);
    entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
    return { entries, truncated: all.length > ENTRY_LIMIT };
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new MissingPath(unavailable().message) : closed(error);
  }
}

/** A preview tab can name a working file outside the bounded design listing. */
export async function fileRevision(files: BrowserFiles, root: string, file: string) {
  try {
    const revision = await files.revision(await locate(files, root, file));
    await locate(files, root, file);
    return revision;
  } catch (error) {
    if (error instanceof DeviceUnavailable) throw error;
    // Without a revision the screen asks for the checked read again, including its refusal.
    return undefined;
  }
}

/**
 * A file's bytes, at most `limit`, by the rules above: every step refused when it is a link, a regular file that is still
 * the one at its path once opened, and never a protected one. `root` is a real path and `file` a relative one.
 */
export async function fileBytes(files: BrowserFiles, root: string, file: string, limit: number): Promise<Buffer | 'too large' | 'protected'> {
  try {
    const read = await files.read(await locate(files, root, file), limit, () => locate(files, root, file));
    return typeof read !== 'string' && read.length > limit ? 'too large' : read;
  } catch (error) { throw closed(error); }
}

/** Text beyond the ordinary limit is for preview and download only, never the editor or version history. */
export async function fileText(files: BrowserFiles, root: string, file: string, purpose?: "preview"):
  Promise<{ text?: string; previewOnly?: boolean; unavailable?: string }> {
  const limit = purpose === "preview" ? PREVIEW_BYTES : FILE_BYTES;
  const read = await fileBytes(files, root, file, limit);
  if (read === 'protected') return { unavailable: 'This file is not available in the code browser.' };
  if (read === 'too large') return { unavailable: purpose === "preview" ? 'This file is larger than 8 MiB.' : 'This file is larger than 512 KiB.' };
  if (read.includes(0)) return { unavailable: 'Binary files cannot be displayed.' };
  try {
    // Keep a leading UTF-8 marker in the downloaded copy.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: purpose === 'preview' }).decode(read);
    return read.length > FILE_BYTES ? { text, previewOnly: true } : { text };
  } catch { return { unavailable: 'This file is not UTF-8 text.' }; }
}

// A matching line as a result shows it: from 100 characters before the match, at most 300.
function snippet(line: string, needle: string) {
  const begin = Math.max(0, line.toLowerCase().indexOf(needle) - 100);
  return (begin ? '…' : '') + line.slice(begin, begin + 300);
}

/** Search literal text or filenames. Git's file universe excludes ignored untracked files. Plain folders
 * use a bounded walk. At most 10,000 candidates, 200 results, 16 MiB text and five seconds per search.
 * Partial answers always say so; symlinks, .git, binary and large files are never searched for content.
 */
export async function search(files: BrowserFiles, root: string, query: string, mode: 'names' | 'text', git: boolean) {
  const deadline = Date.now() + SEARCH_MS, needle = query.toLowerCase();
  if (mode === 'text' && git && files.grep) return grep(files.grep, root, query, needle);
  let list: string[] = [], truncated = false, skips = 0, bytes = 0;
  if (git) {
    let listed: string;
    try { listed = await files.git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']); }
    catch (error) { throw readFailure(error, 'Search could not list this worktree.'); }
    const all = [...new Set(listed.split('\0').filter((file) => file && safe(file)))];
    list = all.slice(0, SCAN_LIMIT); truncated = all.length > list.length;
  } else {
    const pending = ['']; let visited = 0;
    while (pending.length && list.length < SCAN_LIMIT && visited++ < SCAN_LIMIT && Date.now() < deadline) {
      const folder = pending.shift()!;
      try {
        const found = await directory(files, root, folder); truncated ||= found.truncated;
        for (const entry of found.entries) {
          const path = folder ? `${folder}/${entry.name}` : entry.name;
          if (entry.kind === 'directory') pending.push(path);
          else if (entry.kind === 'file') list.push(path);
        }
      } catch (error) { skipped(error); skips++; }
    }
    truncated ||= pending.length > 0 || list.length > SCAN_LIMIT;
    list = list.slice(0, SCAN_LIMIT);
  }
  const results: { file: string; line?: number; text?: string }[] = [];
  outer: for (const file of list) {
    if (Date.now() >= deadline || bytes >= TEXT_BYTES || results.length >= MATCH_LIMIT) { truncated = true; break; }
    if (mode === 'names') { if (file.toLowerCase().includes(needle)) results.push({ file }); continue; }
    try {
      const result = await fileText(files, root, file);
      if (result.text === undefined) { skips++; continue; }
      bytes += Buffer.byteLength(result.text);
      const lines = result.text.split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index].toLowerCase().includes(needle)) continue;
        if (results.length === MATCH_LIMIT) { truncated = true; break outer; }
        results.push({ file, line: index + 1, text: snippet(lines[index], needle) });
      }
    } catch (error) { skipped(error); skips++; }
  }
  return { results, truncated, skipped: skips };
}

// Text search by git grep where the worktree is: literal and case-insensitive, untracked files included and ignored
// ones not, binary files skipped, within the search's time and a bound on what it prints. A search stopped there keeps
// the matches read, but not the last line, which may be cut.
async function grep(run: NonNullable<BrowserFiles['grep']>, root: string, query: string, needle: string) {
  let found: { output: string; truncated: boolean };
  try { found = await run(root, ['grep', '--untracked', '-I', '-i', '-F', '-n', '--no-color', '-z', '-e', query, '--'], { timeout: SEARCH_MS, maxBytes: TEXT_BYTES }); }
  catch (error) { throw readFailure(error, 'Search could not read this worktree.'); }
  const rows = found.output.split('\n');
  if (found.truncated) rows.pop();
  const results: { file: string; line: number; text: string }[] = [];
  let truncated = found.truncated;
  for (const row of rows) {
    const [file, line, ...rest] = row.split('\0');
    if (!file || !line || !safe(file)) continue;
    if (results.length === MATCH_LIMIT) { truncated = true; break; }
    results.push({ file, line: Number(line), text: snippet(rest.join('\0'), needle) });
  }
  return { results, truncated, skipped: 0 };
}
