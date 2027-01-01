import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { Target } from "../config.ts";
import { readFailure } from "../devices.ts";
import { fromPatch, MAX_LINES, type Diff } from "../diff.ts";

const run = promisify(execFile);

// Git's discovery and initialization must agree on the folder. Inherit no Git redirects, configuration or templates.
const setupGit = (cwd: string, args: string[]) => run("git", args, { cwd, timeout: 10_000, maxBuffer: 64 * 1024,
  env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" } });

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const initializing = new Set<string>();

/** Only Git's definite "no repository" counts. A failed listing can also mean a damaged or untrusted repository.
    Check the open directory so that the write uses the same folder as the probe. */
async function outsideGit(folder: string, path: string) {
  if (folder === "/" || folder.split("/").includes(".git") || /[\x00-\x1f\x7f]/.test(folder) || await readlink(path) !== folder) return false;
  if (await lstat(path + "/.git").then(() => true, (error) => error.code !== "ENOENT")) return false;
  return setupGit(path, ["rev-parse", "--git-dir"]).then(() => false, (error) =>
    error.code === 128 && error.stderr.trim() === "fatal: not a git repository (or any of the parent directories): .git");
}

/** Local Linux only. Reserve .git exclusively, then run Git inside that new directory. Pin both directories as for
    design saves. A race or a failed init never authorizes removing or reusing anything that now occupies the name. */
export const localGitSetup = {
  async available(folder: string) {
    await using root = await open(folder, directoryFlags).catch(() => null);
    return !!root && await outsideGit(folder, "/proc/self/fd/" + root.fd).catch(() => false);
  },
  async initialize(target: Target) {
    const folder = target.directory;
    // Two nested workspaces could both pass discovery before either has created its repository.
    for (const other of initializing) if (folder === other || folder.startsWith(other + "/") || other.startsWith(folder + "/")) return false;
    initializing.add(folder);
    try { return await initializeRepository(target); }
    finally { initializing.delete(folder); }
  },
};

async function initializeRepository(target: Target) {
  const folder = target.directory;
  await using root = await open(folder, directoryFlags).catch(() => null);
  if (!root) return false;
  const path = "/proc/self/fd/" + root.fd;
  if (!await outsideGit(folder, path) || await readlink(path) !== folder) return false;
  const created = await mkdir(path + "/.git", { mode: 0o700 }).then(() => true, (error) => {
    if (error.code === "EEXIST") return false;
    throw error;
  });
  if (!created) return false;
  await using git = await open(path + "/.git", directoryFlags);
  const cwd = "/proc/self/fd/" + git.fd;
  if (await readlink(cwd) !== folder + "/.git" || (await readdir(cwd)).length) throw new Error("Changed Git directory");
  await setupGit(cwd, ["--git-dir=.", "--work-tree=..", "init", "--template=", "-b", "main"]);
  if (projectIn(await worktrees(target)) !== folder) throw new Error("Cannot verify Git repository");
  return true;
}

/** git's arguments for a read in `folder`. No optional locks: reading a worktree's state must not take the index lock
    from an agent running git there. */
const gitArgs = (folder: string, args: string[]) => ["--no-optional-locks", "--literal-pathspecs", "-C", folder, ...args];

/**
 * Runs git with `args` in `folder` and answers its output; it throws when git fails, except that with `differs` an
 * exit status of 1 without a message is an answer (git diff --no-index comparing two paths that differ). This
 * computer's git, or a device's (remote/remote-workspace.ts), behind the same reads below. A device that cannot be
 * reached throws its own reason (`DeviceUnavailable`), which the reads pass through.
 */
export type Git = (folder: string, args: string[], differs?: boolean) => Promise<string>;
/** Runs a program by its argument list in `folder` and answers how it ended; throws only when it could not run it. */
export type Run = (argv: string[], folder: string) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** git through `run`, on this computer or a device, with the arguments and answers every read here relies on. */
export function gitOver(runIn: Run): Git {
  return async (folder, args, differs = false) => {
    const ran = await runIn(["git", ...gitArgs(folder, args)], folder);
    if (ran.code === 0 || (differs && ran.code === 1 && !ran.stderr)) return ran.stdout;
    throw ran.code === null ? new Error("git failed") : new GitRefused("git failed");
  };
}
/** Git ran and answered with an error, unlike a git that could not be run or did not end. */
class GitRefused extends Error {}

/** This computer's git, bounded to ten seconds and 32 MiB of output. */
export const localGit = gitOver(([command, ...args]) => run(command, args, { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 })
  .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error) => {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }));

/** A git worktree of a target. A session belongs to the worktree whose folder is its own (`treeOf`). */
export interface Worktree {
  branch: string; // empty when detached
  folder: string; // where one works in it
  /** Only on a main worktree whose Git data is in a folder of its own, for which git lists that folder: what git lists. */
  gitName?: string;
}

