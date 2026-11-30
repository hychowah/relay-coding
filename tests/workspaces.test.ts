import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fromStrings } from "../src/diff.ts";
import { FolderStore } from "../src/store.ts";
import { claudeAgents, gitTarget, setup } from "./fixture.ts";

test("a large change keeps only its line counts, quickly", () => {
  const before = Array.from({ length: 5_000 }, (_, index) => `old ${index}`).join("\n");
  const after = Array.from({ length: 5_000 }, (_, index) => `new ${index}`).join("\n");
  const started = performance.now();
  assert.deepEqual(fromStrings("big.txt", before, after), { file: "big.txt", added: 5_000, removed: 5_000, hunks: [] });
  assert.ok(performance.now() - started < 1_000);
});

test("each worktree's uncommitted work is counted and listed against HEAD, untracked files included", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const fix = join(dir, "repo-fix-x");
  const git = (...args: string[]) => execFileSync("git", ["-C", fix, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args]);
  writeFileSync(join(fix, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(fix, "gone.txt"), "x\n");
  writeFileSync(join(fix, "kept.txt"), "k\n");
  git("add", ".");
  git("commit", "-q", "-m", "Files");
  writeFileSync(join(fix, "a.txt"), "one\n2\nthree\nfour\n");
  rmSync(join(fix, "gone.txt"));
  // Deleted from the index but still on disk: one change, deleted.
  git("rm", "-q", "--cached", "kept.txt");
  writeFileSync(join(fix, "staged.txt"), "s\n");
  git("add", "staged.txt");
  writeFileSync(join(fix, "new file.txt"), "first\nsecond\n");

  const workspace = await (await request("/api/workspaces/repo")).json();
  assert.deepEqual(workspace.worktrees.map(({ branch, files, added, removed }: any) => ({ branch, files, added, removed })),
    [{ branch: "main", files: 0, added: 0, removed: 0 }, { branch: "fix-x", files: 5, added: 3, removed: 3 }]);
  const query = (what: string, extra = {}) => request(`/api/workspaces/repo/worktrees/${what}?` + new URLSearchParams({ worktree: fix, ...extra }));
  assert.deepEqual((await (await query("changes")).json()).changes, [
    { file: "a.txt", status: "modified", added: 2, removed: 1 },
    { file: "gone.txt", status: "deleted", added: 0, removed: 1 },
    { file: "kept.txt", status: "deleted", added: 0, removed: 1 },
    { file: "staged.txt", status: "added", added: 1, removed: 0 },
    { file: "new file.txt", status: "untracked", added: 0, removed: 0 },
  ]);
  const { diff } = await (await query("file", { file: "a.txt" })).json();
  assert.deepEqual(diff.hunks[0].lines.filter((line: any) => line.kind !== "context").map(({ kind, text, oldLine, newLine }: any) => [kind, text, oldLine ?? newLine]),
    [["remove", "two", 2], ["add", "2", 2], ["add", "four", 4]]);
  const untracked = (await (await query("file", { file: "new file.txt" })).json()).diff;
  assert.deepEqual([untracked.file, untracked.added, untracked.hunks[0].lines.map((line: any) => [line.kind, line.text, line.newLine])],
    ["new file.txt", 2, [["add", "first", 1], ["add", "second", 2]]]);
});

test("the Changes routes refuse a worktree or file that git does not report", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  writeFileSync(join(dir, "secret.txt"), "private\n");
  const query = (target: string, what: string, params: Record<string, string>) =>
    request(`/api/workspaces/${target}/worktrees/${what}?` + new URLSearchParams(params));
  assert.equal((await query("missing", "changes", { worktree: join(dir, "repo") })).status, 404);
  assert.equal((await query("repo", "changes", { worktree: dir })).status, 400);
  assert.equal((await query("repo", "changes", {})).status, 400);
  // The main worktree has no changed files, so no file in it or outside it may be read.
  for (const file of ["../secret.txt", join(dir, "secret.txt"), ".git/config"]) {
    const refused = await query("repo", "file", { worktree: join(dir, "repo"), file });
    assert.equal(refused.status, 404);
    assert.doesNotMatch(await refused.text(), /private/);
  }
});

