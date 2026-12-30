import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ATTACHMENT_LIMITS as attachmentLimits } from "../src/attachments.ts";
import type { Target } from "../src/config.ts";
import { MAX_REQUEST } from "../src/relay.ts";
import { at, claudeAgents, claudeLines, codexItem, codexLines, gitTarget, recentConversation, said, setup, transcript, inFolder } from "./fixture.ts";
import { StandInError } from "./codex-stand-in.ts";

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
  assert.deepEqual([session.status, session.cannotSend], ["blocked", undefined]);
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

test("another app stops only the sessions it started, also after a restart, while a workspace lists it", async (t) => {
  let repo!: Target;
  const { codex, post, dir, restart } = await setup(t, (dir) => {
    repo = { ...gitTarget(dir), agents: ["claude", "codex"], startApps: ["cards", "other-app"] };
    return [repo];
  });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const start = async (fields: object) => {
    const response = await post("/api/sessions", { targetId: "repo", agent: "claude", worktree: join(dir, "repo"), text: "Draw it.", permissionMode: "auto", ...fields });
    assert.equal(response.status, 200);
    return (await response.json()).id as string;
  };
  const stop = async (id: string, body: object, agent = "claude") => {
    const response = await post(`/api/conversations/${agent}/${id}/stop`, body);
    return [response.status, await response.json()];
  };
  const own = await start({ caller: "cards" }), second = await start({ caller: "cards" }), theirs = await start({ caller: "other-app" }), users = await start({});
  claudeAgents.ran();
  const notStarted = [400, { error: "This app did not start this session." }], notListed = [400, { error: "No workspace lists this app in startApps." }];
  assert.deepEqual(await stop(users, { caller: "cards" }), notStarted);
  assert.deepEqual(await stop(theirs, { caller: "cards" }), notStarted);
  assert.deepEqual(await stop(own, { caller: "cards" }, "codex"), notStarted);
  for (const caller of ["Cards", "", 7, null]) assert.deepEqual(await stop(own, { caller }), notListed, String(caller));
  assert.deepEqual([claudeAgents.ran(), codex.calls], [[], []]);

  restart();
  assert.deepEqual(await stop(own, { caller: "cards" }), [200, { ok: true }]);
  assert.deepEqual(claudeAgents.ran().map((run) => run.args), [["stop", own.slice(0, 8)]]);
  // Once no workspace lists the app, it stops nothing, and the user still can.
  delete repo.startApps;
  assert.deepEqual(await stop(second, { caller: "cards" }), notListed);
  assert.deepEqual(claudeAgents.ran(), []);
  for (const id of [second, theirs, users]) assert.deepEqual(await stop(id, {}), [200, { ok: true }]);
  assert.deepEqual(claudeAgents.ran().map((run) => run.args[1]), [second, theirs, users].map((id) => id.slice(0, 8)));
});

test("unread positions follow readable replies for Claude Code and Codex", async (t) => {
  const { request, dir } = await setup(t);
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
  const { codex, post, dir } = await setup(t);
  // Longer than the agent's draft limit: the screen bounds typed text only by the body limit.
  const codexId = "88888888-8888-4888-8888-888888888888", text = "  Also check the logout path.\n\n" + "x".repeat(MAX_REQUEST), requestId = randomUUID();
  transcript(dir, "codex", codexId, inFolder(codexLines(codexId), dir));
  assert.deepEqual(await (await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId })).json(), {});
  const sent = codex.calls.filter((call) => call.method.startsWith("thread/") || call.method.startsWith("turn/"));
  assert.deepEqual(sent.map((call) => [call.method, call.params]), [
    ["thread/loaded/list", { cursor: null, limit: 200 }],
    ["thread/resume", { threadId: codexId, excludeTurns: true, approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" }],
    ["turn/start", { threadId: codexId, clientUserMessageId: requestId, input: [{ type: "text", text, text_elements: [] }] }],
  ]);
  // A refusal keeps the draft with Codex's reason; a send without its request id is refused before Codex.
  codex.answers["turn/start"] = () => { throw new StandInError("thread is archived"); };
  const refused = await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId: randomUUID() });
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "The message was not sent: thread is archived." }]);
  assert.equal((await post(`/api/conversations/codex/${codexId}/messages`, { text })).status, 400);
  // A send Codex may have taken without confirming it is never reported as not sent: Codex would keep a second copy.
  codex.answers["turn/start"] = () => { throw "close"; };
  const unclear = await post(`/api/conversations/codex/${codexId}/messages`, { text, requestId: randomUUID() });
  assert.deepEqual([unclear.status, await unclear.json()],
    [502, { error: "Codex did not confirm the message (the connection to Codex closed). Check the conversation before sending it again.", unconfirmed: true }]);
});