/**
 * The project these worktrees make: the path git lists first. It is what the project is called wherever something is
 * kept by project, here and in the coding mailbox, because every process works it out alike from any of its worktrees.
 * It is no folder to work in: that is the main worktree's `folder`, which can only be told by evidence.
 */
export const projectIn = (trees: Worktree[]): string | undefined => trees[0]?.gitName ?? trees[0]?.folder;

/** The worktree a session in `folder` belongs to. One in a separate Git folder, where this app started sessions while
    it took that for the main worktree, belongs to the main worktree. Nothing new starts or opens there. */
export const treeOf = (trees: Worktree[], folder: string) => trees.find((tree) => tree.folder === folder || tree.gitName === folder);
/** Every folder whose sessions belong to these worktrees. */
export const sessionFolders = (trees: Worktree[]) => trees.flatMap(({ folder, gitName }) => gitName ? [folder, gitName] : [folder]);

// Each target's last `git worktree list`, by its folder, so a session snapshot finds its worktree without running git.
const known = new Map<string, Worktree[]>();

/** The target's worktrees as git reports them now, the main one first. Throws a phrase safe to show. */
export async function worktrees(target: Target): Promise<Worktree[]> {
  let found: Worktree[];
  try { found = await listWorktrees(target.directory, localGit, (path) => stat(path).then(() => true, () => false)); }
  catch { throw new Error(`git cannot list the worktrees of ${target.name}`); }
  known.set(target.directory, found);
  unlisted.delete(target.directory);
  return found;
}

// When git last could not list a target that it never listed, such as an added folder outside git, so the sidebar's
// refreshes do not run git for it each time.
const unlisted = new Map<string, number>();
const RETRY_AFTER = 60_000; // ms

/** The target's worktrees as git last listed them, listing them if it has not yet. None while git cannot list them, which is tried again after a minute. */
export async function knownWorktrees(target: Target): Promise<Worktree[]> {
  const listed = known.get(target.directory);
  if (listed) return listed;
  if (Date.now() - (unlisted.get(target.directory) ?? -Infinity) < RETRY_AFTER) return [];
  return worktrees(target).catch(() => { unlisted.set(target.directory, Date.now()); return []; });
}

// Folders that no target listed even after listing them again, with when, so they are not relisted for each refresh.
const unplaced = new Map<string, number>();

/**
 * Lists every target's worktrees again, once, when an existing folder in `folders` is neither a target's folder nor in
 * its last listing, such as a worktree made since. A folder that still fits none waits a minute before it counts again.
 */
export async function relistFor(targets: Target[], folders: string[]): Promise<void> {
  const now = Date.now();
  for (const [folder, at] of unplaced) if (now - at >= RETRY_AFTER) unplaced.delete(folder);
  const seen = (listed: Worktree[][]) => new Set([...targets.map((target) => target.directory), ...sessionFolders(listed.flat())]);
  const before = seen(await Promise.all(targets.map(knownWorktrees)));
  const unseen = folders.filter((folder) => !before.has(folder) && !unplaced.has(folder));
  const present = await Promise.all(unseen.map((folder) => stat(folder).then((found) => found.isDirectory(), () => false)));
  if (!present.some(Boolean)) return;
  const after = seen(await Promise.all(targets.map((target) => worktrees(target).catch(() => []))));
  unseen.forEach((folder, index) => { if (present[index] && !after.has(folder)) unplaced.set(folder, now); });
}

/** When a worktree last changed: its last commit, in milliseconds. For the bar only. */
export async function lastChange(folder: string, run: Git = localGit): Promise<number> {
  return Number(await run(folder, ["log", "-1", "--format=%ct"]).catch(() => "0")) * 1000;
}

/**
 * The worktrees `git worktree list` reports in `folder`, the main one first, without prunable ones. `exists` says whether
 * a path is there, on the machine `run` runs git on. An ordinary repository costs that one git command.
 */
