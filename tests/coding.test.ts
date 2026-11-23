import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { Server as SocketServer } from "socket.io";
import { parseTargets, type Target } from "../config.ts";
import { toBlocks } from "../conversation.ts";
import { fromStrings } from "../diff.ts";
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
    listStatus: 200, sessions: [] as object[], outsideStatus: 200, outside: [] as object[], outsideWarnings: [] as unknown[], openStatus: 200,
    session: {} as Record<string, any>, messages: [] as unknown[], answerStatus: 200, events: [] as object[], liveStatus: "sent",
    reattachError: "", reattachSlow: false, machineModelsStatus: 200,
    // Until these settle, hapi holds its outside list's answer, and keeps its event stream open.
    outsideHeld: undefined as Promise<void> | undefined, eventsHeld: undefined as Promise<void> | undefined };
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
  hapi.get("/api/existing-sessions", async (c) => (await behaviour.outsideHeld, behaviour.outsideStatus === 200)
    ? c.json({ sessions: behaviour.outside, warnings: behaviour.outsideWarnings })
    : c.json({ error: `Select an online computer; token ${hapiSettings.cliApiToken}` }, behaviour.outsideStatus as 503));
  hapi.post("/api/existing-sessions/open", (c) => behaviour.openStatus === 200 ? c.json({ sessionId: `opened-${calls.at(-1)!.body.sessionId}` })
    : c.json({ error: `Could not open; token ${hapiSettings.cliApiToken}` }, behaviour.openStatus as 409));
  // A conversation hapi attached to in a live Claude Code terminal takes text only through claude-input,
  // while it runs, and hapi refuses commands there (hapi hub/src/web/routes/messages.ts).
  const live = (c: { req: { param: (name: string) => string } }) => behaviour.session[c.req.param("id")]?.metadata?.claudeLiveAttachment;
  hapi.post("/api/sessions/:id/messages", (c) => live(c) ? c.json({ error: "Reply in the live Claude terminal for this conversation." }, 409)
    : behaviour.messageStatus === 200 ? c.json({ ok: true })
    : c.json({ error: `Session is inactive; token ${hapiSettings.cliApiToken}` }, behaviour.messageStatus as 409));
  hapi.post("/api/sessions/:id/claude-input", (c) => {
    const { requestId, text } = calls.at(-1)!.body ?? {};
    if (!behaviour.session[c.req.param("id")]?.active) return c.json({ error: "Session is inactive", code: "session_inactive" }, 409);
    if (!live(c)) return c.json({ error: "Not a live Claude attachment" }, 409);
    if (!/^[0-9a-f-]{36}$/.test(requestId) || typeof text !== "string" || /^[/!]/.test(text.trimStart()))
      return c.json({ error: "Use the terminal for commands or control characters." }, 400);
    return c.json({ status: behaviour.liveStatus });
  });
  hapi.get("/api/sessions/:id", (c) => behaviour.session[c.req.param("id")] ? c.json({ session: settle(behaviour.session[c.req.param("id")]) })
    : c.json({ error: `Session not found; token ${hapiSettings.cliApiToken}` }, 404));
  hapi.get("/api/sessions/:id/messages", (c) => c.json({ messages: behaviour.messages, page: { hasMore: true } }));
  const settle = (session: any) => { if (session.looks !== undefined && ++session.looks >= 2) session.active = true; return session; };
  // hapi's resume can merge the stopped session into a new one and answers with that id (syncEngine.resumeSession).
  // A stopped live terminal attachment is attached to again through hapi's open call, which can fail.
  hapi.post("/api/sessions/:id/resume", (c) => {
    const resumed = `resumed-${c.req.param("id")}`, session = behaviour.session[c.req.param("id")];
    if (session?.metadata?.claudeLiveAttachment) {
      if (behaviour.reattachError) return c.json({ error: behaviour.reattachError, code: "resume_failed" }, 500);
      // A slow attachment is marked active only at hapi's second look.
      behaviour.session[resumed] = { ...session, id: resumed, active: !behaviour.reattachSlow, ...(behaviour.reattachSlow ? { looks: 0 } : {}) };
    }
    return c.json({ type: "success", sessionId: resumed });
  });
  hapi.post("/api/sessions/:id/permissions/:requestId/:decision", (c) => c.json({ error: "Request not found" }, behaviour.answerStatus as 200));
  hapi.post("/api/sessions/:id/abort", (c) => c.json({ ok: true }));
  hapi.post("/api/sessions/:id/:setting{model|effort|model-reasoning-effort|permission-mode}", (c) => c.json({ ok: true }));
  const codexModels = [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: ["low", "high"] }];
  hapi.get("/api/sessions/:id/codex-models", (c) => c.json({ success: true, models: codexModels }));
  hapi.get("/api/machines/:id/codex-models", (c) => behaviour.machineModelsStatus === 200
    ? c.json({ success: true, models: [{ id: "gpt-5-mini", displayName: "GPT-5 Mini", isDefault: false, supportedReasoningEfforts: ["low"] }, ...codexModels] })
    : c.json({ success: false, error: "Not connected" }, behaviour.machineModelsStatus as 503));
  hapi.get("/api/events", (c) => stream(c, async (events) => {
    await events.write(behaviour.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    await behaviour.eventsHeld;
  }));
  const server = serve({ fetch: hapi.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls, behaviour, close: () => server.close() };
}

async function setup(t: { after: (fn: () => void) => void }, extraTargets: (dir: string) => Target[] = () => []) {
  const hapi = await standInHapi();
  t.after(hapi.close);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coding-sessions-")));
  t.after(() => rmSync(dir, { recursive: true }));
  const settingsFile = join(dir, "hapi-settings.json");
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));
  const dataFile = join(dir, "data", "drafts.json");
  const client = new Hapi(hapi.url, settingsFile);
  const app = createCodingApp({ hosts: ["127.0.0.1:3263", "localhost:3263", "coding.example.test"], targets: [...targets, ...extraTargets(dir)],
    parentOrigins: [parent], hapiBrowserUrl, store: new DraftStore(join(dir, "data")), hapi: client });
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
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  return { app, hapi, client, dir, dataFile, settingsFile, seen, request, call, draft, status, screen, action, post };
}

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