test("a conversation snapshot has its header and blocks, and an unknown one is not found", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID();
  transcript(dir, "claude", id, claudeLines);
  const snapshot = await (await request(`/api/conversations/claude/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { choices, ...header } = snapshot.session;
  assert.ok(header.replyRevision > 0);
  assert.deepEqual(header, { replyRevision: header.replyRevision, conversation: { agent: "claude", id }, title: "Login fix", agent: "claude",
    agentName: "Claude Code", attachmentLimits, model: null, effort: null,
    claudeSettings: { model: null, effort: null }, permissionMode: null, folder: "/srv/example/notes", branch: "", status: "stopped", instead: { why: "folder-gone" },
    startedAt: Date.parse(at(1)), settingsUnavailable: "" });
  assert.ok(choices.models.some((model: { id: string }) => model.id === "sonnet"));
  assert.deepEqual(choices.permissionModes, []);
  assert.deepEqual([snapshot.blocks.length, snapshot.before], [2, null]);

  const missing = await request(`/api/conversations/claude/${randomUUID()}`, { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.deepEqual([missing.status, (await missing.json()).error], [404, "This conversation has no transcript here."]);
  for (const path of ["/api/conversations/claude/not-a-uuid", `/api/conversations/hapi/${id}`])
    assert.equal((await request(path)).status, 404);
});

test("a Claude Code snapshot has the model and effort of the last reply, and never a sidechain's or a failed one's", async (t) => {
  const { request, dir } = await setup(t);
  const settings = async (path: string) => (await (await request(path)).json()).session.claudeSettings;
  const id = randomUUID();
  const reply = (uuid: string, model: string, fields: object = {}) => said(uuid, 5, "assistant", [], {
    effort: "medium", ...fields, message: { role: "assistant", model, content: [{ type: "text", text: "Done." }] } });
  const file = transcript(dir, "claude", id, [...claudeLines, reply("first", "claude-sonnet-4-6"),
    reply("sidechain", "claude-haiku-4-5", { effort: "low", isSidechain: true }), reply("failed", "<synthetic>", { effort: "max" })]);
  assert.deepEqual(await settings(`/api/conversations/claude/${id}`), { model: null, effort: null, lastUsed: { model: "claude-sonnet-4-6", effort: "medium" } });
  // An effort this app does not know, or none, is unknown, and never an earlier reply's.
  for (const [index, effort] of ["ultra", 3, undefined].entries()) {
    appendFileSync(file, JSON.stringify(reply(`next-${index}`, "claude-opus-4-8", { effort })) + "\n");
    assert.deepEqual(await settings(`/api/conversations/claude/${id}`), { model: null, effort: null, lastUsed: { model: "claude-opus-4-8" } });
  }
  // Without any reply that names a model, nothing reports one.
  const bare = randomUUID();
  transcript(dir, "claude", bare, claudeLines);
  assert.deepEqual(await settings(`/api/conversations/claude/${bare}`), { model: null, effort: null });
});

test("a refused send is logged by conversation and outcome, without its text", async (t) => {
  const { post } = await setup(t);
  const log = t.mock.method(console, "info", () => {});
  const missing = randomUUID();
  assert.equal((await post(`/api/conversations/claude/${missing}/messages`, { text: "Private message.", requestId: randomUUID() })).status, 502);
  const refused = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(refused, { at: refused.at, event: "session-send", targetSessionId: missing, method: "none", resultingSessionId: null, outcome: "refused" });
});

test("blank captions send the attachment alone, and blank text alone sends nothing", async (t) => {
  const { codex, post } = await setup(t);
  const path = `/api/conversations/codex/${randomUUID()}/messages`, file = { filename: "notes.txt", mimeType: "text/plain", content: "YQ==" };
  for (const text of ["", " ", "\n", " \t\n "]) {
    assert.equal((await post(path, { text, files: [file], requestId: randomUUID() })).status, 200);
    const input = codex.calls.findLast((call) => call.method === "turn/start")!.params.input;
    assert.equal(input.length, 1);
    assert.match(input[0].text, /^Attached file "notes.txt" at "[^"\n]*"$/);
    const before = codex.calls.length;
    assert.equal((await post(path, { text, requestId: randomUUID() })).status, 400);
    assert.equal(codex.calls.length, before);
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
  const { codex, post } = await setup(t);
  const file = { filename: "photo.png", mimeType: "image/png", content: "YQ==" };
  const path = `/api/conversations/codex/${randomUUID()}/messages`;
  for (const invalid of [null, { path: "/from-client" }, { ...file, filename: "../photo.png" }, { ...file, mimeType: "bad" },
    { ...file, content: "" }, { ...file, content: "==YQ" }])
    assert.equal((await post(path, { text: "caption", files: [file, invalid] })).status, 400);
  assert.equal((await post(path, { text: "caption", files: file })).status, 400);
  assert.equal((await post(path, { files: Array(11).fill(file) })).status, 400);
  // A page from before several files is told to reload instead of sending the caption alone.
  assert.match((await (await post(path, { text: "caption", file })).json()).error, /out of date/);
  const mebibytes = (n: number) => Buffer.alloc(n * 1024 * 1024).toString("base64");
  assert.equal((await post(path, { files: [{ ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") }] })).status, 413);
  // Media retain their own combined allowance, even with room for more documents.
  const over = [...Array(4).fill({ ...file, content: mebibytes(8) }), { ...file, content: Buffer.alloc(100 * 1024).toString("base64") }];
  const refused = await post(path, { files: over });
  assert.equal(refused.status, 413);
  assert.match((await refused.json()).error, /32 MiB in all/);
  const document = { filename: "notes.pdf", mimeType: "application/pdf" };
  assert.equal((await post(path, { files: [{ ...document, content: Buffer.alloc(32 * 1024 * 1024 + 1).toString("base64") }] })).status, 413);
  assert.equal((await post(path, {}, { "Content-Length": String(134 * 1024 * 1024) })).status, 413, "over the body limit");
  assert.equal((await post(path, { files: [file] }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(path, { files: [file] }, { "Content-Type": "text/plain" })).status, 403);
  assert.deepEqual(codex.calls, []);
});

test("one large upload at a time across Start and Send, including unknown lengths", async (t) => {
  const { request, post, codex } = await setup(t);
  const path = `/api/conversations/codex/${randomUUID()}/messages`;
  let ready!: () => void, finish!: () => void;
  const opened = new Promise<void>((resolve) => { ready = resolve; });
  const end = new Promise<void>((resolve) => { finish = resolve; });
  const body = new ReadableStream({
    async pull(controller) {
      ready();
      await end;
      controller.close();
    },
  }, { highWaterMark: 0 });
  const start = request("/api/sessions", { method: "POST", body, duplex: "half",
    headers: { "Content-Type": "application/json" } } as RequestInit);
  await opened;
  const large = { "Content-Length": String(10 * 1024 * 1024) };
  try {
    assert.equal((await post(path, {}, large)).status, 429);
    assert.equal((await post(path, {})).status, 400, "small requests still reach validation");
  } finally { finish(); }
  assert.equal((await start).status, 400);
  assert.equal((await post(path, {}, large)).status, 400);
  assert.deepEqual(codex.calls, []);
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
  assert.equal((await post(`/api/conversations/codex/${id}/settings`, { model: "" })).status, 400);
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
    [{ requestId: first, state: "pending", followUp: { id: first, text: "Which action?", options: [{ label: "Keep working" }] } },
      { requestId: second, state: "pending", followUp: { id: second, text: "Rename it?", options: [] } }]);
  const path = (question: string) => `/api/conversations/codex/${id}/questions/${encodeURIComponent(question)}`;
  for (const invalid of [{ text: " " }, { text: "yes", dismiss: true }, {}]) assert.equal((await post(path(first), invalid)).status, 400);
  assert.equal((await post(`/api/conversations/claude/${id}/questions/${encodeURIComponent(first)}`, { text: "Keep working" })).status, 400);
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
  // A workspace removed from the picker still governs sends from Recent sessions.
  assert.equal((await post("/api/workspaces/repo/remove", {})).status, 200);
  const later = join(dir, "repo-later");
  execFileSync("git", ["-C", join(dir, "repo"), "worktree", "add", "-q", "-b", "later", later], { stdio: "pipe" });
  const hidden = conversation(later);
  await request("/api/sessions");
  assert.equal((await send(hidden)).status, 200);
  assert.deepEqual([resumed().threadId, resumed().sandbox], [hidden, "read-only"]);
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

test("an action that belongs to the other agent is refused with its reason, and reaches neither agent", async (t) => {
  const { codex, post } = await setup(t);
  claudeAgents.ran();
  const id = randomUUID(), claude = `/api/conversations/claude/${id}`, other = `/api/conversations/codex/${id}`;
  for (const [path, body, error] of [
    [`${other}/keep-running`, { enabled: true }, "This setting belongs to Claude Code."],
    [`${other}/resume`, {}, "Only a Claude Code conversation resumes here."],
    [`${claude}/questions/ask-1`, { text: "Yes" }, "Only a Codex or Antigravity conversation asks follow-up questions."],
    [`${other}/approvals/${randomUUID()}`, { decision: "always" }, "Expected approve or deny."],
    [`${other}/settings`, { permissionMode: "plan" }, "Not one of Codex's permission modes."],
    [`${claude}/settings`, { permissionMode: "default" }, "Choose a Claude Code model or effort level."],
  ] as const) {
    const refused = await post(path, body);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }], path);
  }
  assert.deepEqual([codex.calls, claudeAgents.ran()], [[], []]);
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
