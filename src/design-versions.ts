// A design file is ordinary HTML. History lives beside it, in .design/.versions,
// as immutable pairs of HTML and metadata. No workspace-supplied path becomes a write path.
import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, unlink, type FileHandle } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import type { WorkspaceHost } from './workspace-host.ts';
import { ENTRY_LIMIT, MissingPath } from './code-browser.ts';
import { DeviceUnavailable } from './devices.ts';

const folder = '.design', archive = folder + '/.versions';
const maxVersions = 500;
export type Version = { id: number; file: string; title: string; parent: number | null; created: number; missing?: boolean };
export const designName = (name: unknown): name is string => typeof name === 'string' && name.length <= 4096
  && /\.html?$/i.test(name) && !/[\x00-\x1f\\\ud800-\udfff]/u.test(name)
  && name.split('/').every((part) => part && !['.', '..', '.git', '.versions'].includes(part));
export const versionTitle = (name: unknown): name is string => typeof name === 'string' && !!name.trim()
  && name.length <= 100 && !/[\x00-\x1f\ud800-\udfff]/u.test(name);
export const parentId = (id: unknown): id is number | null => id === null ||
  (typeof id === 'number' && Number.isSafeInteger(id) && id > 0);

// Walk a bounded number of folders, even for ignored files or outside Git. A missing .design is normal;
// one that is there but cannot be read, or is a link or a file, throws.
export async function discoverDesigns(host: WorkspaceHost, root: string, watch?: string) {
  const pending = [folder], files: string[] = [];
  const revisions: Record<string, string> = {};
  let truncated = false, hasArchive = false;
  scan: for (let i = 0; i < 64 && pending.length; i++) {
    const path = pending.shift()!;
    try {
      const list = await host.directory(root, path, (name) => designName(path + '/' + name));
      truncated ||= list.truncated;
      for (const entry of list.entries) {
        if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/')) continue;
        const next = path + '/' + entry.name;
        if (entry.kind === 'directory') {
          if (next === archive) hasArchive = true;
          else if (entry.name !== '.versions' && pending.length < 64) pending.push(next);
          else if (entry.name !== '.versions') truncated = true;
        }
        if (entry.kind === 'file' && designName(next)) {
          files.push(next);
          if (entry.revision) revisions[next] = entry.revision;
          if (files.length === 200) { truncated = true; break scan; }
        }
      }
    } catch (error) {
      if (error instanceof DeviceUnavailable) throw error;
      if (path !== folder) truncated = true;
      else if (!(error instanceof MissingPath)) throw error;
    }
  }
  // A tab outside the listing gets a revision without adding it to the Design menu.
  if (watch && !files.includes(watch)) {
    const revision = await host.fileRevision(root, watch);
    if (revision) revisions[watch] = revision;
  }
  // A tree created in the editor can have snapshots without a working file.
  let latest;
  if (!files.length && hasArchive && !host.device) {
    try { latest = (await archiveIndex(host, root)).nodes.findLast((node) => !node.missing)?.id; }
    catch (error) {
      if (error instanceof DeviceUnavailable) throw error;
      truncated = true;
    }
  }
  return { files, revisions: files.length || watch ? revisions : undefined, truncated: truncated || pending.length > 0, latest };
}

// Read through the code browser, including its no-link, protected-file and size checks.
// Only well-formed links to earlier nodes of the same tree participate in a branch.
async function archiveIndex(host: WorkspaceHost, root: string) {
  let list;
  try { list = await host.directory(root, archive); }
  catch (error) {
    if (error instanceof DeviceUnavailable) throw error;
    return { nodes: [], full: false };
  }
  const names = new Set(list.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.name));
  const ids = [...names].filter((name) => /^[1-9]\d{0,15}\.json$/.test(name))
    .map((name) => Number(name.slice(0, -5))).sort((a, b) => a - b);
  if (list.truncated || ids.length > maxVersions) throw new Error('Too many versions');
  // A missing HTML file doesn't break other versions' links through its metadata.
  const nodes = ids.filter(Number.isSafeInteger).map((id) => ({ id, missing: !names.has(id + '.html') }));
  return { nodes, full: ids.length >= maxVersions || list.entries.length + 2 > ENTRY_LIMIT };
}

