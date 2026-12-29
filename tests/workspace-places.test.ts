// Which project a folder belongs to, and what the app knows of a project, by the rules in src/workspaces/.
import assert from "node:assert/strict";
import { test } from "node:test";
import { placesOf } from "../src/workspaces/places.ts";
import { atlas, separateGit } from "./repositories.ts";

test("a folder belongs to its worktree's repository, and projects keep the menu's order", () => {
  const listed = [{ target: { id: "b", name: "Beta", directory: "/srv/b", agents: [] } as any, trees: [] },
    { target: { id: "a", name: "Alpha fix", directory: "/srv/a-fix", agents: [] } as any, trees: [{ folder: "/srv/a" }, { folder: "/srv/a-fix" }] as any }];
  const found = placesOf(listed, () => true), of = (folder: string) => { const { project, linked } = found.placeOf(folder); return [project, linked]; };
  assert.deepEqual(found.projects, [{ path: "/srv/b", folder: "/srv/b", name: "Beta" }, { path: "/srv/a", folder: "/srv/a", name: "a" }]);
  assert.deepEqual([of("/srv/a"), of("/srv/a-fix/src"), of("/srv/b"), of("/srv/b/inside"), of("/srv/c/.claude/worktrees/x"), of("/srv/a/.claude/worktrees/new/src")],
    [["/srv/a", false], ["/srv/a", true], ["/srv/b", false], ["/srv/b/inside", false], ["/srv/c", true], ["/srv/a", true]]);
});

test("a repository whose Git data is in a folder of its own is one project, by its working folder", () => {
  for (const [git, linkedKnows] of [[separateGit, true], [separateGit, false], ["/srv/atlas-git", false]] as const) {
    const { own, fix } = atlas(git, linkedKnows);
    for (const listed of [[own, fix], [fix, own]]) {
      const found = placesOf(listed, () => true), of = (folder: string) => { const { project, linked } = found.placeOf(folder); return [project, linked]; };
      assert.deepEqual(found.projects, [{ path: git, folder: "/srv/atlas", name: "Atlas" }]);
      // Sessions this app started in the Git folder work in the main worktree too.
      assert.deepEqual(["/srv/atlas", "/srv/atlas/docs", git, "/srv/atlas-fix", "/srv/atlas/.claude/worktrees/new"].map(of), [[git, false], [git, false], [git, false], [git, true], [git, true]]);
    }
  }
  assert.deepEqual(placesOf([atlas().fix], () => true).projects, [{ path: separateGit, folder: "/srv/atlas", name: "atlas" }]);
});
