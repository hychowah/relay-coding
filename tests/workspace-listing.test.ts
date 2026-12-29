// Which folder is a repository's main worktree (listWorktrees), over real repositories of every shape.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listWorktrees, localGit, projectIn, sessionFolders, treeOf, type Git } from "../src/workspaces/worktrees.ts";
import { repositories } from "./repositories.ts";

const exists = (path: string) => stat(path).then(() => true, () => false);

test("the main worktree is the working folder where that is certain, else what git lists, and the project's name never moves", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "listing-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const { name, from, project, folder } of repositories(root)) {
    const ran: string[] = [], counting: Git = (at, args) => { ran.push(args[0]!); return localGit(at, args); };
    const trees = await listWorktrees(from, counting, exists);
    assert.deepEqual([projectIn(trees), trees[0]!.folder, trees[0]!.gitName], [project, folder, project === folder ? undefined : project], name);
    if (name.startsWith("an ordinary") || name.startsWith("a bare")) assert.deepEqual(ran, ["worktree"], `${name} costs one git command`);
    // A git that does not run is no answer.
    const stops: Git = async (at, args) => { if (args[0] === "rev-parse") throw new Error("timed out"); return localGit(at, args); };
    if (ran.length > 1) await assert.rejects(listWorktrees(from, stops, exists), /timed out/, name);
    if (project !== folder) assert.deepEqual([sessionFolders(trees).slice(0, 2), treeOf(trees, project)?.folder, trees.some((tree) => tree.folder === project)], [[folder, project], folder, false], name);
  }
});
