import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const FILE_BYTES = 512 * 1024, ENTRY_LIMIT = 2_000, SCAN_LIMIT = 10_000, MATCH_LIMIT = 200;
const safe = (file: string) => !file.split('/').some((part) => part === '.git' || part === '..' || !part);
interface FileIdentity { dev: number; ino: number }
export interface ReadScope { root: string; protectedFiles: { paths: string[]; identity: FileIdentity | null }[] }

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
export async function readScope(root: string, protectedPaths: string[]): Promise<ReadScope> {
  return { root, protectedFiles: await Promise.all(protectedPaths.map(async (path) => ({
    paths: [resolve(path), await canonicalProtectedPath(resolve(path))], identity: await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw new Error('Protected file identities could not be checked.');
    }),
  }))) };
}

/** Path comparison also excludes deleted credentials from Git diffs; identity excludes hard links. */
export function isProtected(scope: ReadScope, file: string, identity?: FileIdentity | null): boolean {
  return scope.protectedFiles.some((entry) => entry.paths.includes(resolve(scope.root, file))
    || !!identity && entry.identity?.dev === identity.dev && entry.identity?.ino === identity.ino);
}

const unavailable = () => new Error('This path is unavailable or is a symbolic link.');

/** Checked relative paths come from server.ts. Descendants discovered during reads never follow links.
 * Recheck physical identity at open: a renamed directory or replaced link must not redirect a read.
 * No session/agent channel is involved. Errors deliberately omit filesystem paths.
 */
async function locate(root: string, file: string) {
  let path = root;
  for (const part of file ? file.split('/') : []) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw unavailable();
  }
  if (relative(root, await realpath(path)) !== file) throw unavailable();
  return path;
}

/** One directory, at most 2,000 entries. Links are listed as unavailable; .git is never listed. */
export async function directory(root: string, folder: string) {
  try {
    const path = await locate(root, folder), entries: { name: string; kind: string }[] = [];
    const handle = await opendir(path);
    let truncated = false;
    for await (const item of handle) {
      if (item.name === '.git') continue;
      if (entries.length === ENTRY_LIMIT) { truncated = true; break; }
      entries.push({ name: item.name, kind: item.isSymbolicLink() ? 'link' : item.isDirectory() ? 'directory' : item.isFile() ? 'file' : 'unavailable' });
    }
    await locate(root, folder);
    entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
    return { entries, truncated };
  } catch { throw unavailable(); }
}

/** UTF-8 text only, bounded even when the file grows after stat; binary/large files are placeholders. */
export async function fileText(scope: ReadScope, file: string): Promise<{ text?: string; unavailable?: string }> {
  const { root } = scope;
  const protectedMessage = { unavailable: 'This file is not available in the code browser.' };
  if (isProtected(scope, file)) return protectedMessage;
  let handle;
  try {
    const path = await locate(root, file);
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    const current = await stat(await locate(root, file));
    if (info.dev !== current.dev || info.ino !== current.ino || !info.isFile()) throw unavailable();
    if (isProtected(scope, file, info)) return protectedMessage;
    if (info.size > FILE_BYTES) return { unavailable: 'This file is larger than 512 KiB.' };
    const buffer = Buffer.alloc(FILE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > FILE_BYTES) return { unavailable: 'This file is larger than 512 KiB.' };
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return { unavailable: 'Binary files cannot be displayed.' };
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
    catch { return { unavailable: 'This file is not UTF-8 text.' }; }
  } catch { throw unavailable(); }
  finally { await handle?.close(); }
}

/** Search literal text or filenames. Git's file universe excludes ignored untracked files. Plain folders
 * use a bounded walk. At most 10,000 candidates, 200 results, 16 MiB text and five seconds per search.
 * Partial answers always say so; symlinks, .git, binary and large files are never searched for content.
 */
export async function search(scope: ReadScope, query: string, mode: 'names' | 'text', git: boolean) {
  const { root } = scope;
  const deadline = Date.now() + 5_000;
  let files: string[] = [], truncated = false, skipped = 0, bytes = 0;
  if (git) {
    try {
      const { stdout } = await run('git', ['--no-optional-locks', '-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 });
      const all = [...new Set(stdout.split('\0').filter((file) => file && safe(file)))];
      files = all.slice(0, SCAN_LIMIT); truncated = all.length > files.length;
    } catch { throw new Error('Search could not list this worktree.'); }
  } else {
    const pending = ['']; let visited = 0;
    while (pending.length && files.length < SCAN_LIMIT && visited++ < SCAN_LIMIT && Date.now() < deadline) {
      const folder = pending.shift()!;
      try {
        const list = await directory(root, folder); truncated ||= list.truncated;
        for (const entry of list.entries) {
          const path = folder ? `${folder}/${entry.name}` : entry.name;
          if (entry.kind === 'directory') pending.push(path);
          else if (entry.kind === 'file') files.push(path);
        }
      } catch { skipped++; }
    }
    truncated ||= pending.length > 0 || files.length > SCAN_LIMIT;
    files = files.slice(0, SCAN_LIMIT);
  }
  const results: { file: string; line?: number; text?: string }[] = [];
  const needle = query.toLowerCase();
  outer: for (const file of files) {
    if (Date.now() >= deadline || bytes >= 16 * 1024 * 1024 || results.length >= MATCH_LIMIT) { truncated = true; break; }
    if (mode === 'names') { if (file.toLowerCase().includes(needle)) results.push({ file }); continue; }
    try {
      const result = await fileText(scope, file);
      if (result.text === undefined) { skipped++; continue; }
      bytes += Buffer.byteLength(result.text);
      const lines = result.text.split('\n');
      for (let index = 0; index < lines.length; index++) {
        const match = lines[index].toLowerCase().indexOf(needle);
        if (match < 0) continue;
        if (results.length === MATCH_LIMIT) { truncated = true; break outer; }
        const begin = Math.max(0, match - 100);
        results.push({ file, line: index + 1, text: (begin ? '…' : '') + lines[index].slice(begin, begin + 300) });
      }
    } catch { skipped++; }
  }
  return { results, truncated, skipped };
}
