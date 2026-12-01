import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fromStrings } from "../src/diff.ts";
import { DismissedQuestions, FolderStore } from "../src/store.ts";
import { claudeAgents, claudeLines, codexLines, gitTarget, setup, transcript } from "./fixture.ts";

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

  assert.deepEqual(await workspace(repoId + "?sessions=only"), { sessions: repo.sessions, activity: repo.activity });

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

const workspaceSession = (id: string, path: string, fields: object = {}) =>
  ({ id, active: true, lastUserMessageAt: 1_000, metadata: { flavor: "codex", path }, ...fields });
const counts = (body: any) => Object.fromEntries(body.activity.map(({ id, working, waiting }: any) =>
  [id, { id, working: working.length, waiting: waiting.length }]));

test("each sidebar listing counts working and waiting sessions per workspace, by id only, from one hapi listing", async (t) => {
  const { request, post, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, "added");
  mkdirSync(folder);
  const added = (await (await post("/api/workspaces", { folder })).json()).workspace.id;
  hapi.behaviour.sessions = [
    workspaceSession("main-working", join(dir, "repo"), { thinking: true }),
    workspaceSession("tree-working", join(dir, "repo-fix-x"), { thinking: true }),
    workspaceSession("tree-asking", join(dir, "repo-fix-x"), { pendingRequestsCount: 1, pendingRequestKinds: ["input"] }),
    workspaceSession("approval", folder, { thinking: true, pendingRequestsCount: 1, pendingRequestKinds: ["permission"] }),
    workspaceSession("added-working", folder, { thinking: true }),
    workspaceSession("idle", "/srv/example/planner"),
    workspaceSession("stopped", "/srv/example/planner", { active: false, thinking: true }),
    workspaceSession("elsewhere", join(dir, "unknown"), { thinking: true }),
  ];
  const expected = { repo: { id: "repo", working: 2, waiting: 1 }, [added]: { id: added, working: 1, waiting: 1 } };
  const listings = () => hapi.calls.filter((call) => call.path === "/api/sessions?limit=500").length;
  // Each session has the same opaque key in every listing.
  const keys = { repo: { id: "repo", working: ["hapi:main-working", "hapi:tree-working"], waiting: ["hapi:tree-asking"] },
    [added]: { id: added, working: ["hapi:added-working"], waiting: ["hapi:approval"] } };
  for (const path of ["/api/sessions", "/api/workspaces/repo?sessions=only", `/api/workspaces/${added}`, "/api/sessions"]) {
    const before = listings(), body = await (await request(path)).json();
    assert.deepEqual(counts(body), expected, path);
    assert.deepEqual(Object.fromEntries(body.activity.map((entry: any) =>
      [entry.id, { ...entry, working: [...entry.working].sort(), waiting: [...entry.waiting].sort() }])), keys, path);
    assert.equal(listings() - before, 1, path);
    assert.ok(!JSON.stringify(body.activity).includes(dir) && !JSON.stringify(body.activity).includes("/srv/"));
  }
  hapi.behaviour.listStatus = 503;
  assert.deepEqual((await (await request("/api/workspaces/repo?sessions=only")).json()).activity, []);
});

test("activity counts sessions and conversations beyond the sidebar's recent rows", async (t) => {
  const { request, post, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  // Claude Code's list is asked again after 5 s; earlier tests may have read it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 });
  hapi.behaviour.sessions = [workspaceSession("working", join(dir, "repo"), { thinking: true }),
    ...Array.from({ length: 30 }, (_, i) => workspaceSession(`idle-${i}`, "/srv/example/planner", { lastUserMessageAt: 2_000 + i }))];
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
  assert.ok(!rows.some((row: any) => row.sessionId === "working" || [id, asking].includes(row.conversation?.id)));
  assert.deepEqual(counts(body), { repo: { id: "repo", working: 2, waiting: 1 } });
  // Shown in another workspace, the same conversations still count for Repo.
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  assert.deepEqual(counts(await (await request(`/api/workspaces/${workspace.id}?sessions=only`)).json()), { repo: { id: "repo", working: 2, waiting: 1 } });
});

test("activity finds a worktree made after the workspace was listed, and skips missing folders", async (t) => {
  const { request, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  await request("/api/workspaces/repo");
  const later = join(dir, "repo-later");
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "later", later], { stdio: "pipe" });
  const missing = join(dir, "missing");
  hapi.behaviour.sessions = [workspaceSession("later", later, { thinking: true }), workspaceSession("gone", missing, { thinking: true })];
  assert.deepEqual(counts(await (await request("/api/sessions")).json()), { repo: { id: "repo", working: 1, waiting: 0 } });
  // A missing folder was not held back for a minute, so once it is a worktree it counts at once.
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "missing", missing], { stdio: "pipe" });
  assert.deepEqual(counts(await (await request("/api/sessions")).json()), { repo: { id: "repo", working: 2, waiting: 0 } });
});

test("a live folder that fits no workspace lists the worktrees again at most once a minute", async (t) => {
  const { request, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const soon = join(dir, "repo-soon");
  mkdirSync(soon);
  hapi.behaviour.sessions = [workspaceSession("soon", soon, { thinking: true })];
  const activity = async () => counts(await (await request("/api/sessions")).json());
  assert.deepEqual(await activity(), {});
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "soon", soon], { stdio: "pipe" });
  assert.deepEqual(await activity(), {}); // not listed again yet
  t.mock.timers.tick(60_000);
  assert.deepEqual(await activity(), { repo: { id: "repo", working: 1, waiting: 0 } });
});

