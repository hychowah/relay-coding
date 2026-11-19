import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { parseTargets } from "../config.ts";
import { Hapi } from "../hapi.ts";
import { createCodingApp, MAX_REQUEST } from "../server.ts";
import { DraftStore } from "../store.ts";

const base = "http://127.0.0.1:3263";
const parent = "https://relay.test";
const hapiBrowserUrl = "https://hapi.test";
// A synthetic hapi settings file. Only cliApiToken and machineId may be used; nothing from it may be shown.
const hapiSettings = { cliApiToken: "synthetic-access-token", machineId: "machine-from-settings",
  serverUrl: "https://private-address.test", otherSecret: "synthetic-other-secret" };
const secrets = [hapiSettings.cliApiToken, hapiSettings.serverUrl, hapiSettings.otherSecret];
const targets = parseTargets([
  { id: "notes", name: "Notes site", description: "Synthetic notes repository.", directory: "/srv/example/notes", agents: ["claude", "codex"] },
  { id: "planner", name: "Planner", description: "Plan-only target.", directory: "/srv/example/planner", agents: ["claude"], permissionMode: "plan" },
]);

/** A stand-in for hapi's HTTP interface, recording every call it receives. */
async function standInHapi() {
  const calls: { path: string; auth?: string; body?: any }[] = [];
  const behaviour = { spawnStatus: 200, spawn: { type: "success", sessionId: "session-1" } as object, messageStatus: 200,
    listStatus: 200, sessions: [] as object[], outsideStatus: 200, outside: [] as object[], outsideWarnings: [] as unknown[], openStatus: 200 };
  const hapi = new Hono();
  hapi.use(async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    calls.push({ path: pathname + search, auth: c.req.header("Authorization"), body: c.req.method === "POST" ? await c.req.json() : undefined });
    await next();
  });
  hapi.post("/api/auth", (c) => calls.at(-1)!.body.accessToken === hapiSettings.cliApiToken
    ? c.json({ token: `jwt-${calls.length}`, user: { id: 1 } }) : c.json({ error: "Invalid access token" }, 401));
  hapi.post("/api/machines/:id/spawn", (c) => c.json(behaviour.spawn, behaviour.spawnStatus as 200));
  // Errors echo the token so the tests can check that it is removed.
  hapi.get("/api/sessions", (c) => behaviour.listStatus === 200 ? c.json({ sessions: behaviour.sessions })
    : c.json({ error: `Not connected; token ${hapiSettings.cliApiToken}` }, behaviour.listStatus as 503));
  hapi.get("/api/existing-sessions", (c) => behaviour.outsideStatus === 200 ? c.json({ sessions: behaviour.outside, warnings: behaviour.outsideWarnings })
    : c.json({ error: `Select an online computer; token ${hapiSettings.cliApiToken}` }, behaviour.outsideStatus as 503));
  hapi.post("/api/existing-sessions/open", (c) => behaviour.openStatus === 200 ? c.json({ sessionId: `opened-${calls.at(-1)!.body.sessionId}` })
    : c.json({ error: `Could not open; token ${hapiSettings.cliApiToken}` }, behaviour.openStatus as 409));
  hapi.post("/api/sessions/:id/messages", (c) => behaviour.messageStatus === 200 ? c.json({ ok: true })
    : c.json({ error: `Session is inactive; token ${hapiSettings.cliApiToken}` }, behaviour.messageStatus as 409));
  const server = serve({ fetch: hapi.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, behaviour, close: () => server.close() };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const hapi = await standInHapi();
  t.after(hapi.close);
  const dir = mkdtempSync(join(tmpdir(), "coding-sessions-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const settingsFile = join(dir, "hapi-settings.json");
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));
  const dataFile = join(dir, "data", "drafts.json");
  const app = createCodingApp({ hosts: ["127.0.0.1:3263", "localhost:3263", "coding.example.test"], targets,
    parentOrigins: [parent], hapiBrowserUrl, store: new DraftStore(join(dir, "data")), hapi: new Hapi(hapi.url, settingsFile) });
  const seen: string[] = [];
  const request = async (path: string, init?: RequestInit) => {
    const response = await app.request(path.startsWith("http") ? path : base + path, init);
    seen.push(await response.clone().text());
    return response;
  };
  const call = async (operation: string, args: Record<string, unknown>) => {
    const response = await request("/_relay/call", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation, arguments: args }) });
    assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    const body = await response.text();
    assert.ok(body.endsWith("\n"));
    const events = body.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.type === "result" || event.type === "error").length, 1);
    return events.at(-1);
  };
  const draft = async (args: Record<string, unknown> = {}) =>
    (await call("sessions.draft", { targetId: "notes", request: "Add the paper at https://example.org/paper.", ...args })).result.data;
  const status = async (draftId: string) => (await call("sessions.status", { draftId })).result.data;
  const screen = async (draftId: string) => (await request(`/api/drafts/${draftId}`)).json();
  const action = (id: string, kind: "start" | "discard", body: unknown = {}, headers: Record<string, string> = {}) =>
    request(`/api/drafts/${id}/${kind}`, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  return { hapi, dir, dataFile, settingsFile, seen, request, call, draft, status, screen, action };
}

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
  assert.match(view.headers.get("content-security-policy")!, /frame-src https:\/\/hapi\.test;/);
  assert.ok((await view.text()).includes(`src="${parent}/app-bridge.js"`));
  assert.equal((await request("/_relay/view?token=t&parentOrigin=https://other.test")).status, 403);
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
  assert.deepEqual(hapi.calls[1].body, { directory: "/srv/example/notes", agent: "claude", permissionMode: "default" });
  assert.deepEqual(hapi.calls[2].body, { text: edited });
  assert.ok(hapi.calls.slice(1).every((c) => c.auth === "Bearer jwt-1"));

  // The agent learns that it started, but not where; the user's screen shows the session.
  const reported = await status(draftId);
  assert.equal(reported.status, "started");
  assert.ok(reported.startedAt);
  assert.ok(!("sessionId" in reported) && !("sessionUrl" in reported));
  assert.equal((await screen(draftId)).sessionUrl, "https://hapi.test/sessions/session-1?sidebar=hidden");
  assert.equal((await action(draftId, "start", { text: edited })).status, 409);

  const planned = await draft({ targetId: "planner" });
  await action(planned.draftId, "start", { text: "Plan it." });
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn")).map((c) => c.body.permissionMode), ["default", "plan"]);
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
  await refusedBy({ spawnStatus: 503, spawn: { error: "Not connected" } }, /Not connected.*HTTP 503.*press Start again/);
  await refusedBy({ spawnStatus: 200, spawn: { type: "error", message: "Agent unavailable", childStarted: false } }, /Agent unavailable/);
  writeFileSync(settingsFile, JSON.stringify({ ...hapiSettings, machineId: "" }));
  await refusedBy({}, /settings file has no machineId/);
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));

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
  assert.match((await screen(half.draftId)).sessionUrl, /\/sessions\/session-2\?sidebar=hidden$/);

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
    pendingRequests: [], hasConversationContent: true,
    metadata: { name: `Session ${index}`, path: `/srv/example/repo-${index % 3}`, flavor: "claude", machineId: "machine-from-settings",
      hapiMcpUrl: "http://127.0.0.1:9/mcp", summary: { text: `Summary ${index}` } },
  }));
  sessions.push(
    { id: "hapi-archived", active: false, lastUserMessageAt: 9_000, metadata: { name: "Archived one", path: "/srv/example/old", flavor: "claude", lifecycleState: "archived" } },
    { id: "hapi-summary", active: true, lastUserMessageAt: 5_000, metadata: { summary: { text: "<script>alert(1)</script> Only a summary" }, path: "/srv/example/notes/", flavor: "codex" } },
    { id: "hapi-worktree", active: false, lastUserMessageAt: 4_500,
      metadata: { name: "In a worktree", path: "/srv/example/notes/.claude/worktrees/fix-x", flavor: "claude", worktree: { basePath: "/srv/example/notes", branch: "fix-x" } } },
    { id: "hapi-prompt", active: false, createdAt: 4_000, metadata: { promptTitle: "Only a prompt title", path: "/srv/example/planner", flavor: "cursor" } },
    { id: "hapi-bare", active: true, createdAt: 3_000, metadata: null },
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
  const url = (id: string) => `https://hapi.test/sessions/${id}?sidebar=hidden`;
  // Groups follow their most recently used session; a worktree joins its repository's group.
  assert.deepEqual(groups.map((group: { project: string }) => group.project), ["notes", "planner", "", "repo-1", "repo-0", "repo-2"]);
  assert.deepEqual(groups.slice(0, 3), [
    { project: "notes", sessions: [
      { sessionId: "hapi-summary", title: "<script>alert(1)</script> Only a summary", folder: "notes", agent: "Codex", active: true, lastUsedAt: 5_000, url: url("hapi-summary") },
      { sessionId: "hapi-worktree", title: "In a worktree", folder: "fix-x", agent: "Claude Code", active: false, lastUsedAt: 4_500, url: url("hapi-worktree") },
    ] },
    { project: "planner", sessions: [
      { sessionId: "hapi-prompt", title: "Only a prompt title", folder: "planner", agent: "cursor", active: false, lastUsedAt: 4_000, url: url("hapi-prompt") },
    ] },
    { project: "", sessions: [{ sessionId: "hapi-bare", title: "", folder: "", agent: "", active: true, lastUsedAt: 3_000, url: url("hapi-bare") }] },
  ]);
  assert.deepEqual(groups[3].sessions[0],
    { sessionId: "hapi-session-34", title: "Session 34", folder: "repo-1", agent: "Claude Code", active: true, lastUsedAt: 1_034, url: url("hapi-session-34") });
  const titles = groups.slice(3).map((group: { sessions: { title: string }[] }) => group.sessions.map((session) => session.title.replace("Session ", "")).join(" "));
  assert.deepEqual(titles, ["34 31 28 25 22 19 16 13 10", "33 30 27 24 21 18 15 12 9", "32 29 26 23 20 17 14 11"]);
  const listed = groups.flatMap((group: { sessions: { title: string }[] }) => group.sessions);
  assert.equal(listed.length, 30);
  assert.ok(!listed.some((session: { title: string }) => session.title === "Archived one"));
  assert.deepEqual(hapi.calls.map((c) => c.path).sort(),
    ["/api/auth", "/api/existing-sessions?machineId=machine-from-settings", "/api/sessions?limit=500"]);
  assert.ok(hapi.calls.slice(1).every((c) => c.auth === "Bearer jwt-1"));
  await list();
  assert.equal(hapi.calls.filter((c) => c.path === "/api/auth").length, 2);

  // Only this app's own screen may read it.
  for (const site of ["cross-site", "same-site", "none"]) assert.equal((await list({ "Sec-Fetch-Site": site })).status, 403);
  const rebound = await list({}, "http://rebound.test:3263");
  assert.deepEqual([rebound.status, await rebound.text()], [421, "Unknown host."]);
  assert.equal(hapi.calls.filter((c) => c.path === "/api/auth").length, 2);

  // A session's address is built without hapi, for restoring a session view when hapi is down.
  const calls = hapi.calls.length;
  const address = async (id: string) => request("/api/session-url?sessionId=" + encodeURIComponent(id), { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.deepEqual(await (await address("hapi-session-34")).json(), { url: "https://hapi.test/sessions/hapi-session-34?sidebar=hidden" });
  assert.deepEqual(await (await address("a/b?c")).json(), { url: "https://hapi.test/sessions/a%2Fb%3Fc?sidebar=hidden" });
  for (const bad of ["", "two words", "line\nbreak", "x".repeat(201)]) assert.equal((await address(bad)).status, 400);
  assert.equal((await request("/api/session-url?sessionId=x", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal(hapi.calls.length, calls);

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

test("conversations started outside hapi are listed with its sessions by last use and open only from the screen", async (t) => {
  const { hapi, request } = await setup(t);
  const running = "11111111-1111-4111-8111-111111111111", worktree = "22222222-2222-4222-8222-222222222222";
  const loadedCodex = "55555555-5555-4555-8555-555555555555";
  hapi.behaviour.sessions = [
    { id: "hapi-notes", active: false, lastUserMessageAt: 2_000, metadata: { name: "Notes in hapi", path: "/srv/example/notes", flavor: "claude" } },
    { id: "hapi-linked", active: false, lastUserMessageAt: 1_000, metadata: { name: "Opened before", path: "/srv/example/planner", flavor: "claude" } },
    { id: "hapi-archived", active: false, lastUserMessageAt: 1_000, metadata: { name: "Archived", path: "/srv/example/old", flavor: "claude", lifecycleState: "archived" } },
  ];
  hapi.behaviour.outside = [
    { id: running, flavor: "claude", title: "Running in a terminal", cwd: "/srv/example/notes", modifiedAt: 5_000, live: true },
    // A Codex conversation opens only while the Codex app has it loaded.
    { id: worktree, flavor: "codex", title: "Codex in a worktree", cwd: "/srv/example/notes/.claude/worktrees/fix-y", modifiedAt: 1_500, live: false },
    { id: loadedCodex, flavor: "codex", title: "Loaded in Codex", cwd: "/srv/example/planner", modifiedAt: 500, live: true },
    // Already opened in hapi: listed once, as the hapi session, with this later use and liveness.
    { id: "33333333-3333-4333-8333-333333333333", flavor: "claude", title: "Opened before", cwd: "/srv/example/planner", modifiedAt: 3_000, live: true, hapiSessionId: "hapi-linked" },
    { id: "44444444-4444-4444-8444-444444444444", flavor: "claude", title: "Archived", cwd: "/srv/example/old", modifiedAt: 9_000, live: false, hapiSessionId: "hapi-archived" },
  ];
  const same = { "Sec-Fetch-Site": "same-origin" };
  const list = async () => (await request("/api/sessions", { headers: same })).json();
  const url = (id: string) => `https://hapi.test/sessions/${id}?sidebar=hidden`;
  assert.deepEqual(await list(), { groups: [
    { project: "notes", sessions: [
      { sessionId: "", outside: { agent: "claude", id: running }, title: "Running in a terminal", folder: "notes", agent: "Claude Code", active: true, lastUsedAt: 5_000 },
      { sessionId: "hapi-notes", url: url("hapi-notes"), title: "Notes in hapi", folder: "notes", agent: "Claude Code", active: false, lastUsedAt: 2_000 },
      { sessionId: "", unavailable: "Open it in Codex first; hapi opens a Codex conversation only while Codex has it loaded",
        title: "Codex in a worktree", folder: "fix-y", agent: "Codex", active: false, lastUsedAt: 1_500 },
    ] },
    { project: "planner", sessions: [
      { sessionId: "hapi-linked", url: url("hapi-linked"), title: "Opened before", folder: "planner", agent: "Claude Code", active: true, lastUsedAt: 3_000 },
      { sessionId: "", outside: { agent: "codex", id: loadedCodex }, title: "Loaded in Codex", folder: "planner", agent: "Codex", active: true, lastUsedAt: 500 },
    ] },
  ] });

  const open = (body: unknown, headers: Record<string, string> = { ...same, "Content-Type": "application/json" }) =>
    request("/api/sessions/open", { method: "POST", headers, body: JSON.stringify(body) });
  const opened = await open({ agent: "claude", id: running });
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { sessionId: `opened-${running}`, url: url(`opened-${running}`) });
  assert.deepEqual(hapi.calls.at(-1)!.body, { machineId: "machine-from-settings", flavor: "claude", sessionId: running });

  const calls = hapi.calls.length;
  assert.equal((await open({ agent: "claude", id: running }, { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" })).status, 403);
  assert.equal((await open({ agent: "claude", id: running }, { ...same, "Content-Type": "text/plain" })).status, 403);
  for (const bad of [{ agent: "cursor", id: running }, { agent: "claude", id: "" }, { agent: "claude", id: "two words" }, {}])
    assert.equal((await open(bad)).status, 400);
  assert.equal(hapi.calls.length, calls);
  hapi.behaviour.openStatus = 409;
  const refused = await open({ agent: "codex", id: worktree });
  assert.equal(refused.status, 502);
  assert.equal((await refused.json()).error, 'The conversation could not be opened: hapi said "Could not open; token [hidden]" with HTTP 409.');

  // When hapi lists one agent's conversations but not the other's, it says why, and the screen shows it.
  hapi.behaviour.outsideWarnings = [`Codex: Open Codex on this computer first; token ${hapiSettings.cliApiToken}.`, 7, "x".repeat(400)];
  const someMissing = await list();
  assert.equal(someMissing.groups[0].sessions[0].title, "Running in a terminal");
  assert.equal(someMissing.warning, "Some sessions started outside hapi could not be listed: "
    + `Codex: Open Codex on this computer first; token [hidden]; ${"x".repeat(300)}.`);

  // When hapi cannot list them, its own sessions still show, with a warning.
  hapi.behaviour.outsideStatus = 503;
  const partial = await list();
  assert.deepEqual(partial.groups.flatMap((group: { sessions: { sessionId: string }[] }) => group.sessions.map((session) => session.sessionId)), ["hapi-notes", "hapi-linked"]);
  assert.equal(partial.warning, 'Sessions started outside hapi could not be listed: hapi said "Select an online computer; token [hidden]" with HTTP 503.');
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
