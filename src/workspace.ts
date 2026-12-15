import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { Target } from "./config.ts";
import { readFailure } from "./devices.ts";
import { fromPatch, MAX_LINES, type Diff } from "./diff.ts";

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
    throw new Error("git failed");
  };
}

/** This computer's git, bounded to ten seconds and 32 MiB of output. */
export const localGit = gitOver(([command, ...args]) => run(command, args, { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 })
  .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error) => {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }));
const git = (folder: string, ...args: string[]) => localGit(folder, args);

/** A git worktree of a target. Its folder is the path git reports; a session belongs to the worktree whose folder is its own. */
export interface Worktree {
  branch: string; // empty when detached
  folder: string;
}

// Each target's last `git worktree list`, by its folder, so a session snapshot finds its worktree without running git.
const known = new Map<string, Worktree[]>();

/** The target's worktrees as `git worktree list` reports them now, the main one first. Throws a phrase safe to show. */
export async function worktrees(target: Target): Promise<Worktree[]> {
  let listed: string;
  try { listed = await git(target.directory, "worktree", "list", "--porcelain"); }
  catch { throw new Error(`git cannot list the worktrees of ${target.name}`); }
  const found = worktreesListed(listed);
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
  const seen = (listed: Worktree[][]) => new Set([...targets.map((target) => target.directory), ...listed.flat().map((tree) => tree.folder)]);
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

/** The worktrees in `git worktree list --porcelain`, the main one first, without prunable ones. */
export function worktreesListed(listed: string): Worktree[] {
  return listed.split("\n\n").filter((entry) => entry.startsWith("worktree ")).map((entry) => {
    const lines = entry.split("\n");
    const value = (key: string) => lines.find((line) => line.startsWith(key + " "))?.slice(key.length + 1) ?? "";
    return { folder: value("worktree"), branch: value("branch").replace(/^refs\/heads\//, ""), prunable: lines.some((line) => line.startsWith("prunable")) };
  }).filter((worktree) => !worktree.prunable).map(({ folder, branch }) => ({ folder, branch }));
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
