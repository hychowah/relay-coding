import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { toBlocks } from "../src/conversation.ts";
import { MAX_REQUEST } from "../src/relay.ts";
import { at, claudeAgents, claudeLines, codexItem, codexLines, gitTarget, recentConversation, said, secrets, setup, transcript } from "./fixture.ts";
import { StandInError } from "./codex-stand-in.ts";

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

const runningSession = (id: string, fields: object = {}) => ({ id, active: true, thinking: true, createdAt: 1_000, model: "sonnet", effort: "high",
  permissionMode: "default", agentState: claudeState, ...fields,
  metadata: { name: "Fix login", path: "/srv/example/notes", flavor: "claude", machineId: "machine-from-settings", hapiMcpUrl: "http://127.0.0.1:9/mcp" } });

test("a stopped Claude Code run keeps its transcript and a send leaves it stopped", async (t) => {
  const { request, post, dir } = await setup(t);
  const id = "33333333-3333-4333-8333-333333333333";
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const asking = "33333333-3333-4333-8333-333333333334";
  transcript(dir, "claude", asking, claudeLines);
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", sessionId: asking, pid: process.pid, status: "idle", state: "blocked" }, { kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "waiting", state: "blocked",
    waitingFor: "permission prompt" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 }); // past the roster cache window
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
  assert.match((await (await post(`${path}/messages`, { text, requestId: randomUUID() })).json()).error, /No running worker/);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", id.slice(0, 8)]]);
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
      : codexItem(5, "AgentMessage", "Done again."));
    const next = await position();
    assert.ok(next > first);
    append({ timestamp: at(6), type: "event_msg", payload: { type: "task_complete" } });
    assert.equal(await position(), next);
  }
});

test("a send to a Codex conversation loads it in Default, its workspace's mode here, when no Codex program has it, and delivers the text once", async (t) => {
  const { hapi, codex, post, dir } = await setup(t);
  const codexId = "88888888-8888-4888-8888-888888888888", text = "  Also check the logout path.\n", requestId = randomUUID();
  transcript(dir, "codex", codexId, codexLines(codexId));
  assert.deepEqual(await (await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId })).json(), {});
  const sent = codex.calls.filter((call) => call.method.startsWith("thread/") || call.method.startsWith("turn/"));
  assert.deepEqual(sent.map((call) => [call.method, call.params]), [
    ["thread/loaded/list", { cursor: null, limit: 200 }],
    ["thread/resume", { threadId: codexId, excludeTurns: true, approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" }],
    ["turn/start", { threadId: codexId, clientUserMessageId: requestId, input: [{ type: "text", text, text_elements: [] }] }],
  ]);
  assert.equal(hapi.calls.length, 0);
  // A refusal keeps the draft with Codex's reason; a send without its request id is refused before Codex.
  codex.answers["turn/start"] = () => { throw new StandInError("thread is archived"); };
  const refused = await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId: randomUUID() });
  assert.deepEqual([refused.status, (await refused.json()).error], [502, "The message was not sent: thread is archived."]);
  assert.equal((await post(`/api/conversations/codex/${codexId}/messages`, { text })).status, 400);
  // A send Codex may have taken without confirming it is never reported as not sent: Codex would keep a second copy.
  codex.answers["turn/start"] = () => { throw "close"; };
  const unclear = await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId: randomUUID() });
  assert.deepEqual([unclear.status, (await unclear.json()).error],
    [502, "Codex did not confirm the message (the connection to Codex closed). Check the conversation before sending it again."]);
});