/** A target over a temporary git repository, with a second worktree outside the repository's folder. */
function gitTarget(dir: string): Target {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "Start");
  git("worktree", "add", "-q", "-b", "fix-x", join(dir, "repo-fix-x"));
  return { id: "repo", name: "Repo", description: "Synthetic repository.", directory: repo, agents: ["claude"], permissionMode: "acceptEdits" };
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
  assert.doesNotMatch(view.headers.get("content-security-policy")!, /frame-src/);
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
  assert.ok(!("sessionId" in reported) && !("hapiUrl" in reported));
  const shown = await screen(draftId);
  assert.deepEqual([shown.sessionId, shown.hapiUrl], ["session-1", "https://hapi.test/sessions/session-1"]);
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
  // Groups follow their most recently used session; a worktree joins its repository's group.
  assert.deepEqual(groups.map((group: { project: string }) => group.project), ["notes", "planner", "", "repo-1", "repo-0", "repo-2"]);
  assert.deepEqual(groups.slice(0, 3), [
    { project: "notes", sessions: [
      { sessionId: "hapi-summary", title: "<script>alert(1)</script> Only a summary", folder: "notes", agent: "Codex", active: true, lastUsedAt: 5_000 },
      { sessionId: "hapi-worktree", title: "In a worktree", folder: "fix-x", agent: "Claude Code", active: false, lastUsedAt: 4_500 },
    ] },
    { project: "planner", sessions: [
      { sessionId: "hapi-prompt", title: "Only a prompt title", folder: "planner", agent: "cursor", active: false, lastUsedAt: 4_000 },
    ] },
    { project: "", sessions: [{ sessionId: "hapi-bare", title: "", folder: "", agent: "", active: true, lastUsedAt: 3_000 }] },
  ]);
  assert.deepEqual(groups[3].sessions[0],
    { sessionId: "hapi-session-34", title: "Session 34", folder: "repo-1", agent: "Claude Code", active: true, lastUsedAt: 1_034 });
  const titles = groups.slice(3).map((group: { sessions: { title: string }[] }) => group.sessions.map((session) => session.title.replace("Session ", "")).join(" "));
  assert.deepEqual(titles, ["34 31 28 25 22 19 16 13 10", "33 30 27 24 21 18 15 12 9", "32 29 26 23 20 17 14 11"]);
  const listed = groups.flatMap((group: { sessions: { title: string }[] }) => group.sessions);
  assert.equal(listed.length, 30);
  assert.ok(!listed.some((session: { title: string }) => session.title === "Archived one"));
  assert.deepEqual(hapi.calls.map((c) => c.path).sort(),
    ["/api/auth", "/api/existing-sessions?machineId=machine-from-settings", "/api/sessions?limit=500"]);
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