export async function history(host: WorkspaceHost, root: string) {
  const versions: Version[] = [];
  // Do not turn a remote preview into hundreds of sequential metadata reads over SSH.
  if (host.device) return { versions, full: false };
  const { nodes, full } = await archiveIndex(host, root);
  for (const { id, missing } of nodes) {
    try {
      const { text } = await host.fileText(root, archive + '/' + id + '.json');
      if (!text || text.length > 32_000) continue;
      const { file, title, parent, created } = JSON.parse(text);
      if (!designName(file) || !versionTitle(title) || !parentId(parent) || !Number.isSafeInteger(created)) continue;
      if (parent !== null && !versions.some((v) => v.id === parent && v.file === file)) continue;
      versions.push({ id, file, title, parent, created, missing: missing || undefined });
    } catch (error) {
      if (error instanceof DeviceUnavailable) throw error;
    }
  }
  return { versions, full };
}

export function readVersion(host: WorkspaceHost, root: string, id: number) {
  return host.fileText(root, archive + '/' + id + '.html');
}

// Pin each directory before creating the next one. Linux /proc/self/fd keeps writes on
// the checked directory even if another process replaces its name with a symbolic link.
export async function saveLocalVersion(root: string, version: Version, source: string) {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const handles: FileHandle[] = [];
  const created = new Map<string, FileHandle>();
  const reserve = async (name: string) => {
    const file = await open(name, 'wx', 0o600);
    created.set(name, file);
    handles.push(file);
    return file;
  };
  try {
    let path = root, expected = root;
    for (const name of ['', folder, '.versions']) {
      if (name) {
        path += '/' + name;
        expected = expected.replace(/\/$/, '') + '/' + name;
        await mkdir(path, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
      }
      const handle = await open(path, flags);
      handles.push(handle);
      path = '/proc/self/fd/' + handle.fd;
      if (await readlink(path) !== expected) throw new Error('Moved directory');
    }
    const prefix = path + '/' + version.id;
    // Reserve both names before writing any content. Only complete metadata publishes a version.
    const metadata = await reserve(prefix + '.json');
    const html = await reserve(prefix + '.html');
    await html.writeFile(source);
    await metadata.writeFile(JSON.stringify(version));
  } catch (error) {
    // Keep the directory pinned. Never clean up a collision or a name replaced since creation.
    for (const [name, file] of created) {
      try {
        const owned = await file.stat(), current = await lstat(name);
        if (current.dev === owned.dev && current.ino === owned.ino) await unlink(name);
      } catch { /* Cleanup is best effort. Report the original save failure. */ }
    }
    throw error;
  } finally { await Promise.all(handles.map((handle) => handle.close())); }
}

// Serialize membership checks and saves per worktree. Distinct editors can branch from the same version.
const writing = new Set<string>();
export async function addVersion(host: WorkspaceHost, root: string, fields: Pick<Version, 'file' | 'parent' | 'title'>, source: string) {
  if (!host.saveVersion) throw new Error('Unavailable');
  if (writing.has(root)) return { busy: true };
  writing.add(root);
  try {
    const { versions: all, full } = await history(host, root);
    const versions = all.filter((v) => v.file === fields.file);
    if (fields.parent === null ? versions.length > 0 : !versions.some((v) => v.id === fields.parent)) return { versions };
    if (full) return { full: true };
    const created = Date.now(), id = Math.max(created * 1000 + randomInt(1000), (all.at(-1)?.id ?? 0) + 1);
    if (!Number.isSafeInteger(id)) throw new Error('Invalid version id');
    const version = { ...fields, id, created };
    await host.saveVersion(root, version, source);
    return { version, versions: [...versions, version] };
  } finally { writing.delete(root); }
}
