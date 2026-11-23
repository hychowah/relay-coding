import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Target } from "./config.ts";

const run = promisify(execFile);
const git = async (folder: string, ...args: string[]) => (await run("git", ["-C", folder, ...args], { timeout: 10_000 })).stdout;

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
