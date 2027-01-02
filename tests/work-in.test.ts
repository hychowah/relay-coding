// What git shows of a branch's work, over real repositories in temporary folders.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { workIn, workOf } from "../src/workspaces/work-in.ts";

const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" };
function repository(t: TestContext, main = "main") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "work-in-"))), repo = join(dir, "repo"), side = join(dir, "side");
  t.after(() => rmSync(dir, { recursive: true }));
  const at = (folder: string) => (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { stdio: "pipe", env }).toString().trim();
  execFileSync("git", ["init", "-q", "-b", main, repo], { env });
  const git = at(repo), own = at(side);
  const commit = (folder: string, file: string, text: string, message = `Change ${file}`) => { writeFileSync(join(folder, file), text); at(folder)("add", "-A"); at(folder)("commit", "-q", "-m", message); };
  commit(repo, "a.txt", "one\n");
  commit(repo, "b.txt", "one\n");
  git("worktree", "add", "-q", "-b", "side", side);
  return { dir, repo, side, git, own, commit, in: async (folder = side) => { const { inMain, why } = await workIn(folder); return why ? [inMain, why] : inMain; } };
}
const NO_OWN = ["unknown", "The branch has no commits of its own."], NOTHING = ["unknown", "The branch's commits change nothing, so git cannot show whether they were merged."];
const SINCE = ["unknown", "The main branch has changed the same files since, so git cannot show whether this work is in it."];

test("a branch with no commit of its own never reads as merged, also once it was moved along with main", async (t) => {
  const r = repository(t);
  assert.deepEqual(await r.in(), NO_OWN);
  r.commit(r.repo, "a.txt", "two\n");
  assert.deepEqual(await r.in(), NO_OWN);
  r.own("merge", "-q", "--ff-only", "main");
  assert.deepEqual(await r.in(), NO_OWN);
  r.commit(r.repo, "a.txt", "three\n");
  r.own("reset", "-q", "--hard", "main");
  assert.deepEqual(await r.in(), NO_OWN);
  r.commit(r.repo, "a.txt", "four\n");
  r.own("rebase", "-q", "main");
  assert.deepEqual(await r.in(), NO_OWN);
  // Its one commit was thrown away again.
  r.commit(r.side, "b.txt", "mine\n");
  r.own("reset", "-q", "--hard", "main");
  assert.deepEqual(await r.in(), NO_OWN);
});

test("merged work reads yes: by a merge, by a fast-forward after a rebase, by cherry-picks and by a squash", async (t) => {
  for (const merge of ["--no-ff", "--ff-only", "rebase", "pick", "--squash"]) {
    const r = repository(t);
    r.commit(r.side, "b.txt", "two\n");
    r.commit(r.side, "c.txt", "new\n");
    if (merge !== "--ff-only") r.commit(r.repo, "a.txt", "two\n");
    assert.equal(await r.in(), "no", merge);
    if (merge === "rebase") { r.own("rebase", "-q", "main"); assert.equal(await r.in(), "no"); r.git("merge", "-q", "--ff-only", "side"); }
    else if (merge === "pick") r.git("cherry-pick", "side~1", "side");
    else r.git("merge", "-q", merge, ...(merge === "--no-ff" ? ["-m", "Merge"] : []), "side");
    if (merge === "--squash") r.git("commit", "-q", "-m", "Squashed");
    assert.equal(await r.in(), "yes", merge);
    // New work after the merge is not in main.
    r.commit(r.side, "d.txt", "later\n");
    assert.equal(await r.in(), "no", merge);
  }
});

test("a squash that main has changed since is not called unmerged", async (t) => {
  const r = repository(t);
  r.commit(r.side, "b.txt", "two\n");
  r.commit(r.side, "b.txt", "two\nthree\n");
  r.git("merge", "-q", "--squash", "side");
  r.git("commit", "-q", "-m", "Squashed");
  r.commit(r.repo, "b.txt", "other\n");
  assert.deepEqual(await r.in(), SINCE);
});

test("commits that cancel out, and empty ones, prove nothing", async (t) => {
  const r = repository(t);
  r.own("commit", "-q", "--allow-empty", "-m", "Empty");
  assert.deepEqual(await r.in(), NOTHING);
  r.commit(r.side, "b.txt", "two\n");
  assert.equal(await r.in(), "no");
  r.commit(r.side, "b.txt", "one\n");
  assert.deepEqual(await r.in(), NOTHING);
});

