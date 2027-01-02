// Whether the work of a worktree's branch is in the repository's main branch, by what git itself can show and nothing else:
// "yes" and "no" are facts, and everything git cannot show is "unknown" with the reason. Git is only read here: it writes no
// index, fetches nothing, and starts no monitor of files.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { deviceOf, LOCAL_DEVICE } from "../devices.ts";
import { placeIn, type WorkspaceListing, type WorkspacePlace } from "./places.ts";
import { gitOver, type Git } from "./worktrees.ts";

/** `why`: with "unknown", a fixed sentence. `uncommittedFiles`: of the folder, which several sessions can share; absent
    when git could not say. */
export interface WorkIn { branch?: string; mainBranch?: string; inMain: "yes" | "no" | "unknown"; why?: string; uncommittedFiles?: number }
const unknown = (why: string): WorkIn => ({ inMain: "unknown", why });

const WITHIN = 10_000, REFLOG = 500; // ms for all of one folder's commands, entries
const run = promisify(execFile);
/** This computer's git until `signal`, kept from fetching what a partial clone lacks and from starting a file monitor or a
    signature check. */
const quietGit = (signal: AbortSignal): Git => gitOver(([command, ...args]) => run(command!, ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...args],
  { signal, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } })
  .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error) => {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }));

/** What git shows of a session's folder, where a workspace on this computer lists it. Nothing is asked of a device. `rootOf`: the
    worktree as it is checked now, or undefined when it is not there. `within`: the folders whose files must not count. */
export async function workOf(folder: string, listed: WorkspaceListing[], rootOf: (place: WorkspacePlace) => Promise<string | undefined>, within: () => readonly string[]): Promise<WorkIn> {
  const place = placeIn(listed, folder);
  if (!place) return unknown("Its folder is in no workspace of Coding.");
  if (deviceOf(place.target) !== LOCAL_DEVICE) return unknown("Its folder is on another device, which Coding does not ask for this.");
  if (!place.hasGit) return unknown("Its folder has no Git repository that Coding lists.");
  const root = await rootOf(place);
  if (!root) return unknown("Its folder is not where the workspace has it.");
  const { uncommittedFiles, ...found } = await workIn(root);
  return { ...found, ...(uncommittedFiles === undefined || within().some((path) => path.startsWith(`${root}/`)) ? {} : { uncommittedFiles }) };
}

/** What git shows of the branch checked out in `folder`, a worktree on this computer that the caller has checked. Never throws. */
export async function workIn(folder: string): Promise<WorkIn> {
  const git = quietGit(AbortSignal.timeout(WITHIN)), ask = (...args: string[]) => git(folder, args);
  const [status, found] = await Promise.all([
    ask("status", "--porcelain", "--no-renames", "--untracked-files=all", "-z").catch(() => undefined),
    branchIn(ask).catch((): WorkIn => unknown("Git could not answer this now.")),
  ]);
  // A folder among the single files is another repository, or a worktree of one.
  return { ...found, ...(status === undefined ? {} : { uncommittedFiles: status.split("\0").filter((line) => line && !(line.startsWith("?? ") && line.endsWith("/"))).length }) };
}

type Ask = (...args: string[]) => Promise<string>;
const lines = (text: string, by = "\n") => text.split(by).filter(Boolean);

