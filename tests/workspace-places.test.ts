// The rules in src/workspaces/: which workspaces exist and show, which listing each read uses, what may open, which
// workspace and project a folder belongs to, and what the app knows of a project.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Target } from "../src/config.ts";
import { groupOf, hiddenIn, placeIn, placesOf } from "../src/workspaces/places.ts";
import { createWorkspaces } from "../src/workspaces/workspaces.ts";
import type { Worktree } from "../src/workspaces/worktrees.ts";
import { atlas, separateGit } from "./repositories.ts";

test("a folder belongs to its worktree's repository, and projects keep the menu's order", () => {
  const listed = [{ target: { id: "b", name: "Beta", directory: "/srv/b", agents: [] } as any, trees: [] },
    { target: { id: "a", name: "Alpha fix", directory: "/srv/a-fix", agents: [] } as any, trees: [{ folder: "/srv/a" }, { folder: "/srv/a-fix" }] as any }];
  const found = placesOf(listed, () => true), of = (folder: string) => { const { project, linked } = found.placeOf(folder); return [project, linked]; };
  assert.deepEqual(found.projects, [{ path: "/srv/b", folder: "/srv/b", name: "Beta", targets: ["b"] }, { path: "/srv/a", folder: "/srv/a", name: "a", targets: ["a"], git: true }]);
  assert.deepEqual([of("/srv/a"), of("/srv/a-fix/src"), of("/srv/b"), of("/srv/b/inside"), of("/srv/c/.claude/worktrees/x"), of("/srv/a/.claude/worktrees/new/src")],
    [["/srv/a", false], ["/srv/a", true], ["/srv/b", false], ["/srv/b/inside", false], ["/srv/c", true], ["/srv/a", true]]);
});

test("a repository whose Git data is in a folder of its own is one project, by its working folder", () => {
  for (const [git, linkedKnows] of [[separateGit, true], [separateGit, false], ["/srv/atlas-git", false]] as const) {
    const { own, fix } = atlas(git, linkedKnows);
    for (const listed of [[own, fix], [fix, own]]) {
      const found = placesOf(listed, () => true), of = (folder: string) => { const { project, linked } = found.placeOf(folder); return [project, linked]; };
      assert.deepEqual(found.projects, [{ path: git, folder: "/srv/atlas", name: "Atlas", targets: listed.map(({ target }) => target.id), git: true }]);
      // Sessions this app started in the Git folder work in the main worktree too.
      assert.deepEqual(["/srv/atlas", "/srv/atlas/docs", git, "/srv/atlas-fix", "/srv/atlas/.claude/worktrees/new"].map(of), [[git, false], [git, false], [git, false], [git, true], [git, true]]);
    }
  }
  assert.deepEqual(placesOf([atlas().fix], () => true).projects, [{ path: separateGit, folder: "/srv/atlas", name: "atlas", targets: ["fix"], git: true }]);
});

const space = (id: string, directory: string, trees: Worktree[] | Error = [], fields: Partial<Target> = {}): Target & { trees: Worktree[] | Error } =>
  ({ id, name: id, description: "", directory, agents: ["claude"], permissionMode: "default", ...fields, trees });
const tree = (folder: string, branch = "main", gitName?: string): Worktree => ({ folder, branch, ...(gitName ? { gitName } : {}) });

/** The workspaces of these targets and added folders, over listings made up here, and each read a machine was asked for. */
function workspacesOf(targets: ReturnType<typeof space>[], added: ReturnType<typeof space>[] = [], hidden: string[] = []) {
  const reads: string[] = [], treesOf = (target: Target) => [...targets, ...added].find(({ id }) => id === target.id)!.trees;
  const workspaces = createWorkspaces({ targets, folders: { list: () => added.map((folder) => ({ ...folder })), visible: (id) => !hidden.includes(id) },
    hostOf: () => ({
      async worktrees(target, quiet) {
        reads.push(`${target.id} now${quiet ? " quiet" : ""}`);
        const trees = treesOf(target);
        if (trees instanceof Error) throw trees;
        return trees;
      },
      async known(target) {
        reads.push(`${target.id} known`);
        const trees = treesOf(target);
        return trees instanceof Error ? [] : trees;
      },
    }) });
  return { workspaces, reads };
}