test("an old Codex question counts where the sidebar shows it, and not where newer hapi rows hide it", async (t) => {
  const { request, post, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  const id = randomUUID();
  transcript(dir, "codex", id, [...codexLines(id).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: join(dir, "repo") } } : line),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask-1", arguments: "{}" } }],
    Date.now() - 4 * 24 * 60 * 60_000);
  hapi.behaviour.sessions = Array.from({ length: 30 }, (_, i) => workspaceSession(`idle-${i}`, other, { lastUserMessageAt: Date.now() - 1_000 - i }));
  const shownQuestion = (body: any) => (body.sessions ?? body.groups.flatMap((group: any) => group.sessions)).some((row: any) => row.conversation?.id === id);
  for (const path of ["/api/sessions", `/api/workspaces/${workspace.id}?sessions=only`]) {
    const body = await (await request(path)).json();
    assert.deepEqual([shownQuestion(body), counts(body)], [false, {}], path);
  }
  const repo = await (await request("/api/workspaces/repo?sessions=only")).json();
  assert.deepEqual([shownQuestion(repo), counts(repo)], [true, { repo: { id: "repo", working: 0, waiting: 1 } }]);
});

test("a Codex conversation with a live hapi attachment has one key in every workspace's listing", async (t) => {
  const { request, post, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const other = join(dir, "other");
  mkdirSync(other);
  const { workspace } = await (await post("/api/workspaces", { folder: other })).json();
  const id = randomUUID(), repo = join(dir, "repo");
  // Quiet for 20 minutes in an open turn: only its hapi attachment says it is working.
  transcript(dir, "codex", id, [...codexLines(id).map((line: any) => line.type === "session_meta"
    ? { ...line, payload: { ...line.payload, cwd: repo } } : line), { type: "event_msg", payload: { type: "task_started" } }],
    Date.now() - 20 * 60_000);
  const attached = { id: "attached", active: true, thinking: true, lastUserMessageAt: 1_000, metadata: { flavor: "codex", path: repo, agentSessionId: id } };
  hapi.behaviour.sessions = [attached];
  hapi.behaviour.session.attached = { ...attached, metadata: { ...attached.metadata, codexLiveAttachment: true, codexSessionId: id } };
  const working = async (path: string) => (await (await request(path)).json()).activity.find((entry: any) => entry.id === "repo")?.working;
  assert.deepEqual(await working("/api/sessions"), ["hapi:attached"]);
  assert.deepEqual(await working(`/api/workspaces/${workspace.id}?sessions=only`), ["hapi:attached"]);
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
    return { row: [row.status, !!row.asking], view: [session.status, !!session.asking, session.asked], counts: counts(listing) };
  };
  const waiting = (asked: string) => ({ row: ["waiting", true], view: ["waiting", true, asked], counts: { repo: { id: "repo", working: 0, waiting: 1 } } });
  assert.deepEqual(await state(), waiting("ask-1"));

  const path = `/api/conversations/codex/${id}/not-waiting`;
  for (const invalid of [{}, { asked: "" }, { asked: 1 }, { asked: "x".repeat(221) }]) assert.equal((await post(path, invalid)).status, 400);
  assert.equal((await post(path, { asked: "ask-1" })).status, 200);
  assert.deepEqual(await state(), { row: ["idle", false], view: ["idle", false, "ask-1"], counts: {} });
  // Nothing to set aside: an unknown conversation, a Claude Code one, or a name that is not an id.
  assert.equal((await post(`/api/conversations/codex/${randomUUID()}/not-waiting`, { asked: "ask-1" })).status, 409);
  assert.equal((await post(`/api/conversations/claude/${id}/not-waiting`, { asked: "ask-1" })).status, 409);
  assert.equal((await post("/api/conversations/codex/not-an-id/not-waiting", { asked: "ask-1" })).status, 404);

  // Answered in Codex, then asked again: the new question waits for the user, and a page showing the old one cannot set
  // the new one aside.
  transcript(dir, "codex", id, [...lines, { type: "response_item", payload: { type: "function_call_output", call_id: "ask-1", output: "Yes" } },
    ask("ask-2")], Date.now() - hour);
  assert.deepEqual(await state(), waiting("ask-2"));
  const stale = await post(path, { asked: "ask-1" });
  assert.deepEqual([stale.status, (await stale.json()).error], [409, "This conversation asked something new. Read it before choosing again."]);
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
    return { row: [row.status, !!row.asking], view: [session.status, !!session.asking], counts: counts(listing), asked: session.asked };
  };
  const first = await state();
  assert.match(first.asked, /^reply:\d+$/);
  const waiting = { row: ["idle", true], view: ["idle", true], counts: { repo: { id: "repo", working: 0, waiting: 1 } } };
  assert.deepEqual(first, { ...waiting, asked: first.asked });

  const path = `/api/conversations/claude/${id}/not-waiting`;
  assert.equal((await post(path, { asked: first.asked })).status, 200);
  const setAside = { row: ["idle", false], view: ["idle", false], counts: {}, asked: first.asked };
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
  assert.equal((await post(path, { asked: first.asked })).status, 409);

  // Claude Code cannot list its sessions, or no longer lists it as asking: nothing is set aside.
  writeFileSync(claudeAgents.list, "not json");
  const failed = await post(path, { asked: again.asked });
  assert.deepEqual([failed.status, (await failed.json()).error], [502, "Claude Code could not say whether this conversation is waiting. Try again."]);
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "done" }]));
  assert.equal((await post(path, { asked: again.asked })).status, 409);
});
