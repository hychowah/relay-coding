import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fromStrings } from "../src/diff.ts";
import { listed } from "../src/session-list.ts";
import { DismissedQuestions, FolderStore } from "../src/store.ts";
import { claudeAgents, claudeLines, codexItem, codexLines, codexSubagentLines, gitTarget, setup, transcript } from "./fixture.ts";

const counts = (body: any) => Object.fromEntries(body.activity.map(({ id, working, waiting }: any) =>
  [id, { id, working: working.length, waiting: waiting.length }]));
/** A Codex rollout in `folder`, its turn still open. */
const codexIn = (id: string, folder: string) => codexLines(id).map((line) => line.type === "session_meta"
  ? { ...line, payload: { ...line.payload, cwd: folder } } : line);
const codexAsk = (call_id: string) => ({ type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id, arguments: "{}" } });
const turnEnded = { type: "event_msg", payload: { type: "task_complete" } };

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

test("only a confirmed local workspace gets a new Git repository, immediately ready for an orchestrator", { skip: process.platform !== "linux" }, async (t) => {
  const { request, post, dir } = await setup(t);
  const folder = join(dir, "new project"), file = join(folder, "drawing.txt");
  mkdirSync(folder);
  writeFileSync(file, "draft");
  const read = async () => (await request("/api/orchestrators?" + new URLSearchParams({ project: folder }))).json();
  assert.equal((await read()).gitSetup, undefined);
  const { workspace: { id } } = await (await post("/api/workspaces", { folder })).json();
  const route = `/api/workspaces/${id}/initialize-git`, confirmed = { confirmFolder: folder };
  const before = await read();
  assert.deepEqual([before.gitSetup, before.workspace], [{ id, folder }, undefined]);
  assert.equal((await post(route, {})).status, 400);
  assert.equal((await post(route, { confirmFolder: dir })).status, 400);
  assert.equal((await post(route, confirmed, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(existsSync(join(folder, ".git")), false);
  const results = await Promise.all([post(route, confirmed), post(route, confirmed)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  const after = await read();
  assert.deepEqual([after.gitSetup, after.workspace.id, after.workspace.folder, after.role.kind], [undefined, id, folder, "never"]);
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" });
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main\n");
  assert.equal(git("rev-list", "--all"), "");
  assert.equal(git("ls-files"), "");
  assert.equal(fs.readFileSync(file, "utf8"), "draft");
  assert.equal((await post(route, confirmed)).status, 409);
  // Review changes works before the first commit, also when the user has staged a file.
  const review = async (what: string) => (await request(`/api/workspaces/${id}/worktrees/${what}?` + new URLSearchParams({ worktree: folder, file: "drawing.txt" }))).json();
  assert.deepEqual((await review("changes")).changes, [{ file: "drawing.txt", status: "untracked", added: 0, removed: 0 }]);
  git("add", "drawing.txt");
  assert.deepEqual((await review("changes")).changes, [{ file: "drawing.txt", status: "added", added: 1, removed: 0 }]);
  assert.equal((await review("file")).diff.added, 1);
});

test("Git setup cannot run together in a workspace and its subfolder", { skip: process.platform !== "linux" }, async (t) => {
  const { post, dir } = await setup(t);
  const parent = join(dir, "outer"), child = join(parent, "inner");
  mkdirSync(child, { recursive: true });
  const setupFor = async (folder: string) => {
    const { workspace } = await (await post("/api/workspaces", { folder })).json();
    return () => post(`/api/workspaces/${workspace.id}/initialize-git`, { confirmFolder: folder });
  };
  const outer = await setupFor(parent), inner = await setupFor(child);
  const results = await Promise.all([outer(), inner()]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  assert.notEqual(existsSync(join(parent, ".git")), existsSync(join(child, ".git")));
});

test("Git setup rechecks the configured workspace and refuses links, existing Git data and nested folders", { skip: process.platform !== "linux" }, async (t) => {
  const { request, post, dir } = await setup(t, (dir) => {
    const directory = join(dir, "project");
    mkdirSync(directory);
    return [{ id: "project", name: "Project", directory, description: "", agents: ["claude"], permissionMode: "default" }];
  });
  const folder = join(dir, "project"), moved = join(dir, "moved"), meta = join(folder, ".git");
  const offer = async () => (await (await request("/api/orchestrators?" + new URLSearchParams({ project: folder }))).json()).gitSetup;
  const initialize = () => post("/api/workspaces/project/initialize-git", { confirmFolder: folder });
  assert.deepEqual(await offer(), { id: "project", folder });
  fs.renameSync(folder, moved);
  symlinkSync(moved, folder);
  assert.equal((await initialize()).status, 409);
  assert.equal(existsSync(join(moved, ".git")), false);
  fs.unlinkSync(folder);
  mkdirSync(folder);
  symlinkSync(moved, meta);
  assert.equal(await offer(), undefined);
  assert.equal((await initialize()).status, 409);
  assert.deepEqual(fs.readdirSync(moved), []);
  fs.unlinkSync(meta);
  mkdirSync(meta);
  assert.equal((await initialize()).status, 409);
  assert.deepEqual(fs.readdirSync(meta), []);
  fs.rmdirSync(meta);
  execFileSync("git", ["init", "-q", dir]);
  assert.equal(await offer(), undefined);
  assert.equal((await initialize()).status, 409);
  assert.equal(existsSync(meta), false);
  await post("/api/workspaces/project/remove", {});
  assert.equal((await initialize()).status, 404);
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
  assert.deepEqual({ ...workspace, id: "" }, { id: "", name: "site", folderLabel: join(dir, "one", "site"), agents: ["claude", "codex", "antigravity", "opencode"], added: true });
  // The menu shows a folder in the home folder as ~/…, and any other in full.
  const home = process.env.HOME;
  process.env.HOME = join(dir, "one");
  try {
    const labels = Object.fromEntries((await menu()).map((entry: { name: string; folderLabel: string }) => [entry.name, entry.folderLabel]));
    assert.deepEqual([labels.site, labels["Notes site"]], ["~/site", "/srv/example/notes"]);
    process.env.HOME = join(dir, "one", "site");
    assert.equal((await menu()).find((entry: { id: string }) => entry.id === workspace.id).folderLabel, "~");
    process.env.HOME = join(dir, "on");
    assert.equal((await menu()).find((entry: { id: string }) => entry.id === workspace.id).folderLabel, join(dir, "one", "site"));
  } finally { process.env.HOME = home; }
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
  for (const id of [workspace.id, "unknown"]) assert.equal((await post(`/api/workspaces/${id}/remove`, {})).status, 404);
});

test("a configured workspace can leave the menu and return with its settings without changing Relay", async (t) => {
  const { request, post, call, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID();
  transcript(dir, "codex", id, codexIn(id, join(dir, "repo-fix-x")));
  const menu = async () => (await (await request("/api/workspaces")).json()).workspaces;
  const original = (await menu()).find((item: any) => item.id === "repo");
  const saved = () => new FolderStore(join(dir, "data")).visible("repo");
  const session = async () => (await (await request(`/api/conversations/codex/${id}`)).json()).session;
  assert.equal((await session()).targetId, "repo");
  assert.equal((await post("/api/workspaces/repo/remove", {})).status, 200);
  assert.equal((await post("/api/workspaces/repo/remove", {})).status, 404);
  assert.equal(saved(), false);
  assert.ok(!(await menu()).some((item: any) => item.id === "repo"));
  assert.equal((await session()).targetId, undefined);
  const listing = await (await request("/api/sessions")).json();
  assert.deepEqual(listing.activity, []);
  assert.deepEqual(listing.workspaceOrder, ["notes", "planner"]);
  assert.ok((await call("sessions.targets", {})).result.data.targets.some((item: any) => item.id === "repo"));
  symlinkSync(join(dir, "repo"), join(dir, "alias"));
  const restored = await (await post("/api/workspaces", { folder: join(dir, "alias") })).json();
  assert.deepEqual(restored.workspace, original);
  assert.ok(saved());
  assert.equal((await session()).targetId, "repo");
  assert.equal((await (await request("/api/workspaces/repo")).json()).permissionMode, "acceptEdits");
});

test("workspaces sharing a folder sort together, count activity once and restore independently", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => {
    const repo = gitTarget(dir);
    return [repo, { ...repo, id: "second", name: "Second" }];
  });
  const id = randomUUID();
  transcript(dir, "codex", id, codexIn(id, join(dir, "repo-fix-x")));
  const listing = await (await request("/api/sessions")).json();
  assert.deepEqual(listing.workspaceOrder, ["repo", "second", "notes", "planner"]);
  assert.deepEqual(counts(listing), { repo: { id: "repo", working: 1, waiting: 0 } });
  assert.equal((await post("/api/workspaces/repo/remove", {})).status, 200);
  const restored = await (await post("/api/workspaces", { folder: join(dir, "repo") })).json();
  assert.equal(restored.workspace.id, "repo");
});

test("+ in an added folder starts in that folder or a worktree git reports for it, and lists its sessions", async (t) => {
  const { post, request, dir } = await setup(t);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  gitTarget(dir);
  const plain = join(dir, "plain"), fix = join(dir, "repo-fix-x");
  mkdirSync(plain);
  const added = async (folder: string) => (await (await post("/api/workspaces", { folder })).json()).workspace.id;
  const repoId = await added(join(dir, "repo")), plainId = await added(plain);
  const ids = [fix, plain, dir].map((folder, index) => {
    const id = randomUUID();
    transcript(dir, "codex", id, codexIn(id, folder), 1_000_000 + index * 1_000);
    return id;
  });
  const workspace = async (id: string) => (await request(`/api/workspaces/${id}`)).json();
  const repo = await workspace(repoId), folder = await workspace(plainId);
  const shown = (body: any) => body.sessions.map((row: any) => row.conversation.id);
  assert.deepEqual([repo.worktrees.map((tree: { branch: string }) => tree.branch), shown(repo)], [["main", "fix-x"], [ids[0]]]);
  assert.deepEqual([folder.folder, folder.worktrees, shown(folder)], [plain, [], [ids[1]]]);

  assert.deepEqual(await workspace(repoId + "?sessions=only"), {
    sessions: repo.sessions, activity: repo.activity, workspaceOrder: [plainId, repoId, "notes", "planner"] });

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

test("workspace roots survive a failed Claude Code list and show the rows they could read, with a warning", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  // Past an earlier test's read of Claude Code's list, which is kept for 5 s.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 });
  const claudeId = randomUUID(), codexId = randomUUID();
  transcript(dir, "claude", claudeId, claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo") })), 2_000_000);
  transcript(dir, "codex", codexId, codexIn(codexId, join(dir, "repo-fix-x")), 1_000_000);
  writeFileSync(claudeAgents.list, "not JSON");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const warning = "Claude Code could not say which of its conversations are running (claude agents --json failed).";
  const response = await request('/api/workspaces/repo');
  assert.equal(response.status, 200);
  const workspace = await response.json();
  assert.equal(workspace.folder, join(dir, 'repo'));
  assert.deepEqual(workspace.worktrees.map((tree: any) => tree.branch), ['main', 'fix-x']);
  const shown = (body: any) => body.sessions.map((row: any) => [row.conversation.id, row.status, row.worktree]);
  assert.deepEqual(shown(workspace), [[claudeId, "stopped", "main"], [codexId, "idle", "fix-x"]]);
  assert.deepEqual(workspace.sessions.map((row: any) => row.worktreeFolder), [join(dir, "repo"), join(dir, "repo-fix-x")]);
  assert.equal(workspace.warning, warning);
  const rows = await (await request('/api/workspaces/repo?sessions=only')).json();
  assert.deepEqual([shown(rows), rows.warning], [shown(workspace), warning]);
  writeFileSync(claudeAgents.list, "[]");
  assert.equal((await (await request('/api/workspaces/repo?sessions=only')).json()).warning, undefined);
});

test("each sidebar listing counts working and waiting sessions per workspace, by key only", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  // Past the previous test's read of Claude Code's list.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
  const folder = join(dir, "added");
  mkdirSync(folder);
  const added = (await (await post("/api/workspaces", { folder })).json()).workspace.id;
  const id = { mainWorking: randomUUID(), treeWorking: randomUUID(), treeAsking: randomUUID(), approval: randomUUID(), addedWorking: randomUUID(),
    idle: randomUUID(), stopped: randomUUID(), elsewhere: randomUUID() };
  // Codex works while its rollout was just written in an open turn; one long quiet with its turn ended is idle.
  transcript(dir, "codex", id.mainWorking, codexIn(id.mainWorking, join(dir, "repo")), Date.now());
  transcript(dir, "codex", id.treeWorking, codexIn(id.treeWorking, join(dir, "repo-fix-x")), Date.now());
  transcript(dir, "codex", id.treeAsking, [...codexIn(id.treeAsking, join(dir, "repo-fix-x")), codexAsk("ask-1")], Date.now());
  transcript(dir, "codex", id.addedWorking, codexIn(id.addedWorking, folder), Date.now());
  transcript(dir, "codex", id.idle, [...codexIn(id.idle, "/srv/example/planner"), turnEnded], Date.now() - 60 * 60_000);
  transcript(dir, "codex", id.elsewhere, codexIn(id.elsewhere, join(dir, "unknown")), Date.now());
  // Claude Code: one at a permission prompt in its list, one not in its list.
  transcript(dir, "claude", id.approval, claudeLines.map((line) => ({ ...line, cwd: folder })), Date.now());
  transcript(dir, "claude", id.stopped, claudeLines.map((line) => ({ ...line, cwd: "/srv/example/planner" })), Date.now());
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: id.approval.slice(0, 8), sessionId: id.approval, pid: process.pid,
    status: "waiting", waitingFor: "permission prompt" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const expected = { repo: { id: "repo", working: 2, waiting: 1 }, [added]: { id: added, working: 1, waiting: 1 } };
  // Each session has the same opaque key in every listing.
  const keys = { repo: { id: "repo", working: [`codex:${id.mainWorking}`, `codex:${id.treeWorking}`].sort(), waiting: [`codex:${id.treeAsking}`] },
    [added]: { id: added, working: [`codex:${id.addedWorking}`], waiting: [`claude:${id.approval}`] } };
  for (const path of ["/api/sessions", "/api/workspaces/repo?sessions=only", `/api/workspaces/${added}`, "/api/sessions"]) {
    const body = await (await request(path)).json();
    assert.deepEqual(counts(body), expected, path);
    assert.deepEqual(Object.fromEntries(body.activity.map((entry: any) =>
      [entry.id, { ...entry, working: [...entry.working].sort(), waiting: [...entry.waiting].sort() }])), keys, path);
    assert.ok(!JSON.stringify(body.activity).includes(dir) && !JSON.stringify(body.activity).includes("/srv/"));
  }
  // Without Claude Code's list, only what the transcripts say counts. A failed list is not kept, so later tests read it again.
  writeFileSync(claudeAgents.list, "not JSON");
  t.mock.timers.tick(5_000);
  assert.deepEqual(counts(await (await request("/api/workspaces/repo?sessions=only")).json()),
    { repo: expected.repo, [added]: { id: added, working: 1, waiting: 0 } });
});

test("activity counts sessions and conversations beyond the sidebar's recent rows", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  // Claude Code's list is asked again after 5 s; earlier tests may have read it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 });
  // Working in an open turn, quiet for 100 s, behind the 30 newer rollouts below.
  const working = randomUUID();
  transcript(dir, "codex", working, codexIn(working, join(dir, "repo")), Date.now() - 100_000);
  const id = randomUUID();
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo-fix-x") })), 1_000);
  for (let i = 0; i < 30; i++) {
    const newer = randomUUID();
    transcript(dir, "codex", newer, codexLines(newer), 2_000 + i * 1_000);
  }
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid,
    cwd: join(dir, "repo-fix-x"), status: "busy" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  // A Codex question from two minutes ago, its rollout quiet since, behind 30 newer quiet rollouts.
  const asking = randomUUID();
  transcript(dir, "codex", asking, [...codexLines(asking).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: join(dir, "repo-fix-x") } } : line),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask-1", arguments: "{}" } }], Date.now() - 120_000);
  for (let i = 0; i < 30; i++) {
    const quiet = randomUUID();
    transcript(dir, "codex", quiet, codexLines(quiet), Date.now() - 90_000 + i * 100);
  }
  const body = await (await request("/api/sessions")).json();
  const rows = body.groups.flatMap((group: any) => group.sessions);
  assert.equal(rows.length, 30);
  assert.ok(!rows.some((row: any) => [working, id, asking].includes(row.conversation.id)));
  assert.deepEqual(counts(body), { repo: { id: "repo", working: 2, waiting: 1 } });
  // Shown in another workspace, the same conversations still count for Repo.
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  assert.deepEqual(counts(await (await request(`/api/workspaces/${workspace.id}?sessions=only`)).json()), { repo: { id: "repo", working: 2, waiting: 1 } });
});

test("activity finds a worktree made after the workspace was listed, and skips missing folders", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  await request("/api/workspaces/repo");
  const later = join(dir, "repo-later");
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "later", later], { stdio: "pipe" });
  const missing = join(dir, "missing");
  for (const folder of [later, missing]) {
    const id = randomUUID();
    transcript(dir, "codex", id, codexIn(id, folder));
  }
  assert.deepEqual(counts(await (await request("/api/sessions")).json()), { repo: { id: "repo", working: 1, waiting: 0 } });
  // A missing folder was not held back for a minute, so once it is a worktree it counts at once.
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "missing", missing], { stdio: "pipe" });
  assert.deepEqual(counts(await (await request("/api/sessions")).json()), { repo: { id: "repo", working: 2, waiting: 0 } });
});

