import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { toBlocks } from "../src/conversation.ts";
import { MAX_REQUEST } from "../src/relay.ts";
import { at, claudeAgents, claudeLines, codexLines, gitTarget, recentConversation, said, secrets, setup, standInDaemon, transcript } from "./fixture.ts";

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
      : { timestamp: at(5), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
          content: [{ type: "output_text", text: "Done again." }] } });
    const next = await position();
    assert.ok(next > first);
    append({ timestamp: at(6), type: "event_msg", payload: { type: "task_complete" } });
    assert.equal(await position(), next);
  }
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

test("an unreachable, missing or ambiguous Claude worker cannot start a replacement or take a message", async (t) => {
  const { post, dir } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8);
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const worker = { id: short, sessionId: id, kind: "background", pid: process.pid, status: "idle" };
  const send = () => post(`/api/conversations/claude/${id}/messages`, { text: "Keep this draft.", requestId: randomUUID() });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  assert.equal((await post(`/api/conversations/claude/${id}/messages`, { text: "Missing request ID." })).status, 400);
  writeFileSync(claudeAgents.list, JSON.stringify([worker]));
  assert.match((await (await send()).json()).error, /daemon could not deliver/);
  const config = join(dir, "claude");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key");
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  const pending = { id: short, sessionId: short + randomUUID().slice(8), kind: "background" };
  for (const [roster, reason] of [
    [[worker, pending], /uniquely identify/], [[pending, worker], /uniquely identify/],
    [[worker, { ...pending, sessionId: id, id: "other" }], /uniquely identify/],
    [[], /No running worker/], [[{ ...worker, pid: 0 }], /No running worker/],
    [[{ ...worker, pid: -1 }], /No running worker/],
    [[{ ...worker, pid: undefined }], /No running worker/],
    [[{ ...worker, kind: "interactive" }], /run \/bg/],
    [[{ ...worker, kind: "interactive" }, worker], /uniquely identify/],
    [[worker, { ...worker, kind: "interactive" }], /uniquely identify/],
    [[{ ...worker, id: "other" }], /uniquely identify/],
    [[worker, { ...worker, sessionId: short + randomUUID().slice(8) }], /uniquely identify/],
  ] as const) {
    writeFileSync(claudeAgents.list, JSON.stringify(roster));
    const refused = await send();
    assert.equal(daemon.requests.length, 0);
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, reason);
    assert.deepEqual(claudeAgents.ran(), []);
  }
});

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
  const send = async (text: string, requestId = randomUUID()) => {
    const response = await post(`/api/conversations/claude/${id}/messages`, { text, requestId });
    return [response.status, await response.json()];
  };
  const ok = { ok: true, op: "reply" };

  const log = t.mock.method(console, "info", () => {});
  const receipts = () => log.mock.calls.map(({ arguments: args }) => JSON.parse(args[0]));
  // Working: one reply line with the exact text, read at its next pause. No command runs.
  listed("busy");
  daemon.answer(ok);
  assert.deepEqual(await send("  Also check logout.\n"), [200, { status: "queued" }]);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "  Also check logout.\n", auth: key, nextTurn: true }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(receipts(), [{ at: receipts()[0].at, event: "session-send", targetSessionId: id, method: "socket", resultingSessionId: id, outcome: "queued" }]);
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
  const logged = receipts().length;
  assert.deepEqual(receipts().at(-1), { at: receipts().at(-1).at, event: "session-send", targetSessionId: id, method: "socket", resultingSessionId: null, outcome: "unconfirmed" });
  assert.equal((await reply(uncertain)).status, 502);
  assert.equal(receipts().length, logged);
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
  daemon.answer(() => { writeFileSync(claudeAgents.list, "[]"); return { ok: false, code: "ERESPAWNING" }; }, ok);
  assert.equal((await send("Wait for the original worker."))[0], 502);
  assert.equal(daemon.requests.splice(0).length, 1);
  listed("idle");
  // A daemon can lose a job while its worker still runs. A send must never launch a copy.
  daemon.answer({ ok: false, code: "ENOJOB" });
  assert.equal((await send("Keep the original."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(JSON.parse(readFileSync(claudeAgents.list, "utf8")).map((worker: any) => worker.sessionId), [id]);
  // Even if the worker disappears during delivery, a send cannot wake a new worker.
  daemon.answer(() => { writeFileSync(claudeAgents.list, "[]"); return { ok: false, code: "ENOJOB" }; });
  assert.equal((await send("Wake."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  listed("busy");
  daemon.answer({ ok: false, code: "EAUTH" });
  assert.equal((await send("More."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  // Taken but not answered: it may have arrived, so nothing sends it again.
  listed("idle");
  daemon.answer(null);
  const [unconfirmed, { error: notConfirmed }] = await send("Maybe.");
  assert.equal(unconfirmed, 502);
  assert.match(notConfirmed, /Claude Code did not confirm it; check the conversation before sending again/);
  assert.deepEqual(claudeAgents.ran(), []);
  daemon.requests.splice(0);

  // A code alone cannot establish whether the daemon accepted the line.
  for (const acknowledgement of [{ code: "ESTARTING" }, { ok: "false", code: "ERESPAWNING" }]) {
    const requestId = randomUUID();
    daemon.answer(acknowledgement, ok);
    const result = await send("No replay.", requestId);
    assert.equal(daemon.requests.length, 1);
    assert.equal(result[0], 502);
    assert.match(result[1].error, /did not confirm/);
    assert.equal(receipts().at(-1).outcome, "unconfirmed");
    assert.deepEqual(await send("No replay.", requestId), result);
    assert.equal(daemon.requests.splice(0).length, 1);
  }

  // Commands are refused before anything is sent.
  for (const text of ["/compact", "!ls", "  /compact", "\n!ls"]) assert.deepEqual(await send(text), [400, { error: "Type commands in its terminal." }]);
  assert.deepEqual([daemon.requests, claudeAgents.ran()], [[], []]);
  assert.ok(seen.every((body) => !body.includes(key)));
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
    assert.equal(session.hapiUrl, "https://hapi.test/sessions/hapi-id");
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
    contextUsed: snapshot.session.contextUsed, hapiUrl: "https://hapi.test/sessions/s-1", canSend: true, maxAttachmentBytes: 8 * 1024 * 1024 });
  assert.ok(choices.models.some((model: { id: string }) => model.id === "sonnet"));
  assert.ok(choices.permissionModes.some((mode: { id: string }) => mode.id === "default"));
  assert.deepEqual([snapshot.blocks.length, snapshot.before], [4, null]);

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

test("invalid files are refused before any session action", async (t) => {
  const { hapi, post } = await setup(t);
  const file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  const path = "/api/sessions/stopped/messages";
  for (const invalid of [null, { path: "/from-client" }, { ...file, filename: "../photo.png" }, { ...file, mimeType: "bad" },
    { ...file, content: "" }, { ...file, content: "==YQ" }])
    assert.equal((await post(path, { text: "caption", file: invalid })).status, 400);
  assert.equal((await post(path, { file: { ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") } })).status, 413);
  assert.equal((await post(path, { file }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(path, { file }, { "Content-Type": "text/plain" })).status, 403);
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

test("Resume and send resumes a stopped Claude Code conversation without the message, then delivers only to its worker", async (t) => {
  const { dir, hapi, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  t.mock.method(console, "info", () => {});
  claudeAgents.ran();
  const send = async (text: string, fields: object = {}, requestId = randomUUID()) => {
    const response = await post(`${path}/messages`, { text, requestId, ...fields });
    return [response.status, await response.json()];
  };
  const delivered = () => daemon.requests.splice(0).map((line) => [line.short, line.text]);
  const snapshot = async () => (await (await request(path)).json()).session;
  const resumeCall = { cwd: dir, args: ["--bg", "--resume", id] };
  assert.equal((await snapshot()).status, "stopped");

  // Only `true`, and never with a reply to a question.
  for (const fields of [{ resume: "yes" }, { resume: false }, { resume: true, answerTo: "a".repeat(64) }])
    assert.equal((await send("Go on.", fields))[0], 400);
  assert.deepEqual(claudeAgents.ran(), []);

  // The resume carries no message. The message goes through the socket to the worker the resume confirmed.
  daemon.answer({ ok: true, op: "reply" });
  assert.deepEqual(await send("Go on.", { resume: true }), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), [resumeCall]);
  assert.deepEqual(delivered(), [[short, "Go on."]]);
  assert.equal((await snapshot()).status, "idle");
  assert.equal(hapi.calls.filter((call) => call.path !== "/api/auth").length, 0);
  // A listed worker is left as it is.
  assert.deepEqual(await send("And then?", { resume: true }), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "And then?"]]);

  // Resumed, but the daemon refuses delivery: the draft's retry, now to a running worker, just delivers.
  assert.equal((await post(`${path}/stop`, {})).status, 200);
  claudeAgents.ran();
  daemon.answer({ ok: false, code: "ENOJOB" }, { ok: true, op: "reply" });
  const requestId = randomUUID();
  const [status, refused] = await send("Retry me.", { resume: true }, requestId);
  assert.equal(status, 502);
  assert.match(refused.error, /daemon could not deliver/);
  assert.deepEqual(claudeAgents.ran(), [resumeCall]);
  assert.equal((await snapshot()).status, "idle");
  assert.deepEqual(delivered(), [[short, "Retry me."]]);
  assert.deepEqual(await send("Retry me.", {}, requestId), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "Retry me."]]);

  // Listed with a process that is gone, it may still run, so Claude Code answers the resume with a copy. Nothing is sent.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: 99_999_999 }]));
  const [copyStatus, copied] = await send("Not to a copy.", { resume: true });
  assert.equal(copyStatus, 502);
  assert.match(copied.error, /started a copy/);
  assert.deepEqual(delivered(), []);
});

test("Resume runs a stopped Claude Code conversation under its own id without a message, and only a send delivers", async (t) => {
  const { dir, hapi, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  t.mock.method(console, "info", () => {});
  claudeAgents.ran();
  const snapshot = async () => (await (await request(path)).json()).session;
  assert.equal((await snapshot()).status, "stopped");

  for (const [response, status] of [
    [await post(`/api/conversations/codex/${id}/resume`, {}), 400],
    [await post(`/api/conversations/claude/${randomUUID()}/resume`, {}), 404],
    [await post(`${path}/resume`, {}, { "Sec-Fetch-Site": "cross-site" }), 403],
    [await request(`${path}/resume`, { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } }), 403],
  ] as const) assert.equal(response.status, status);
  assert.deepEqual(claudeAgents.ran(), []);

  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { ok: true });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.equal((await snapshot()).status, "idle");
  assert.equal(daemon.requests.length, 0);
  // A listed worker is left as it is.
  assert.equal((await post(`${path}/resume`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.equal(hapi.calls.filter((call) => call.path !== "/api/auth").length, 0);

  daemon.answer({ ok: true, op: "reply" });
  assert.deepEqual(await (await post(`${path}/messages`, { text: "Go on.", requestId: randomUUID() })).json(), { status: "sent" });
  assert.deepEqual(daemon.requests.map((line) => [line.short, line.text]), [[short, "Go on."]]);

  // Listed with a process that is gone, it may still run, so Claude Code answers a resume with a copy, which is refused.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: 99_999_999 }]));
  const copied = await post(`${path}/resume`, {});
  assert.equal(copied.status, 502);
  assert.match((await copied.json()).error, /started a copy/);
});

test("Resume and send looks again at a job listed without a process, resumes a parked one, and sends only to the worker it confirmed", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  t.mock.method(console, "info", () => {});
  const send = async (text: string, requestId = randomUUID()) => {
    const response = await post(`${path}/messages`, { text, requestId, resume: true });
    return [response.status, await response.json()];
  };
  const delivered = () => daemon.requests.splice(0).map((line) => [line.short, line.text]);
  const listed = (fields: object) => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, sessionId: id, kind: "background", status: "idle", ...fields }]));
  claudeAgents.ran();

  // Listed without a process id, the job may be starting: one more look finds its worker, and nothing is started.
  listed({ late: true });
  assert.deepEqual(await send("Wait for it."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "Wait for it."]]);

  // The worker changed after the resume confirmed one: nothing is sent, and the draft's retry goes to the new one.
  listed({ pid: process.pid, nextPid: process.ppid });
  const requestId = randomUUID();
  const [changedStatus, changed] = await send("Only to the confirmed worker.", requestId);
  assert.equal(changedStatus, 502);
  assert.match(changed.error, /worker .*changed/);
  assert.deepEqual(delivered(), []);
  assert.deepEqual(await send("Only to the confirmed worker.", requestId), [200, { status: "sent" }]);
  assert.deepEqual(delivered(), [[short, "Only to the confirmed worker."]]);

  // A resume that exits with an error is not confirmed, even when it printed the conversation's id.
  writeFileSync(claudeAgents.list, "[]");
  writeFileSync(join(dir, "bg-fails"), "");
  const [failedStatus, failed] = await send("Not after a failed resume.");
  assert.equal(failedStatus, 502);
  assert.match(failed.error, /exited with an error/);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(delivered(), []);
  // A failed exit that started a copy still names the copy, so the user can stop it.
  listed({ pid: 99_999_999 });
  assert.match((await send("Not to a failed copy."))[1].error, /started a copy/);
  assert.deepEqual(delivered(), []);
  unlinkSync(join(dir, "bg-fails"));
  claudeAgents.ran();

  // Still without a process id on the second look, as Claude Code lists a stopped job: it is parked, so it resumes.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", state: "blocked",
    startedAt: Date.now() - 86_400_000 }]));
  assert.deepEqual(await send("Wake the parked job."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(delivered(), [[short, "Wake the parked job."]]);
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
