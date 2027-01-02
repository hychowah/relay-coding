import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { parseTargets } from "../src/config.ts";
import { ConversationNames, ConversationPins } from "../src/store.ts";
import { at, base, claudeAgents, claudeLines, codexLines, gitTarget, parent, recentConversation, said, setup, transcript, updateStream } from "./fixture.ts";

const same = { headers: { "Sec-Fetch-Site": "same-origin" } };
const claudeIn = (folder: string, prompt: string, title?: string) =>
  [...(title ? [{ type: "ai-title", aiTitle: title, sessionId: "x" }] : []), said("u1", 1, "user", prompt, { cwd: folder })];

test("the standalone screen needs no Relay parameters and cannot be framed", async (t) => {
  const { request } = await setup(t);
  const params = `?token=t&parentOrigin=${encodeURIComponent(parent)}`;
  const embedded = await request("/_relay/view" + params);
  const document = await embedded.text();
  for (const path of ["/", "/" + params]) {
    const page = await request(path);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("Cache-Control"), "no-store");
    assert.match(page.headers.get("Content-Security-Policy")!, /frame-ancestors 'none';/);
    assert.equal(await page.text(), document);
  }
});

test("publishes the v2 manifest, operations and view described by the integration contract", async (t) => {
  const { request, call } = await setup(t);
  const manifest = await (await request("/_relay/manifest")).json();
  assert.deepEqual([manifest.version, manifest.id, manifest.view], [2, "coding", { path: "/_relay/view" }]);
  assert.match(manifest.instructions, /Only the user can start a session/);
  const { operations } = await (await request("/_relay/operations")).json();
  assert.deepEqual(operations.map((op: { name: string }) => op.name), ["sessions.targets", "sessions.draft", "sessions.status", "sessions.overview", "sessions.decision", "sessions.messages", "sessions.search"]);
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
  assert.match(view.headers.get("content-security-policy")!, /; frame-src 'self';/);
  const frameScript = readFileSync(new URL("../src/view/design-frame.js", import.meta.url), "utf8").replace(/\r\n?/g, "\n");
  const hash = createHash("sha256").update(frameScript).digest("base64");
  assert.ok(view.headers.get("content-security-policy")!.includes("script-src 'self' 'sha256-" + hash + "';"));
  assert.doesNotMatch(await view.text(), /picker-nonce/);
  assert.equal((await request("/_relay/view?token=t")).status, 403);
  assert.equal((await request(`/_relay/view?parentOrigin=${encodeURIComponent(parent)}`)).status, 403);
  assert.equal((await request("/_relay/view?token=t&parentOrigin=https://other.test")).status, 403);
});

