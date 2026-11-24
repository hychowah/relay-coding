import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Server as SocketServer } from "socket.io";
import { toBlocks } from "../src/conversation.ts";
import { fromStrings } from "../src/diff.ts";
import { MAX_REQUEST } from "../src/relay.ts";
import { ConversationNames, ConversationPins, DraftStore, FolderStore } from "../src/store.ts";
import { base, claudeAgents, gitTarget, hapiSettings, parent, secrets, setup } from "./fixture.ts";

// Synthetic hapi messages in the shapes hapi stores: Claude Code's transcript lines and Codex's events.
const user = (id: string, text: string) => ({ id, localId: null, seq: 1, createdAt: 1_000, content: { role: "user", content: { type: "text", text } } });
const claude = (id: string, message: { role: "assistant" | "user"; [key: string]: unknown }) => ({ id, localId: null, seq: 2, createdAt: 2_000,
  content: { role: "agent", content: { type: "output", data: { type: message.role, uuid: id, parentUuid: null, message } } } });
const codex = (id: string, data: object) => ({ id, localId: null, seq: 3, createdAt: 3_000, content: { role: "agent", content: { type: "codex", data } } });
const claudeMessages = [
  user("u1", "Fix the login check."),
  claude("a1", { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 1_000, cache_read_input_tokens: 99_000, output_tokens: 10 },
    content: [{ type: "text", text: "I will **fix** it." }, { type: "tool_use", id: "toolu_edit", name: "Edit",
      input: { file_path: "/srv/example/notes/src/login.ts", old_string: "if (user)\n  allow()", new_string: "if (user && user.active)\n  allow()" } }] }),
  claude("r1", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_edit", content: "Updated." }] }),
  claude("a2", { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm test" } }] }),
];
const claudeState = { requests: { toolu_bash: { tool: "Bash", arguments: { command: "npm test" }, createdAt: 2_500 } } };

test("publishes the v2 manifest, operations and view described by the integration contract", async (t) => {
  const { request, call } = await setup(t);
  const manifest = await (await request("/_relay/manifest")).json();
  assert.deepEqual([manifest.version, manifest.id, manifest.view], [2, "coding", { path: "/_relay/view" }]);
  assert.match(manifest.instructions, /Only the user can start a session/);
  const { operations } = await (await request("/_relay/operations")).json();
  assert.deepEqual(operations.map((op: { name: string }) => op.name), ["sessions.targets", "sessions.draft", "sessions.status"]);
  for (const op of operations) assert.equal(op.inputSchema.type, "object");
  assert.equal((await call("sessions.start", { draftId: "x" })).type, "error");
  assert.match((await call("sessions.targets", { extra: 1 })).message, /Unknown arguments/);
  // A simple cross-site request cannot add drafts.
  const plain = await request("/_relay/call", { method: "POST", headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ operation: "sessions.draft", arguments: { targetId: "notes", request: "x" } }) });
  assert.equal(plain.status, 415);

  const view = await request(`/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`);
  assert.equal(view.status, 200);
  assert.match(view.headers.get("content-security-policy")!, /frame-ancestors https:\/\/relay\.test;.*form-action 'none'/);
  assert.doesNotMatch(view.headers.get("content-security-policy")!, /frame-src/);
  assert.match(await view.text(), /<script type="module" src="\/view\/main.js"><\/script>/);
  assert.equal((await request("/_relay/view?token=t&parentOrigin=https://other.test")).status, 403);
});

test("the screen checks the running build's version without reaching hapi or Claude Code", async (t) => {
  const { request, hapi } = await setup(t);
  const page = await request(`/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`);
  const version = (await page.text()).match(/<meta name="app-version" content="([a-f0-9]{64})">/)?.[1];
  assert.ok(version);
  const response = await request("/api/version", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.deepEqual(await response.json(), { version });
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await request("/api/version", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal(hapi.calls.length, 0);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("only this app's own host names are served", async (t) => {
  const { hapi, request, draft, status } = await setup(t);
  const view = `/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`;
  assert.equal((await request("http://coding.example.test" + view)).status, 200);
  const { draftId } = await draft();
  for (const response of [
    await request("http://rebound.test:3263" + view),
    await request("http://rebound.test:3263/_relay/call", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "sessions.targets", arguments: {} }) }),
    await request(`http://rebound.test:3263/api/drafts/${draftId}/start`, { method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ text: "x" }) }),
  ]) {
    assert.equal(response.status, 421);
    assert.equal(await response.text(), "Unknown host.");
  }
  assert.equal((await status(draftId)).status, "draft");
  assert.equal(hapi.calls.length, 0);
});

test("lists targets without folders, and a draft is stored without contacting hapi", async (t) => {
  const { hapi, call, draft, screen } = await setup(t);
  const { targets: listed } = (await call("sessions.targets", {})).result.data;
  assert.deepEqual(listed, [
    { id: "notes", name: "Notes site", description: "Synthetic notes repository.", agents: ["claude", "codex"] },
    { id: "planner", name: "Planner", description: "Plan-only target.", agents: ["claude"] },
  ]);
  const created = await draft({ agent: "codex", title: "<b>Add paper</b>" });
  assert.equal(created.status, "draft");
  assert.equal(created.agent, "codex");
  assert.deepEqual(created.presentation, { viewId: "draft", state: { draftId: created.draftId } });
  const shown = await screen(created.draftId);
  assert.deepEqual([shown.title, shown.request, shown.permissionMode], ["<b>Add paper</b>", "Add the paper at https://example.org/paper.", "default"]);

  assert.match((await call("sessions.draft", { targetId: "missing", request: "x" })).message, /Unknown targetId/);
  assert.match((await call("sessions.draft", { targetId: "planner", agent: "codex", request: "x" })).message, /allows claude/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x".repeat(MAX_REQUEST + 1) })).message, /at most/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x", title: "t".repeat(121) })).message, /at most 120/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "  " })).message, /non-blank/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x", directory: "/tmp" })).message, /Unknown arguments: directory/);
  assert.equal(hapi.calls.length, 0);
});

test("Start creates one session with the configured folder and mode, and sends the edited text", async (t) => {
  const { hapi, draft, status, screen, action } = await setup(t);
  const { draftId } = await draft();
  const edited = "Add the paper at https://example.org/paper.\n\nFollow the repository rules. ";
  const [first, second] = await Promise.all([action(draftId, "start", { text: edited }), action(draftId, "start", { text: "other" })]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);

  assert.deepEqual(hapi.calls.map((c) => c.path), ["/api/auth", "/api/machines/machine-from-settings/spawn", "/api/sessions/session-1/messages"]);
  assert.deepEqual(hapi.calls[0].body, { accessToken: hapiSettings.cliApiToken });
  assert.deepEqual(hapi.calls[1].body, { directory: "/srv/example/notes", agent: "codex", permissionMode: "default" });
  assert.deepEqual(hapi.calls[2].body, { text: edited });
  assert.ok(hapi.calls.slice(1).every((c) => c.auth === "Bearer jwt-1"));

  // The agent learns that it started, but not where; the user's screen shows the session.
  const reported = await status(draftId);
  assert.equal(reported.status, "started");
  assert.ok(reported.startedAt);
  assert.ok(!("sessionId" in reported) && !("hapiUrl" in reported));
  const shown = await screen(draftId);
  assert.deepEqual([shown.sessionId, shown.hapiUrl], ["session-1", "https://hapi.test/sessions/session-1"]);
  assert.equal((await action(draftId, "start", { text: edited })).status, 409);
});