test("a finished session in a new worktree moves its workspace up on refresh", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  await request("/api/sessions");
  const later = join(dir, "repo-later");
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "later", later], { stdio: "pipe" });
  transcript(dir, "claude", randomUUID(), claudeLines.map((line) => ({ ...line, cwd: later })));
  const listing = await (await request("/api/sessions")).json();
  assert.deepEqual(listing.activity, []);
  assert.deepEqual(listing.workspaceOrder, ["repo", "notes", "planner"]);
});

test("a live folder that fits no workspace lists the worktrees again at most once a minute", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const soon = join(dir, "repo-soon"), id = randomUUID();
  mkdirSync(soon);
  // Its turn is open, so it still works a minute on.
  transcript(dir, "codex", id, codexIn(id, soon), Date.now());
  const activity = async () => counts(await (await request("/api/sessions")).json());
  assert.deepEqual(await activity(), {});
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "soon", soon], { stdio: "pipe" });
  assert.deepEqual(await activity(), {}); // not listed again yet
  t.mock.timers.tick(60_000);
  assert.deepEqual(await activity(), { repo: { id: "repo", working: 1, waiting: 0 } });
});

test("a Codex question counts behind newer rows for 30 days, and an older one only where the sidebar shows it", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  const id = randomUUID();
  const day = 24 * 60 * 60_000, write = (days: number) => transcript(dir, "codex", id, [...codexLines(id).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: join(dir, "repo") } } : line),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask-1", arguments: "{}" } }],
    Date.now() - days * day);
  write(31);
  // 30 newer Claude Code conversations in the other folder, none running.
  for (let i = 0; i < 30; i++)
    transcript(dir, "claude", randomUUID(), claudeLines.map((line) => ({ ...line, cwd: other })), Date.now() - 1_000 - i);
  const shownQuestion = (body: any) => (body.sessions ?? body.groups.flatMap((group: any) => group.sessions)).some((row: any) => row.conversation?.id === id);
  for (const path of ["/api/sessions", `/api/workspaces/${workspace.id}?sessions=only`]) {
    const body = await (await request(path)).json();
    assert.deepEqual([shownQuestion(body), counts(body)], [false, {}], path);
    assert.deepEqual(body.workspaceOrder, [workspace.id, "repo", "notes", "planner"], path);
  }
  const repo = await (await request("/api/workspaces/repo?sessions=only")).json();
  const waiting = { repo: { id: "repo", working: 0, waiting: 1 } };
  assert.deepEqual([shownQuestion(repo), counts(repo)], [true, waiting]);
  write(29);
  const later = await (await request("/api/sessions")).json();
  assert.deepEqual([shownQuestion(later), counts(later)], [false, waiting]);
});