test("All projects and the graph differ for a folder outside its repository's .claude/worktrees, and only there", async () => {
  const { workspaces } = workspacesOf([space("app", "/srv/app", [tree("/srv/app"), tree("/srv/app-fix"), tree("/srv/app/.claude/worktrees/new")])]);
  const listed = await workspaces.listed(), { placeOf } = await workspaces.places();
  const both = (folder: string) => [groupOf(listed, folder), placeOf(folder).project];
  assert.deepEqual(both("/srv/app"), ["/srv/app", "/srv/app"]);
  assert.deepEqual(both("/srv/app/.claude/worktrees/new"), ["/srv/app", "/srv/app"]);
  assert.deepEqual(both("/srv/app/.claude/worktrees/new/src"), ["/srv/app", "/srv/app"]);
  assert.deepEqual(both("/srv/app/.claude/worktrees/unlisted"), ["/srv/app", "/srv/app"]);
  assert.deepEqual(both("/srv/app-fix"), ["/srv/app-fix", "/srv/app"], "a linked worktree elsewhere");
  assert.deepEqual(both("/srv/app-fix/src"), ["/srv/app-fix/src", "/srv/app"], "a folder inside it");
  assert.deepEqual(both("/srv/app/src"), ["/srv/app/src", "/srv/app"], "a folder inside the main worktree");
  assert.deepEqual(both("/srv/elsewhere"), ["/srv/elsewhere", "/srv/elsewhere"]);
});

test("a session's folder is in the first workspace that has exactly it, and one in a separate Git folder in the main worktree", async () => {
  const { workspaces } = workspacesOf([space("atlas", "/srv/atlas", [tree("/srv/atlas", "main", separateGit), tree("/srv/atlas-fix", "")]),
    space("fix", "/srv/atlas-fix", [tree("/srv/atlas", "main", separateGit), tree("/srv/atlas-fix", "")])], [space("notes", "/srv/notes")]);
  const listed = await workspaces.listed(), at = (folder: string) => { const place = placeIn(listed, folder); return place && [place.target.id, place.worktree, place.branch, place.hasGit]; };
  assert.deepEqual(listed.map(({ sessionFolders }) => sessionFolders), [["/srv/atlas", separateGit, "/srv/atlas-fix"], ["/srv/atlas", separateGit, "/srv/atlas-fix"], ["/srv/notes"]]);
  assert.deepEqual(["/srv/atlas", separateGit, "/srv/atlas-fix", "/srv/notes", "/srv/atlas/docs", "/srv/notes/old"].map(at),
    [["atlas", "/srv/atlas", "main", true], ["atlas", "/srv/atlas", "main", true], ["atlas", "/srv/atlas-fix", "", true], ["notes", "/srv/notes", "", false], undefined, undefined]);
  assert.equal(groupOf(listed, separateGit), "/srv/atlas");
  assert.equal(await workspaces.openable(workspaces.find("atlas")!, separateGit), undefined, "nothing new opens there");
});

test("only a check before a start or an opened folder asks git now; the other reads use the last listing", async () => {
  const { workspaces, reads } = workspacesOf([space("app", "/srv/app", [tree("/srv/app")]), space("robot", "/ws", [tree("robot:/ws")], { device: "robot" })], [space("notes", "/srv/notes")], ["app"]);
  const read = async (what: () => Promise<unknown>) => { reads.length = 0; await what(); return [...reads]; };
  const visible = ["robot known", "notes known"], robot = workspaces.find("robot")!;
  assert.deepEqual(await read(() => workspaces.listed()), visible);
  assert.deepEqual(await read(() => workspaces.places()), visible);
  assert.deepEqual(await read(() => workspaces.orchestratorSpace("/srv/app")), visible);
  assert.deepEqual(await read(() => workspaces.permissionModeFor("/srv/app")), ["app known", ...visible]);
  assert.deepEqual(await read(() => workspaces.listNow(robot)), ["robot now"]);
  assert.deepEqual(await read(() => workspaces.listNow(robot, true)), ["robot now quiet"]);
  assert.deepEqual(await read(() => workspaces.openable(robot, "robot:/ws")), ["robot now"]);
});