test("conversations started outside hapi are listed with its sessions by last use and open only from the screen", async (t) => {
  const { hapi, client, request } = await setup(t);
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
  assert.deepEqual(await list(), { groups: [
    { project: "notes", sessions: [
      { sessionId: "", outside: { agent: "claude", id: running }, title: "Running in a terminal", folder: "notes", agent: "Claude Code", active: true, lastUsedAt: 5_000 },
      { sessionId: "hapi-notes", title: "Notes in hapi", folder: "notes", agent: "Claude Code", active: false, lastUsedAt: 2_000 },
      { sessionId: "", unavailable: "Open it in Codex first; hapi opens a Codex conversation only while Codex has it loaded",
        title: "Codex in a worktree", folder: "fix-y", agent: "Codex", active: false, lastUsedAt: 1_500 },
    ] },
    { project: "planner", sessions: [
      { sessionId: "hapi-linked", title: "Opened before", folder: "planner", agent: "Claude Code", active: true, lastUsedAt: 3_000 },
      { sessionId: "", outside: { agent: "codex", id: loadedCodex }, title: "Loaded in Codex", folder: "planner", agent: "Codex", active: true, lastUsedAt: 500 },
    ] },
  ] });

  const open = (body: unknown, headers: Record<string, string> = { ...same, "Content-Type": "application/json" }) =>
    request("/api/sessions/open", { method: "POST", headers, body: JSON.stringify(body) });
  const opened = await open({ agent: "claude", id: running });
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), { sessionId: `opened-${running}` });
  assert.deepEqual(hapi.calls.at(-1)!.body, { machineId: "machine-from-settings", flavor: "claude", sessionId: running });
  // It is listed once straight away, as the hapi session it became, before the next scan ends.
  hapi.behaviour.sessions.push({ id: `opened-${running}`, active: true, lastUserMessageAt: 100, metadata: { path: "/srv/example/notes", flavor: "claude" } });
  assert.deepEqual((await list()).groups[0].sessions.map((session: { sessionId: string }) => session.sessionId), [`opened-${running}`, "hapi-notes", ""]);
  await client.scanOutside(); // the scan that load started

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

  // When hapi lists one agent's conversations but not the other's, it says why, and the screen shows it
  // from the next scan.
  hapi.behaviour.outsideWarnings = [`Codex: Open Codex on this computer first; token ${hapiSettings.cliApiToken}.`, 7, "x".repeat(400)];
  await client.scanOutside();
  const someMissing = await list();
  assert.equal(someMissing.groups[0].sessions[0].sessionId, `opened-${running}`);
  assert.equal(someMissing.warning, "Some sessions started outside hapi could not be listed: "
    + `Codex: Open Codex on this computer first; token [hidden]; ${"x".repeat(300)}.`);
});