test("a sidebar refresh reads only the transcripts that changed, whichever workspace's listing read the rest", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  // Repo's few conversations and a subagent's rollout, behind 30 newer ones in the other folder, all long quiet.
  const old = Date.now() - 5 * 24 * 60 * 60_000, own = [randomUUID(), randomUUID()], subagent = randomUUID();
  const changing = transcript(dir, "codex", own[0], codexIn(own[0], join(dir, "repo")), old);
  transcript(dir, "codex", own[1], codexIn(own[1], join(dir, "repo-fix-x")), old - 1_000);
  transcript(dir, "codex", subagent, codexSubagentLines(subagent, own[0]), old - 2_000);
  for (let i = 0; i < 30; i++) {
    const id = randomUUID();
    transcript(dir, "codex", id, codexIn(id, other), old + 60_000 + i * 1_000);
  }
  const opened = new Set<string>(), open = fs.promises.open;
  const counted = t.mock.method(fs.promises, "open", ((path: unknown, ...rest: unknown[]) => {
    if (typeof path === "string" && path.startsWith(dir)) opened.add(path);
    return (open as Function)(path, ...rest);
  }) as typeof open);
  // The app imports open by name, so the built-in module's exports are synced both ways.
  syncBuiltinESMExports();
  t.after(() => { counted.mock.restore(); syncBuiltinESMExports(); });
  const listing = async (path: string) => {
    opened.clear();
    const body = await (await request(path)).json();
    return { ids: body.sessions.map((row: any) => row.conversation.id), opened: [...opened] };
  };
  const repo = "/api/workspaces/repo?sessions=only", elsewhere = `/api/workspaces/${workspace.id}?sessions=only`;
  const first = await listing(repo);
  assert.deepEqual(first.ids, own);
  assert.ok(first.opened.length > 0);
  // Nothing changed: the refresh opens no transcript, not even the subagent's, which it never shows.
  assert.deepEqual(await listing(repo), { ids: own, opened: [] });
  // The other workspace shows 30 rows, and Repo's next listing still has what its own listing read.
  assert.equal((await listing(elsewhere)).ids.length, 30);
  assert.deepEqual(await listing(repo), { ids: own, opened: [] });
  // A rollout written since is read again, and only that one.
  appendFileSync(changing, JSON.stringify(codexItem(4, "AgentMessage", "Done.")) + "\n");
  utimesSync(changing, old / 1000, old / 1000);
  assert.deepEqual(await listing(repo), { ids: own, opened: [changing] });
});