test("Start and Discard are refused unless they come from this app's own screen", async (t) => {
  const { hapi, draft, status, action, request } = await setup(t);
  const { draftId } = await draft();
  const refused = [
    action(draftId, "start", { text: "x" }, { "Sec-Fetch-Site": "cross-site" }),
    action(draftId, "discard", {}, { "Sec-Fetch-Site": "same-site" }),
    action(draftId, "start", { text: "x" }, { "Content-Type": "text/plain" }),
    // What a cross-site HTML form can send.
    request(`/api/drafts/${draftId}/start`, { method: "POST", body: "text=x", headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
  ];
  for (const response of await Promise.all(refused)) assert.equal(response.status, 403);
  assert.equal((await status(draftId)).status, "draft");
  assert.equal(hapi.calls.length, 0);

  assert.equal((await action(draftId, "discard")).status, 200);
  assert.equal((await status(draftId)).status, "discarded");
  assert.equal((await action(draftId, "start", { text: "x" })).status, 409);
  assert.equal(hapi.calls.length, 0);
});

test("Start outcomes: a clear refusal keeps the draft, an unclear answer or unsent request fails plainly", async (t) => {
  const { hapi, draft, status, screen, action, dataFile, settingsFile, seen } = await setup(t);
  const refusedBy = async (behaviour: Partial<typeof hapi.behaviour>, pattern: RegExp) => {
    Object.assign(hapi.behaviour, behaviour);
    const { draftId } = await draft();
    const response = await action(draftId, "start", { text: "x" });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, pattern);
    assert.equal((await status(draftId)).status, "draft");
  };
  // The settings file is read at sign-in, which is kept until hapi refuses it.
  writeFileSync(settingsFile, JSON.stringify({ ...hapiSettings, machineId: "" }));
  await refusedBy({}, /settings file has no machineId/);
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));
  await refusedBy({ spawnStatus: 503, spawn: { error: "Not connected" } }, /Not connected.*HTTP 503.*press Start again/);
  await refusedBy({ spawnStatus: 200, spawn: { type: "error", message: "Agent unavailable", childStarted: false } }, /Agent unavailable/);

  hapi.behaviour.spawn = { type: "error", message: "RPC timed out" };
  const unclear = await draft();
  await action(unclear.draftId, "start", { text: "x" });
  const unclearStatus = await status(unclear.draftId);
  assert.equal(unclearStatus.status, "failed");
  assert.match(unclearStatus.reason, /RPC timed out.*may or may not have been created/);

  Object.assign(hapi.behaviour, { spawn: { type: "success", sessionId: "session-2" }, messageStatus: 409 });
  const half = await draft();
  await action(half.draftId, "start", { text: "x" });
  const halfStatus = await status(half.draftId);
  assert.equal(halfStatus.status, "failed");
  assert.match(halfStatus.reason, /session was created, but the request was not sent/);
  assert.ok(!("sessionId" in halfStatus));
  assert.equal((await screen(half.draftId)).sessionId, "session-2");

  // Nothing from hapi's settings file, apart from the machine id hapi itself reports, is shown or stored.
  for (const text of [...seen, readFileSync(dataFile, "utf8")])
    for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("a draft left starting by a stop is reported as failed when the store reopens", async (t) => {
  const { draft, dir, dataFile } = await setup(t);
  const { draftId } = await draft();
  writeFileSync(dataFile, readFileSync(dataFile, "utf8").replace('"status": "draft"', '"status": "starting"'));
  const reopened = new DraftStore(join(dir, "data")).get(draftId)!;
  assert.equal(reopened.status, "failed");
  assert.match(reopened.reason!, /may or may not have been created/);
});

/**
 * hapi session summaries, last used last, with fields the screen must not pass on. updatedAt runs the
 * other way, as when hapi's runner reconnects, so the list must not follow it.
 */
function hapiSessions() {
  const sessions: object[] = Array.from({ length: 35 }, (_, index) => ({
    id: `hapi-session-${index}`, active: index % 2 === 0, createdAt: 500 + index, lastUserMessageAt: 1_000 + index, updatedAt: 99_000 - index,
    thinking: true, pendingRequests: [], hasConversationContent: true,
    metadata: { name: `Session ${index}`, path: `/srv/example/repo-${index % 3}`, flavor: "claude", machineId: "machine-from-settings",
      hapiMcpUrl: "http://127.0.0.1:9/mcp", summary: { text: `Summary ${index}` } },
  }));
  sessions.push(
    { id: "hapi-archived", active: false, lastUserMessageAt: 9_000, metadata: { name: "Archived one", path: "/srv/example/old", flavor: "claude", lifecycleState: "archived" } },
    { id: "hapi-summary", active: true, thinking: true, pendingRequestsCount: 1, pendingRequestKinds: ["input"], lastUserMessageAt: 5_000, metadata: { summary: { text: "<script>alert(1)</script> Only a summary" }, path: "/srv/example/notes/", flavor: "codex" } },
    { id: "hapi-worktree", active: false, thinking: true, pendingRequestsCount: 1, lastUserMessageAt: 4_500,
      metadata: { name: "In a worktree", path: "/srv/example/notes/.claude/worktrees/fix-x", flavor: "claude", worktree: { basePath: "/srv/example/notes", branch: "fix-x" } } },
    { id: "hapi-prompt", active: false, createdAt: 4_000, metadata: { promptTitle: "Only a prompt title", path: "/srv/example/planner", flavor: "cursor" } },
    { id: "hapi-bare", active: true, pendingRequestsCount: 2, pendingRequestKinds: ["permission", "input"], createdAt: 3_000, metadata: null },
  );
  return sessions;
}

test("the home screen lists recent sessions by project and last use, with only the fields it shows, and the agent never sees them", async (t) => {
  const { hapi, request, call, draft, status, action } = await setup(t);
  hapi.behaviour.sessions = hapiSessions();
  const list = (headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" }, host = base) =>
    request(host + "/api/sessions", { headers });
  const response = await list();
  assert.equal(response.status, 200);
  const { groups } = await response.json();
  // Groups follow their most recently used session; a worktree joins its repository's group.
  assert.deepEqual(groups.map((group: { project: string }) => group.project), ["notes", "planner", "", "repo-1", "repo-0", "repo-2"]);
  assert.deepEqual(groups.slice(0, 3), [
    { project: "notes", sessions: [
      { sessionId: "hapi-summary", title: "<script>alert(1)</script> Only a summary", folder: "notes", agent: "Codex", active: true, lastUsedAt: 5_000, status: "waiting", asking: true },
      { sessionId: "hapi-worktree", title: "In a worktree", folder: "fix-x", agent: "Claude Code", active: false, lastUsedAt: 4_500, status: "stopped" },
    ] },
    { project: "planner", sessions: [
      { sessionId: "hapi-prompt", title: "Only a prompt title", folder: "planner", agent: "cursor", active: false, lastUsedAt: 4_000, status: "stopped" },
    ] },
    { project: "", sessions: [{ sessionId: "hapi-bare", title: "", folder: "", agent: "", active: true, lastUsedAt: 3_000, status: "waiting" }] },
  ]);
  assert.deepEqual(groups[3].sessions[0],
    { sessionId: "hapi-session-34", title: "Session 34", folder: "repo-1", agent: "Claude Code", active: true, lastUsedAt: 1_034, status: "running" });
  const titles = groups.slice(3).map((group: { sessions: { title: string }[] }) => group.sessions.map((session) => session.title.replace("Session ", "")).join(" "));
  assert.deepEqual(titles, ["34 31 28 25 22 19 16 13 10", "33 30 27 24 21 18 15 12 9", "32 29 26 23 20 17 14 11"]);
  const listed = groups.flatMap((group: { sessions: { title: string }[] }) => group.sessions);
  assert.equal(listed.length, 30);
  assert.ok(!listed.some((session: { title: string }) => session.title === "Archived one"));
  assert.deepEqual(hapi.calls.map((c) => c.path).sort(),
    ["/api/auth", "/api/sessions?limit=500"]);
  assert.ok(hapi.calls.slice(1).every((c) => c.auth === "Bearer jwt-1"));
  // The sign-in is kept.
  await list();
  assert.equal(hapi.calls.filter((c) => c.path === "/api/auth").length, 1);

  // Only this app's own screen may read it.
  for (const site of ["cross-site", "same-site", "none"]) assert.equal((await list({ "Sec-Fetch-Site": site })).status, 403);
  const rebound = await list({}, "http://rebound.test:3263");
  assert.deepEqual([rebound.status, await rebound.text()], [421, "Unknown host."]);
  assert.equal(hapi.calls.filter((c) => c.path === "/api/auth").length, 1);

  // The agent-facing protocol carries no session id, hapi address, title or folder.
  const agentFacing = [
    await (await request("/_relay/manifest")).text(),
    await (await request("/_relay/operations")).text(),
    JSON.stringify((await call("sessions.targets", {})).result),
  ];
  const { draftId } = await draft();
  await action(draftId, "start", { text: "x" });
  agentFacing.push(JSON.stringify(await status(draftId)));
  for (const text of agentFacing)
    for (const leak of ["hapi.test", "hapi-session", "session-1", "Session 34", "repo-1", "fix-x", "Only a summary", "sessionId"])
      assert.ok(!text.includes(leak), `agent-facing text includes ${leak}`);
});

// Synthetic transcripts in the tools' own formats, under the folders setup() points them to.
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const said = (uuid: string, second: number, role: "user" | "assistant", content: unknown, fields: object = {}) =>
  ({ type: role, uuid, sessionId: "x", cwd: "/srv/example/notes", timestamp: at(second), message: { role, content }, ...fields });
function transcript(dir: string, agent: "claude" | "codex", id: string, lines: object[], mtime?: number) {
  const file = agent === "claude" ? join(dir, "claude", "projects", "-srv-example-notes", `${id}.jsonl`)
    : join(dir, "codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => JSON.stringify(line) + "\n").join(""));
  if (mtime !== undefined) utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}
const claudeLines = [
  { type: "ai-title", aiTitle: "Login fix", sessionId: "x" },
  said("u1", 1, "user", "Fix the login check."),
  said("m1", 2, "user", "<command-name>/model</command-name>", { isMeta: true }),
  said("s1", 3, "assistant", [{ type: "text", text: "A subagent's line." }], { isSidechain: true }),
  said("a1", 4, "assistant", [{ type: "text", text: "I will **fix** it." }]),
];
const codexLines = (id: string) => [
  { timestamp: at(1), type: "session_meta", payload: { id, cwd: "/srv/example/notes", timestamp: at(1), source: "cli" } },
  { timestamp: at(2), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a test." }] } },
  { timestamp: at(2), type: "event_msg", payload: { type: "user_message", message: "Add a test." } },
  { timestamp: at(3), type: "event_msg", payload: { type: "agent_message", message: "Added it." } },
];

test("sidebar pins survive the recent cutoff in both lists and stay scoped to the workspace", async (t) => {
  const { post, request, hapi, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), repo = join(dir, "repo");
  const session = { id: "old", createdAt: 1, metadata: { flavor: "codex", path: repo } };
  hapi.behaviour.sessions = [session];
  hapi.behaviour.session.old = session;
  const outsidePath = `/api/conversations/codex/${id}/pin`, ownPath = "/api/sessions/old/pin";
  const outsideLines = (id: string) => [{ type: "session_meta", payload: { id, cwd: repo } }];
  transcript(dir, "codex", id, outsideLines(id), 1_000);
  assert.equal((await post(outsidePath, { pinned: true }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(ownPath, { pinned: "true" })).status, 400);
  assert.equal((await post(outsidePath, { pinned: true })).status, 200);
  assert.equal(hapi.calls.length, 0);
  assert.equal((await post(ownPath, { pinned: true })).status, 200);
  assert.deepEqual(hapi.calls.at(-1)?.body, { mode: "global" });

  for (let i = 0; i < 30; i++) {
    const newer = randomUUID();
    transcript(dir, "codex", newer, outsideLines(newer), 2_000 + i * 1_000);
  }
  // The recent hapi attachment is the old transcript's handle. Its pin belongs to the conversation.
  const attached = { id: "attached", active: true, lastUserMessageAt: 99_000, metadata: { flavor: "codex", path: repo, agentSessionId: id } };
  hapi.behaviour.sessions.push(attached);
  hapi.behaviour.session.attached = { ...attached, metadata: { ...attached.metadata, codexLiveAttachment: true, codexSessionId: id } };
  const saved = new ConversationPins(join(dir, "data"));
  assert.ok(saved.has("codex", id));
  assert.ok(!saved.has("claude", id));
  const list = async (workspace: boolean) => {
    const body = await (await request(workspace ? "/api/workspaces/repo" : "/api/sessions")).json();
    return workspace ? body.sessions : body.groups.flatMap((group: any) => group.sessions);
  };
  for (const workspace of [false, true]) {
    const rows = await list(workspace);
    assert.equal(rows.length, 32);
    assert.deepEqual(rows.filter((row: any) => row.pinned).map((row: any) => row.conversation?.id ?? row.sessionId), [id, "old"]);
  }
  const refreshed = await (await request("/api/workspaces/repo?sessions=only")).json();
  assert.deepEqual(refreshed.sessions, await list(true));
  const folder = join(dir, "elsewhere");
  mkdirSync(folder);
  const added = await (await post("/api/workspaces", { folder })).json();
  assert.deepEqual((await (await request(`/api/workspaces/${added.workspace.id}`)).json()).sessions, []);

  assert.equal((await post(outsidePath, { pinned: false })).status, 200);
  assert.equal((await post(ownPath, { pinned: false })).status, 200);
  assert.deepEqual(hapi.calls.at(-1)?.body, { mode: "none" });
  const rows = await list(false);
  assert.equal(rows.length, 30);
  assert.ok(rows.every((row: any) => !row.pinned && row.conversation?.id !== id && !row.sessionId));
  assert.ok(!new ConversationPins(join(dir, "data")).has("codex", id));
  assert.deepEqual(claudeAgents.ran(), []);
});

test("the screen renames a stopped hapi session and shows the saved name in the header and list", async (t) => {
  const { post, request, hapi } = await setup(t);
  const session = { id: "s-1", active: false, metadata: { flavor: "codex", name: "Old", path: "/srv/example/notes" } };
  hapi.behaviour.session[session.id] = session;
  hapi.behaviour.sessions = [session];
  const path = "/api/sessions/s-1", title = "<b>Plan review</b>";
  assert.equal((await post(path + "/rename", { title: " " })).status, 400);
  assert.equal((await post(path + "/rename", { title })).status, 200);
  assert.deepEqual(hapi.calls.map((call) => call.path), ["/api/auth", path]);
  assert.deepEqual(hapi.calls.at(-1)?.body, { name: title });
  assert.equal((await (await request(path)).json()).session.title, title);
  assert.equal((await (await request("/api/sessions")).json()).groups[0].sessions[0].title, title);
  assert.equal((await post("/api/sessions/missing/rename", { title })).status, 502);
});

test("external conversation names persist per agent and leave the transcripts and agents alone", async (t) => {
  const { dir, post, request, hapi } = await setup(t);
  const id = randomUUID();
  for (const agent of ["claude", "codex"] as const) {
    const path = `/api/conversations/${agent}/${id}`, title = `${agent} plan`;
    const file = transcript(dir, agent, id, agent === "claude" ? claudeLines : codexLines(id));
    const before = readFileSync(file);
    assert.equal((await post(path + "/rename", { title })).status, 200);
    assert.deepEqual(before, readFileSync(file));
    assert.equal((await (await request(path)).json()).session.title, title);
  }
  const names = new ConversationNames(join(dir, "data"));
  const rows = (await (await request("/api/sessions")).json()).groups[0].sessions;
  for (const agent of ["claude", "codex"] as const) {
    assert.equal(names.get(agent, id), agent + " plan");
    assert.ok(rows.some((row: any) => row.conversation.agent === agent && row.title === agent + " plan"));
  }
  assert.deepEqual(claudeAgents.ran(), []);
  assert.ok(hapi.calls.every((call) => call.path === "/api/auth" || call.path === "/api/sessions?limit=500"));
});

test("a conversation outside hapi is read from its transcript, and a new line changes its snapshot and fires its watch", async (t) => {
  const { app, hapi, request, dir } = await setup(t);
  const id = "11111111-1111-4111-8111-111111111111", same = { "Sec-Fetch-Site": "same-origin" };
  const file = transcript(dir, "claude", id, claudeLines);
  const snapshot = async () => (await request(`/api/conversations/claude/${id}`, { headers: same })).json();
  const first = await snapshot();
  assert.deepEqual(first.blocks.map((block: { kind: string; text: string }) => [block.kind, block.text]),
    [["user", "Fix the login check."], ["agent", "I will **fix** it."]]);
  const { title, status, canSend, conversation, hapiUrl, settingsUnavailable } = first.session;
  assert.deepEqual({ title, status, canSend, conversation, hapiUrl, settingsUnavailable },
    { title: "Login fix", status: "stopped", canSend: true, conversation: { agent: "claude", id }, hapiUrl: undefined,
      settingsUnavailable: "" });

  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", sessionId: id, pid: process.pid, status: "busy", name: "Fix login" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // Claude Code's list is asked again after 5 s
  const events = (await app.request(base + `/api/conversations/claude/${id}/events`, { headers: same })).body!.pipeThrough(new TextDecoderStream()).getReader();
  const changed = events.read();
  await new Promise((done) => setTimeout(done, 200)); // the watch starts
  appendFileSync(file, JSON.stringify(said("a2", 5, "assistant", [{ type: "text", text: "Done." }])) + "\n");
  assert.equal((await changed).value, `data: ${JSON.stringify({ type: "conversation-changed" })}\n\n`);
  await events.cancel();
  const second = await snapshot();
  assert.deepEqual([second.blocks.length, second.session.title, second.session.status, second.session.canSend], [3, "Fix login", "running", true]);
  // Reading starts and attaches nothing in hapi.
  assert.ok(!hapi.calls.some((call) => call.body && call.path !== "/api/auth"));

  // Only conversation ids name a transcript.
  for (const path of ["/api/conversations/claude/not-an-id", `/api/conversations/cursor/${id}`, "/api/conversations/claude/..%2F..%2Fx"])
    assert.equal((await request(path, { headers: same })).status, 404);
});

async function recentConversation(request: (path: string) => Promise<Response>, id: string) {
  const { groups } = await (await request("/api/sessions")).json();
  return groups.flatMap((group: { sessions: unknown[] }) => group.sessions).find((row: { conversation?: { id: string } }) => row.conversation?.id === id);
}

test("a blocked Claude Code run can be stopped and the same conversation resumed with a message", async (t) => {
  const { request, post, dir } = await setup(t);
  const id = "33333333-3333-4333-8333-333333333333";
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const asking = "33333333-3333-4333-8333-333333333334";
  transcript(dir, "claude", asking, claudeLines);
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", sessionId: asking, pid: process.pid, status: "idle", state: "blocked" }, { kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "waiting", state: "blocked",
    waitingFor: "permission prompt" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 }); // past the list the test before kept
  const { session } = await (await request(`/api/conversations/claude/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual([session.status, session.canSend], ["blocked", true]);
  assert.equal((await recentConversation(request, id)).status, "blocked");
  const reply = await recentConversation(request, asking);
  assert.deepEqual([reply.status, reply.asking], ["idle", true]);

  const path = `/api/conversations/claude/${id}`;
  const text = "  Continue with the remaining items.\n";
  claudeAgents.ran();
  assert.equal((await post(`${path}/stop`, {})).status, 200);
  assert.equal((await (await request(path)).json()).session.status, "stopped");
  assert.equal((await post(`${path}/messages`, { text, requestId: randomUUID() })).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", id.slice(0, 8)], ["--bg", "--resume", id, text]]);
});

test("a Codex rollout renders through hapi's converter", async (t) => {
  const { request, dir } = await setup(t);
  const id = "22222222-2222-4222-8222-222222222222";
  const file = transcript(dir, "codex", id, codexLines(id));
  const snapshot = async () => (await request(`/api/conversations/codex/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { session, blocks } = await snapshot();
  assert.deepEqual(blocks.map((block: { kind: string; text: string }) => [block.kind, block.text]), [["user", "Add a test."], ["agent", "Added it."]]);
  // Just written and its turn not ended, so it works now; hapi decides whether it can attach when the user sends.
  assert.deepEqual([session.title, session.status, session.canSend], ["Add a test.", "running", true]);
  // The last turn marker can be older than the current tail window.
  appendFileSync(file, JSON.stringify({ type: "ignored", text: "x".repeat(300_000) }) + "\n");
  assert.equal((await recentConversation(request, id)).status, "running");
  appendFileSync(file, JSON.stringify({ timestamp: at(4), type: "event_msg", payload: { type: "task_complete" } }) + "\n");
  assert.equal((await snapshot()).session.status, "idle");
  assert.equal((await recentConversation(request, id)).status, "idle");
});

test("unread positions follow readable replies for hapi, Claude Code and Codex", async (t) => {
  const { hapi, request, dir } = await setup(t);
  const session = runningSession("native", { contentRevision: 8 });
  hapi.behaviour.sessions = [session];
  hapi.behaviour.session.native = session;
  hapi.behaviour.readThroughRevision = 7; // A new reply landed between the summary and message page.
  const { groups } = await (await request("/api/sessions")).json();
  assert.equal(groups[0].sessions[0].replyRevision, 8);
  assert.equal((await (await request("/api/sessions/native")).json()).session.replyRevision, 7);

  for (const agent of ["claude", "codex"] as const) {
    const id = randomUUID();
    const lines = agent === "claude" ? claudeLines : codexLines(id);
    const file = transcript(dir, agent, id, lines.slice(0, -1));
    const position = async () => {
      const row = await recentConversation(request, id);
      const { session } = await (await request(`/api/conversations/${agent}/${id}`)).json();
      assert.equal(row.replyRevision ?? 0, session.replyRevision);
      return session.replyRevision;
    };
    const append = (record: object) => appendFileSync(file, JSON.stringify(record) + "\n");
    assert.equal(await position(), 0);
    append(lines.at(-1)!);
    const first = await position();
    assert.ok(first > 0);
    append(agent === "claude" ? { type: "custom-title", customTitle: "Renamed" }
      : { timestamp: at(4), type: "event_msg", payload: { type: "task_complete" } });
    assert.equal(await position(), first);
    append(agent === "claude" ? said("a2", 5, "assistant", [{ type: "text", text: "Done again." }])
      : { timestamp: at(5), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
          content: [{ type: "output_text", text: "Done again." }] } });
    const next = await position();
    assert.ok(next > first);
    append({ timestamp: at(6), type: "event_msg", payload: { type: "task_complete" } });
    assert.equal(await position(), next);
  }
});

test("Codex reply positions agree across tail windows and stay on buffered answers", async (t) => {
  const { request, dir } = await setup(t);
  const event = (type: string, message?: string) => ({ type: "event_msg", payload: { type, message } });
  const final = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text }] } });
  const done = event("agent_message", "Done.");
  for (const { name, first, following, earlier = [] } of [
    { name: "semantic reply with a distant echo", first: done, following: [{ type: "ignored", padding: "x".repeat(270_000) }, final("Done.")] },
    { name: "response-only reply flushed by user input", first: final("Done."), following: [event("user_message", "Thanks.")] },
    { name: "response first, then its semantic mirror", first: final("Done."), following: [done] },
    { name: "item completion flushes an earlier buffered response before its mirror", earlier: ["Earlier reply."], first: final("Done."),
      following: [{ type: "event_msg", payload: { type: "item_completed", item: { type: "agentMessage", text: "Done." } } }] },
  ]) {
    await t.test(name, async () => {
      const id = randomUUID();
      const file = transcript(dir, "codex", id, codexLines(id).slice(0, 1));
      const append = (line: object) => appendFileSync(file, JSON.stringify(line) + "\n");
      const check = async (texts: string[]) => {
        const row = await recentConversation(request, id);
        const { session, blocks } = await (await request(`/api/conversations/codex/${id}`)).json();
        assert.deepEqual(blocks.filter((block: { kind: string }) => block.kind === "agent").map((block: { text: string }) => block.text), texts);
        assert.equal(row.replyRevision, session.replyRevision);
        return session.replyRevision;
      };
      for (const text of earlier) append(final(text));
      append(first);
      const replies = [...earlier, "Done."];
      const read = await check(replies);
      assert.ok(read > 0);
      for (const line of following) append(line);
      assert.equal(await check(replies), read);
      append(event("task_complete"));
      assert.equal(await check(replies), read);
      append({ type: "event_msg", payload: { type: "task_started", turn_id: "next" } });
      append(final("Done."));
      const next = await check([...replies, "Done."]);
      assert.ok(next > read);
      append(done);
      assert.equal(await check([...replies, "Done."]), next);
    });
  }
});