test("the main branch is the remote's own, else main, else master, and without one nobody can say", async (t) => {
  const r = repository(t, "master");
  r.commit(r.side, "b.txt", "two\n");
  assert.deepEqual(await workIn(r.side), { branch: "side", mainBranch: "master", inMain: "no", uncommittedFiles: 0 });
  r.git("branch", "trunk");
  r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.equal((await workIn(r.side)).mainBranch, "trunk");
  r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
  assert.equal((await workIn(r.side)).mainBranch, "master");
  r.git("branch", "-m", "master", "other");
  r.git("branch", "-D", "trunk");
  assert.deepEqual(await r.in(), ["unknown", "Git does not show which branch is the main one."]);
});

test("the main branch itself, a detached worktree and a folder that is gone or outside git are not known, and the folder's files are counted", async (t) => {
  const r = repository(t);
  writeFileSync(join(r.repo, "new.txt"), "x");
  writeFileSync(join(r.repo, "a.txt"), "x");
  assert.deepEqual(await workIn(r.repo), { branch: "main", mainBranch: "main", inMain: "unknown", why: "Its folder is on the main branch itself, so git cannot tell its work from other work there.", uncommittedFiles: 2 });
  r.own("checkout", "-q", "--detach");
  assert.deepEqual(await workIn(r.side), { inMain: "unknown", why: "No branch is checked out in its folder.", uncommittedFiles: 0 });
  rmSync(r.side, { recursive: true });
  for (const folder of [r.side, r.dir]) assert.deepEqual(await workIn(folder), { inMain: "unknown", why: "No branch is checked out in its folder." });
});

test("a partial clone is not filled up by the question", async (t) => {
  const r = repository(t), clone = join(r.dir, "clone"), git = (...args: string[]) => execFileSync("git", ["-C", clone, ...args], { stdio: "pipe", env }).toString();
  r.git("config", "uploadpack.allowFilter", "true");
  r.commit(r.side, "b.txt", "two\n");
  r.git("merge", "-q", "--squash", "side");
  r.git("commit", "-q", "-m", "Squashed");
  r.commit(r.repo, "a.txt", "two\n");
  execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", `file://${r.repo}`, clone], { env });
  git("branch", "-q", "side", "origin/side");
  git("symbolic-ref", "HEAD", "refs/heads/side");
  const missing = () => git("rev-list", "--objects", "--all", "--missing=print").split("\n").filter((line) => line.startsWith("?")).length, before = missing();
  assert.ok(before > 0);
  await workIn(clone);
  assert.equal(missing(), before);
});

test("work that main took out again does not read as merged, also after a cherry-pick", async (t) => {
  const merged = repository(t), picked = repository(t);
  for (const r of [merged, picked]) { r.commit(r.side, "b.txt", "two\n"); r.commit(r.side, "c.txt", "new\n"); r.commit(r.repo, "a.txt", "two\n"); }
  merged.git("merge", "-q", "--no-ff", "-m", "Merge", "side");
  merged.git("revert", "--no-edit", "-m", "1", "HEAD");
  assert.deepEqual(await merged.in(), ["unknown", "Its commits are in the main branch, but a file there is again as it was before them."]);
  picked.git("cherry-pick", "side~1", "side");
  assert.equal(await picked.in(), "yes");
  picked.git("revert", "--no-edit", "HEAD");
  assert.equal(await picked.in(), "no");
  // What the branch itself took back is no revert in main.
  const back = repository(t);
  back.commit(back.side, "x.txt", "try\n"); back.own("rm", "-q", "x.txt"); back.own("commit", "-q", "-m", "No"); back.commit(back.side, "b.txt", "two\n");
  back.git("merge", "-q", "--ff-only", "side");
  assert.equal(await back.in(), "yes");
});

test("work that only a merge commit of the branch holds is not taken for merged", async (t) => {
  const r = repository(t);
  r.commit(r.side, "b.txt", "two\n");
  r.commit(r.repo, "a.txt", "two\n");
  r.own("merge", "-q", "--no-commit", "--no-ff", "main");
  r.commit(r.side, "extra.txt", "only here\n", "Merge main");
  r.git("cherry-pick", "side~1");
  assert.equal(await r.in(), "no");
});

