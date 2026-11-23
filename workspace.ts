import { execFile } from "node:child_process";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Target } from "./config.ts";
import { fromPatch, type Diff } from "./diff.ts";

const run = promisify(execFile);
const gitArgs = (folder: string, args: string[]) => ["--no-optional-locks", "--literal-pathspecs", "-C", folder, ...args];
const gitOptions = { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 };
// No optional locks: reading a worktree's state must not take the index lock from an agent running git there.
const git = async (folder: string, ...args: string[]) => (await run("git", gitArgs(folder, args), gitOptions)).stdout;
// Above this many patch lines, a file's diff keeps only its counts, as fromStrings does.
const MAX_PATCH_LINES = 5_000;

/** A git worktree of a target. Its folder is the path git reports; a session belongs to the worktree whose folder is its hapi folder. */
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
  const found = listed.split("\n\n").filter((entry) => entry.startsWith("worktree ")).map((entry) => {
    const lines = entry.split("\n");
    const value = (key: string) => lines.find((line) => line.startsWith(key + " "))?.slice(key.length + 1) ?? "";
    return { folder: value("worktree"), branch: value("branch").replace(/^refs\/heads\//, ""), prunable: lines.some((line) => line.startsWith("prunable")) };
  }).filter((worktree) => !worktree.prunable).map(({ folder, branch }) => ({ folder, branch }));
  known.set(target.directory, found);
  return found;
}

/** The target's worktrees as git last listed them, listing them if it has not yet. None while git cannot list them, which is tried again next time. */
export async function knownWorktrees(target: Target): Promise<Worktree[]> {
  return known.get(target.directory) ?? worktrees(target).catch(() => []);
}

/** When a worktree last changed: its last commit, in milliseconds. For the bar only. */
export async function lastChange(folder: string): Promise<number> {
  return Number(await git(folder, "log", "-1", "--format=%ct").catch(() => "0")) * 1000;
}

/** A file with uncommitted work compared with HEAD. An untracked file's lines are not counted. */
export interface Change {
  file: string; // relative to the worktree's folder
  status: "modified" | "added" | "deleted" | "untracked";
  added: number;
  removed: number;
}

/** A worktree's uncommitted work compared with HEAD: what `git diff HEAD` shows, then untracked files. Throws a phrase safe to show. */
export async function changes(folder: string): Promise<Change[]> {
  let counted: string, named: string, status: string;
  try {
    [counted, named, status] = await Promise.all([git(folder, "diff", "HEAD", "--no-renames", "--numstat", "-z"),
      git(folder, "diff", "HEAD", "--no-renames", "--name-status", "-z"),
      git(folder, "status", "--porcelain", "--no-renames", "--untracked-files=all", "-z")]);
  } catch { throw new Error("git cannot read this worktree's changes"); }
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
 * One changed file's diff against HEAD; an untracked file is all added. Over MAX_PATCH_LINES only the counts
 * are kept. Throws a phrase safe to show.
 */
export async function fileDiff(folder: string, change: Change): Promise<Diff> {
  const none = { file: change.file, added: 0, removed: 0, hunks: [] };
  let patch: string;
  try {
    if (change.status !== "untracked") patch = await git(folder, "diff", "HEAD", "--no-renames", "--", change.file);
    else {
      // git compares a directory, or a symlink to one, with a file inside it, which may be outside the worktree.
      // A symlink to a file shows only its target's name.
      const path = join(folder, change.file), entry = await lstat(path);
      const plain = entry.isFile() || (entry.isSymbolicLink() && !(await stat(path).catch(() => null))?.isDirectory());
      if (!plain) return none;
      // Comparing two paths, git answers 1 when they differ.
      patch = (await run("git", gitArgs(folder, ["diff", "--no-index", "--", "/dev/null", change.file]), gitOptions)
        .catch((error) => error.code === 1 && !error.stderr ? error : Promise.reject(error))).stdout;
    }
  } catch { throw new Error("git cannot show this file's changes"); }
  // A binary file or a mode change has no lines to show.
  const diff = { ...fromPatch(patch)[0] ?? none, file: change.file };
  return patch.split("\n").length > MAX_PATCH_LINES ? { ...diff, hunks: [] } : diff;
}