test("an unattached Codex question waits for its own output or turn end, even after the rollout ages", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID();
  const file = transcript(dir, "codex", id, [...codexLines(id), { type: "event_msg", payload: { type: "task_started" } }]);
  const append = (type: string, payload: object) => appendFileSync(file, JSON.stringify({ type, payload }) + "\n");
  const ask = (call_id: string) => append("response_item", { type: "function_call", name: "request_user_input", call_id,
    arguments: JSON.stringify({ questions: [{ id: "scope", question: "Which workspace?" }] }) });
  const check = async (status: string, asking = false) => {
    const row = await recentConversation(request, id);
    const { session } = await (await request(`/api/conversations/codex/${id}`)).json();
    for (const entry of [row, session]) assert.deepEqual([entry.status, !!entry.asking], [status, asking]);
  };

  ask("question-1");
  await check("waiting", true);
  append("response_item", { type: "function_call_output", call_id: "other-call", output: "done" });
  const old = (Date.now() - 61_000) / 1_000;
  utimesSync(file, old, old);
  await check("waiting", true);
  append("response_item", { type: "function_call_output", call_id: "question-1", output: "Both" });
  await check("running");
  utimesSync(file, old, old);
  await check("idle");

  ask("question-2");
  await check("waiting", true);
  append("event_msg", { type: "turn_aborted" });
  await check("idle");
});

