import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { at, base, claudeAgents, claudeLines, codexLines, recentConversation, said, setup, transcript } from "./fixture.ts";

test("a conversation outside hapi is read from its transcript, and a new line changes its snapshot and fires its watch", { timeout: 10_000 }, async (t) => {
  const { app, hapi, request, dir } = await setup(t);
  const id = "11111111-1111-4111-8111-111111111111", same = { "Sec-Fetch-Site": "same-origin" };
  const file = transcript(dir, "claude", id, claudeLines);
  const snapshot = async () => (await request(`/api/conversations/claude/${id}`, { headers: same })).json();
  const first = await snapshot();
  assert.equal(first.session.id, id);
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
  t.after(() => events.cancel());
  const notification = `data: ${JSON.stringify({ type: "conversation-changed" })}\n\n`;
  assert.equal((await events.read()).value, notification);
  const changed = events.read();
  appendFileSync(file, JSON.stringify(said("a2", 5, "assistant", [{ type: "text", text: "Done." }])) + "\n");
  assert.equal((await changed).value, notification);
  const second = await snapshot();
  assert.deepEqual([second.blocks.length, second.session.title, second.session.status, second.session.canSend], [3, "Fix login", "running", true]);
  // Reading starts and attaches nothing in hapi.
  assert.ok(!hapi.calls.some((call) => call.body && call.path !== "/api/auth"));

  // Only conversation ids name a transcript.
  for (const path of ["/api/conversations/claude/not-an-id", `/api/conversations/cursor/${id}`, "/api/conversations/claude/..%2F..%2Fx"])
    assert.equal((await request(path, { headers: same })).status, 404);
});

test("a Codex rollout renders through hapi's converter", async (t) => {
  const { request, dir } = await setup(t);
  const id = "22222222-2222-4222-8222-222222222222";
  const file = transcript(dir, "codex", id, codexLines(id));
  const snapshot = async () => (await request(`/api/conversations/codex/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { session, blocks } = await snapshot();
  assert.equal(session.id, id);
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
  // An open turn runs through a long command that writes nothing, for up to 15 minutes.
  utimesSync(file, old, old);
  await check("running");
  const stale = (Date.now() - 15 * 60_000 - 1_000) / 1_000;
  utimesSync(file, stale, stale);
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