async function branchIn(ask: Ask): Promise<WorkIn> {
  const branch = (await ask("symbolic-ref", "-q", "HEAD").catch(() => "")).trim().replace(/^refs\/heads\//, "");
  if (!branch) return unknown("No branch is checked out in its folder.");
  const mainBranch = await mainIn(ask);
  if (!mainBranch) return { branch, ...unknown("Git does not show which branch is the main one.") };
  const about = { branch, mainBranch }, not = (why: string): WorkIn => ({ ...about, ...unknown(why) });
  if (branch === mainBranch) return not("Its folder is on the main branch itself, so git cannot tell its work from other work there.");
  const main = `refs/heads/${mainBranch}`, own = `refs/heads/${branch}`;
  const names = async (from: string, to: string) => new Set(lines(await ask("diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", from, to, "--"), "\0"));
  if (!lines(await ask("rev-list", "--max-count=1", own, `^${main}`)).length) {
    const made = await ownCommitsIn(ask, own, main);
    if (!made) return not("The branch has no commits of its own.");
    if (made === "too many") return not("The branch moved too often for git to show here which commits are its own.");
    // A later revert leaves the commits in main and takes the work out.
    const { before } = made, [changed, since] = await Promise.all([names(before, made.newest), names(before, main)]);
    if ([...changed].some((file) => !since.has(file))) return not("Its commits are in the main branch, but a file there is again as it was before them.");
    return { ...about, inMain: "yes" };
  }

  const base = (await ask("merge-base", main, own).catch(() => "")).trim();
  if (!base) return not("The branch and the main branch have no common start.");
  const changed = await names(base, own);
  // Commits that cancel out, or hold nothing, are in every branch as much as in none.
  if (!changed.size) return not("The branch's commits change nothing, so git cannot show whether they were merged.");
  const moved = await names(base, main), untouched = [...changed].some((file) => !moved.has(file));
  // Each commit's change is in main under another commit, as after a cherry-pick. A merge commit can hold work too, and has no such twin.
  const patches = untouched || lines(await ask("rev-list", "--merges", "--max-count=1", own, `^${main}`)).length ? [] : lines(await ask("cherry", main, own));
  if (patches.length && patches.every((line) => line.startsWith("-"))) return { ...about, inMain: "yes" };
  // Every file the branch changed is the same in main, as after a squash.
  const differs = await names(main, own), left = [...changed].filter((file) => differs.has(file));
  if (!left.length) return { ...about, inMain: "yes" };
  // Main still has a file as it was before the branch changed it.
  return left.some((file) => !moved.has(file)) ? { ...about, inMain: "no" }
    : not("The main branch has changed the same files since, so git cannot show whether this work is in it.");
}

/** The repository's main branch here: the one its remote names as its own, else `main`, else `master`. */
async function mainIn(ask: Ask) {
  const remote = (await ask("symbolic-ref", "-q", "refs/remotes/origin/HEAD").catch(() => "")).trim().replace(/^refs\/remotes\/origin\//, "");
  for (const name of [remote, "main", "master"]) if (name && await ask("show-ref", "--verify", `refs/heads/${name}`).then(() => true, () => false)) return name;
}

/** What was made on the branch and is in main: its newest commit, and the one that all of it came after. All of the branch is there, and so is
    a new branch, or one that was only moved along with main: only the branch's own log tells these apart. */
async function ownCommitsIn(ask: Ask, own: string, main: string): Promise<{ newest: string; before: string } | "too many" | undefined> {
  const log = lines(await ask("log", "-g", `--max-count=${REFLOG}`, "--format=%H %gs", own, "--"));
  const starts: string[] = [], made = log.flatMap((line) => {
    const [, commit, what] = /^(\w+) (.*)$/.exec(line) ?? [];
    if (!commit || !what) return [];
    if (/^(?:commit(?: \([^)]*\))?|cherry-pick|revert): /.test(what)) return [commit];
    // A rebase made all commits since the one it went onto, also when its newest was written anew later. One that left no commit of its own ends there.
    const onto = /^(?:rebase|pull)\b.*?\bfinish(?:ed)?\)?: \S+ onto (\w+)$/.exec(what)?.[1];
    if (!onto || onto === commit) return [];
    starts.push(onto);
    return [commit];
  });
  if (!made.length) return;
  const outside = async (commits: string[], of: string) => new Set(commits.length ? lines(await ask("rev-list", ...new Set(commits), `^${of}`)) : []);
  const unmerged = await outside(made, main), inside = made.filter((commit) => !unmerged.has(commit)), newest = inside[0];
  if (!newest) return;
  // Its oldest commits are not in what was read.
  if (log.length >= REFLOG) return "too many";
  const elsewhere = await outside(starts, newest), from = [`${inside.at(-1)}^`, ...new Set(starts.filter((start) => !elsewhere.has(start)))];
  // The one that comes before all the others.
  const before = (await ask("merge-base", "--octopus", newest, ...from)).trim();
  return before ? { newest, before } : undefined;
}