test("a transcript whose read failed is read again at the next listing, though it has not changed", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID();
  const path = transcript(dir, "codex", id, codexIn(id, join(dir, "repo")), Date.now() - 5 * 24 * 60 * 60_000);
  // Its first open fails, as a file busy or briefly unreadable would.
  let failed = false;
  const open = fs.promises.open;
  const failing = t.mock.method(fs.promises, "open", ((file: unknown, ...rest: unknown[]) => {
    if (file === path && !failed) { failed = true; return Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" })); }
    return (open as Function)(file, ...rest);
  }) as typeof open);
  // The app imports open by name, so the built-in module's exports are synced both ways.
  syncBuiltinESMExports();
  t.after(() => { failing.mock.restore(); syncBuiltinESMExports(); });
  const ids = async () => (await (await request("/api/workspaces/repo?sessions=only")).json()).sessions.map((row: any) => row.conversation.id);
  assert.deepEqual(await ids(), []);
  assert.ok(failed);
  assert.deepEqual(await ids(), [id]);
});

test("a Codex conversation this app's connection follows has one key in every workspace's listing", async (t) => {
  const { request, post, dir, codex } = await setup(t, (dir) => [gitTarget(dir)]);
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  const id = randomUUID(), repo = join(dir, "repo");
  // Quiet for 20 minutes in an open turn: only Codex says it is working.
  transcript(dir, "codex", id, [...codexLines(id).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: repo } } : line), { type: "event_msg", payload: { type: "task_started" } }],
    Date.now() - 20 * 60_000);
  codex.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "active", activeFlags: [] } } });
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: randomUUID() })).status, 200);
  const working = async (path: string) => (await (await request(path)).json()).activity.find((entry: any) => entry.id === "repo")?.working;
  assert.deepEqual(await working("/api/sessions"), [`codex:${id}`]);
  assert.deepEqual(await working(`/api/workspaces/${workspace.id}?sessions=only`), [`codex:${id}`]);
});