test("git is asked only where a workspace on this computer has the folder, and a folder that must not count leaves no count", async (t) => {
  const r = repository(t), target = (more = {}) => ({ id: "one", name: "One", description: "", directory: r.repo, agents: [], ...more }) as any, tree = { folder: r.side, branch: "side" } as any;
  const roots: string[] = [], rootOf = async ({ worktree }: { worktree: string }) => { roots.push(worktree); return worktree; };
  const ask = async (listing: object, root = rootOf as (place: any) => Promise<string | undefined>, within: string[] = []) => { const { why, uncommittedFiles } = await workOf(r.side, [{ target: target(), trees: [tree], sessionFolders: [r.side], ...listing }], root, () => within); return [why, uncommittedFiles]; };
  assert.deepEqual(await ask({ sessionFolders: [r.repo] }), ["Its folder is in no workspace of Coding.", undefined]);
  assert.deepEqual(await ask({ target: target({ device: "far" }) }), ["Its folder is on another device, which Coding does not ask for this.", undefined]);
  assert.deepEqual(await ask({ trees: [] }), ["Its folder has no Git repository that Coding lists.", undefined]);
  assert.deepEqual(roots, [], "nothing was asked for these");
  assert.deepEqual(await ask({}, async () => undefined), ["Its folder is not where the workspace has it.", undefined]);
  assert.deepEqual([(await ask({}))[1], (await ask({}, rootOf, [`${r.side}/far`]))[1], (await ask({}, rootOf, [`${r.side}-other`]))[1]], [0, undefined, 0]);
});

test("work that main took out again is found in all of the branch's commits: those a rebase made, and more than twenty", async (t) => {
  const AGAIN = ["unknown", "Its commits are in the main branch, but a file there is again as it was before them."];
  for (const merge of ["--ff-only", "--no-ff"]) {
    const r = repository(t);
    r.commit(r.side, "b.txt", "two\n");
    r.commit(r.side, "c.txt", "new\n");
    r.commit(r.repo, "a.txt", "two\n");
    r.own("rebase", "-q", "main");
    r.git("merge", "-q", merge, ...(merge === "--no-ff" ? ["-m", "Merge"] : []), "side");
    assert.equal(await r.in(), "yes", merge);
    r.git("revert", "--no-edit", r.own("rev-parse", "side~1"));
    assert.deepEqual(await r.in(), AGAIN, merge);
  }
  const r = repository(t);
  r.commit(r.side, "b.txt", "two\n");
  for (let n = 0; n < 20; n++) r.commit(r.side, `f${n}.txt`, "x\n");
  r.git("merge", "-q", "--no-ff", "-m", "Merge", "side");
  assert.equal(await r.in(), "yes");
  r.git("revert", "--no-edit", r.own("rev-parse", "side~20"));
  assert.deepEqual(await r.in(), AGAIN);
});

test("a repository inside the folder is not one of its files", async (t) => {
  const r = repository(t);
  r.git("worktree", "add", "-q", "-b", "inner", join(r.side, "inner"));
  writeFileSync(join(r.side, "new.txt"), "new\n");
  assert.equal((await workIn(r.side)).uncommittedFiles, 1);
});

test("a log too long to read whole proves nothing", async (t) => {
  const r = repository(t);
  r.commit(r.side, "b.txt", "two\n");
  r.git("merge", "-q", "--ff-only", "side");
  assert.equal(await r.in(), "yes");
  const log = join(r.repo, ".git", "logs", "refs", "heads", "side"), last = readFileSync(log, "utf8").trimEnd().split("\n").at(-1)!;
  appendFileSync(log, `${last}\n`.repeat(500));
  assert.equal((await r.in())[0], "unknown");
});

test("a rebase counts as the branch's own also when its newest commit was written anew, and when a pull did it", async (t) => {
  for (const how of ["amend", "squash", "pull"]) {
    const r = repository(t);
    r.commit(r.side, "b.txt", "two\n");
    r.commit(r.side, "c.txt", "new\n");
    r.commit(r.repo, "a.txt", "two\n");
    if (how === "pull") { r.own("pull", "-q", "--rebase", r.repo, "main"); r.commit(r.side, "d.txt", "new\n"); }
    else r.own("rebase", "-q", "main");
    const first = r.own("rev-parse", how === "pull" ? "side~2" : "side~1");
    if (how === "amend") r.own("commit", "-q", "--amend", "-m", "Again");
    if (how === "squash") { r.commit(r.side, "c.txt", "newer\n"); r.own("-c", "sequence.editor=sed -i 2s/pick/fixup/", "rebase", "-q", "-i", "HEAD~2"); }
    r.git("merge", "-q", "--ff-only", "side");
    assert.equal(await r.in(), "yes", how);
    r.git("revert", "--no-edit", first);
    assert.equal(await r.in().then((said) => said[0]), "unknown", how);
  }
});