test("a hidden workspace leaves the menu and its projects, and still decides its sessions' permission mode", async () => {
  const { workspaces } = workspacesOf([space("app", "/srv/app", [tree("/srv/app")], { permissionMode: "plan" }), space("web", "/srv/web", [tree("/srv/web")])], [space("notes", "/srv/notes")], ["app"]);
  assert.deepEqual([workspaces.all(), workspaces.visible()].map((list) => list.map(({ id }) => id)), [["app", "web", "notes"], ["web", "notes"]]);
  assert.deepEqual([workspaces.find("app"), workspaces.find("web")?.id, workspaces.find("notes")?.id], [undefined, "web", "notes"]);
  assert.deepEqual(workspaces.all().map(workspaces.isAdded), [false, false, true]);
  assert.deepEqual((await workspaces.places()).projects.map(({ path }) => path), ["/srv/web", "/srv/notes"]);
  assert.deepEqual([await workspaces.permissionModeFor("/srv/app"), await workspaces.permissionModeFor("/srv/app/src")], ["plan", undefined]);
});

test("an added folder without worktrees of its own opens only itself, and a target that git cannot list says so", async () => {
  const failing = new Error("git cannot list the worktrees of app"), around = [tree("/srv/app"), tree("/srv/app-fix")];
  const { workspaces } = workspacesOf([space("app", "/srv/app", failing)], [space("inside", "/srv/app/docs", around), space("plain", "/srv/plain", new Error("not a git repository")), space("linked", "/srv/app-fix", around)]);
  const [app, inside, plain, linked] = workspaces.all() as [Target, Target, Target, Target];
  for (const target of [inside, plain]) {
    assert.deepEqual(await workspaces.listNow(target), { target, trees: [], sessionFolders: [target.directory] });
    assert.deepEqual(await workspaces.openable(target, target.directory), { folder: target.directory, git: false });
    assert.equal(await workspaces.openable(target, "/srv/app"), undefined);
  }
  assert.deepEqual(await workspaces.openable(linked, "/srv/app"), { folder: "/srv/app", git: true });
  assert.equal(await workspaces.openable(linked, undefined), undefined);
  await assert.rejects(workspaces.listNow(app), failing);
  await assert.rejects(workspaces.openable(app, undefined), failing, "the listing is asked before the folder is looked at");
  assert.deepEqual((await workspaces.listed())[0], { target: app, trees: [], sessionFolders: [] });
});

test("an orchestrator starts in the workspace on the project's working folder, else in the first that can tell it", async () => {
  const git = "/srv/data.git", knows = [tree("/srv/work", "main", git), tree("/srv/linked")], cannotTell = [tree(git), tree("/srv/linked")];
  const linked = space("linked", "/srv/linked", cannotTell), sub = space("sub", "/srv/work/sub", knows), own = space("own", "/srv/work", knows);
  const chosen = async (project: string, ...targets: ReturnType<typeof space>[]) => (await workspacesOf(targets).workspaces.orchestratorSpace(project))?.target.id;
  assert.equal(await chosen(git, linked, sub, own), "own");
  assert.equal(await chosen(git, linked, sub), "sub", "the one that takes the Git folder for the main worktree is passed over");
  assert.equal(await chosen(git, linked), "linked", "when none can tell, git's own answer stands");
  assert.equal(await chosen("/srv/work", own), undefined, "a project goes by what git lists");
  assert.equal(await chosen(git, space("away", "/srv/work", knows, { device: "box" })), undefined);
  assert.equal(await chosen(git, space("browsed", "/srv/work", knows, { agents: [] })), undefined);
  assert.equal(await chosen("/srv/plain", space("plain", "/srv/plain")), undefined);
});

test("a saved hidden folder means the project worked on there, and an old separate Git folder's name means none", () => {
  const places = placesOf([atlas().own], () => true);
  assert.deepEqual([...hiddenIn(new Set(["/srv/atlas", "/srv/unknown"]), places)], [separateGit, "/srv/unknown"]);
  assert.deepEqual([...hiddenIn(new Set([separateGit]), places)], []);
});
