// Whether a session's folder is for certain in its project's own repository, by Git's own files. A repository, or a
// worktree of one, can stand in another one's folder, and a listing knows of it only later or never: places.ts then
// counts a session there to the outer one. Asked only where a hidden project's session must not pass for that one's.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { LOCAL_DEVICE, placeOf } from "../devices.ts";

const within = (folder: string, outer: string) => folder === outer || folder.startsWith(`${outer}/`);

/** Whether nothing is at `folder`. One that cannot be read is there. */
const isGone = (folder: string) => { try { return !statSync(folder, { throwIfNoEntry: false }); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOTDIR"; } };

/** The worktree around an existing `folder` and the Git data it shares with the others of its repository; no `git` outside
    Git. Undefined when that cannot be told. */
function repositoryOf(folder: string): { folder: string; root: string; git?: string } | undefined {
  // A linked worktree's Git folder names the one it shares.
  const shared = (git: string) => { const named = statSync(join(git, "commondir"), { throwIfNoEntry: false }); return realpathSync(named ? resolve(git, text(join(git, "commondir"))) : git); };
  // Only a file is read: a pipe there would hold the whole app.
  const text = (file: string) => { if (!statSync(file).isFile()) throw new Error("No file"); return readFileSync(file, "utf8").trim(); };
  const isGit = (path: string) => existsSync(join(path, "HEAD")) && (existsSync(join(path, "objects")) || existsSync(join(path, "commondir")));
  try {
    const real = realpathSync(folder);
    for (let root = real; ; root = dirname(root)) {
      const entry = join(root, ".git"), found = statSync(entry, { throwIfNoEntry: false });
      if (found && !found.isDirectory()) {
        const [, git] = /^gitdir: (.+)$/.exec(text(entry)) ?? [];
        return git && isGit(resolve(root, git)) ? { folder: real, root, git: shared(resolve(root, git)) } : undefined;
      }
      if (found && isGit(entry)) return { folder: real, root, git: shared(entry) };
      if (isGit(root)) return { folder: real, root, git: shared(root) };
      if (root === dirname(root)) return { folder: real, root };
    }
  } catch { return undefined; }
}

/**
 * Says of a session's folder, and the working folder `home` of the project it counts to, whether it is surely that
 * project's and in none of the `hidden` folders. A folder that is gone, or is on a device with a hidden project, can be
 * told only by its place: Claude Code puts a repository's own worktrees in `.claude/worktrees`.
 */
export function ownRepositories(hidden: readonly string[]): (folder: string, home: string) => boolean {
  // Of one that is gone, by the folder around it.
  const real = (folder: string): string => { try { return realpathSync(folder); } catch { return dirname(folder) === folder ? folder : join(real(dirname(folder)), basename(folder)); } };
  const away = [...new Set(hidden.flatMap((folder) => placeOf(folder).device === LOCAL_DEVICE ? [resolve(folder), real(folder)] : [folder]))], devices = new Set(hidden.map((folder) => placeOf(folder).device));
  // One around the whole worktree does not count: the worktree is not its project's, or the user would not see it.
  const isAway = (folder: string, root: string) => away.some((one) => within(folder, one) && one.length >= root.length);
  const homes = new Map<string, ReturnType<typeof repositoryOf>>();
  return (given, home) => {
    const folder = placeOf(given).device === LOCAL_DEVICE ? resolve(given) : given;
    const { device } = placeOf(folder), local = device === LOCAL_DEVICE;
    if (!devices.has(device)) return true;
    if (!local) return (folder === home || within(folder, `${home}/.claude/worktrees`)) && !isAway(folder, home);
    if (!homes.has(home)) homes.set(home, repositoryOf(home));
    const own = homes.get(home);
    if (isGone(folder)) return !!own && own.root === own.folder && within(folder, `${home}/.claude/worktrees`) && !isAway(folder, home) && !isAway(real(folder), own.folder);
    const its = repositoryOf(folder);
    if (!own || !its || its.git !== own.git || (!own.git && its.folder !== own.folder)) return false;
    // A project that is a folder in a hidden repository has none of that one's other worktrees.
    if (its.root !== own.root && away.some((one) => within(own.folder, one) && within(one, own.root))) return false;
    const root = within(its.folder, own.folder) && own.folder.length > its.root.length ? own.folder : its.root;
    return !isAway(its.folder, root) && !isAway(folder, its.folder === folder ? root : folder);
  };
}