test("the folder browser lists only subfolders, from the home folder by default", async (t) => {
  const { request, dir } = await setup(t);
  const home = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => { process.env.HOME = home; });
  for (const folder of ["b", "a", ".hidden"]) mkdirSync(join(dir, "pick", folder), { recursive: true });
  writeFileSync(join(dir, "pick", "file.txt"), "private\n");
  // A link to a folder is listed; a broken link and a link to a file are not.
  symlinkSync(join(dir, "pick", "a"), join(dir, "pick", "link"));
  symlinkSync(join(dir, "missing"), join(dir, "pick", "broken"));
  symlinkSync(join(dir, "pick", "file.txt"), join(dir, "pick", "file-link"));
  const browse = (folder?: string) => request("/api/folders" + (folder === undefined ? "" : "?" + new URLSearchParams({ folder })));
  assert.equal((await (await browse()).json()).folder, dir);
  const listed = await browse(`${dir}/pick/a/..`);
  assert.deepEqual(await listed.json(), { folder: join(dir, "pick"), parent: dir, folders: ["a", "b", "link", ".hidden"] });
  assert.equal((await (await browse("/")).json()).parent, null);
  for (const bad of ["pick", join(dir, "pick", "file.txt"), join(dir, "missing")]) {
    const refused = await browse(bad);
    assert.equal(refused.status, 400);
    assert.doesNotMatch(await refused.text(), /private/);
  }
});

test("an added folder joins the workspace menu until removed, and Relay operations never see it", async (t) => {
  const { request, post, call, dir } = await setup(t, (dir) => {
    mkdirSync(join(dir, "local"));
    return [{ id: "local", name: "Local", description: "A target in an existing folder.", directory: join(dir, "local"), agents: ["claude"], permissionMode: "default" }];
  });
  mkdirSync(join(dir, "one", "site"), { recursive: true });
  mkdirSync(join(dir, "two", "site"), { recursive: true });
  const menu = async () => (await (await request("/api/workspaces")).json()).workspaces;
  const add = (folder: unknown) => post("/api/workspaces", { folder });
  const { workspace } = await (await add(join(dir, "one", "site"))).json();
  assert.match(workspace.id, /^folder-[0-9a-f]{16}$/);
  assert.deepEqual({ ...workspace, id: "" }, { id: "", name: "site", agents: ["claude", "codex"], added: true });
  // Another folder of the same name gets its own name; the same folder again, or through a link, is the same workspace.
  assert.equal((await (await add(join(dir, "two", "site"))).json()).workspace.name, "site (2)");
  symlinkSync(join(dir, "one", "site"), join(dir, "site-link"));
  symlinkSync(join(dir, "local"), join(dir, "local-link"));
  for (const [folder, id] of [[`${dir}/one/site/.`, workspace.id], [join(dir, "site-link"), workspace.id], [`${dir}/local-link/`, "local"]])
    assert.equal((await (await add(folder)).json()).workspace.id, id);
  assert.deepEqual((await menu()).map((entry: { name: string }) => entry.name), ["Notes site", "Planner", "Local", "site", "site (2)"]);
  for (const bad of ["one/site", join(dir, "missing"), join(dir, "data", "folders.json"), 7]) assert.equal((await add(bad)).status, 400);

  // The agent's operations know only the targets file.
  assert.deepEqual((await call("sessions.targets", {})).result.data.targets.map((target: { id: string }) => target.id), ["notes", "planner", "local"]);
  assert.match((await call("sessions.draft", { targetId: workspace.id, request: "x" })).message, /Unknown targetId/);

  // It is remembered, and removing it only forgets it.
  assert.ok(new FolderStore(join(dir, "data")).list().some((target) => target.id === workspace.id));
  assert.equal((await post(`/api/workspaces/${workspace.id}/remove`, {})).status, 200);
  assert.ok(!(await menu()).some((entry: { id: string }) => entry.id === workspace.id));
  assert.ok(existsSync(join(dir, "one", "site")));
  for (const id of [workspace.id, "notes"]) assert.equal((await post(`/api/workspaces/${id}/remove`, {})).status, 404);
});