test("a Codex row this app's connection follows is active however long it has been quiet, also while Codex says it is idle", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  t.mock.method(console, "info", () => {}); // the send's record
  const id = randomUUID(), lines = [...codexIn(id, join(dir, "repo")), turnEnded], quiet = Math.floor(Date.now() / 1000) * 1000 - 60 * 60_000;
  // Its turn ended and it has been quiet for an hour, so its rollout alone shows it idle and not running.
  transcript(dir, "codex", id, lines, quiet);
  const row = async () => (await (await request("/api/workspaces/repo?sessions=only")).json()).sessions.find((row: any) => row.conversation.id === id);
  // Its latest reply is codexLines' completed item, the sixth line.
  const replyRevision = Buffer.byteLength(lines.slice(0, 5).map((line) => JSON.stringify(line) + "\n").join("")) + 1;
  const shown = (active: boolean) => ({ conversation: { agent: "codex", id }, title: "Add a test.", folder: "repo", agentName: "Codex", active,
    lastUsedAt: quiet, status: "idle", replyRevision, worktree: "main", worktreeFolder: join(dir, "repo"), branch: "main" });
  assert.deepEqual(await row(), shown(false));
  // The stand-in's Codex answers the send's load with the conversation idle.
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: randomUUID() })).status, 200);
  assert.deepEqual(await row(), shown(true));
});