test("the list shows each conversation once: attached ones as themselves, ones hapi started as its sessions", async (t) => {
  const { hapi, request, dir } = await setup(t);
  const attached = "33333333-3333-4333-8333-333333333337", started = "44444444-4444-4444-8444-444444444444";
  const archived = "55555555-5555-4555-8555-555555555555";
  transcript(dir, "claude", attached, claudeLines, 9_000_000);
  transcript(dir, "claude", started, claudeLines, 8_000_000);
  transcript(dir, "claude", archived, claudeLines, 7_000_000);
  const listedSession = (sessionId: string, agentSessionId: string, fields: object = {}) => ({ id: sessionId, active: true, lastUserMessageAt: 1_000,
    metadata: { name: sessionId, path: "/srv/example/notes", flavor: "claude", agentSessionId, ...fields } });
  hapi.behaviour.sessions = [listedSession("hapi-attached", attached), listedSession("hapi-started", started),
    listedSession("hapi-archived", archived, { lifecycleState: "archived" })];
  hapi.behaviour.session["hapi-attached"] = { metadata: { claudeLiveAttachment: true, claudeSessionId: attached } };
  hapi.behaviour.session["hapi-started"] = { metadata: { claudeSessionId: started } };
  hapi.behaviour.session["hapi-archived"] = { metadata: { claudeSessionId: archived } };
  const { groups } = await (await request("/api/sessions", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual(groups, [{ project: "notes", sessions: [
    { conversation: { agent: "claude", id: attached }, title: "Login fix", folder: "notes", agent: "Claude Code", active: true, lastUsedAt: 9_000_000, status: "stopped",
      replyRevision: (await (await request(`/api/conversations/claude/${attached}`)).json()).session.replyRevision },
    { sessionId: "hapi-started", title: "hapi-started", folder: "notes", agent: "Claude Code", active: true, lastUsedAt: 8_000_000, status: "idle" },
  ] }]);
  // A tab restored with the attached session's hapi id opens the conversation.
  assert.deepEqual(await (await request("/api/sessions/hapi-attached", { headers: { "Sec-Fetch-Site": "same-origin" } })).json(),
    { conversation: { agent: "claude", id: attached } });
});

test("a live Codex attachment supplies the question status to both the conversation row and header", async (t) => {
  const { hapi, request, dir } = await setup(t);
  const id = "44444444-4444-4444-8444-444444444445", sessionId = "attached-codex";
  transcript(dir, "codex", id, codexLines(id));
  hapi.behaviour.sessions = [{ id: sessionId, active: true, thinking: true, pendingRequestsCount: 1, pendingRequestKinds: ["input"],
    metadata: { flavor: "codex", agentSessionId: id } }];
  hapi.behaviour.session[sessionId] = { id: sessionId, active: true, thinking: true,
    agentState: { requests: { question: { tool: "request_user_input" } } },
    metadata: { flavor: "codex", codexLiveAttachment: true, codexSessionId: id } };
  const row = await recentConversation(request, id);
  const { session } = await (await request(`/api/conversations/codex/${id}`)).json();
  for (const entry of [row, session]) assert.deepEqual([entry.status, entry.asking], ["waiting", true]);
});

test("sending to a Codex conversation outside hapi attaches through hapi's open first", async (t) => {
  const { hapi, post, dir } = await setup(t);
  const codexId = "88888888-8888-4888-8888-888888888888", text = "  Also check the logout path.\n";
  transcript(dir, "codex", codexId, codexLines(codexId));
  assert.deepEqual(await (await post(`/api/conversations/codex/${codexId}/messages`, { text })).json(), {});
  assert.deepEqual(hapi.calls.filter((call) => call.body && call.path !== "/api/auth").map((call) => [call.path, call.body]), [
    ["/api/existing-sessions/open", { machineId: "machine-from-settings", flavor: "codex", sessionId: codexId }],
    [`/api/sessions/opened-${codexId}/messages`, { text }],
  ]);
});

test("without Claude Code's daemon channel, a send stops an idle background session and wakes it under the same id, once per request", async (t) => {
  const { hapi, post, request, dir } = await setup(t);
  const id = "77777777-7777-4777-8777-777777777777", short = id.slice(0, 8);
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const listed = (fields: object) => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: process.pid, status: "idle", state: "done", ...fields }]));
  listed({});
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const send = (text: string, requestId: string = randomUUID()) => post(`/api/conversations/claude/${id}/messages`, { text, requestId });
  const text = "  Also check the logout path.\n", requestId = randomUUID();
  assert.equal((await post(`/api/conversations/claude/${id}/messages`, { text })).status, 400);

  assert.deepEqual([(await send(text, requestId)).status, claudeAgents.ran()],
    [200, [{ cwd: process.cwd(), args: ["stop", short] }, { cwd: dir, args: ["--bg", "--resume", id, text] }]]);
  // A retried request runs nothing new.
  assert.deepEqual([(await send(text, requestId)).status, claudeAgents.ran()], [200, []]);

  // Idle with its last reply asking something: the status line says so, and a send answers it.
  listed({ status: "idle", state: "blocked" });
  const { session } = await (await request(`/api/conversations/claude/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual([session.status, session.asking, session.canSend], ["idle", true, true]);
  assert.equal((await send("Yes, go ahead.")).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", short], ["--bg", "--resume", id, "Yes, go ahead."]]);

  // Two sends at once run one after another: the second finds it working, and with no channel it is refused.
  listed({});
  const both = await Promise.all([send("First."), send("Second.")]);
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 502]);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args[0]), ["stop", "--bg"]);

  // Working (as the stand-in left it), a prompt waiting in its terminal, or interactive in a terminal: refused, nothing runs.
  for (const [fields, reason] of [[{}, /steering channel is unavailable \(no key\); send when it is idle/],
    [{ status: "waiting", state: "blocked", waitingFor: "permission prompt" }, /choose Stop run/],
    [{ kind: "interactive", id: undefined, status: "waiting" }, /run \/bg/]] as const) {
    if (Object.keys(fields).length) listed(fields);
    const refused = await send("Go on.");
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, reason);
  }
  assert.deepEqual(claudeAgents.ran(), []);

  // Not running: only woken. Text that starts with "-" stays one argument.
  writeFileSync(claudeAgents.list, "[]");
  assert.equal((await send("- and the docs")).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["--bg", "--resume", id, "--", "- and the docs"]]);
  // Stop stops its background session; the conversation stays.
  assert.equal((await post(`/api/conversations/claude/${id}/stop`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", short]]);
  assert.equal(hapi.calls.length, 0);
});

// A stand-in for Claude Code's daemon, on the control socket Claude Code uses for this CLAUDE_CONFIG_DIR. It records
// each reply request and answers it with the next of `answers`, the last one again and again; a function's answer
// is what it returns.
async function standInDaemon(t: { after: (fn: () => void) => void }, config: string) {
  const folder = join("/tmp", `cc-daemon-${process.getuid!()}`, createHash("sha256").update(config).digest("hex").slice(0, 8));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const requests: object[] = [], answers: (object | null | (() => object))[] = [];
  const server = createServer((socket) => {
    let got = "";
    socket.on("data", (chunk) => {
      got += chunk;
      if (!got.includes("\n")) return;
      const request = JSON.parse(got.slice(0, got.indexOf("\n")));
      // A real daemon may ping this socket when it looks for stale ones.
      if (request.op !== "reply") return socket.end();
      requests.push(request);
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      // null: it takes the line and closes without an answer.
      if (next === null) return socket.end();
      socket.end(JSON.stringify(typeof next === "function" ? next() : next) + "\n");
    });
  });
  await new Promise<void>((done) => server.listen(join(folder, "control.sock"), done));
  t.after(() => server.close());
  return { requests, answer: (...list: typeof answers) => answers.splice(0, answers.length, ...list) };
}

test("a running Claude Code background session is steered through its daemon's control socket", async (t) => {
  const { post, request, dir, seen } = await setup(t);
  const id = "88888888-8888-4888-8888-888888888888", short = id.slice(0, 8), key = "synthetic-control-key";
  const file = transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const listed = (status: string) => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: process.pid, status, state: status === "busy" ? "working" : "done" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), `${key}\n`, { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  claudeAgents.ran();
  const send = async (text: string) => {
    const response = await post(`/api/conversations/claude/${id}/messages`, { text, requestId: randomUUID() });
    return [response.status, await response.json()];
  };
  const ok = { ok: true, op: "reply" };

  // Working: one reply line with the exact text, read at its next pause. No command runs.
  listed("busy");
  daemon.answer(ok);
  assert.deepEqual(await send("  Also check logout.\n"), [200, { status: "queued" }]);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "  Also check logout.\n", auth: key, nextTurn: true }]);
  assert.deepEqual(claudeAgents.ran(), []);
  // A follow-up waits behind a prompt. Answering the displayed question uses the native reply channel.
  listed("waiting");
  const job = join(config, "jobs", short);
  mkdirSync(job, { recursive: true });
  const question = { question: "Run a <test>?", options: [{ label: "Later", description: "Leave it for tomorrow." }] };
  const state = { sessionId: id, tempo: "blocked", providerEnv: "private-job-setting", needs: "Choose a time.", block: { questions: [question] } };
  const writeJob = (value: object) => writeFileSync(join(job, "state.json"), JSON.stringify(value));
  writeJob(state);
  const path = `/api/conversations/claude/${id}`;
  const snapshot = async () => (await (await request(path)).json()).session;
  // Reading after a fresh action uses the current roster.
  assert.deepEqual(await send("Separate follow-up."), [200, { status: "queued" }]);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "Separate follow-up.", auth: key, nextTurn: true }]);
  const askAgain = (callId: string) => appendFileSync(file, JSON.stringify(said(callId, 5, "assistant",
    [{ type: "tool_use", id: callId, name: "AskUserQuestion", input: { questions: [question] } }])) + "\n");
  askAgain("ask-1");
  const { prompt } = await snapshot();
  let answerTo = prompt.question.id;
  assert.deepEqual(prompt, { reason: state.needs, question: { id: answerTo, text: question.question, options: question.options } });
  const reply = (requestId = randomUUID()) => post(path + "/messages", { text: "Later", requestId, answerTo });
  writeJob({ ...state, block: { questions: [{ ...question, question: "Start a different task?" }] } });
  assert.match((await (await reply()).json()).error, /question changed/);
  writeJob(state);
  const requestId = randomUUID();
  const [first, secondTab] = await Promise.all([reply(requestId), reply()]);
  assert.deepEqual(await first.json(), { status: "sent" });
  assert.equal(secondTab.status, 409);
  assert.equal((await reply(requestId)).status, 200);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "Later", auth: key }]);
  askAgain("ask-2");
  const repeated = (await snapshot()).prompt.question.id;
  assert.notEqual(repeated, answerTo);
  answerTo = repeated;
  daemon.answer({ ok: false, code: "ENOREPLY" });
  assert.equal((await reply()).status, 502); // definite refusal leaves the question open
  daemon.requests.splice(0);
  daemon.answer(null);
  const uncertain = randomUUID();
  assert.equal((await reply(uncertain)).status, 502);
  assert.equal((await reply(uncertain)).status, 502);
  assert.equal((await reply()).status, 409);
  assert.equal(daemon.requests.splice(0).length, 1);
  askAgain("ask-3");
  answerTo = (await snapshot()).prompt.question.id;
  writeJob({ ...state, sessionId: randomUUID() });
  assert.equal((await snapshot()).prompt.question, undefined);
  assert.equal((await reply()).status, 502);
  daemon.answer({ ok: false, code: "ENOREPLY" });
  assert.equal((await send("Try this later."))[0], 502);
  assert.equal(daemon.requests.splice(0).length, 1);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.ok(seen.every((body) => !body.includes("private-job-setting")));
  // A group is answered with one reviewed text reply. Changing even its last question invalidates the reply.
  const questions = ["When?", "Where?", "Which files?", "Ask first?"].map((question) => ({ question, options: [{ label: "Later" }] }));
  writeJob({ ...state, block: { questions } });
  const { group } = (await snapshot()).prompt;
  assert.deepEqual(group.questions.map((q: { text: string; options: object[] }) => [q.text, q.options]),
    questions.map((q) => [q.question, q.options]));
  const text = "1. When?\nLater\n\n2. Where?\nHere\n\n3. Which files?\nText files\n\n4. Ask first?\nYes";
  const groupReply = () => post(path + "/messages", { text, requestId: randomUUID(), answerTo: group.id });
  writeJob({ ...state, block: { questions: [...questions.slice(0, -1), question] } });
  assert.match((await (await groupReply()).json()).error, /question changed/);
  assert.equal(daemon.requests.length, 0);
  writeJob({ ...state, block: { questions } });
  daemon.answer(ok);
  assert.deepEqual(await (await groupReply()).json(), { status: "sent" });
  assert.equal((await groupReply()).status, 409);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text, auth: key }]);
  // Idle: it starts a turn at once, after the daemon restarts; nothing is stopped or woken.
  listed("idle");
  daemon.answer({ ok: false, code: "ERESPAWNING" }, ok);
  assert.deepEqual(await send("Next."), [200, { status: "sent" }]);
  assert.equal(daemon.requests.splice(0).length, 2);
  assert.deepEqual(claudeAgents.ran(), []);
  // The daemon has no such job (here it ended after the list was read): it is woken.
  daemon.answer(() => { writeFileSync(claudeAgents.list, "[]"); return { ok: false, code: "ENOJOB" }; });
  assert.deepEqual(await send("Wake."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["--bg", "--resume", id, "Wake."]]);
  // Any other failure: an idle session is stopped and woken; a working one is refused.
  listed("idle");
  daemon.answer({ ok: false, code: "EAUTH" });
  assert.deepEqual(await send("Again."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", short], ["--bg", "--resume", id, "Again."]]);
  listed("busy");
  const [status, { error }] = await send("More.");
  assert.equal(status, 502);
  assert.match(error, /steering channel is unavailable \(EAUTH\); send when it is idle/);
  assert.deepEqual(claudeAgents.ran(), []);
  // Taken but not answered: it may have arrived, so nothing sends it again.
  listed("idle");
  daemon.answer(null);
  const [unconfirmed, { error: notConfirmed }] = await send("Maybe.");
  assert.equal(unconfirmed, 502);
  assert.match(notConfirmed, /Claude Code did not confirm it; check the conversation before sending again/);
  assert.deepEqual(claudeAgents.ran(), []);
  daemon.requests.splice(0);

  // Commands are refused before anything is sent.
  for (const text of ["/compact", "!ls", "  /compact", "\n!ls"]) assert.deepEqual(await send(text), [400, { error: "Type commands in its terminal." }]);
  assert.deepEqual([daemon.requests, claudeAgents.ran()], [[], []]);
  assert.ok(seen.every((body) => !body.includes(key)));
});

test("when hapi cannot list sessions the screen gets a plain error and drafts keep working", async (t) => {
  const { hapi, request, draft, screen, action, seen } = await setup(t);
  const list = () => request("/api/sessions", { headers: { "Sec-Fetch-Site": "same-origin" } });
  hapi.behaviour.listStatus = 503;
  const refused = await list();
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /^The sessions could not be listed: hapi said "Not connected; token \[hidden\]" with HTTP 503\.$/);

  const { draftId } = await draft();
  assert.equal((await screen(draftId)).status, "draft");
  assert.equal((await action(draftId, "start", { text: "x" })).status, 200);

  hapi.close();
  const down = await list();
  assert.equal(down.status, 502);
  assert.equal((await down.json()).error, "The sessions could not be listed: hapi did not answer.");
  const next = await draft();
  assert.equal((await action(next.draftId, "discard")).status, 200);

  for (const text of seen) for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("hapi's Claude Code and Codex messages become the screen's blocks", () => {
  const fromClaude = toBlocks(claudeMessages, claudeState, { agent: "claude", folder: "/srv/example/notes" });
  assert.deepEqual(fromClaude.blocks.map((block) => block.kind), ["user", "agent", "step", "step"]);
  assert.deepEqual(fromClaude.blocks[1], { kind: "agent", id: fromClaude.blocks[1].id, at: 2_000, text: "I will **fix** it.", model: "claude-sonnet-4-5" });
  const [edit, run] = fromClaude.blocks.slice(2) as Extract<(typeof fromClaude.blocks)[number], { kind: "step" }>[];
  assert.deepEqual([edit.title, edit.detail, edit.state], ["Update", "src/login.ts", "completed"]);
  assert.deepEqual(edit.diffs, [{ file: "src/login.ts", added: 1, removed: 1, hunks: [{ lines: [
    { kind: "remove", text: "if (user)" }, { kind: "add", text: "if (user && user.active)" }, { kind: "context", text: "  allow()" }] }] }]);
  assert.deepEqual([run.title, run.detail, run.approval], ["Run", "npm test", { requestId: "toolu_bash", state: "pending" }]);
  assert.ok(fromClaude.contextUsed! > 0 && fromClaude.contextUsed! < 1);

  const fromCodex = toBlocks([
    user("u1", "Run the tests."),
    codex("c1", { type: "reasoning", id: "rs_1", message: "Checking the suite" }),
    codex("c2", { type: "tool-call", callId: "call_1", id: "t1", name: "CodexBash", input: { command: ["bash", "-lc", "npm test"], cwd: "/repo" } }),
    codex("c3", { type: "tool-call-result", callId: "call_1", id: "t2", output: { exit_code: 0, stdout: "12 pass" } }),
    codex("c4", { type: "tool-call", callId: "call_2", id: "t3", name: "CodexPatch", input: { changes: {
      "/repo/notes.md": { type: "add", content: "one\ntwo" }, "/repo/main.ts": { type: "update", unified_diff: "@@ -4,2 +4,2 @@\n keep\n-old\n+new\n" } } } }),
    codex("c5", { type: "tool-call-result", callId: "call_2", id: "t4", output: { success: true } }),
    codex("c6", { type: "message", id: "m1", message: "All tests pass." }),
  ], null, { agent: "codex", folder: "/repo" });
  assert.deepEqual(fromCodex.blocks.map((block) => block.kind === "step" ? `step:${block.title}:${block.detail}` : block.kind === "note" ? `note:${block.type}` : block.kind),
    ["user", "note:thinking", "step:Run:npm test", "step:Update:notes.md, main.ts", "agent"]);
  assert.equal((fromCodex.blocks[2] as { output?: string }).output, "12 pass");
  // A new file is diffed from its text; Codex's own unified diff keeps its line numbers.
  assert.deepEqual((fromCodex.blocks[3] as { diffs?: object[] }).diffs, [
    { file: "notes.md", added: 2, removed: 0, hunks: [{ lines: [{ kind: "add", text: "one" }, { kind: "add", text: "two" }] }] },
    { file: "main.ts", added: 1, removed: 1, hunks: [{ lines: [{ kind: "context", text: "keep", oldLine: 4, newLine: 4 },
      { kind: "remove", text: "old", oldLine: 5 }, { kind: "add", text: "new", newLine: 5 }] }] }]);
  // A patch that cannot be read shows as text and does not fail the snapshot.
  const unread = toBlocks([codex("c7", { type: "tool-call", callId: "call_3", id: "t5", name: "CodexPatch",
    input: { changes: { "/repo/bad.ts": { type: "update", unified_diff: "@@ -1,5 +1,1 @@\n-a\n+b\n" } } } })], null, { agent: "codex", folder: "/repo" });
  assert.equal((unread.blocks[0] as { output?: string }).output, "bad.ts\n@@ -1,5 +1,1 @@\n-a\n+b\n");
});

test("a large change keeps only its line counts, quickly", () => {
  const before = Array.from({ length: 5_000 }, (_, index) => `old ${index}`).join("\n");
  const after = Array.from({ length: 5_000 }, (_, index) => `new ${index}`).join("\n");
  const started = performance.now();
  assert.deepEqual(fromStrings("big.txt", before, after), { file: "big.txt", added: 5_000, removed: 5_000, hunks: [] });
  assert.ok(performance.now() - started < 1_000);
});

const runningSession = (id: string, fields: object = {}) => ({ id, active: true, thinking: true, createdAt: 1_000, model: "sonnet", effort: "high",
  permissionMode: "default", agentState: claudeState, ...fields,
  metadata: { name: "Fix login", path: "/srv/example/notes", flavor: "claude", machineId: "machine-from-settings", hapiMcpUrl: "http://127.0.0.1:9/mcp" } });

test("a session snapshot has its header and blocks, and nothing from hapi's settings file", async (t) => {
  const { hapi, request, seen } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  hapi.behaviour.messages = claudeMessages;
  const snapshot = await (await request("/api/sessions/s-1", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { choices, ...header } = snapshot.session;
  assert.deepEqual(header, { replyRevision: 0, id: "s-1", title: "Fix login", agent: "claude", agentName: "Claude Code", model: "sonnet", effort: "high",
    permissionMode: "default", status: "waiting", folder: "/srv/example/notes", branch: "", startedAt: 1_000,
    contextUsed: snapshot.session.contextUsed, hapiUrl: "https://hapi.test/sessions/s-1", canSend: true, maxAttachmentBytes: 8 * 1024 * 1024 });
  assert.ok(choices.models.some((model: { id: string }) => model.id === "sonnet"));
  assert.ok(choices.permissionModes.some((mode: { id: string }) => mode.id === "default"));
  assert.deepEqual([snapshot.blocks.length, snapshot.earlier], [4, true]);

  const missing = await request("/api/sessions/gone", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(missing.status, 502);
  assert.equal((await missing.json()).error, 'The session could not be read: hapi said "Session not found; token [hidden]" with HTTP 404.');
  for (const text of seen) for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("Send passes the exact text, and a stopped session is resumed first with an explicit permission mode", async (t) => {
  const { hapi, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  // Longer than the agent's draft limit: the screen bounds typed text only by the body limit.
  const text = "  Also check the logout path.\n\nKeep the tests. " + "x".repeat(MAX_REQUEST);
  const sent = await post("/api/sessions/s-1/messages", { text });
  assert.deepEqual(await sent.json(), { sessionId: "s-1" });
  assert.deepEqual(hapi.calls.at(-1), { path: "/api/sessions/s-1/messages", auth: "Bearer jwt-1", body: { text } });
  assert.ok(!hapi.calls.some((c) => c.path.includes("/messages?")), "a send reads no messages");

  // The session's own mode, the user's choice in the composer, comes first; hapi may answer with a new id.
  hapi.behaviour.session["s-2"] = runningSession("s-2", { active: false, permissionMode: "plan" });
  assert.deepEqual(await (await post("/api/sessions/s-2/messages", { text: "Go on." })).json(), { sessionId: "resumed-s-2" });
  assert.deepEqual(hapi.calls.slice(-2).map((c) => [c.path, c.body]), [
    ["/api/sessions/s-2/resume", { permissionMode: "plan" }], ["/api/sessions/resumed-s-2/messages", { text: "Go on." }]]);
  // Without one, its target's mode, found from a worktree outside the repository's folder.
  hapi.behaviour.session["s-3"] = { ...runningSession("s-3", { active: false, permissionMode: undefined }),
    metadata: { name: "Fix", path: join(dir, "repo-fix-x"), flavor: "claude" } };
  await post("/api/sessions/s-3/messages", { text: "Go on." });
  assert.deepEqual(hapi.calls.at(-2)!.body, { permissionMode: "acceptEdits" });
  assert.equal((await post("/api/sessions/s-1/messages", { text: " " })).status, 400);
});

test("a file goes to the resumed session and only hapi supplies its path", async (t) => {
  const { hapi, post, request } = await setup(t);
  hapi.behaviour.session["old"] = runningSession("old", { active: false, permissionMode: "plan" });
  const text = "  Check this picture.\n", filename = "<example>.png", mimeType = "image/png";
  const bytes = Buffer.alloc(300 * 1024, 0x80), content = bytes.toString("base64");
  const response = await post("/api/sessions/old/messages", { text, file: { filename, mimeType, content, path: "/ignored", size: 1 } });
  assert.deepEqual(await response.json(), { sessionId: "resumed-old" });
  const [resume, upload, send] = hapi.calls.slice(-3);
  assert.deepEqual([resume.path, resume.body], ["/api/sessions/old/resume", { permissionMode: "plan" }]);
  assert.deepEqual([upload.path, upload.body], ["/api/sessions/resumed-old/upload", { filename, mimeType, content }]);
  const { id } = send.body.attachments[0];
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([send.path, send.body], ["/api/sessions/resumed-old/messages",
    { text, attachments: [{ id, filename, mimeType, size: bytes.length, path: "/uploads/assigned-by-hapi" }] }]);
  const row = user("sent", text);
  Object.assign(row.content.content, { attachments: send.body.attachments });
  hapi.behaviour.messages = [row];
  hapi.behaviour.session["resumed-old"] = runningSession("resumed-old", { agentState: {} });
  const snapshot = await (await request("/api/sessions/resumed-old")).json();
  assert.deepEqual(snapshot.blocks, [{ kind: "user", id: "sent", at: 1_000, text, filenames: [filename] }]);
  assert.equal(snapshot.session.maxAttachmentBytes, 8 * 1024 * 1024);
});

test("blank captions send the attachment alone, and blank text alone sends nothing", async (t) => {
  const { hapi, post } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  const path = "/api/sessions/s-1/messages", file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  for (const text of ["", " ", "\n", " \t\n "]) {
    assert.equal((await post(path, { text, file })).status, 200);
    const sent = hapi.calls.at(-1)!;
    assert.equal(sent.path, path);
    assert.equal(sent.body.text, "");
    assert.equal(sent.body.attachments[0].filename, file.filename);
    const before = hapi.calls.length;
    assert.equal((await post(path, { text })).status, 400);
    assert.equal(hapi.calls.length, before);
  }
});

test("a Codex file-only message attaches before upload, and an upload failure sends nothing", async (t) => {
  const { hapi, post } = await setup(t);
  const id = randomUUID(), file = { filename: "example.txt", mimeType: "text/plain", content: "YQ==" };
  const path = `/api/conversations/codex/${id}/messages`, opened = `/api/sessions/opened-${id}`;
  assert.equal((await post(path, { file })).status, 200);
  assert.deepEqual(hapi.calls.filter((c) => c.body && c.path !== "/api/auth").map((c) => c.path),
    ["/api/existing-sessions/open", opened + "/upload", opened + "/messages"]);
  assert.equal(hapi.calls.at(-1)!.body.text, "");
  assert.equal(hapi.calls.at(-1)!.body.attachments[0].size, 1);
  hapi.behaviour.upload = { success: false, error: "upload refused" };
  const failed = await post(opened + "/messages", { text: "keep this", file });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /upload/);
  assert.equal(hapi.calls.at(-1)!.path, opened + "/upload");
  hapi.behaviour.upload = { success: true, path: "/uploads/unused" };
  hapi.behaviour.messageStatus = 409;
  assert.equal((await post(opened + "/messages", { file })).status, 502);
  assert.deepEqual(hapi.calls.slice(-2).map((c) => c.path), [opened + "/messages", opened + "/upload/delete"]);
  assert.deepEqual(hapi.calls.at(-1)!.body, { path: "/uploads/unused" });
  hapi.behaviour.messageStatus = 500;
  const uncertain = await post(opened + "/messages", { file });
  assert.match((await uncertain.json()).error, /check the conversation before sending again/i);
  assert.equal(hapi.calls.at(-1)!.path, opened + "/messages");
});

test("invalid and unsupported files are refused before any session action", async (t) => {
  const { hapi, post } = await setup(t);
  const file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  const path = "/api/sessions/stopped/messages";
  for (const invalid of [null, { path: "/from-client" }, { ...file, filename: "../photo.png" }, { ...file, mimeType: "bad" },
    { ...file, content: "" }, { ...file, content: "==YQ" }])
    assert.equal((await post(path, { text: "caption", file: invalid })).status, 400);
  assert.equal((await post(path, { file: { ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") } })).status, 413);
  assert.equal((await post(path, { file }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(path, { file }, { "Content-Type": "text/plain" })).status, 403);
  const unsupported = await post(`/api/conversations/claude/${randomUUID()}/messages`, { file, text: "caption", requestId: randomUUID() });
  assert.equal(unsupported.status, 400);
  assert.match((await unsupported.json()).error, /text only/);
  assert.deepEqual(hapi.calls, []);
});

test("settings go to hapi's own calls for Claude Code and Codex", async (t) => {
  const { hapi, post } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  hapi.behaviour.session["c-1"] = { ...runningSession("c-1"), metadata: { name: "Codex", path: "/repo", flavor: "codex" } };
  assert.equal((await post("/api/sessions/s-1/settings", { model: "opus", effort: "max" })).status, 200);
  assert.equal((await post("/api/sessions/c-1/settings", { effort: "high", permissionMode: "read-only" })).status, 200);
  assert.deepEqual(hapi.calls.filter((c) => c.body && c.path !== "/api/auth").map((c) => [c.path, c.body]), [
    ["/api/sessions/s-1/model", { model: "opus" }], ["/api/sessions/s-1/effort", { effort: "max" }],
    ["/api/sessions/c-1/model-reasoning-effort", { modelReasoningEffort: "high" }], ["/api/sessions/c-1/permission-mode", { mode: "read-only" }]]);
  assert.equal((await post("/api/sessions/s-1/settings", { model: "" })).status, 400);
});

test("Claude settings wake the same conversation without a prompt and use its live hapi attachment", async (t) => {
  const { dir, hapi, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`, settingsPath = path + "/settings";
  const file = transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir }))), original = readFileSync(file);
  const listed = (status: string, kind = "background") => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, kind, sessionId: id, pid: process.pid, status }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();

  listed("busy");
  assert.equal((await post(settingsPath, { model: "opus" })).status, 409);
  listed("waiting");
  assert.equal((await post(settingsPath, { effort: "high" })).status, 409);
  listed("idle", "interactive");
  assert.equal((await post(settingsPath, { model: "opus" })).status, 409);
  writeFileSync(claudeAgents.list, "[]");

  assert.equal((await post(`/api/conversations/claude/${randomUUID()}/settings`, { model: "opus" })).status, 404);
  for (const input of [{ model: "opus\n/stop" }, { effort: "auto" }, { permissionMode: "plan" }, {}])
    assert.equal((await post(settingsPath, input)).status, 400);
  assert.equal((await post(settingsPath, { model: "opus" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const snapshot = async () => (await (await request(path)).json()).session;
  const initial = await snapshot();
  assert.ok(initial.choices.models.some((model: { id: string }) => model.id === "default"));
  assert.ok(initial.choices.efforts.includes("high"));
  assert.deepEqual(initial.choices.permissionModes, []);
  assert.equal(initial.hapiSessionId, undefined);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.equal(hapi.calls.length, 0);
  writeFileSync(join(dir, "listed-late"), "");
  hapi.behaviour.pickerNotReady = true;
  assert.equal((await post(settingsPath, { model: "opus" })).status, 200);
  const configured = await snapshot();
  assert.equal(configured.hapiSessionId, `opened-${id}`);
  assert.equal(configured.hapiUrl, `https://hapi.test/sessions/opened-${id}`);
  assert.deepEqual([configured.id, configured.model, configured.effort, configured.permissionMode, configured.settingsUnavailable],
    [id, "opus", null, null, ""]);
  assert.equal((await post(settingsPath, { effort: "high" })).status, 200);
  const withEffort = await snapshot();
  assert.deepEqual([withEffort.effort, withEffort.status], ["high", "idle"]);
  assert.deepEqual(hapi.calls.filter((call) => call.body && call.path !== "/api/auth").map((call) => [call.path, call.body]), [
    ["/api/existing-sessions/open", { machineId: "machine-from-settings", flavor: "claude", sessionId: id }],
    [`/api/sessions/opened-${id}/model`, { model: "opus" }],
    [`/api/sessions/opened-${id}/model`, { model: "opus" }],
    ["/api/existing-sessions/open", { machineId: "machine-from-settings", flavor: "claude", sessionId: id }],
    [`/api/sessions/opened-${id}/effort`, { effort: "high" }],
  ]);
  assert.equal((await post(settingsPath, { model: "default" })).status, 200);
  const reset = await snapshot();
  assert.deepEqual([reset.model, reset.effort], ["default", null]);

  hapi.behaviour.settingError = "Choose this effort level in the terminal";
  const refused = await post(settingsPath, { effort: "max" });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /Choose this effort level in the terminal/);
  assert.equal((await snapshot()).effort, null);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  const rows = (await (await request("/api/sessions")).json()).groups.flatMap((group: { sessions: unknown[] }) => group.sessions);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].conversation, { agent: "claude", id });

  hapi.behaviour.session[`opened-${id}`].metadata.claudeSessionId = randomUUID();
  assert.equal((await post(settingsPath, { model: "haiku" })).status, 409);
  assert.equal(hapi.calls.at(-1)!.path, `/api/sessions/opened-${id}`);
});

