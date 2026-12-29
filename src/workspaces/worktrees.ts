import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { Target } from "../config.ts";
import { readFailure } from "../devices.ts";
import { fromPatch, MAX_LINES, type Diff } from "../diff.ts";

const run = promisify(execFile);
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
const git = (folder: string, ...args: string[]) => localGit(folder, args);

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

/** A worktree's uncommitted work compared with HEAD: what `git diff HEAD` shows, then untracked files. Throws a phrase safe to show. */
export async function changes(folder: string, run: Git = localGit): Promise<Change[]> {
  let counted: string, named: string, status: string;
  try {
    [counted, named, status] = await Promise.all([run(folder, ["diff", "HEAD", "--no-renames", "--numstat", "-z"]),
      run(folder, ["diff", "HEAD", "--no-renames", "--name-status", "-z"]),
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
    patch = change.status !== "untracked" ? await run(folder, ["diff", "HEAD", "--no-renames", "--", change.file])
      : await run(folder, ["diff", "--no-index", "--", "/dev/null", change.file], true);
  } catch (error) { throw readFailure(error, "git cannot show this file's changes"); }
  // A binary file or a mode change has no lines to show.
  const diff = { ...fromPatch(patch)[0] ?? none, file: change.file };
  return patch.split("\n").length > MAX_LINES ? { ...diff, hunks: [] } : diff;
}