test("Relay's operations take exactly these inputs", async (t) => {
  const { request } = await setup(t);
  const text = { type: "string" };
  const inputs = (await (await request("/_relay/operations")).json()).operations.map(({ name, inputSchema: { properties, ...rest } }: any) => ({ name, inputSchema: { ...rest, properties: Object.fromEntries(Object.entries(properties).map(([key, { description, ...value }]: any) => [key, name === "sessions.draft" && description ? { ...value, description } : value])) } }));
  assert.deepEqual(inputs, [
    { name: "sessions.targets", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    { name: "sessions.draft", inputSchema: { type: "object", properties: { targetId: text,
      agent: { type: "string", enum: ["claude", "codex", "antigravity", "opencode"], description: "Defaults to the target's first agent." },
      request: { type: "string", minLength: 1, maxLength: 20_000 }, title: { type: "string", maxLength: 120 } },
    required: ["targetId", "request"], additionalProperties: false } },
    { name: "sessions.status", inputSchema: { type: "object", properties: { draftId: text }, required: ["draftId"], additionalProperties: false } },
    { name: "sessions.overview", inputSchema: { type: "object", properties: { page: text }, additionalProperties: false } },
    { name: "sessions.decision", inputSchema: { type: "object", properties: { decisionId: text }, required: ["decisionId"], additionalProperties: false } },
    { name: "sessions.messages", inputSchema: { type: "object", properties: { sessionId: text, before: text }, required: ["sessionId"], additionalProperties: false } },
    { name: "sessions.search", inputSchema: { type: "object", properties: { query: text, page: text }, required: ["query"], additionalProperties: false } },
  ]);
});

test("a targets file is refused with a reason that names the target and what it lacks", () => {
  // The targets file has no route: it is read at startup.
  const target = { id: "notes", name: "Notes", description: "", directory: "/srv/example/notes", agents: ["claude"] };
  const agents = "Target 1 needs agents chosen from claude, codex, antigravity, or opencode.";
  for (const [value, error] of [
    [[], "The targets file must be a non-empty JSON array."], [{}, "The targets file must be a non-empty JSON array."],
    [[null], "Target 1 must be an object."], [[[target]], "Target 1 must be an object."],
    [[{ ...target, extra: 1, more: 2 }], "Target 1 has unknown fields: extra, more."],
    [[{ ...target, id: "Notes" }], "Target 1 needs a unique lower-case id."], [[target, target], "Target 2 needs a unique lower-case id."],
    [[{ ...target, name: " " }], "Target 1 needs a name and a description."], [[{ ...target, description: 7 }], "Target 1 needs a name and a description."],
    [[{ ...target, directory: "notes" }], "Target 1 needs an absolute directory."],
    [[{ ...target, agents: [] }], agents], [[{ ...target, agents: ["claude", "claude"] }], agents], [[{ ...target, agents: ["gemini"] }], agents],
    [[{ ...target, permissionMode: " " }], "Target 1 has an empty permissionMode."],
    ...[" ", 7].map((app) => [[{ ...target, reportApps: [app] }], "Target 1 needs reportApps to list app IDs for a local workspace."] as const),
    ...["cards", [" "], [7]].map((startApps) => [[{ ...target, startApps }], "Target 1 needs startApps to list app names for a local workspace."] as const),
  ] as const) assert.throws(() => parseTargets(value), { message: error }, JSON.stringify(value));
  assert.deepEqual(parseTargets([target]), [{ ...target, permissionMode: "default" }]);
  assert.deepEqual(parseTargets([{ ...target, startApps: ["cards"] }]), [{ ...target, permissionMode: "default", startApps: ["cards"] }]);
});

test("a screenshot larger than the title window still leaves the request as the Codex title", async (t) => {
  const { request, dir, codex } = await setup(t);
  const id = randomUUID(), records = codexLines(id);
  const text = 'Attached file "screen.png" at "/staged/screen.png"\nAttached file "log.txt" at "/staged/log.txt"\n\nFix the video preview.';
  records[2].payload.content = [{ type: "input_text", text },
    { type: "input_text", text: '<image name=[Image #1] path="/staged/screen.png">' },
    { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(1_100_000) }];
  records[3].payload.item.content[0].text = text;
  records.splice(2, 0, { type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_text", text: "# AGENTS.md instructions" + " ".repeat(300_000) }] } });
  transcript(dir, "codex", id, records);
  assert.equal((await recentConversation(request, id)).title, "Fix the video preview.");
  const snapshot = await (await request(`/api/conversations/codex/${id}`)).json();
  assert.equal(snapshot.session.title, "Fix the video preview.");
  assert.equal(snapshot.blocks[0].text, text);
  assert.equal(codex.calls.length, 0);
});

test("a Codex conversation shows the latest name Codex's index gives it, in its row and its snapshot", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID(), index = join(dir, "codex", "session_index.jsonl");
  transcript(dir, "codex", id, codexLines(id), 1_000_000);
  const titles = async () => [(await recentConversation(request, id)).title, (await (await request(`/api/conversations/codex/${id}`)).json()).session.title];
  assert.deepEqual(await titles(), ["Add a test.", "Add a test."]);
  const named = (thread_name: string, updated_at: string) => JSON.stringify({ id, thread_name, updated_at }) + "\n";
  writeFileSync(index, named("First name", "2026-01-01T00:00:10Z"));
  assert.deepEqual(await titles(), ["First name", "First name"]);
  // A newer name replaces it; an older record read after it and a blank name do not.
  appendFileSync(index, named("Second name", "2026-01-01T00:00:20Z") + named("Older name", "2026-01-01T00:00:05Z") + named(" ", "2026-01-01T00:00:30Z"));
  assert.deepEqual(await titles(), ["Second name", "Second name"]);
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

test("the screen checks the running build's version without reaching Claude Code or Codex", async (t) => {
  const { request, codex } = await setup(t);
  const page = await request(`/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`);
  const version = (await page.text()).match(/<meta name="app-version" content="([a-f0-9]{64})">/)?.[1];
  assert.ok(version);
  const response = await request("/api/version", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.deepEqual(await response.json(), { version });
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await request("/api/version", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.deepEqual(codex.calls, []);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("only this app's own host names are served", async (t) => {
  const { codex, request, draft, status } = await setup(t);
  const view = `/_relay/view?token=t&parentOrigin=${encodeURIComponent(parent)}`;
  assert.equal((await request("http://coding.example.test" + view)).status, 200);
  const { draftId } = await draft();
  for (const response of [
    await request("http://rebound.test:3263/"),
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
  assert.deepEqual(codex.calls, []);
});

test("the home screen lists recent sessions by project and last use, with only the fields it shows, and the drafts' operations never say them", async (t) => {
  const { request, call, draft, status, action, dir } = await setup(t);
  // Claude Code's list is asked again after 5 s; earlier tests may have read it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 });
  const asking = randomUUID(), inTree = randomUUID(), inPlanner = randomUUID(), repo = Array.from({ length: 35 }, () => randomUUID());
  // A Codex conversation whose title is its prompt, in a folder written with a trailing slash, asking a question.
  transcript(dir, "codex", asking, [
    { timestamp: at(1), type: "session_meta", payload: { id: asking, cwd: "/srv/example/notes/", timestamp: at(1), source: "cli" } },
    { timestamp: at(2), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    { timestamp: at(2), type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: "<script>alert(1)</script> Only a prompt" }] } },
    { timestamp: at(3), type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask-1",
      arguments: JSON.stringify({ questions: [{ id: "scope", question: "Which workspace?" }] }) } },
  ], 5_000_000);
  transcript(dir, "claude", inTree, claudeIn("/srv/example/notes/.claude/worktrees/fix-x", "Fix x.", "In a worktree"), 4_500_000);
  transcript(dir, "claude", inPlanner, claudeIn("/srv/example/planner", "Only a prompt title"), 4_000_000);
  repo.forEach((id, index) => transcript(dir, "claude", id, claudeIn(`/srv/example/repo-${index % 3}`, "Work.", `Session ${index}`), (1_000 + index) * 1_000));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: repo[34].slice(0, 8), sessionId: repo[34], pid: process.pid, status: "busy" },
    { kind: "background", id: repo[33].slice(0, 8), sessionId: repo[33], pid: process.pid, status: "idle" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const list = (headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" }, host = base) =>
    request(host + "/api/sessions", { headers });
  const response = await list();
  assert.equal(response.status, 200);
  const { groups, warning } = await response.json();
  assert.equal(warning, undefined);
  // Groups follow their most recently used session; a worktree joins its repository's group.
  assert.deepEqual(groups.map((group: { project: string }) => group.project), ["notes", "planner", "repo-1", "repo-0", "repo-2"]);
  assert.deepEqual(groups.slice(0, 2), [
    { project: "notes", sessions: [
      { conversation: { agent: "codex", id: asking }, title: "<script>alert(1)</script> Only a prompt", folder: "notes", agentName: "Codex", active: false,
        lastUsedAt: 5_000_000, status: "waiting", asking: true, asked: "ask-1" },
      { conversation: { agent: "claude", id: inTree }, title: "In a worktree", folder: "fix-x", agentName: "Claude Code", active: false, lastUsedAt: 4_500_000, status: "stopped" },
    ] },
    { project: "planner", sessions: [
      { conversation: { agent: "claude", id: inPlanner }, title: "Only a prompt title", folder: "planner", agentName: "Claude Code", active: false, lastUsedAt: 4_000_000, status: "stopped" },
    ] },
  ]);
  assert.deepEqual([groups[2].sessions[0], groups[3].sessions[0]], [
    { conversation: { agent: "claude", id: repo[34] }, title: "Session 34", folder: "repo-1", agentName: "Claude Code", active: true, lastUsedAt: 1_034_000, status: "running" },
    { conversation: { agent: "claude", id: repo[33] }, title: "Session 33", folder: "repo-0", agentName: "Claude Code", active: true, lastUsedAt: 1_033_000, status: "idle" },
  ]);
  const titles = groups.slice(2).map((group: { sessions: { title: string }[] }) => group.sessions.map((session) => session.title.replace("Session ", "")).join(" "));
  assert.deepEqual(titles, ["34 31 28 25 22 19 16 13 10", "33 30 27 24 21 18 15 12 9", "32 29 26 23 20 17 14 11 8"]);
  assert.equal(groups.flatMap((group: { sessions: unknown[] }) => group.sessions).length, 30);

  // Only this app's own screen may read it.
  for (const site of ["cross-site", "same-site", "none"]) assert.equal((await list({ "Sec-Fetch-Site": site })).status, 403);
  const rebound = await list({}, "http://rebound.test:3263");
  assert.deepEqual([rebound.status, await rebound.text()], [421, "Unknown host."]);

  // What the protocol says of itself and of drafts carries no conversation id, title or folder. Reading has its own tests (coding-history.test.ts).
  const agentFacing = [
    await (await request("/_relay/manifest")).text(),
    await (await request("/_relay/operations")).text(),
    JSON.stringify((await call("sessions.targets", {})).result),
  ];
  const { draftId } = await draft();
  await action(draftId, "start", { text: "x" });
  agentFacing.push(JSON.stringify(await status(draftId)));
  for (const text of agentFacing)
    for (const leak of [repo[34], asking, "019f0000-0000-7000-8000-00000000c0de", "Session 34", "repo-1", "fix-x", "Only a prompt"])
      assert.ok(!text.includes(leak), `agent-facing text includes ${leak}`);
});

test("sidebar pins survive the recent cutoff in both lists and stay scoped to the workspace", async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), older = randomUUID(), repo = join(dir, "repo");
  const codexPath = `/api/conversations/codex/${id}/pin`, claudePath = `/api/conversations/claude/${older}/pin`;
  const codexIn = (id: string) => [{ type: "session_meta", payload: { id, cwd: repo } }];
  transcript(dir, "codex", id, codexIn(id), 1_000);
  transcript(dir, "claude", older, claudeIn(repo, "Old work."), 500);
  assert.equal((await post(codexPath, { pinned: true }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(claudePath, { pinned: "true" })).status, 400);
  for (const path of [codexPath, claudePath]) assert.equal((await post(path, { pinned: true })).status, 200);

  for (let i = 0; i < 30; i++) {
    const newer = randomUUID();
    transcript(dir, "codex", newer, codexIn(newer), 2_000 + i * 1_000);
  }
  // A pin belongs to one agent's conversation.
  const saved = new ConversationPins(join(dir, "data"));
  assert.deepEqual([saved.has("codex", id), saved.has("claude", id), saved.has("claude", older), saved.has("codex", older)], [true, false, true, false]);
  const list = async (workspace: boolean) => {
    const body = await (await request(workspace ? "/api/workspaces/repo" : "/api/sessions")).json();
    return workspace ? body.sessions : body.groups.flatMap((group: any) => group.sessions);
  };
  for (const workspace of [false, true]) {
    const rows = await list(workspace);
    assert.equal(rows.length, 32);
    assert.deepEqual(rows.filter((row: any) => row.pinned).map((row: any) => row.conversation.id), [id, older]);
  }
  const refreshed = await (await request("/api/workspaces/repo?sessions=only")).json();
  assert.deepEqual(refreshed.sessions, await list(true));
  const folder = join(dir, "elsewhere");
  mkdirSync(folder);
  const added = await (await post("/api/workspaces", { folder })).json();
  assert.deepEqual((await (await request(`/api/workspaces/${added.workspace.id}`)).json()).sessions, []);

  for (const path of [codexPath, claudePath]) assert.equal((await post(path, { pinned: false })).status, 200);
  const rows = await list(false);
  assert.equal(rows.length, 30);
  assert.ok(rows.every((row: any) => !row.pinned && ![id, older].includes(row.conversation.id)));
  assert.deepEqual([new ConversationPins(join(dir, "data")).has("codex", id), new ConversationPins(join(dir, "data")).has("claude", older)], [false, false]);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("conversation names persist per agent and leave the transcripts and agents alone", async (t) => {
  const { dir, post, request, codex } = await setup(t);
  const id = randomUUID();
  for (const agent of ["claude", "codex"] as const) {
    const path = `/api/conversations/${agent}/${id}`, title = `<b>${agent} plan</b>`;
    const file = transcript(dir, agent, id, agent === "claude" ? claudeLines : codexLines(id));
    const before = readFileSync(file);
    for (const refused of [" ", "clear\u001b[2J"]) assert.equal((await post(path + "/rename", { title: refused })).status, 400);
    assert.equal((await post(path + "/rename", { title })).status, 200);
    assert.deepEqual(before, readFileSync(file));
    assert.equal((await (await request(path)).json()).session.title, title);
  }
  const names = new ConversationNames(join(dir, "data"));
  const rows = (await (await request("/api/sessions")).json()).groups[0].sessions;
  for (const agent of ["claude", "codex"] as const) {
    assert.equal(names.get(agent, id), `<b>${agent} plan</b>`);
    assert.ok(rows.some((row: any) => row.conversation.agent === agent && row.title === `<b>${agent} plan</b>`));
  }
  assert.deepEqual([claudeAgents.ran(), codex.calls], [[], []]);
});

test("when Claude Code cannot say which conversations run, the list warns, shows what it read, and drafts keep working", async (t) => {
  const { request, dir, draft, screen, action } = await setup(t);
  // Past any earlier test's read of Claude Code's list, which is kept for 5 s.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const claudeId = randomUUID(), codexId = randomUUID();
  transcript(dir, "claude", claudeId, claudeLines, 2_000_000);
  transcript(dir, "codex", codexId, codexLines(codexId), 1_000_000);
  writeFileSync(claudeAgents.list, "not JSON");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const listed = await request("/api/sessions", same);
  assert.equal(listed.status, 200);
  const { groups, warning } = await listed.json();
  assert.equal(warning, "Claude Code could not say which of its conversations are running (claude agents --json failed).");
  assert.deepEqual(groups.flatMap((group: any) => group.sessions).map((row: any) => [row.conversation.id, row.status]),
    [[claudeId, "stopped"], [codexId, "idle"]]);

  const { draftId } = await draft();
  assert.equal((await screen(draftId)).status, "draft");
  assert.equal((await action(draftId, "start", { text: "x" })).status, 200);
  const next = await draft();
  assert.equal((await action(next.draftId, "discard")).status, 200);
});

test("a screen action from another site, or without JSON, reaches nothing", async (t) => {
  const { codex, post, request } = await setup(t);
  claudeAgents.ran();
  for (const agent of ["claude", "codex"]) {
    const path = `/api/conversations/${agent}/${randomUUID()}/messages`;
    assert.equal((await post(path, { text: "x" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await post(path, { text: "x" }, { "Content-Type": "text/plain" })).status, 403);
    // What a cross-site HTML form can send.
    assert.equal((await request(path, { method: "POST", body: "text=x", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status, 403);
  }
  assert.deepEqual([codex.calls, claudeAgents.ran()], [[], []]);
});

test("the update stream opens with ready and the id its follows go to, for this app's screen only", async (t) => {
  const { app } = await setup(t);
  const updates = await updateStream(app, t);
  assert.deepEqual(Object.keys(updates.ready), ["type", "streamId"]);
  assert.equal(updates.ready.type, "ready");
  assert.match(String(updates.ready.streamId), /^[0-9a-f-]{36}$/);
  assert.equal((await updates.follow({})).status, 200);
  assert.equal((await app.request(base + "/api/events", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("a quiet update stream sends a keep-alive comment, and a closed one takes no more follows", async (t) => {
  const { app } = await setup(t);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const response = await app.request(base + "/api/events", { headers: { "Sec-Fetch-Site": "same-origin" } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const until = async (part: string) => { while (!text.includes(part)) text += (await reader.read()).value ?? ""; };
  await until("\n\n");
  const { streamId } = JSON.parse(text.slice(text.indexOf("data:") + 5, text.indexOf("\n\n")));
  t.mock.timers.tick(25_000);
  await until(": keep-alive\n\n");
  const follow = () => app.request(base + `/api/events/${streamId}/follow`, {
    method: "POST", headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, body: "{}" });
  assert.equal((await follow()).status, 200);
  await reader.cancel();
  for (let tries = 0; (await follow()).status !== 404; tries++) {
    assert.ok(tries < 50, "the closed stream still takes follows");
    await new Promise((done) => setImmediate(done));
  }
});