export async function listWorktrees(folder: string, run: Git, exists: (path: string) => Promise<boolean>): Promise<Worktree[]> {
  const [first, ...others] = (await run(folder, ["worktree", "list", "--porcelain"])).split("\n\n").filter((entry) => entry.startsWith("worktree ")).map((entry) => {
    const lines = entry.split("\n");
    const value = (key: string) => lines.find((line) => line.startsWith(key + " "))?.slice(key.length + 1) ?? "";
    return { folder: value("worktree"), branch: value("branch").replace(/^refs\/heads\//, ""), bare: lines.includes("bare"), prunable: lines.some((line) => line.startsWith("prunable")) };
  });
  if (!first) return [];
  const main = first.bare || await exists(`${first.folder}/.git`) ? first.folder : await workingFolder(first.folder, folder, run);
  return [{ folder: main, branch: first.branch, ...(main === first.folder ? {} : { gitName: first.folder }) },
    ...others.filter(({ prunable }) => !prunable).map(({ folder, branch }) => ({ folder, branch }))];
}

/**
 * The working folder of a repository whose Git data is in `gitFolder`, which git lists as its main worktree, asked from
 * `folder`; `gitFolder` when that cannot be told for certain. Only a folder that leads back to `gitFolder` by itself
 * counts: `core.worktree` can be missing or name a folder of something else. A submodule stays as git lists it. The
 * coding mailbox holds the same rule (packages/coding-mailbox/src/roles.ts), and tests/repositories.ts tests both.
 */
async function workingFolder(gitFolder: string, folder: string, run: Git): Promise<string> {
  // A git that could not run says nothing about the repository, so then the listing fails as a whole.
  const refused = (error: unknown) => { if (error instanceof GitRefused) return ""; throw error; };
  for (const from of new Set([folder, gitFolder])) {
    const top = (await run(from, ["rev-parse", "--show-toplevel"]).catch(refused)).replace(/\n$/, "");
    // Asked there, because git inside a submodule's own Git folder does not say that it is one.
    if (top && await run(top, ["rev-parse", "--absolute-git-dir", "--show-superproject-working-tree"]).catch(refused) === `${gitFolder}\n`) return top;
  }
  return gitFolder;
}

/** A file with uncommitted work compared with HEAD. An untracked file's lines are not counted. */
export interface Change {
  file: string; // relative to the worktree's folder
  status: "modified" | "added" | "deleted" | "untracked";
  added: number;
  removed: number;
}

/** Compare with HEAD, or with Git's empty tree before the first commit. Ask Git for the tree's name in the
    repository's object format without writing it. No extra commands for a repository with commits. */
async function diffFromHead(folder: string, run: Git, args: string[]) {
  const diff = (base: string) => run(folder, ["diff", base, "--no-renames", ...args]);
  try { return await diff("HEAD"); }
  catch (error) {
    if (!(error instanceof GitRefused) || !(await run(folder, ["status", "--porcelain=v2", "--branch", "-uno"])).startsWith("# branch.oid (initial)\n")) throw error;
    return diff((await run(folder, ["hash-object", "-t", "tree", "/dev/null"])).trim());
  }
}

/** A worktree's uncommitted work, then untracked files. Throws a phrase safe to show. */
export async function changes(folder: string, run: Git = localGit): Promise<Change[]> {
  let counted: string, named: string, status: string;
  try {
    [counted, named, status] = await Promise.all([diffFromHead(folder, run, ["--numstat", "-z", "--"]),
      diffFromHead(folder, run, ["--name-status", "-z", "--"]),
      run(folder, ["status", "--porcelain", "--no-renames", "--untracked-files=all", "-z"])]);
  } catch (error) { throw readFailure(error, "git cannot read this worktree's changes"); }
  const entries = (text: string) => text.split("\0").filter(Boolean);
  // name-status -z alternates a status letter and a path.
  const letters = new Map<string, string>();
  for (let index = 0, list = entries(named); index + 1 < list.length; index += 2) letters.set(list[index + 1], list[index]);
  const tracked = entries(counted).map((entry): Change => {
    const [added, removed, ...name] = entry.split("\t"), file = name.join("\t"), letter = letters.get(file);
    // A binary file's counts are "-".
    return { file, status: letter === "D" ? "deleted" : letter === "A" ? "added" : "modified", added: Number(added) || 0, removed: Number(removed) || 0 };
  });
  // A path both deleted from the index and still on disk (`git rm --cached`) is listed once, as deleted.
  const untracked = entries(status).filter((entry) => entry.startsWith("?? ") && !letters.has(entry.slice(3)))
    .map((entry): Change => ({ file: entry.slice(3), status: "untracked", added: 0, removed: 0 }));
  return [...tracked, ...untracked];
}

/**
 * One changed file's diff against HEAD; an untracked file is all added. Over MAX_LINES only the counts
 * are kept. Throws a phrase safe to show.
 */
export async function fileDiff(folder: string, change: Change, run: Git = localGit): Promise<Diff> {
  const none = { file: change.file, added: 0, removed: 0, hunks: [] };
  let patch: string;
  try {
    // Comparing two paths, git answers 1 when they differ.
    patch = change.status !== "untracked" ? await diffFromHead(folder, run, ["--", change.file])
      : await run(folder, ["diff", "--no-index", "--", "/dev/null", change.file], true);
  } catch (error) { throw readFailure(error, "git cannot show this file's changes"); }
  // A binary file or a mode change has no lines to show.
  const diff = { ...fromPatch(patch)[0] ?? none, file: change.file };
  return patch.split("\n").length > MAX_LINES ? { ...diff, hunks: [] } : diff;
}
