import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ConversationNames, ConversationPins } from "../src/store.ts";
import { base, claudeAgents, claudeLines, codexLines, gitTarget, parent, secrets, setup, transcript, updateStream } from "./fixture.ts";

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
  assert.equal((await request("/_relay/view?token=t&parentOrigin=https://other.test")).status, 403);
});

test("the screen's built files are kept for good, gzipped when the browser accepts it", async (t) => {
  const { request, app } = await setup(t);
  const page = await (await request(`/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`)).text();
  const entry = page.match(/<script type="module" src="(\/view\/main-[A-Z0-9]+\.js)"><\/script>/)?.[1];
  assert.ok(entry);
  assert.match(page, /<link rel="stylesheet" href="\/view\/view-[A-Z0-9]+\.css">/);
  const plain = await request(entry, { headers: { "Accept-Encoding": "identity" } });
  assert.equal(plain.status, 200);
  assert.match(plain.headers.get("content-type")!, /^text\/javascript/);
  assert.equal(plain.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(plain.headers.get("Vary"), "Accept-Encoding");
  assert.equal(plain.headers.get("Content-Encoding"), null);
  const source = Buffer.from(await plain.arrayBuffer());
  const zipped = await request(entry, { headers: { "Accept-Encoding": "gzip, deflate" } });
  assert.equal(zipped.headers.get("Content-Encoding"), "gzip");
  assert.deepEqual(gunzipSync(Buffer.from(await zipped.arrayBuffer())), source);
  // The screen's JSON is gzipped too, never its event stream, which must reach the page as it is written.
  const gzip = { "Accept-Encoding": "gzip", "Sec-Fetch-Site": "same-origin" };
  const workspaces = await request("/api/workspaces", { headers: gzip });
  assert.equal(workspaces.headers.get("Content-Encoding"), "gzip");
  assert.equal(workspaces.headers.get("Cache-Control"), "no-store");
  assert.ok(JSON.parse(gunzipSync(Buffer.from(await workspaces.arrayBuffer())).toString()).workspaces.length > 0);
  const events = await app.request(base + "/api/events", { headers: gzip });
  assert.equal(events.headers.get("Content-Encoding"), null);
  assert.equal(events.headers.get("Cache-Control"), "no-store");
  await events.body?.cancel();
  // Only this build's files: no source module, no library by its old name.
  for (const path of ["/view/main.js", "/view/composer.js", "/view/manifest.json", "/view/..%2Fhapi-chat.js"]) {
    const missing = await request(path);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("Cache-Control"), "no-store");
  }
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
  assert.equal((await post(path + "/rename", { title: "clear\u001b[2J" })).status, 400);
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
  const { hapi, app } = await setup(t);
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
  const updates = await updateStream(app, t);
  assert.equal(updates.ready.type, "ready");
  assert.match(String(updates.ready.streamId), /^[0-9a-f-]{36}$/);
  const events: object[] = [];
  for (let count = 0; count < 5; count++) events.push(await updates.next());
  // hapi's stream opening for the first time says nothing was missed: the screen has just read what it shows.
  assert.deepEqual(events, [{ type: "message-received", sessionId: "s-1" }, { type: "session-updated", sessionId: "s-2" },
    { type: "session-updated", sessionId: "s-2", active: true }, { type: "session-ended", sessionId: "s-2", active: false },
    { type: "session-added", sessionId: "s-3" }]);
  assert.equal(hapi.calls.at(-1)!.path, "/api/events?all=true");
});

test("hapi's event stream opens again a few seconds after it ends, first saying changes may have been missed", async (t) => {
  const { hapi, client } = await setup(t);
  hapi.behaviour.events = [{ type: "session-added", namespace: "default", sessionId: "s-1" }];
  hapi.behaviour.eventsEnd = true;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = client.events(controller.signal);
  const added = { type: "session-added", sessionId: "s-1" };
  assert.deepEqual((await events.next()).value, added);
  // The stand-in's stream has ended, as when hapi restarts. The adapter sees the end, then waits 3 s.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let next: IteratorResult<unknown> | undefined;
  void events.next().then((result) => { next = result; });
  const turns = async (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;) await new Promise((done) => setImmediate(done)); };
  await turns(200);
  t.mock.timers.tick(2_999);
  await turns(100);
  assert.equal(next as unknown, undefined); // as unknown, so the assertion does not narrow `next` for the code below
  assert.equal(hapi.calls.filter((call) => call.path === "/api/events?all=true").length, 1);
  t.mock.timers.tick(1);
  for (const deadline = performance.now() + 5_000; !next;) {
    assert.ok(performance.now() < deadline, "hapi's stream was not opened again");
    await new Promise((done) => setImmediate(done));
  }
  t.mock.timers.reset();
  assert.deepEqual([next.value, (await events.next()).value], [{ type: "missed" }, added]);
  assert.equal(hapi.calls.filter((call) => call.path === "/api/events?all=true").length, 2);
});

test("hapi's event stream that could not open says changes may have been missed once it opens", async (t) => {
  const { hapi, client } = await setup(t);
  hapi.behaviour.events = [{ type: "session-added", namespace: "default", sessionId: "s-1" }];
  hapi.behaviour.eventsStatus = 503;
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = client.events(controller.signal), first = events.next();
  const asked = () => hapi.calls.filter((call) => call.path === "/api/events?all=true").length;
  for (const deadline = performance.now() + 5_000; asked() < 1;) {
    assert.ok(performance.now() < deadline, "hapi's stream was never asked for");
    await new Promise((done) => setImmediate(done));
  }
  // hapi has refused it, as while hapi starts, and now answers.
  hapi.behaviour.eventsStatus = 200;
  for (const deadline = performance.now() + 5_000; asked() < 2;) {
    assert.ok(performance.now() < deadline, "hapi's stream was not asked for again");
    t.mock.timers.tick(3_000);
    await new Promise((done) => setImmediate(done));
  }
  t.mock.timers.reset();
  assert.deepEqual([(await first).value, (await events.next()).value], [{ type: "missed" }, { type: "session-added", sessionId: "s-1" }]);
});
