// Whether a folder is surely in its project's own repository, and in none that the user hides.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ownRepositories } from "../src/workspaces/own-repository.ts";
import { ordinary, repositories, separate } from "./repositories.ts";

const temporary = (t: { after(done: () => void): void }) => { const root = realpathSync(mkdtempSync(join(tmpdir(), "own-repository-"))); t.after(() => rmSync(root, { recursive: true })); return root; };

test("every folder of a repository of any shape is its own, and no other repository's is", (t) => {
  const root = temporary(t), all = repositories(root), other = ordinary(join(root, "other")), isOwn = ownRepositories([other.folder]);
  for (const { name, from, folder } of all) {
    assert.equal(isOwn(from, folder), true, name);
    assert.equal(isOwn(other.linked, folder), false, name);
  }
});

test("a hidden repository inside another one, and its worktrees, are not the outer one's", (t) => {
  const root = temporary(t), outer = ordinary(join(root, "outer"));
  for (const [name, make] of [["private", ordinary], ["apart", separate]] as const) {
    const inner = make(join(outer.folder, name)), isOwn = ownRepositories([inner.folder]);
    mkdirSync(join(inner.folder, "src"));
    mkdirSync(join(outer.folder, `src${name}`));
    symlinkSync(inner.folder, join(outer.folder, `link${name}`));
    for (const folder of [inner.folder, join(inner.folder, "src"), inner.linked, join(outer.folder, `link${name}`), join(outer.folder, `link${name}`, "src")]) assert.equal(isOwn(folder, outer.folder), false, folder);
    for (const folder of [outer.folder, outer.linked, join(outer.folder, `src${name}`)]) assert.equal(isOwn(folder, outer.folder), true, folder);
    // Gone: only Claude Code's own place for worktrees still says whose it was.
    assert.equal(isOwn(join(outer.folder, "was"), outer.folder), false);
    assert.equal(isOwn(join(outer.folder, ".claude", "worktrees", "was"), outer.folder), true);
    assert.equal(isOwn(join(inner.folder, ".claude", "worktrees", "was"), outer.folder), false);
  }
  // Without the hidden one's own folder, its worktree still does not lead to the outer one.
  rmSync(join(outer.folder, "private"), { recursive: true });
  assert.equal(ownRepositories([join(outer.folder, "private")])(join(outer.folder, "private-change"), outer.folder), false);
  writeFileSync(join(outer.folder, "srcapart", ".git"), "nonsense");
  assert.equal(ownRepositories([join(root, "x")])(join(outer.folder, "srcapart"), outer.folder), false);
});

test("a hidden folder that is no repository counts by its place, and one around a whole worktree does not", (t) => {
  const root = temporary(t), outer = ordinary(join(root, "outer")), docs = join(outer.folder, "docs"), plain = join(root, "plain");
  mkdirSync(docs); mkdirSync(plain);
  assert.equal(ownRepositories([docs])(docs, outer.folder), false);
  assert.equal(ownRepositories([root])(outer.folder, outer.folder), true);
  assert.equal(ownRepositories([outer.folder])(docs, docs), true, "an added folder inside the hidden repository");
  assert.equal(ownRepositories([docs])(plain, plain), true);
  execFileSync("git", ["init", "-q", join(plain, "new")]);
  assert.equal(ownRepositories([docs])(join(plain, "new"), plain), false);
});

test("a project that is a folder in a hidden repository has none of its worktrees, and a link to a gone folder hides it too", (t) => {
  const root = temporary(t), big = ordinary(join(root, "big")), part = join(big.folder, "part"), inside = join(part, ".claude", "worktrees", "one");
  mkdirSync(part);
  execFileSync("git", ["-C", big.folder, "worktree", "add", "-q", "-b", "one", inside], { stdio: "pipe" });
  const isOwn = ownRepositories([big.folder]);
  assert.deepEqual([isOwn(part, part), isOwn(inside, part), isOwn(big.linked, part)], [true, false, false]);
  rmSync(inside, { recursive: true });
  assert.equal(isOwn(inside, part), false, "a gone one");
  symlinkSync(big.folder, join(root, "link"));
  const gone = join(big.folder, ".claude", "worktrees", "gone");
  assert.equal(ownRepositories([join(root, "link", ".claude", "worktrees", "gone")])(gone, big.folder), false);
  assert.equal(ownRepositories([join(root, "x")])(gone, big.folder), true);
});

test("a folder that cannot be read is not surely its project's, and a pipe in Git's place is never read", (t) => {
  const root = temporary(t), outer = ordinary(join(root, "outer")), isOwn = ownRepositories([join(root, "hidden")]);
  for (const name of ["commondir", ".git"]) {
    const folder = join(outer.folder, name.replace(".", "x")), git = join(folder, ".git");
    mkdirSync(name === ".git" ? folder : join(git, "objects"), { recursive: true });
    if (name !== ".git") writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
    execFileSync("mkfifo", [name === ".git" ? git : join(git, name)]);
    // In a process of its own: one that reads the pipe would never end.
    const says = execFileSync(process.execPath, ["--input-type=module", "-e", `import { ownRepositories } from ${JSON.stringify(new URL("../src/workspaces/own-repository.ts", import.meta.url).href)}; console.log(ownRepositories(["/x"])(${JSON.stringify(folder)}, ${JSON.stringify(outer.folder)}));`], { timeout: 20_000, encoding: "utf8" });
    assert.equal(says.trim(), "false", name);
  }
  const closed = join(outer.folder, ".claude", "worktrees", "closed");
  mkdirSync(join(closed, "src"), { recursive: true });
  chmodSync(closed, 0o000);
  try { if (process.getuid?.() !== 0) assert.equal(isOwn(join(closed, "src"), outer.folder), false); } finally { chmodSync(closed, 0o700); }
});

test("on a device, only one that has a hidden project is in doubt", () => {
  const isOwn = ownRepositories(["box:/srv/a/private"]);
  assert.deepEqual([isOwn("other:/srv/a/x", "other:/srv/a"), isOwn("box:/srv/a", "box:/srv/a"), isOwn("box:/srv/a/.claude/worktrees/x", "box:/srv/a"), isOwn("box:/srv/a/x", "box:/srv/a"), isOwn("box:/srv/a/private", "box:/srv/a")], [true, true, true, false, false]);
});