test("the outside list shows the last scan for 30 s, then scans in the background and tells the page of a change", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { app, hapi, client, request, post } = await setup(t);
  const same = { "Sec-Fetch-Site": "same-origin" };
  const scans = () => hapi.calls.filter((call) => call.path.startsWith("/api/existing-sessions?")).length;
  const list = async () => {
    const { groups, warning } = await (await request("/api/sessions", { headers: same })).json();
    return { titles: groups.flatMap((group: { sessions: { title: string }[] }) => group.sessions.map((session) => session.title)), warning };
  };
  const reason = 'hapi said "Select an online computer; token [hidden]" with HTTP 503';
  const failure = `Sessions started outside hapi could not be listed: ${reason}.`;
  hapi.behaviour.sessions = [{ id: "hapi-1", active: false, lastUserMessageAt: 1_000, metadata: { name: "In hapi", path: "/srv/example/notes", flavor: "claude" } }];
  const conversation = { id: "11111111-1111-4111-8111-111111111111", flavor: "claude", title: "In a terminal", cwd: "/srv/example/notes", modifiedAt: 2_000, live: true };

  // A failed scan is not remembered: hapi's own sessions show with the reason, and the next load scans again.
  hapi.behaviour.outsideStatus = 503;
  assert.deepEqual(await list(), { titles: ["In hapi"], warning: failure });
  hapi.behaviour.outsideStatus = 200;
  hapi.behaviour.outside = [conversation];
  assert.deepEqual(await list(), { titles: ["In a terminal", "In hapi"], warning: undefined });
  // Loads within 30 s use that scan.
  t.mock.timers.tick(29_999);
  assert.deepEqual((await list()).titles, ["In a terminal", "In hapi"]);
  assert.equal(scans(), 2);

  // The page's event stream, open while hapi's is.
  let endEvents!: () => void;
  hapi.behaviour.eventsHeld = new Promise((done) => { endEvents = done; });
  t.after(() => endEvents());
  const events = (await app.request(base + "/api/events", { headers: same })).body!.pipeThrough(new TextDecoderStream()).getReader();

  // After that, a load answers at once with the last scan and starts one scan in the background.
  let answer!: () => void;
  hapi.behaviour.outsideHeld = new Promise((done) => { answer = done; });
  hapi.behaviour.outside = [{ ...conversation, title: "Renamed" }];
  t.mock.timers.tick(1);
  assert.deepEqual((await list()).titles, ["In a terminal", "In hapi"]);
  assert.deepEqual((await list()).titles, ["In a terminal", "In hapi"]);
  answer();
  // A scan that finds a change tells the page, which loads its bar again.
  assert.equal((await events.read()).value, `data: ${JSON.stringify({ type: "outside-changed" })}\n\n`);
  assert.equal(scans(), 3);
  assert.deepEqual((await list()).titles, ["Renamed", "In hapi"]);

  // An open while a scan runs: that scan's list still shows the conversation once, as its hapi session, and
  // the next load scans again, which here finds a change.
  let answerScan!: () => void;
  hapi.behaviour.outsideHeld = new Promise((done) => { answerScan = done; });
  const scan = client.scanOutside();
  assert.equal((await post("/api/sessions/open", { agent: "claude", id: conversation.id })).status, 200);
  hapi.behaviour.sessions.push({ id: `opened-${conversation.id}`, active: true, lastUserMessageAt: 3_000, metadata: { name: "Opened", path: "/srv/example/notes", flavor: "claude" } });
  answerScan();
  await scan;
  hapi.behaviour.outside = [{ ...conversation, title: "Renamed", modifiedAt: 4_000, hapiSessionId: `opened-${conversation.id}` }];
  assert.deepEqual((await list()).titles, ["Opened", "In hapi"]);
  const next = await Promise.race([events.read().then((read) => read.value), new Promise((done) => setTimeout(done, 2_000, "no scan"))]);
  assert.equal(next, `data: ${JSON.stringify({ type: "outside-changed" })}\n\n`);

  // A failed scan keeps the last list, and says why.
  hapi.behaviour.outsideStatus = 503;
  t.mock.timers.tick(30_000);
  await client.scanOutside();
  assert.deepEqual(await list(), { titles: ["Opened", "In hapi"],
    warning: `Sessions started outside hapi could not be refreshed: ${reason}. Showing the last list.` });
  await events.cancel();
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
  assert.deepEqual(header, { id: "s-1", title: "Fix login", agent: "claude", agentName: "Claude Code", model: "sonnet", effort: "high",
    permissionMode: "default", status: "waiting", folder: "/srv/example/notes", branch: "", startedAt: 1_000,
    contextUsed: snapshot.session.contextUsed, hapiUrl: "https://hapi.test/sessions/s-1", canSend: true });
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

test("a live Claude Code terminal gets the text through claude-input with the page's requestId, reconnected first when stopped", async (t) => {
  const { hapi, post, request } = await setup(t);
  const liveSession = (id: string, fields: object = {}) => { const session = runningSession(id, fields);
    return { ...session, metadata: { ...session.metadata, claudeLiveAttachment: true } }; };
  hapi.behaviour.session["l-1"] = liveSession("l-1");
  const snapshot = await (await request("/api/sessions/l-1", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.equal(snapshot.session.live, true);
  assert.deepEqual(snapshot.session.choices.permissionModes, []);

  const requestId = "0f8c3c6e-2a4b-4c4d-9e1f-6a7b8c9d0e1f", text = "  Also check the logout path.\n";
  for (const status of ["sent", "queued", "terminal-required", "unconfirmed"]) {
    hapi.behaviour.liveStatus = status;
    assert.deepEqual(await (await post("/api/sessions/l-1/messages", { text, requestId })).json(), { sessionId: "l-1", status });
    assert.deepEqual(hapi.calls.at(-1)!.body, { requestId, text });
  }
  const refused = await post("/api/sessions/l-1/messages", { text: "/clear", requestId });
  assert.equal(refused.status, 502);
  assert.equal((await refused.json()).error, 'The message was not sent: hapi said "Use the terminal for commands or control characters." with HTTP 400.');
  assert.deepEqual(hapi.calls.filter((c) => c.body && c.path !== "/api/auth").map((c) => c.path), Array(5).fill("/api/sessions/l-1/claude-input"));

  // A stopped one is reconnected first by hapi's resume, then typed into under the id hapi answers with.
  hapi.behaviour.liveStatus = "sent";
  hapi.behaviour.session["l-2"] = liveSession("l-2", { active: false });
  assert.deepEqual(await (await post("/api/sessions/l-2/messages", { text, requestId })).json(), { sessionId: "resumed-l-2", status: "sent" });
  assert.deepEqual(hapi.calls.filter((c) => c.body).slice(-2).map((c) => [c.path, c.body]), [
    ["/api/sessions/l-2/resume", { permissionMode: "default" }], ["/api/sessions/resumed-l-2/claude-input", { requestId, text }]]);
  // A failed reconnect sends nothing and gives hapi's reason.
  hapi.behaviour.reattachError = "The computer running this conversation is offline.";
  hapi.behaviour.session["l-3"] = liveSession("l-3", { active: false });
  const failed = await post("/api/sessions/l-3/messages", { text, requestId });
  assert.deepEqual([failed.status, await failed.json()], [502, { sessionId: "l-3",
    error: 'The message was not sent: hapi said "The computer running this conversation is offline." with HTTP 500.' }]);
  assert.ok(!hapi.calls.some((c) => c.path.includes("l-3/claude-input")));
  // One that hapi marks active a moment after the reconnect is waited for.
  Object.assign(hapi.behaviour, { reattachError: "", reattachSlow: true });
  hapi.behaviour.session["l-5"] = liveSession("l-5", { active: false });
  assert.deepEqual(await (await post("/api/sessions/l-5/messages", { text, requestId })).json(), { sessionId: "resumed-l-5", status: "sent" });
  assert.deepEqual(hapi.calls.slice(-4).map((c) => c.path), ["/api/sessions/l-5/resume", "/api/sessions/resumed-l-5",
    "/api/sessions/resumed-l-5", "/api/sessions/resumed-l-5/claude-input"]);

  // One hapi shows read-only until its terminal connects it cannot be sent to (hapi refuses its resume).
  hapi.behaviour.session["l-4"] = { ...liveSession("l-4", { active: false }),
    metadata: { ...liveSession("l-4").metadata, nativeSessionConnectRequired: true } };
  assert.equal((await (await request("/api/sessions/l-4", { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).session.canSend, false);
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
  const { hapi, post, request, dataFile } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex"] }]);
  const workspace = await (await request("/api/workspaces/repo", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const [main, fix] = workspace.worktrees;
  assert.deepEqual([main.branch, fix.branch], ["main", "fix-x"]);

  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "claude", worktree: fix.folder, text: "Fix x.", ...fields });
  const started = await create();
  assert.deepEqual([started.status, await started.json()], [200, { sessionId: "session-1" }]);
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn") || c.path.endsWith("/messages")).map((c) => c.body),
    [{ directory: fix.folder, agent: "claude", permissionMode: "acceptEdits" }, { text: "Fix x." }]);

  // A chosen model and effort reach hapi's spawn under each agent's own names; Default sends neither (above).
  const spawned = () => hapi.calls.filter((c) => c.path.endsWith("/spawn")).at(-1)!.body;
  await create({ model: "opus", effort: "max" });
  assert.deepEqual(spawned(), { directory: fix.folder, agent: "claude", permissionMode: "acceptEdits", model: "opus", effort: "max" });
  await create({ agent: "codex", model: "gpt-5-codex", effort: "high" });
  assert.deepEqual(spawned(), { directory: fix.folder, agent: "codex", permissionMode: "acceptEdits", model: "gpt-5-codex", modelReasoningEffort: "high" });
  // The form's lists: Claude's presets, and the machine's Codex models with each one's efforts, or only Default.
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const claudeChoices = await choices("claude");
  assert.ok(claudeChoices.models.some((model: { id: string }) => model.id === "opus") && claudeChoices.efforts.includes("max"));
  assert.deepEqual(await choices("codex"), { models: [{ id: "gpt-5-mini", label: "GPT-5 Mini", efforts: ["low"] },
    { id: "gpt-5-codex", label: "GPT-5 Codex", efforts: ["low", "high"] }], efforts: ["low", "high"] });
  hapi.behaviour.machineModelsStatus = 503;
  assert.deepEqual(await choices("codex"), { models: [], efforts: [] });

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
  for (const bad of [{ worktree: "/srv/example/elsewhere" }, { agent: "gemini" }, { targetId: "missing" }, { text: " " }, { model: " " }, { effort: 1 }])
    assert.equal((await create(bad)).status, 400);
  assert.equal(spawns(), before);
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