test("+ in an added folder starts in that folder or a worktree git reports for it, and lists its sessions", async (t) => {
  const { hapi, post, request, dir } = await setup(t);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  gitTarget(dir);
  const plain = join(dir, "plain"), fix = join(dir, "repo-fix-x");
  mkdirSync(plain);
  const added = async (folder: string) => (await (await post("/api/workspaces", { folder })).json()).workspace.id;
  const repoId = await added(join(dir, "repo")), plainId = await added(plain);
  hapi.behaviour.sessions = [fix, plain, dir].map((path, index) =>
    ({ id: `hapi-${index}`, active: false, createdAt: 1_000 + index, metadata: { name: `In ${index}`, path, flavor: "codex" } }));
  const workspace = async (id: string) => (await request(`/api/workspaces/${id}`)).json();
  const repo = await workspace(repoId), folder = await workspace(plainId);
  assert.deepEqual([repo.worktrees.map((tree: { branch: string }) => tree.branch), repo.sessions.map((s: { title: string }) => s.title)], [["main", "fix-x"], ["In 0"]]);
  assert.deepEqual([folder.folder, folder.worktrees, folder.sessions.map((s: { title: string }) => s.title)], [plain, [], ["In 1"]]);

  assert.deepEqual(await workspace(repoId + "?sessions=only"), { sessions: repo.sessions });

  claudeAgents.ran();
  const create = (targetId: string, worktree: string) => post("/api/sessions", { targetId, agent: "claude", worktree, text: "Fix x." });
  for (const [id, folder] of [[repoId, fix], [plainId, plain]]) {
    assert.equal((await create(id, folder)).status, 200);
    assert.deepEqual(claudeAgents.ran(), [{ cwd: folder, args: ["--bg", "--permission-mode", "auto", "Fix x."] }]);
  }
  for (const [id, folder] of [[plainId, dir], [repoId, plain], [plainId, fix]]) assert.equal((await create(id, folder)).status, 400);
  assert.deepEqual(claudeAgents.ran(), []);
  // A plain folder has no Changes.
  assert.equal((await request(`/api/workspaces/${plainId}/worktrees/changes?` + new URLSearchParams({ worktree: plain }))).status, 400);
});

test('workspace roots survive a failed session service and expose its error separately', async (t) => {
  const { request, hapi, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  hapi.behaviour.listStatus = 503;
  const response = await request('/api/workspaces/repo');
  assert.equal(response.status, 200);
  const workspace = await response.json();
  assert.equal(workspace.folder, join(dir, 'repo'));
  assert.deepEqual(workspace.worktrees.map((tree: any) => tree.branch), ['main', 'fix-x']);
  assert.deepEqual(workspace.sessions, []);
  assert.match(workspace.warning, /The sessions could not be listed/);
  assert.doesNotMatch(JSON.stringify(workspace), /synthetic-access-token/);
  const rows = await (await request('/api/workspaces/repo?sessions=only')).json();
  assert.deepEqual(rows.sessions, []);
  assert.match(rows.warning, /The sessions could not be listed/);
  hapi.behaviour.listStatus = 200;
  assert.equal((await (await request('/api/workspaces/repo?sessions=only')).json()).warning, undefined);
});

test("the workspace menu counts working and waiting sessions per workspace, by id only", async (t) => {
  const { request, post, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, "added");
  mkdirSync(folder);
  const added = (await (await post("/api/workspaces", { folder })).json()).workspace.id;
  const session = (id: string, path: string, fields: object) =>
    ({ id, active: true, lastUserMessageAt: 1_000, metadata: { flavor: "codex", path }, ...fields });
  hapi.behaviour.sessions = [
    session("main-working", join(dir, "repo"), { thinking: true }),
    session("tree-working", join(dir, "repo-fix-x"), { thinking: true }),
    session("tree-asking", join(dir, "repo-fix-x"), { pendingRequestsCount: 1, pendingRequestKinds: ["input"] }),
    session("approval", folder, { thinking: true, pendingRequestsCount: 1, pendingRequestKinds: ["permission"] }),
    session("added-working", folder, { thinking: true }),
    session("idle", "/srv/example/planner", {}),
    session("stopped", "/srv/example/planner", { active: false, thinking: true }),
    session("elsewhere", join(dir, "unknown"), { thinking: true }),
  ];
  assert.equal((await request("/api/activity", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const answer = await (await request("/api/activity")).json();
  assert.deepEqual(Object.fromEntries(answer.workspaces.map((entry: any) => [entry.id, entry])), {
    repo: { id: "repo", working: 2, waiting: 1 },
    [added]: { id: added, working: 1, waiting: 1 },
  });
  assert.ok(!JSON.stringify(answer).includes(dir) && !JSON.stringify(answer).includes("/srv/"));
  hapi.behaviour.listStatus = 503;
  assert.equal((await request("/api/activity")).status, 502);
});