test("Not waiting sets aside an abandoned Codex question until the conversation asks another", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), hour = 60 * 60_000;
  const ask = (call_id: string) => ({ type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id, arguments: "{}" } });
  const lines = [...codexLines(id).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: join(dir, "repo") } } : line), ask("ask-1")];
  transcript(dir, "codex", id, lines, Date.now() - 2 * hour);
  const state = async () => {
    const listing = await (await request("/api/workspaces/repo?sessions=only")).json();
    const row = listing.sessions.find((row: any) => row.conversation?.id === id);
    const { session } = await (await request(`/api/conversations/codex/${id}`)).json();
    return { row: [row.status, !!row.asking, row.asked], view: [session.status, !!session.asking, session.asked], counts: counts(listing) };
  };
  const waiting = (asked: string) => ({ row: ["waiting", true, asked], view: ["waiting", true, asked], counts: { repo: { id: "repo", working: 0, waiting: 1 } } });
  assert.deepEqual(await state(), waiting("ask-1"));

  const path = `/api/conversations/codex/${id}/not-waiting`;
  for (const invalid of [{}, { asked: "" }, { asked: 1 }, { asked: "x".repeat(201) }]) assert.equal((await post(path, invalid)).status, 400);
  assert.equal((await post("/api/conversations/codex/not-an-id/not-waiting", { asked: "ask-1" })).status, 404);
  assert.equal((await post(path, { asked: "ask-1" })).status, 200);
  // Set aside, it no longer offers Not waiting.
  assert.deepEqual(await state(), { row: ["idle", false, undefined], view: ["idle", false, undefined], counts: {} });

  // Answered in Codex, then asked again: the new question waits for the user, and a page still showing the old one
  // does not set the new one aside.
  transcript(dir, "codex", id, [...lines, { type: "response_item", payload: { type: "function_call_output", call_id: "ask-1", output: "Yes" } },
    ask("ask-2")], Date.now() - hour);
  assert.deepEqual(await state(), waiting("ask-2"));
  assert.equal((await post(path, { asked: "ask-1" })).status, 200);
  assert.deepEqual(await state(), waiting("ask-2"));
});

