// What git shows of a branch's work, over real repositories in temporary folders.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { workIn } from "../src/workspaces/work-in.ts";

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