test("hapi's Claude Code and Codex messages become the screen's blocks", () => {
  const fromClaude = toBlocks(claudeMessages, claudeState, { agent: "claude", folder: "/srv/example/notes" });
  assert.deepEqual(fromClaude.blocks.map((block) => block.kind), ["user", "agent", "step", "step"]);
  assert.deepEqual(fromClaude.blocks[1], { kind: "agent", id: fromClaude.blocks[1].id, at: 2_000, text: "I will **fix** it.", model: "claude-sonnet-4-5" });
  const [edit, run] = fromClaude.blocks.slice(2) as Extract<(typeof fromClaude.blocks)[number], { kind: "step" }>[];
  assert.deepEqual([edit.title, edit.detail, edit.state], ["Update", "src/login.ts", "completed"]);
  assert.deepEqual(edit.diffs, [{ file: "src/login.ts", added: 1, removed: 1, hunks: [{ lines: [
    { kind: "remove", text: "if (user)" }, { kind: "add", text: "if (user && user.active)" }, { kind: "context", text: "  allow()" }] }] }]);
  assert.deepEqual([run.title, run.detail, run.approval], ["Run", "npm test", { requestId: "toolu_bash", state: "pending", asks: "npm test" }]);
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

test("opened hapi snapshots expose only the current agent's native ID and preserve routing IDs", async (t) => {
  const { hapi, request } = await setup(t);
  const claudeId = "11111111-1111-4111-8111-111111111111", codexId = "22222222-2222-4222-8222-222222222222";
  for (const [flavor, fields, expected] of [
    ["claude", { claudeSessionId: claudeId, codexSessionId: codexId }, claudeId],
    ["codex", { claudeSessionId: claudeId, codexSessionId: codexId }, codexId],
    ["claude", { claudeSessionIdHistory: [claudeId] }, undefined],
    ["codex", { codexSourceSessionId: codexId }, undefined],
    ["claude", { claudeSessionId: 123 }, undefined],
    ["codex", { codexSessionId: "   " }, undefined],
    ["cursor", { claudeSessionId: claudeId }, undefined],
  ] as const) {
    hapi.behaviour.session["hapi-id"] = { id: "hapi-id", metadata: { flavor, ...fields } };
    const { session } = await (await request("/api/sessions/hapi-id")).json();
    assert.equal(session.id, "hapi-id");
    assert.equal(session.nativeSessionId, expected);
  }
  assert.ok(!hapi.calls.some((call) => call.body && call.path !== "/api/auth"));
});

test("a session snapshot has its header and blocks, and nothing from hapi's settings file", async (t) => {
  const { hapi, request, seen } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  hapi.behaviour.messages = claudeMessages;
  const snapshot = await (await request("/api/sessions/s-1", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { choices, ...header } = snapshot.session;
  assert.deepEqual(header, { replyRevision: 0, id: "s-1", title: "Fix login", agent: "claude", agentName: "Claude Code", model: "sonnet", effort: "high",
    permissionMode: "default", status: "waiting", folder: "/srv/example/notes", branch: "", startedAt: 1_000,
    contextUsed: snapshot.session.contextUsed, canSend: true, attachmentLimits: { files: 10, fileBytes: 8 * 1024 * 1024, messageBytes: 32 * 1024 * 1024 },
    claudeSettings: { model: "sonnet", effort: "high" } });
  assert.ok(choices.models.some((model: { id: string }) => model.id === "sonnet"));
  assert.ok(choices.permissionModes.some((mode: { id: string }) => mode.id === "default"));
  assert.deepEqual([snapshot.blocks.length, snapshot.before], [4, null]);

  const missing = await request("/api/sessions/gone", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(missing.status, 502);
  assert.equal((await missing.json()).error, 'The session could not be read: hapi said "Session not found; token [hidden]" with HTTP 404.');
  for (const text of seen) for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("a Claude Code header without a known model shows the model of the last reply, and never a sidechain's or a failed one's", async (t) => {
  const { hapi, request, dir } = await setup(t);
  const settings = async (path: string) => (await (await request(path)).json()).session.claudeSettings;
  // A hapi session: hapi's model is the selection; without one, the latest reply's model is labelled last used.
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  hapi.behaviour.messages = claudeMessages;
  assert.deepEqual(await settings("/api/sessions/s-1"), { model: "sonnet", effort: "high" });
  hapi.behaviour.session["s-1"] = runningSession("s-1", { model: null, effort: null });
  assert.deepEqual(await settings("/api/sessions/s-1"), { model: "claude-sonnet-4-5", effort: null, lastUsed: true });
  // A subagent's later reply is not the session's model.
  const subagent = claude("sub1", { role: "assistant", model: "claude-haiku-4-5", content: [{ type: "text", text: "Found it." }] });
  (subagent.content.content.data as Record<string, unknown>).isSidechain = true;
  hapi.behaviour.messages = [...claudeMessages, subagent];
  assert.deepEqual(await settings("/api/sessions/s-1"), { model: "claude-sonnet-4-5", effort: null, lastUsed: true });
  hapi.behaviour.messages = claudeMessages;
  const snapshot = (await (await request("/api/sessions/s-1")).json()).session;
  assert.deepEqual([snapshot.model, snapshot.effort], [null, null]); // the composer's values stay hapi's

  // A conversation outside hapi, from its transcript.
  const id = randomUUID();
  const reply = (uuid: string, model: string, fields: object = {}) => said(uuid, 5, "assistant", [], {
    ...fields, message: { role: "assistant", model, content: [{ type: "text", text: "Done." }] } });
  const file = transcript(dir, "claude", id, [...claudeLines, reply("first", "claude-sonnet-4-6"),
    reply("sidechain", "claude-haiku-4-5", { isSidechain: true }), reply("failed", "<synthetic>")]);
  assert.deepEqual(await settings(`/api/conversations/claude/${id}`), { model: "claude-sonnet-4-6", effort: null, lastUsed: true });
  appendFileSync(file, JSON.stringify(reply("next", "claude-opus-4-8")) + "\n");
  assert.deepEqual(await settings(`/api/conversations/claude/${id}`), { model: "claude-opus-4-8", effort: null, lastUsed: true });
  // Without any reply that names a model, nothing reports one.
  const bare = randomUUID();
  transcript(dir, "claude", bare, claudeLines);
  assert.deepEqual(await settings(`/api/conversations/claude/${bare}`), { model: null, effort: null });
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

test("a hapi replacement id is recorded even if the message fails, and a native Claude attachment cannot resume through hapi", async (t) => {
  const { hapi, post } = await setup(t);
  const log = t.mock.method(console, "info", () => {});
  const missing = randomUUID();
  assert.equal((await post(`/api/conversations/claude/${missing}/messages`, { text: "Private message.", requestId: randomUUID() })).status, 502);
  const refused = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(refused, { at: refused.at, event: "session-send", targetSessionId: missing, method: "none", resultingSessionId: null, outcome: "refused" });
  hapi.behaviour.session.old = runningSession("old", { active: false });
  hapi.behaviour.messageStatus = 409;
  const failed = await post("/api/sessions/old/messages", { text: "Private message." });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).sessionId, "resumed-old");
  const receipt = JSON.parse(log.mock.calls.at(-1)!.arguments[0]);
  assert.deepEqual(receipt, { at: receipt.at, event: "session-send", targetSessionId: "old", method: "hapi-resume", resultingSessionId: "resumed-old", outcome: "unconfirmed" });
  hapi.behaviour.session.old.metadata = { claudeLiveAttachment: true, claudeSessionId: randomUUID() };
  const count = hapi.calls.length;
  assert.equal((await post("/api/sessions/old/messages", { text: "Private message." })).status, 409);
  assert.deepEqual(hapi.calls.slice(count).map((call) => call.path), ["/api/sessions/old"]);
});

test("a file goes to the resumed session and only hapi supplies its path", async (t) => {
  const { hapi, post, request } = await setup(t);
  hapi.behaviour.session["old"] = runningSession("old", { active: false, permissionMode: "plan" });
  const text = "  Check this picture.\n", filename = "<example>.png", mimeType = "image/png";
  const bytes = Buffer.alloc(300 * 1024, 0x80), content = bytes.toString("base64");
  const response = await post("/api/sessions/old/messages", { text, files: [{ filename, mimeType, content, path: "/ignored", size: 1 }] });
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
  assert.deepEqual(snapshot.session.attachmentLimits, { files: 10, fileBytes: 8 * 1024 * 1024, messageBytes: 32 * 1024 * 1024 });
});

test("several files go to hapi as one message, in order, and a failed upload sends nothing", async (t) => {
  const { hapi, post } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  const path = "/api/sessions/s-1/messages", names = ["one.png", "two.txt", "three.pdf"];
  const files = names.map((filename) => ({ filename, mimeType: "application/octet-stream", content: "YQ==" }));
  hapi.behaviour.upload = (index: number) => ({ success: true, path: `/uploads/${index}` });
  assert.equal((await post(path, { text: "All three", files })).status, 200);
  const sent = hapi.calls.filter((c) => c.path.startsWith(path.replace("/messages", "/")));
  assert.deepEqual(sent.map((c) => c.path.split("/").at(-1)), ["upload", "upload", "upload", "messages"]);
  assert.deepEqual(sent.at(-1)!.body.attachments.map((a: any) => [a.filename, a.path]),
    [["one.png", "/uploads/1"], ["two.txt", "/uploads/2"], ["three.pdf", "/uploads/3"]]);
  assert.equal(sent.at(-1)!.body.text, "All three");

  // The second upload fails: no message, and the first upload is deleted.
  hapi.behaviour.uploads = 0;
  hapi.behaviour.upload = (index: number) => index === 2 ? { success: false } : { success: true, path: `/uploads/${index}` };
  const before = hapi.calls.length;
  assert.equal((await post(path, { text: "keep this", files })).status, 502);
  assert.deepEqual(hapi.calls.slice(before).filter((c) => c.path !== "/api/auth" && c.body).map((c) => [c.path.split("/").at(-1), c.body.path]),
    [["upload", undefined], ["upload", undefined], ["delete", "/uploads/1"]]);

  // A refused message deletes every upload.
  hapi.behaviour.uploads = 0;
  hapi.behaviour.upload = (index: number) => ({ success: true, path: `/uploads/${index}` });
  hapi.behaviour.messageStatus = 409;
  assert.equal((await post(path, { files })).status, 502);
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/upload/delete")).slice(-3).map((c) => c.body.path).sort(),
    ["/uploads/1", "/uploads/2", "/uploads/3"]);
});

test("blank captions send the attachment alone, and blank text alone sends nothing", async (t) => {
  const { hapi, post } = await setup(t);
  hapi.behaviour.session["s-1"] = runningSession("s-1");
  const path = "/api/sessions/s-1/messages", file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  for (const text of ["", " ", "\n", " \t\n "]) {
    assert.equal((await post(path, { text, files: [file] })).status, 200);
    const sent = hapi.calls.at(-1)!;
    assert.equal(sent.path, path);
    assert.equal(sent.body.text, "");
    assert.equal(sent.body.attachments[0].filename, file.filename);
    const before = hapi.calls.length;
    assert.equal((await post(path, { text })).status, 400);
    assert.equal(hapi.calls.length, before);
  }
});

test("a Codex message's files are saved privately and named by path, an image also sent as one", async (t) => {
  const { codex, post, dir } = await setup(t);
  const id = randomUUID(), files = [{ filename: "notes.txt", mimeType: "text/plain", content: "YQ==" }, { filename: "shot.png", mimeType: "image/png", content: "YQ==" }];
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { files, requestId: randomUUID() })).status, 200);
  const [text, image] = codex.calls.find((call) => call.method === "turn/start")!.params.input;
  const paths = [...text.text.matchAll(/ at (".*")/g)].map((match) => JSON.parse(match[1]));
  assert.equal(paths.length, 2);
  assert.ok(paths.every((path: string) => path.startsWith(join(dir, "data", "codex-attachments") + "/")));
  assert.match(text.text, /^Attached file "notes.txt" at .*\nAttached file "shot.png" at .*$/);
  assert.deepEqual(image, { type: "localImage", path: paths[1] });
});

test("invalid files are refused before any session action", async (t) => {
  const { hapi, post } = await setup(t);
  const file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  const path = "/api/sessions/stopped/messages";
  for (const invalid of [null, { path: "/from-client" }, { ...file, filename: "../photo.png" }, { ...file, mimeType: "bad" },
    { ...file, content: "" }, { ...file, content: "==YQ" }])
    assert.equal((await post(path, { text: "caption", files: [file, invalid] })).status, 400);
  assert.equal((await post(path, { text: "caption", files: file })).status, 400);
  assert.equal((await post(path, { files: Array(11).fill(file) })).status, 400);
  // A page from before several files is told to reload instead of sending the caption alone.
  assert.match((await (await post(path, { text: "caption", file })).json()).error, /out of date/);
  const mebibytes = (n: number) => Buffer.alloc(n * 1024 * 1024).toString("base64");
  assert.equal((await post(path, { files: [{ ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") }] })).status, 413);
  // 32 MiB and 100 KiB fits the body limit but not the message's total.
  const over = [...Array(4).fill({ ...file, content: mebibytes(8) }), { ...file, content: Buffer.alloc(100 * 1024).toString("base64") }];
  const refused = await post(path, { files: over });
  assert.equal(refused.status, 413);
  assert.match((await refused.json()).error, /32 MiB in all/);
  assert.equal((await post(path, { files: Array(10).fill({ ...file, content: mebibytes(5) }) })).status, 413, "over the body limit");
  assert.equal((await post(path, { files: [file] }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(path, { files: [file] }, { "Content-Type": "text/plain" })).status, 403);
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

test("a Codex conversation's settings come from its rollout, and a change goes to Codex for the conversation", async (t) => {
  const { codex, request, post, dir } = await setup(t);
  const id = randomUUID();
  transcript(dir, "codex", id, [...codexLines(id), { timestamp: at(5), type: "turn_context", payload: { model: "gpt-5-codex", effort: "low",
    approval_policy: "never", approvals_reviewer: "user", sandbox_policy: { type: "read-only" } } }]);
  const snapshot = async () => (await (await request(`/api/conversations/codex/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).session;
  await snapshot();
  const session = await snapshot();
  assert.deepEqual([session.model, session.effort, session.permissionMode, session.choices.efforts], ["gpt-5-codex", "low", "read-only", ["low", "high"]]);
  assert.equal(codex.commands().filter((command) => command === "app-server").length, 1, "the model list is kept");
  codex.answers["thread/settings/update"] = () => ({});
  assert.equal((await post(`/api/conversations/codex/${id}/settings`, { effort: "high" })).status, 200);
  assert.deepEqual(codex.calls.filter((call) => call.method !== "thread/loaded/list").slice(-2).map((call) => [call.method, call.params]), [
    ["thread/resume", { threadId: id, excludeTurns: true, approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" }],
    ["thread/settings/update", { threadId: id, effort: "high" }]]);
  assert.equal((await post(`/api/conversations/codex/${id}/settings`, { permissionMode: "plan" })).status, 400);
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
  const sent = () => hapi.calls.filter(call => call.path.startsWith(wire)).length;
  session.agentState.requests[requestId].tool = "Bash";
  assert.equal((await post(path, { text: "yes" })).status, 409);
  delete session.agentState.requests[requestId];
  assert.equal((await post(path, { dismiss: true })).status, 409);
  assert.equal(sent(), 3);
  assert.ok(!(await snapshot()).some((b: any) => b.approval?.followUp));
});

test("a Codex conversation's open follow-up question takes a reply in Codex's own form, or is set aside on dismissal", async (t) => {
  const { codex, request, post, dir } = await setup(t);
  const id = randomUUID(), file = transcript(dir, "codex", id, [...codexLines(id), { timestamp: at(5), type: "event_msg", payload: { type: "item_completed",
    item: { type: "AgentMessage", id: "m1", delivery: "async", questions: [{ title: "Which action?", options: ["Keep working"] }, { title: "Rename it?" }] } } },
    { timestamp: at(5), type: "event_msg", payload: { type: "task_complete" } }]);
  const questions = async () => (await (await request(`/api/conversations/codex/${id}`)).json());
  const first = JSON.stringify(["request_user_input_async", "m1", 0]), second = JSON.stringify(["request_user_input_async", "m1", 1]);
  // The sidebar reads the same rule as the page.
  const row = async () => (await (await request("/api/sessions")).json()).groups.flatMap((group: any) => group.sessions)
    .find((listed: any) => listed.conversation?.id === id);
  const { session, blocks } = await questions();
  assert.deepEqual([session.status, session.asking], ["waiting", true]);
  assert.deepEqual([(await row()).status, (await row()).asking], ["waiting", true]);
  assert.deepEqual(blocks.filter((block: any) => block.approval?.followUp).map((block: any) => block.approval),
    [{ requestId: first, state: "pending", question: true, followUp: { id: first, text: "Which action?", options: [{ label: "Keep working" }] } },
      { requestId: second, state: "pending", question: true, followUp: { id: second, text: "Rename it?", options: [] } }]);
  const path = (question: string) => `/api/conversations/codex/${id}/questions/${encodeURIComponent(question)}`;
  assert.equal((await post(path(first), { text: "Keep working" })).status, 200);
  const reply = codex.calls.find((call) => call.method === "turn/start")!.params.input[0].text;
  assert.equal(reply, `<send_user_message_question_reply>\n${JSON.stringify([{ answer: "Keep working", question: "Which action?", questionItemId: first }])}\n</send_user_message_question_reply>`);
  appendFileSync(file, JSON.stringify(codexItem(6, "UserMessage", reply)) + "\n");
  assert.equal((await post(path(second), { dismiss: true })).status, 200);
  const after = await questions();
  assert.ok(!after.blocks.some((block: any) => block.approval?.followUp));
  assert.notEqual(after.session.asking, true);
  assert.deepEqual([(await row()).status, (await row()).asking], [after.session.status, after.session.asking]);
  assert.equal(after.blocks.findLast((block: any) => block.kind === "user").text, "Keep working");
  for (const gone of [first, second, "other"]) assert.equal((await post(path(gone), { text: "yes" })).status, 409);
  assert.equal(codex.calls.filter((call) => call.method === "turn/start").length, 1);
});

test("a hapi permission shows in its tool's usual form only when it carries nothing more, else as its whole input", () => {
  const approvalOf = (tool: string, input: object) => {
    const step = toBlocks([], { requests: { p: { tool, arguments: input, createdAt: 1 } } }, { agent: "claude", folder: "/repo" }).blocks.at(-1);
    assert.ok(step?.kind === "step");
    return step.approval;
  };
  assert.equal(approvalOf("Bash", { command: "ls", description: "List", run_in_background: false })?.asks, "ls");
  for (const input of [{ command: "ls", dangerouslyDisableSandbox: true }, { command: ["sh", "-c", "rm -rf a b"] },
    { file_path: "/repo/a.ts", old_string: "a", new_string: "b", replace_all: true }])
    assert.equal(approvalOf(input.command ? "Bash" : "Edit", input)?.asks, JSON.stringify(input, null, 2));
  assert.deepEqual(approvalOf("Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }), { requestId: "p", state: "pending" });
  assert.equal(approvalOf("CodexPatch", { message: "Apply it", grantRoot: "/" })?.unreadable, "The changes it asks to make cannot be shown here in full.");
  // Each change must be one the diff shows whole: a moved file is shown as the whole input.
  const moved = { changes: { "/repo/a.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n", move_path: "/repo/z.ts" } } };
  assert.equal(approvalOf("CodexPatch", moved)?.asks, JSON.stringify(moved, null, 2));
});

test("a Codex approval the screen cannot show in full is refused at the route, and can still be denied", async (t) => {
  const { codex, post, request, dir } = await setup(t);
  const id = randomUUID();
  transcript(dir, "codex", id, codexLines(id));
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Go", requestId: randomUUID() })).status, 200);
  const native = codex.ask("item/fileChange/requestApproval", { threadId: id, turnId: "turn-1", itemId: "call-1", startedAtMs: 5 });
  const snapshot = async () => (await (await request(`/api/conversations/codex/${id}`)).json());
  let approval: any;
  for (let tries = 0; tries < 300 && !approval; tries++) {
    approval = (await snapshot()).blocks.find((block: any) => block.approval)?.approval;
    if (!approval) await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(approval.unreadable, "The changes it asks to make cannot be shown here in full.");
  const path = `/api/conversations/codex/${id}/approvals/${approval.requestId}`;
  const refused = await post(path, { decision: "approve" });
  assert.deepEqual([refused.status, (await refused.json()).error], [409, "This approval can only be denied here: The changes it asks to make cannot be shown here in full."]);
  assert.equal(codex.responses.length, 0);
  assert.equal((await post(path, { decision: "deny" })).status, 200);
  for (let tries = 0; tries < 300 && !codex.responses.length; tries++) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(codex.responses, [{ id: native, result: { decision: "decline" } }]);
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

test("an approval Codex asks a followed conversation shows on its step, and only the user's answer reaches Codex; stop interrupts", async (t) => {
  const { codex, request, post, dir } = await setup(t);
  const id = randomUUID();
  transcript(dir, "codex", id, [...codexLines(id), { timestamp: at(5), type: "response_item",
    payload: { type: "function_call", call_id: "call-run", name: "shell_command", arguments: JSON.stringify({ command: "rm -r build" }) } }]);
  const snapshot = async () => (await (await request(`/api/conversations/codex/${id}`)).json());
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Clean up.", requestId: randomUUID() })).status, 200);
  const native = codex.ask("item/commandExecution/requestApproval", { threadId: id, turnId: "turn-2", itemId: "call-run", startedAtMs: 7, command: "rm -r build" });
  codex.notify("thread/status/changed", { threadId: id, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  let step: any;
  for (let tries = 0; !step?.approval && tries < 200; tries++) {
    await new Promise((done) => setTimeout(done, 10));
    step = (await snapshot()).blocks.find((block: any) => block.id === "call-run");
  }
  assert.equal(step.approval.state, "pending");
  assert.equal((await snapshot()).session.status, "waiting");
  const answer = (decision: string) => post(`/api/conversations/codex/${id}/approvals/${step.approval.requestId}`, { decision });
  assert.equal((await answer("always")).status, 400);
  assert.equal((await answer("approve")).status, 200);
  for (let tries = 0; !codex.responses.length && tries < 200; tries++) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(codex.responses, [{ id: native, result: { decision: "accept" } }]);
  assert.equal((await answer("deny")).status, 409);

  codex.answers["thread/loaded/list"] = () => ({ data: [id], nextCursor: null });
  codex.answers["thread/turns/list"] = () => ({ data: [{ id: "turn-2", status: "inProgress" }] });
  codex.answers["turn/interrupt"] = () => ({});
  assert.equal((await post(`/api/conversations/codex/${id}/stop`, {})).status, 200);
  assert.deepEqual(codex.calls.at(-1), { method: "turn/interrupt", params: { threadId: id, turnId: "turn-2" } });
});

test("a Codex conversation no Codex program has loads in the policy its rollout recorded, else its workspace's mode, and never a looser one", async (t) => {
  const { codex, post, request, dir } = await setup(t, (base) => [{ ...gitTarget(base), agents: ["codex"], permissionMode: "read-only" }]);
  const resumed = () => codex.calls.filter((call) => call.method === "thread/resume").at(-1)!.params;
  const send = (id: string) => post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: randomUUID() });
  const conversation = (folder: string, settings: object[] = []) => {
    const id = randomUUID(), lines = codexLines(id);
    lines[0] = { ...lines[0], payload: { ...lines[0].payload, cwd: folder } };
    transcript(dir, "codex", id, [...lines, ...settings]);
    return id;
  };
  const applied = (settings: object) => ({ timestamp: at(5), type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: settings } });

  // No settings recorded: the workspace's own mode.
  assert.equal((await send(conversation(join(dir, "repo")))).status, 200);
  assert.deepEqual(resumed(), { threadId: resumed().threadId, excludeTurns: true, approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" });
  // Recorded settings go back as recorded, in a mode this app has no name for too.
  assert.equal((await send(conversation(join(dir, "repo"), [{ timestamp: at(5), type: "turn_context", payload: { approval_policy: "untrusted",
    approvals_reviewer: "user", sandbox_policy: { type: "workspace-write" } } }]))).status, 200);
  assert.deepEqual([resumed().approvalPolicy, resumed().sandbox, resumed().approvalsReviewer], ["untrusted", "workspace-write", "user"]);
  // A managed profile that reads the whole file system loads read-only, the strictest sandbox it allows.
  const managed = { type: "managed", file_system: { type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }] } };
  assert.equal((await send(conversation("/srv/example/notes", [applied({ approval_policy: "on-request", approvals_reviewer: "auto_review", permission_profile: managed })]))).status, 200);
  assert.deepEqual([resumed().approvalPolicy, resumed().sandbox, resumed().approvalsReviewer], ["on-request", "read-only", "auto_review"]);
  // One that may also write the project loads read-only too, and the header names no mode for it.
  const writable = conversation("/srv/example/notes", [applied({ approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "managed",
    file_system: { type: "restricted", entries: [...managed.file_system.entries, { path: { type: "special", value: { kind: "project_roots" } }, access: "write" }] } } })]);
  assert.equal((await (await request(`/api/conversations/codex/${writable}`)).json()).session.permissionMode, null);
  assert.equal((await send(writable)).status, 200);
  assert.deepEqual([resumed().approvalPolicy, resumed().sandbox], ["never", "read-only"]);

  // One this app cannot place is refused before Codex loads it, and a chosen mode loads it in that mode instead.
  const unplaced = conversation("/srv/example/notes", [applied({ approval_policy: "on-request", permission_profile: { type: "managed", file_system: { type: "restricted", entries: [] } } })]);
  const count = codex.calls.filter((call) => call.method === "thread/resume").length;
  const refused = await send(unplaced);
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /cannot tell which sandbox Codex last gave this conversation\. Choose a permission mode for it first/);
  assert.equal(codex.calls.filter((call) => call.method === "thread/resume").length, count);
  codex.answers["thread/settings/update"] = () => ({});
  assert.equal((await post(`/api/conversations/codex/${unplaced}/settings`, { permissionMode: "default" })).status, 200);
  assert.deepEqual([resumed().threadId, resumed().approvalPolicy, resumed().sandbox], [unplaced, "on-request", "workspace-write"]);
});

test("a Codex send that ends before Codex was asked to take the message says it was not sent", async (t) => {
  const { codex, post, dir } = await setup(t);
  const id = randomUUID();
  transcript(dir, "codex", id, codexLines(id));
  codex.answers["thread/resume"] = () => { throw "close"; };
  const failed = await post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: randomUUID() });
  const body = await failed.json();
  assert.equal(failed.status, 502);
  assert.doesNotMatch(body.error, /did not confirm/);
  assert.match(body.error, /^The message was not sent/);
  assert.equal(codex.calls.filter((call) => call.method === "turn/start").length, 0);
});