test("Not waiting sets aside a Claude Code reply that asks until its next reply", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), lines = claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo") }));
  transcript(dir, "claude", id, lines);
  mkdirSync(join(dir, "other"));
  const { workspace: other } = await (await post("/api/workspaces", { folder: join(dir, "other") })).json();
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "blocked" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  // Past the roster cache window, also when an earlier test moved the clock a minute ahead.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 60 * 60_000 });
  const state = async () => {
    const listing = await (await request("/api/workspaces/repo?sessions=only")).json();
    const row = listing.sessions.find((row: any) => row.conversation?.id === id);
    const { session } = await (await request(`/api/conversations/claude/${id}`)).json();
    // Seen from another workspace, the conversation is counted but not listed.
    const elsewhere = counts(await (await request(`/api/workspaces/${other.id}?sessions=only`)).json());
    assert.deepEqual(elsewhere, counts(listing));
    assert.equal(row.asked, session.asked); // the sidebar row offers Not waiting for the same reply
    return { row: [row.status, !!row.asking], view: [session.status, !!session.asking], counts: counts(listing), asked: session.asked };
  };
  const first = await state();
  assert.match(first.asked, /^reply:\d+$/);
  const waiting = { row: ["idle", true], view: ["idle", true], counts: { repo: { id: "repo", working: 0, waiting: 1 } } };
  assert.deepEqual(first, { ...waiting, asked: first.asked });

  const path = `/api/conversations/claude/${id}/not-waiting`;
  assert.equal((await post(path, { asked: first.asked })).status, 200);
  const setAside = { row: ["idle", false], view: ["idle", false], counts: {}, asked: undefined };
  assert.deepEqual(await state(), setAside);
  // The choice is kept in the data folder.
  assert.equal(new DismissedQuestions(join(dir, "data")).get("claude", id), first.asked);

  // Claude Code appends records other than replies to an idle transcript: they leave the reply set aside.
  const idle = [...lines, { type: "ai-title", aiTitle: "Login fix, renamed", sessionId: "x" }, { type: "last-prompt", lastPrompt: "Fix it" },
    { type: "system", subtype: "away_summary", content: "While you were away." }];
  transcript(dir, "claude", id, idle);
  assert.deepEqual(await state(), setAside);

  // The user's next message and Claude Code's next reply that asks: it waits for the user again.
  transcript(dir, "claude", id, [...idle, { ...lines[1], uuid: "u2" }, { ...lines[4], uuid: "a2" }]);
  const again = await state();
  assert.notEqual(again.asked, first.asked);
  assert.deepEqual(again, { ...waiting, asked: again.asked });
  // A page still showing the earlier reply does not set the new one aside.
  assert.equal((await post(path, { asked: first.asked })).status, 200);
  assert.deepEqual(await state(), again);
});

test("a sidebar row marks a conversation on another device, which the coding mailbox cannot reach", () => {
  const row = (folder: string) => listed({ agent: "codex", id: "019f0000-0000-7000-8000-00000000c0de", title: "Arm", folder, running: false,
    lastWriteAt: 1, replyRevision: 0, status: "idle", pinned: false });
  assert.equal(row("arm:/srv/firmware").onDevice, true);
  assert.equal("onDevice" in row("/srv/firmware"), false);
});