test("a running Codex session's models are asked for once", async (t) => {
  const { hapi, request } = await setup(t);
  hapi.behaviour.session["c-1"] = { ...runningSession("c-1", { model: "gpt-5-codex", modelReasoningEffort: "low", agentState: null }),
    metadata: { name: "Codex", path: "/repo", flavor: "codex" } };
  const snapshot = async () => (await request("/api/sessions/c-1", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  await snapshot();
  const { session } = await snapshot();
  assert.deepEqual([session.effort, session.choices.models, session.choices.efforts],
    ["low", [{ id: "gpt-5-codex", label: "GPT-5 Codex" }], ["low", "high"]]);
  assert.equal(hapi.calls.filter((c) => c.path.endsWith("/codex-models")).length, 1);
});

test("a pending optional Codex question accepts a choice, a typed reply or dismissal on the screen", async (t) => {
  const { hapi, request, post } = await setup(t);
  const questionId = JSON.stringify(["request_user_input_async", "call-1", 0]);
  const requestId = "codex-async-question:" + JSON.stringify(["thread", questionId]);
  const question = { id: questionId, question: "Which action?", isOther: true, options: [{ label: "Keep working", description: "" }] };
  const pending = { tool: "request_user_input", toolCallId: requestId, arguments: { isBlocking: false, questions: [question] }, createdAt: 1000 };
  const session = hapi.behaviour.session["s-1"] = { id: "s-1", active: true, metadata: { flavor: "codex" },
    agentState: { requests: { [requestId]: pending } } };
  const snapshot = async () => (await (await request("/api/sessions/s-1")).json()).blocks;
  // A question stays actionable even when the recent message window has moved past it.
  hapi.behaviour.messages = [{ ...user("newer", "Another update."), createdAt: 2_000 }];
  const cards = (await snapshot()).filter((b: any) => b.approval?.requestId === requestId);
  assert.equal(cards.length, 1);
  const [card] = cards;
  hapi.behaviour.messages = [codex("q", { type: "tool-call", callId: requestId, id: "q1", name: pending.tool, input: pending.arguments })];
  assert.equal((await snapshot()).filter((b: any) => b.approval?.requestId === requestId).length, 1);
  assert.deepEqual(card.approval.followUp, { id: questionId, text: question.question, options: [{ label: "Keep working" }] });
  const path = "/api/sessions/s-1/questions/" + encodeURIComponent(requestId);
  const wire = "/api/sessions/s-1/permissions/" + encodeURIComponent(requestId);
  for (const [input, expected] of [["Keep working", "Keep working"], ["  Something else.\n", "user_note:   Something else.\n"]]) {
    assert.equal((await post(path, { text: input })).status, 200);
    assert.equal(hapi.calls.at(-1)!.path, wire + "/approve");
    assert.deepEqual(hapi.calls.at(-1)!.body, { answers: { [questionId]: { answers: [expected] } } });
  }
  assert.equal((await post(path, { dismiss: true })).status, 200);
  assert.equal(hapi.calls.at(-1)!.path, wire + "/deny");
  for (const invalid of [{ text: " " }, { text: "yes", dismiss: true }, {}]) assert.equal((await post(path, invalid)).status, 400);
  const conversationId = randomUUID(), external = `/api/conversations/codex/${conversationId}/questions/${encodeURIComponent(requestId)}`;
  hapi.behaviour.sessions = [{ id: "attachment", active: true, metadata: { flavor: "codex", agentSessionId: conversationId } }];
  hapi.behaviour.session.attachment = { ...session, id: "attachment", metadata: { flavor: "codex", codexLiveAttachment: true, codexSessionId: conversationId } };
  assert.equal((await post(external, { text: "Keep working" })).status, 200);
  assert.equal(hapi.calls.at(-1)!.path, wire.replace("/s-1/", "/attachment/") + "/approve");
  hapi.behaviour.sessions = [];
  const before = hapi.calls.length;
  assert.equal((await post(external, { dismiss: true })).status, 409);
  assert.ok(!hapi.calls.slice(before).some(call => call.path.includes("/open") || call.path.includes("/permissions/")));
  const sent = () => hapi.calls.filter(call => call.path.startsWith(wire)).length;
  session.agentState.requests[requestId].tool = "Bash";
  assert.equal((await post(path, { text: "yes" })).status, 409);
  delete session.agentState.requests[requestId];
  assert.equal((await post(path, { dismiss: true })).status, 409);
  assert.equal(sent(), 3);
  assert.ok(!(await snapshot()).some((b: any) => b.approval?.followUp));
});

test("approve, deny, an approval already answered, and stop", async (t) => {
  const { hapi, post } = await setup(t);
  assert.equal((await post("/api/sessions/s-1/approvals/toolu_bash", { decision: "approve" })).status, 200);
  assert.equal((await post("/api/sessions/s-1/approvals/toolu_bash", { decision: "deny" })).status, 200);
  assert.deepEqual(hapi.calls.slice(-2).map((c) => c.path), ["/api/sessions/s-1/permissions/toolu_bash/approve", "/api/sessions/s-1/permissions/toolu_bash/deny"]);
  for (const answered of [404, 409]) {
    hapi.behaviour.answerStatus = answered;
    assert.equal((await post("/api/sessions/s-1/approvals/toolu_bash", { decision: "approve" })).status, 200);
  }
  hapi.behaviour.answerStatus = 500;
  assert.equal((await post("/api/sessions/s-1/approvals/toolu_bash", { decision: "approve" })).status, 502);
  assert.equal((await post("/api/sessions/s-1/approvals/toolu_bash", { decision: "yes" })).status, 400);
  assert.equal((await post("/api/sessions/s-1/stop", {})).status, 200);
  assert.equal(hapi.calls.at(-1)!.path, "/api/sessions/s-1/abort");
});

test("a screen action from another site, or without JSON, reaches nothing", async (t) => {
  const { hapi, post, request } = await setup(t);
  assert.equal((await post("/api/sessions/s-1/messages", { text: "x" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("/api/sessions/s-1/messages", { text: "x" }, { "Content-Type": "text/plain" })).status, 403);
  // What a cross-site HTML form can send.
  assert.equal((await request("/api/sessions/s-1/messages", { method: "POST", body: "text=x",
    headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status, 403);
  assert.equal(hapi.calls.length, 0);
});

test("hapi's events become the sessions that changed, and whether they run", async (t) => {
  const { hapi, request } = await setup(t);
  hapi.behaviour.events = [
    { type: "connection-changed", data: { status: "connected" } },
    { type: "message-received", namespace: "default", sessionId: "s-1", message: { id: "m", content: "Private text" } },
    { type: "heartbeat", data: { timestamp: 1 } },
    { type: "session-updated", namespace: "default", sessionId: "s-2", data: { thinking: true } },
    { type: "session-updated", namespace: "default", sessionId: "s-2", data: { active: true, thinking: false } },
    { type: "session-ended", namespace: "default", sessionId: "s-2" },
    { type: "session-added", namespace: "default", sessionId: "s-3" },
    { type: "machine-updated", namespace: "default", machineId: "machine-from-settings", data: null },
  ];
  const response = await request("/api/events", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
  const lines = (await response.text()).split("\n").filter((line) => line.startsWith("data:"));
  assert.deepEqual(lines.map((line) => JSON.parse(line.slice(5))), [
    { type: "message-received", sessionId: "s-1" }, { type: "session-updated", sessionId: "s-2" },
    { type: "session-updated", sessionId: "s-2", active: true }, { type: "session-ended", sessionId: "s-2", active: false },
    { type: "session-added", sessionId: "s-3" }]);
  assert.equal(hapi.calls.at(-1)!.path, "/api/events?all=true");
});

test("a new session from + starts in an existing worktree, with the same outcomes as a draft's Start", async (t) => {
  const { hapi, post, request, dataFile } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex"], permissionMode: "read-only" }]);
  const workspace = await (await request("/api/workspaces/repo", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.equal(workspace.permissionMode, "read-only");
  const [main, fix] = workspace.worktrees;
  assert.deepEqual([main.branch, fix.branch], ["main", "fix-x"]);

  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "codex", worktree: fix.folder, text: "Fix x.", ...fields });
  const started = await create();
  assert.deepEqual([started.status, await started.json()], [200, { sessionId: "session-1" }]);
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn") || c.path.endsWith("/messages")).map((c) => c.body),
    [{ directory: fix.folder, agent: "codex", permissionMode: "read-only" }, { text: "Fix x." }]);

  // The form can override the workspace mode for this session.
  await create({ model: "gpt-5-codex", effort: "high", permissionMode: "yolo" });
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn")).at(-1)!.body,
    { directory: fix.folder, agent: "codex", permissionMode: "yolo", model: "gpt-5-codex", modelReasoningEffort: "high" });
  // The form's lists: Claude's presets and permission modes, and the machine's Codex models with each one's efforts, or only Default.
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const claudeChoices = await choices("claude");
  assert.ok(claudeChoices.models.some((model: { id: string }) => model.id === "opus") && claudeChoices.efforts.includes("max"));
  assert.ok(claudeChoices.permissionMode === "auto" && claudeChoices.permissionModes.some((mode: { id: string }) => mode.id === "plan"));
  const { permissionModes, ...codexModels } = await choices("codex");
  assert.ok(permissionModes.some((mode: { id: string }) => mode.id === "read-only"));
  assert.ok(permissionModes.some((mode: { id: string }) => mode.id === "yolo"));
  assert.deepEqual(codexModels, { models: [{ id: "gpt-5-mini", label: "GPT-5 Mini", efforts: ["low"] },
    { id: "gpt-5-codex", label: "GPT-5 Codex", efforts: ["low", "high"] }], efforts: ["low", "high"] });
  hapi.behaviour.machineModelsStatus = 503;
  assert.deepEqual(await choices("codex"), { models: [], efforts: [], permissionModes });

  // Created but not sent: the session opens with the reason. Refused: nothing opens, and the reason shows.
  hapi.behaviour.messageStatus = 409;
  const unsent = await (await create()).json();
  assert.equal(unsent.sessionId, "session-1");
  assert.match(unsent.error, /created, but the request was not sent/);
  Object.assign(hapi.behaviour, { spawnStatus: 503, spawn: { error: "Not connected" } });
  const refused = await create();
  assert.equal(refused.status, 502);
  assert.deepEqual(Object.keys(await refused.json()), ["error"]);
  assert.throws(() => readFileSync(dataFile, "utf8"), "+ keeps no draft record");

  const spawns = () => hapi.calls.filter((c) => c.path.endsWith("/spawn")).length;
  const before = spawns();
  claudeAgents.ran();
  for (const bad of [{ worktree: "/srv/example/elsewhere" }, { agent: "gemini" }, { targetId: "missing" }, { text: " " }, { model: " " }, { effort: 1 },
    { permissionMode: "auto" }, { agent: "claude", permissionMode: "default" }, { agent: "claude", worktree: "/srv/example/elsewhere" }])
    assert.equal((await create(bad)).status, 400);
  assert.equal(spawns(), before);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("Claude Code starts its own background session in the folder, always with an explicit permission mode", async (t) => {
  const { hapi, post, dir, draft, action, screen } = await setup(t, (dir) => [{ ...gitTarget(dir), directory: join(dir, "repo") + "/" },
    { id: "plain", name: "Plain", description: "A target in a mode Claude Code does not have.", directory: dir, agents: ["claude"], permissionMode: "default" }]);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const fix = join(dir, "repo-fix-x");
  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "claude", worktree: fix, text: "Fix x.", ...fields });
  // From +: auto unless the form chose another mode, and the chosen model and effort; the answer opens its conversation.
  const started = await create({ model: "opus", effort: "max" });
  const conversationId = JSON.parse(readFileSync(claudeAgents.list, "utf8"))[0].sessionId;
  assert.deepEqual([started.status, await started.json(), claudeAgents.ran()], [200, { agent: "claude", id: conversationId },
    [{ cwd: fix, args: ["--bg", "--permission-mode", "auto", "--model", "opus", "--effort", "max", "Fix x."] }]]);
  await create({ permissionMode: "plan" });
  assert.deepEqual(claudeAgents.ran()[0].args, ["--bg", "--permission-mode", "plan", "Fix x."]);

  // A new session that joins Claude Code's list only at the next look still opens.
  writeFileSync(join(fix, "listed-late"), "");
  const late = await create();
  const lateId = JSON.parse(readFileSync(claudeAgents.list, "utf8")).at(-1).sessionId;
  assert.deepEqual([late.status, await late.json()], [200, { agent: "claude", id: lateId }]);
  rmSync(join(fix, "listed-late"));
  claudeAgents.ran();

  // A linked worktree's trust decision covers the root Claude names. The first attempt grants nothing.
  const repo = join(dir, "repo");
  const sessionCount = () => JSON.parse(readFileSync(claudeAgents.list, "utf8")).length;
  const before = sessionCount();
  writeFileSync(join(fix, "untrusted"), repo);
  const refused = await create();
  const offer = await refused.json();
  assert.equal(refused.status, 502);
  assert.equal(offer.trustDirectory, repo);
  assert.match(offer.error, /Workspace not trusted/);
  assert.equal((await create({ trustDirectory: fix })).status, 502);
  writeFileSync(join(fix, "trust-unconfirmed"), "");
  assert.equal((await create({ trustDirectory: repo })).status, 502);
  assert.equal(sessionCount(), before);
  assert.ok(existsSync(join(fix, "untrusted")));
  rmSync(join(fix, "trust-unconfirmed"));
  claudeAgents.ran();
  assert.equal((await create({ trustDirectory: repo, text: "-edited request", permissionMode: "plan" })).status, 200);
  assert.equal(sessionCount(), before + 1);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: fix, args: ["--bg", "--permission-mode", "plan", "--", "-edited request"] }]);

  // If the CLI cannot report a trust scope, keep its terminal instructions and the editable draft.
  writeFileSync(join(repo, "untrusted"), "");
  writeFileSync(join(repo, "trust-unsupported"), "");
  const pending = await draft({ targetId: "repo", agent: "claude" });
  const retryDraft = (fields = {}) => action(pending.draftId, "start", { text: "Edited draft.", ...fields });
  const fallback = await (await retryDraft()).json();
  assert.match(fallback.error, /accept the trust prompt/);
  assert.equal(fallback.trustDirectory, undefined);
  assert.equal(fallback.draft.status, "draft");
  rmSync(join(repo, "trust-unsupported"));
  const prompted = await (await retryDraft()).json();
  assert.equal(prompted.trustDirectory, repo);
  assert.equal(prompted.draft.request, "Edited draft.");
  assert.equal((await (await retryDraft({ trustDirectory: repo })).json()).draft.status, "started");
  assert.equal((await retryDraft({ trustDirectory: repo })).status, 409);
  claudeAgents.ran();

  // A draft starts in its target's folder, named by its title, in its target's mode when Claude Code has it, else auto.
  for (const [targetId, mode, folder] of [["repo", "acceptEdits", join(dir, "repo")], ["plain", "auto", dir]]) {
    const { draftId } = await draft({ targetId, agent: "claude", title: "Fix it" });
    assert.equal((await action(draftId, "start", { text: "Fix it." })).status, 200);
    assert.deepEqual(claudeAgents.ran(), [{ cwd: folder, args: ["--bg", "--permission-mode", mode, "--name", "Fix it", "Fix it."] }]);
    const shown = await screen(draftId);
    assert.deepEqual([shown.status, shown.permissionMode, shown.conversation.agent, shown.sessionId], ["started", mode, "claude", undefined]);
  }
  assert.equal(hapi.calls.length, 0);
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

test("the terminal passes keys to hapi's terminal socket and its output to the screen, and closes with its stream", { timeout: 5000 }, async (t) => {
  const { app, hapi, post } = await setup(t);
  // A stand-in for hapi's terminal socket: a shell that echoes, in a running session only.
  const io = new SocketServer(hapi.server);
  t.after(() => io.close());
  const tokens: unknown[] = [], writes: unknown[] = [];
  let closed!: (payload: unknown) => void;
  const closedTerminal = new Promise((done) => { closed = done; });
  io.of("/terminal").use((socket, next) => { tokens.push(socket.handshake.auth.token); next(); });
  io.of("/terminal").on("connection", (socket) => {
    socket.on("terminal:create", ({ sessionId, terminalId, cols, rows }) => {
      if (sessionId !== "running") return socket.emit("terminal:error", { terminalId, message: "Session is inactive or unavailable." });
      socket.emit("terminal:ready", { terminalId });
      socket.emit("terminal:output", { sessionId, terminalId, data: `${cols}x${rows} $ ` });
    });
    socket.on("terminal:write", (payload) => {
      writes.push(payload.data);
      socket.emit("terminal:output", { sessionId: "running", terminalId: payload.terminalId, data: payload.data.replace("\r", "\r\n") });
    });
    socket.on("terminal:close", closed);
  });

  const refused = await post("/api/sessions/stopped/terminal", { cols: 80, rows: 24 });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /Session is inactive or unavailable/);

  const { terminalId } = await (await post("/api/sessions/running/terminal", { cols: 100, rows: 30 })).json();
  assert.deepEqual(tokens, ["jwt-1", "jwt-2"], "each terminal signs in afresh, with hapi's sign-in, not the access token");
  const stream = await app.request(`${base}/api/terminals/${terminalId}/output`, { headers: { "Sec-Fetch-Site": "same-origin" } });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let received = "";
  const until = async (text: string) => { while (!received.includes(text)) received += (await reader.read()).value; };
  await until(JSON.stringify("100x30 $ "));
  assert.equal((await post(`/api/terminals/${terminalId}/input`, { data: "ls -a\r" })).status, 200);
  await until(JSON.stringify("ls -a\r\n"));
  assert.deepEqual(writes, ["ls -a\r"]);

  await reader.cancel();
  assert.match(JSON.stringify(await closedTerminal), /"terminalId"/);
  assert.equal((await post(`/api/terminals/${terminalId}/input`, { data: "x" })).status, 404);
});

test("weekly usage reads only the two account windows and shares concurrent reads", async (t) => {
  const { request, hapi, dir } = await setup(t);
  const codexCalls = join(dir, "codex-calls");
  writeFileSync(join(dir, "codex-cli"), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] !== "app-server") process.exit(1);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(codexCalls)}, method + "\\n");
  if (method === "initialized") return;
  const result = method === "initialize" ? { home: "private" } : { rateLimitsByLimitId: {
    codex: { primary: { windowDurationMins: 300, usedPercent: 12 }, secondary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: 1930000000 } }
  } };
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o755 });
  assert.equal((await request("/api/usage", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.ok(!existsSync(codexCalls));
  const read = async () => (await request("/api/usage", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const expected = { claude: { usedPercent: 0, resetsAt: Date.parse("2031-03-01T12:00:00Z") },
    codex: { usedPercent: 100, resetsAt: 1930000000000 } };
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  assert.deepEqual(readFileSync(codexCalls, "utf8").trimEnd().split("\n"), ["initialize", "initialized", "account/rateLimits/read"]);
  rmSync(join(dir, "codex-cli"));
  assert.deepEqual(await read(), expected);
  assert.deepEqual(hapi.calls, []);
});

test("weekly usage still reports Claude Code when Codex is unavailable", async (t) => {
  const { request } = await setup(t);
  const result = await (await request("/api/usage")).json();
  assert.equal(result.claude?.usedPercent, 0);
  assert.equal(result.codex, null);
});

test("Codex weekly usage finds the user install when the service PATH omits it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coding-codex-path-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const serviceBin = join(dir, "service-bin"), userBin = join(dir, ".local", "bin");
  mkdirSync(serviceBin);
  mkdirSync(userBin, { recursive: true });
  const usage = new URL("../src/usage.ts", import.meta.url).href;
  const read = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { codexWeeklyUsage } from ${JSON.stringify(usage)};
    console.log(JSON.stringify(await codexWeeklyUsage("codex")));
  `], { env: { HOME: dir, PATH: serviceBin }, encoding: "utf8", timeout: 20_000 }));
  const standIn = (bin: string, usedPercent: number) => writeFileSync(join(bin, "codex"), `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
  if (method === "account/rateLimits/read") console.log(JSON.stringify({ id, result: {
    rateLimits: { secondary: { windowDurationMins: 10080, usedPercent: ${usedPercent} } }
  } }));
});
`, { mode: 0o755 });
  standIn(userBin, 42);
  assert.deepEqual(read(), { usedPercent: 42, resetsAt: null });
  standIn(serviceBin, 19);
  assert.deepEqual(read(), { usedPercent: 19, resetsAt: null });
});
