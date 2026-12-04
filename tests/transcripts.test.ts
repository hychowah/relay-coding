import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { watch } from "../src/transcripts.ts";
import { at, base, claudeAgents, claudeLines, codexLines, recentConversation, said, setup, transcript, updateStream } from "./fixture.ts";

test("a watch of a transcript that does not exist yet fires when it appears", async (t) => {
  const { dir } = await setup(t);
  const id = randomUUID();
  let changes = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = await watch("claude", id, () => { changes++; });
  t.after(stop);
  t.mock.timers.tick(30_000);
  assert.equal(changes, 0);
  transcript(dir, "claude", id, claudeLines);
  for (const deadline = performance.now() + 5_000; !changes;) {
    assert.ok(performance.now() < deadline, "the watch did not see the transcript appear");
    t.mock.timers.tick(1_000);
    await new Promise((done) => setImmediate(done));
  }
  assert.equal(changes, 1);
});

test("a followed conversation keeps updating while hapi refuses its event stream", async (t) => {
  const { app, hapi, dir } = await setup(t);
  hapi.behaviour.eventsStatus = 503;
  const id = randomUUID(), file = transcript(dir, "claude", id, claudeLines), changed = { type: "conversation-changed" };
  const updates = await updateStream(app, t);
  for (let tries = 0; !hapi.calls.some((call) => call.path === "/api/events?all=true"); tries++) {
    assert.ok(tries < 100, "hapi's event stream was never asked for");
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.equal((await updates.follow({ agent: "claude", id })).status, 200);
  assert.deepEqual(await updates.next(), changed);
  const next = updates.next();
  appendFileSync(file, JSON.stringify(said("a2", 5, "assistant", [{ type: "text", text: "Done." }])) + "\n");
  assert.deepEqual(await next, changed);
});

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
  const updates = await updateStream(app, t);
  assert.deepEqual(await updates.next(), { type: "missed" });
  assert.equal((await updates.follow({ agent: "claude", id })).status, 200);
  const notification = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), notification);
  const changed = updates.next();
  appendFileSync(file, JSON.stringify(said("a2", 5, "assistant", [{ type: "text", text: "Done." }])) + "\n");
  assert.deepEqual(await changed, notification);
  const second = await snapshot();
  assert.deepEqual([second.blocks.length, second.session.title, second.session.status, second.session.canSend], [3, "Fix login", "running", true]);
  // Reading starts and attaches nothing in hapi.
  assert.ok(!hapi.calls.some((call) => call.body && call.path !== "/api/auth"));

  // Only conversation ids name a transcript.
  for (const path of ["/api/conversations/claude/not-an-id", `/api/conversations/cursor/${id}`, "/api/conversations/claude/..%2F..%2Fx"])
    assert.equal((await request(path, { headers: same })).status, 404);
  // A follow names a conversation, or nothing; only an open stream takes it, and only from the screen, as JSON.
  for (const choice of [{ agent: "claude", id: "not-an-id" }, { agent: "cursor", id }, { agent: "claude" }, { id }])
    assert.equal((await updates.follow(choice)).status, 400);
  assert.equal((await updates.follow({ agent: "claude", id }, randomUUID())).status, 404);
  const followPath = base + `/api/events/${updates.ready.streamId}/follow`, choice = JSON.stringify({ agent: "claude", id });
  assert.equal((await app.request(followPath, { method: "POST", headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" }, body: choice })).status, 403);
  assert.equal((await app.request(followPath, { method: "POST", headers: { ...same, "Content-Type": "text/plain" }, body: choice })).status, 403);
  // Following nothing stops the watch.
  assert.equal((await updates.follow({})).status, 200);
  const next = updates.next();
  appendFileSync(file, JSON.stringify(said("a3", 6, "assistant", [{ type: "text", text: "Still here." }])) + "\n");
  assert.equal(await Promise.race([next.then(() => "event"), new Promise((done) => setTimeout(done, 300, "quiet"))]), "quiet");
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

// The reader decodes a transcript 256 KiB at a time. Its pages must equal one read of the whole range, which for
// transcripts with one message per message line is: the window that ends at the cutoff doubles from 256 KiB until it
// holds more than 200 messages, a start inside the file drops everything through its first newline, and the page is the
// last 200.
const BATCH = 256 * 1024;
const spoken = (agent: "claude" | "codex", text: string) => {
  let record;
  try { record = JSON.parse(text); } catch { return; }
  if (agent === "claude") return record.type === "user" ? { kind: "user", text: record.message.content as string }
    : record.type === "assistant" ? { kind: "agent", text: record.message.content[0].text as string } : undefined;
  const { type, message } = record.payload ?? {};
  return type === "user_message" ? { kind: "user", text: message as string } : type === "agent_message" ? { kind: "agent", text: message as string } : undefined;
};
function wholeBufferPage(bytes: Buffer, agent: "claude" | "codex", before?: { at: number; start: number }) {
  const cutoff = before?.at ?? bytes.length;
  // An older Codex page also reads the record at its cutoff, and keeps only the messages before it.
  const end = before && agent === "codex" ? bytes.indexOf(10, cutoff) + 1 || bytes.length : cutoff;
  let start = cutoff, decodedFrom = cutoff, messages: { at: number; kind: string; text: string }[] = [];
  for (let window = BATCH; start > 0 && messages.length <= 200; window *= 2) {
    start = Math.max(0, cutoff - window);
    const lines: { at: number; text: string }[] = [], newline = bytes.indexOf(10, start);
    for (let from = !start ? 0 : newline < 0 || newline >= end ? end : newline + 1; from < end;) {
      const found = bytes.indexOf(10, from), next = found < 0 || found >= end ? end : found;
      if (next > from) lines.push({ at: from, text: bytes.toString("utf8", from, next) });
      from = next + 1;
    }
    decodedFrom = lines[0]?.at ?? cutoff;
    messages = lines.filter((line) => line.at < cutoff).flatMap(({ at, text }) => { const said = spoken(agent, text); return said ? [{ at, ...said }] : []; });
  }
  const page = messages.slice(-200), at = page[0]?.at;
  return { blocks: page.map(({ kind, text }) => [kind, text]), replyRevision: (page.findLast((message) => message.kind === "agent")?.at ?? -1) + 1,
    before: (start > 0 || messages.length > 200) && at !== undefined && at > 0 ? `${at}:${Math.min(decodedFrom, at)}` : null };
}

test("pages decoded in batches match the whole-buffer reading across batch boundaries", async (t) => {
  const { request, dir } = await setup(t);
  const shown = (blocks: { kind: string; text: string }[]) => blocks.map((block) => [block.kind, block.text]);
  for (const agent of ["claude", "codex"] as const) {
    await t.test(agent, async () => {
      const id = randomUUID(), path = `/api/conversations/${agent}/${id}`;
      const message = (kind: "user" | "agent", text: string, n: number) => agent === "claude"
        ? said(randomUUID(), n % 60, kind === "user" ? "user" : "assistant", kind === "user" ? text : [{ type: "text", text }])
        : { timestamp: at(n % 60), type: "event_msg", payload: { type: kind === "user" ? "user_message" : "agent_message", message: text } };
      const turns = (name: string, count: number) => Array.from({ length: count }, (_, n) => message(n % 2 ? "agent" : "user", `${name} ${n} é😀`, n));
      // A reply longer than two batches, all 3-byte characters. 256 KiB is 1 more than a multiple of 3, so one of any two
      // batch boundaries inside it splits a character, wherever the read starts.
      const long = "你".repeat(200_000);
      const file = transcript(dir, agent, id, [
        agent === "codex" ? codexLines(id)[0] : { type: "ai-title", aiTitle: "Batches", sessionId: "x" },
        ...turns("Early", 150), { type: "ignored", padding: "x".repeat(300_000) }, ...turns("Middle", 151), message("agent", long, 0), ...turns("Late", 3001),
      ]);
      const bytes = readFileSync(file);
      const starts = [0];
      for (let newline = bytes.indexOf(10); newline >= 0 && newline + 1 < bytes.length; newline = bytes.indexOf(10, newline + 1)) starts.push(newline + 1);

      // The newest page fills its first window, which starts inside a line.
      const latest = await (await request(path)).json();
      const expected = wholeBufferPage(bytes, agent);
      assert.deepEqual({ blocks: shown(latest.blocks), replyRevision: latest.session.replyRevision, before: latest.before }, expected);
      assert.equal((await recentConversation(request, id)).replyRevision, expected.replyRevision);

      // Older pages by their cursors: the same pages, each message once. The page with the long reply starts inside it,
      // then reads it across batches, and the page before it crosses a batch boundary in the padding.
      const all = [...expected.blocks];
      for (let before = latest.before; before;) {
        const [at, start] = before.split(":").map(Number);
        const reference = wholeBufferPage(bytes, agent, { at, start });
        const page = await (await request(`${path}/history?before=${before}`)).json();
        assert.deepEqual({ blocks: shown(page.blocks), before: page.before }, { blocks: reference.blocks, before: reference.before });
        all.unshift(...reference.blocks);
        before = page.before;
      }
      assert.deepEqual(all, starts.flatMap((start, index) => {
        const said = spoken(agent, bytes.toString("utf8", start, (starts[index + 1] ?? bytes.length) - 1));
        return said ? [[said.kind, said.text]] : [];
      }));
      assert.ok(all.some(([, text]) => text === long));

      // Other cursors: one whose first window starts exactly on a line, which is still dropped, and two inside the long reply.
      const longAt = starts.find((start) => bytes.toString("utf8", start, start + 300).includes("你"))!;
      const lateAt = starts[starts.indexOf(longAt) + 11];
      for (const at of [lateAt + BATCH, longAt + 100_001, longAt + 2 * BATCH + 2]) {
        const reference = wholeBufferPage(bytes, agent, { at, start: at });
        const page = await (await request(`${path}/history?before=${at}:${at}`)).json();
        assert.deepEqual({ blocks: shown(page.blocks), before: page.before }, { blocks: reference.blocks, before: reference.before });
      }
    });
  }
});

test("a buffered Codex reply keeps its position when its semantic mirror comes more than a batch later", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/codex/${id}`;
  // The mirror's check reads the transcript again up to the mirror, here across two batch boundaries to the reply.
  const file = transcript(dir, "codex", id, [codexLines(id)[0], { type: "ignored", padding: "x".repeat(2 * BATCH) }]);
  const reply = readFileSync(file).length + 1;
  const append = (line: object) => appendFileSync(file, JSON.stringify(line) + "\n");
  append({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done." }] } });
  append({ type: "event_msg", payload: { type: "agent_message", message: "Done." } });
  const { session, blocks } = await (await request(path)).json();
  assert.deepEqual(shownAgent(blocks), ["Done."]);
  assert.equal(session.replyRevision, reply);
  assert.equal((await recentConversation(request, id)).replyRevision, reply);
});
const shownAgent = (blocks: { kind: string; text: string }[]) => blocks.filter((block) => block.kind === "agent").map((block) => block.text);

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
