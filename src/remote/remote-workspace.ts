// The devices the devices file lists, each with its worker (worker.ts) and its workspace host (workspace-host.ts): the
// same reads and answers as this computer's, by the same code, with the device's own git and file system through its
// worker. Every path check runs against the device's file system, by its worker. A host's folders are place keys
// (devices.ts); the worker gets the device's own paths. Nothing here connects unless a caller asks; a host's sidebar
// listings never do.
import { posix } from "node:path";
import type { BrowserFiles, EntryKind } from "../code-browser.ts";
import * as codeBrowser from "../code-browser.ts";
import { placeKey, placeOf, readFailure, UNKNOWN_DEVICE, type Device } from "../devices.ts";
import { RpcRefused } from "../json-rpc.ts";
import { changes, fileDiff, gitOver, lastChange, listWorktrees, type Git, type Worktree } from "../workspaces/worktrees.ts";
import type { WorkspaceHost } from "../workspace-host.ts";
import { createWorker, type DeviceStatus, type RemoteMetadata, type Worker, type WorkerChannel, type WorkerContext } from "./worker.ts";

/** A device as the screen shows it: its name and how its worker stands. */
export interface DeviceView extends DeviceStatus { id: string; name: string }

export interface RemoteWorkspaces {
  /** The device by id; undefined for `local` or one the devices file does not list. */
  device(id: string): Device | undefined;
  /** Any device as the screen shows it, one the devices file does not list (or no one can name) included. */
  view(id: string): DeviceView;
  /** The device's worker, which its Codex conversations also start their executor from. */
  worker(id: string): Worker | undefined;
  /** The device's workspace host; undefined for one the devices file does not list. */
  host(id: string): WorkspaceHost | undefined;
  close(): void;
}

export function createRemoteWorkspaces(devices: Device[], context: WorkerContext): RemoteWorkspaces {
  const listed = new Map(devices.map((device) => {
    const worker = createWorker(context, device);
    return [device.id, { device, worker, host: hostOn(device, worker) }];
  }));
  return {
    device: (id) => listed.get(id)?.device,
    view(id) {
      const known = listed.get(id);
      if (known) return { id, name: known.device.name, ...known.worker.status() };
      return { id, name: id === UNKNOWN_DEVICE ? "An unknown device" : id, state: "incompatible", reason: "This device is not configured" };
    },
    worker: (id) => listed.get(id)?.worker,
    host: (id) => listed.get(id)?.host,
    close() { for (const { worker } of listed.values()) worker.close(); },
  };
}

const kindOf = (found: RemoteMetadata | undefined): EntryKind =>
  !found ? "unavailable" : found.isSymlink ? "link" : found.isDirectory ? "directory" : found.isFile ? "file" : "unavailable";

// The code Codex's executor gives only when nothing is at the path (its map_fs_error); a refused read has another.
const NOT_FOUND = -32004;

/** The device's file system through its worker, as the code browser reads it. */
function workerFiles(worker: WorkerChannel, git: Git): BrowserFiles {
  const revisionOf = (info: RemoteMetadata | undefined) => kindOf(info) === "file" && info?.modifiedAtMs !== undefined
    ? `${info.size}:${info.modifiedAtMs}` : undefined;
  return {
    revision: async (path) => revisionOf((await worker.metadataBatch([path]))[0]),
    isLink: async (path) => (await worker.metadata(path).catch((error) => {
      throw error instanceof RpcRefused && error.code === NOT_FOUND ? Object.assign(new Error("nothing is there"), { code: "ENOENT" }) : error;
    })).isSymlink,
    canonical: (path) => worker.canonical(path),
    async list(path, limit, revisionFor) {
      const kept = (await worker.readDirectory(path)).slice(0, limit);
      // The worker's listing follows links, so each entry is looked at again without following one.
      const own = await worker.metadataBatch(kept.map((entry) => posix.join(path, entry.name)));
      return kept.map(({ name }, index) => {
        const info = own[index], kind = kindOf(info);
        // The same `size:modifiedMs` start as on this computer: the screen orders designs by the second field.
        const revision = revisionFor?.(name) ? revisionOf(info) : undefined;
        return { name, kind, revision };
      });
    },
    async read(path, limit, recheck) {
      const info = await worker.metadata(path);
      if (!info.isFile) throw new Error("not a file");
      // Codex's executor reads a file whole, so its size is checked first; the code browser refuses a longer answer.
      if (info.size > limit) return "too large";
      const bytes = await worker.readFile(path);
      await recheck();
      return bytes;
    },
    git,
    // git as `git` runs it, except that a run stopped at its bounds answers what it printed until then.
    async grep(folder, args, within) {
      let truncated = false;
      const output = await gitOver(async (argv, cwd) => {
        const ran = await worker.run(argv, cwd, { ...within, partial: true });
        truncated = !!ran.truncated;
        return truncated ? { ...ran, code: 0 } : ran;
      })(folder, args, true);
      return { output, truncated };
    },
  };
}

function hostOn(device: Device, worker: Worker): WorkspaceHost {
  const listed = new Map<string, Worktree[]>();
  const pathOf = (folder: string) => placeOf(folder).folder;
  // git on the device, in the device's own folder, bounded as this computer's git is.
  const git = gitOver(async (argv, folder) => (await worker.channel()).run(argv, folder, { timeout: 10_000, maxBytes: 32 * 1024 * 1024 }));
  const files = async () => workerFiles(await worker.channel(), git);
  const known = (target: { directory: string }) => listed.get(target.directory) ?? [{ folder: placeKey(device.id, target.directory), branch: "" }];
  return {
    device: device.id,
    terminal: false,
    async worktrees(target, quiet) {
      if (quiet) return known(target);
      let found: Worktree[];
      try {
        const channel = await worker.channel();
        found = await listWorktrees(target.directory, git, (path) => channel.metadata(path).then(() => true, () => false));
      }
      catch (error) { throw readFailure(error, `git cannot list the worktrees of ${target.name}`); }
      const keyed = found.map(({ gitName, ...tree }) => ({ ...tree, folder: placeKey(device.id, tree.folder), ...(gitName ? { gitName: placeKey(device.id, gitName) } : {}) }));
      listed.set(target.directory, keyed);
      return keyed;
    },
    known: async (target) => known(target),
    changes: (folder) => changes(pathOf(folder), git),
    fileDiff: (folder, change) => fileDiff(pathOf(folder), change, git),
    lastChange: (folder) => lastChange(pathOf(folder), git),
    async isRoot(folder) {
      const channel = await worker.channel(), path = pathOf(folder), info = await channel.metadata(path);
      return info.isDirectory && !info.isSymlink && await channel.canonical(path) === path;
    },
    directory: async (root, path, revisionFor) => codeBrowser.directory(await files(), pathOf(root), path, revisionFor),
    fileRevision: async (root, path) => codeBrowser.fileRevision(await files(), pathOf(root), path),
    fileText: async (root, path) => codeBrowser.fileText(await files(), pathOf(root), path),
    search: async (root, query, mode, inGit) => codeBrowser.search(await files(), pathOf(root), query, mode, inGit),
  };
}
