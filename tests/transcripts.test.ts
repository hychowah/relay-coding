import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decoder, places } from "../src/claude/claude-transcript.ts";
import { messages, present, watchTranscript } from "../src/transcripts.ts";
import { at, base, claudeAgents, claudeLines, codexItem, codexLines, recentConversation, said, setup, transcript, updateStream, inFolder } from "./fixture.ts";

test("a watch of a transcript that does not exist yet fires when it appears", async (t) => {
  const { dir } = await setup(t);
  const id = randomUUID();
  let changes = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const find = async () => (await present((await places(id)).map((path) => ({ id, path }))))[0]?.path;
  const stop = await watchTranscript(find, () => { changes++; });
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

test("a conversation is read from its transcript, and a new line changes its snapshot and fires its watch", { timeout: 10_000 }, async (t) => {
  const { app, request, dir } = await setup(t);
  const id = "11111111-1111-4111-8111-111111111111", same = { "Sec-Fetch-Site": "same-origin" };
  claudeAgents.ran();
  const file = transcript(dir, "claude", id, claudeLines);
  const snapshot = async () => (await request(`/api/conversations/claude/${id}`, { headers: same })).json();
  const first = await snapshot();
  assert.equal(first.session.conversation.id, id);
  assert.deepEqual(first.blocks.map((block: { kind: string; text: string }) => [block.kind, block.text]),
    [["user", "Fix the login check."], ["agent", "I will **fix** it."]]);
  const { title, status, cannotSend, conversation, settingsUnavailable } = first.session;
  assert.deepEqual({ title, status, cannotSend, conversation, settingsUnavailable },
    { title: "Login fix", status: "stopped", cannotSend: undefined, conversation: { agent: "claude", id },
      settingsUnavailable: "" });

  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", sessionId: id, pid: process.pid, status: "busy", name: "Fix login" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // Claude Code's list is asked again after 5 s
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "claude", id })).status, 200);
  const notification = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), notification);
  const changed = updates.next();
  appendFileSync(file, JSON.stringify(said("a2", 5, "assistant", [{ type: "text", text: "Done." }])) + "\n");
  assert.deepEqual(await changed, notification);
  const second = await snapshot();
  assert.deepEqual([second.blocks.length, second.session.title, second.session.status, second.session.cannotSend], [3, "Fix login", "running", undefined]);
  // Reading starts and attaches nothing.
  assert.deepEqual(claudeAgents.ran(), []);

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

test("a Codex rollout is read from its completed items", async (t) => {
  const { request, dir } = await setup(t);
  const id = "22222222-2222-4222-8222-222222222222";
  const file = transcript(dir, "codex", id, codexLines(id));
  const snapshot = async () => (await request(`/api/conversations/codex/${id}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { session, blocks } = await snapshot();
  assert.equal(session.conversation.id, id);
  assert.deepEqual(blocks.map((block: { kind: string; text: string }) => [block.kind, block.text]), [["user", "Add a test."], ["agent", "Added it."]]);
  // Just written and its turn not ended, so it works now.
  assert.deepEqual([session.title, session.status, session.cannotSend], ["Add a test.", "running", undefined]);
  // The last turn marker can be older than the current tail window.
  appendFileSync(file, JSON.stringify({ type: "ignored", text: "x".repeat(300_000) }) + "\n");
  assert.equal((await recentConversation(request, id)).status, "running");
  appendFileSync(file, JSON.stringify({ timestamp: at(4), type: "event_msg", payload: { type: "task_complete" } }) + "\n");
  assert.equal((await snapshot()).session.status, "idle");
  assert.equal((await recentConversation(request, id)).status, "idle");
});

test("a Codex reply's position is its completed item's, and the model's own copy of it changes nothing", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/codex/${id}`;
  const file = transcript(dir, "codex", id, codexLines(id).slice(0, 2));
  const append = (line: object) => appendFileSync(file, JSON.stringify(line) + "\n");
  const raw = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text }] } });
  const check = async (texts: string[]) => {
    const row = await recentConversation(request, id);
    const { session, blocks } = await (await request(path)).json();
    assert.deepEqual(shownAgent(blocks), texts);
    assert.equal(row.replyRevision ?? 0, session.replyRevision); // the list leaves out a zero
    return session.replyRevision;
  };
  append(raw("Done."));
  assert.equal(await check([]), 0, "a reply Codex has not completed is not shown");
  const reply = readFileSync(file).length + 1;
  append(codexItem(3, "AgentMessage", "Done."));
  assert.equal(await check(["Done."]), reply);
  append({ type: "ignored", padding: "x".repeat(270_000) });
  append(raw("Done."));
  append({ type: "event_msg", payload: { type: "task_complete" } });
  assert.equal(await check(["Done."]), reply);
  append(codexItem(4, "AgentMessage", "Done."));
  assert.ok(await check(["Done.", "Done."]) > reply, "the same words again are a new reply");
});
const shownAgent = (blocks: { kind: string; text: string }[]) => blocks.filter((block) => block.kind === "agent").map((block) => block.text);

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
  const { type, item } = record.payload ?? {};
  return type !== "item_completed" ? undefined : item.type === "UserMessage" ? { kind: "user", text: item.content[0].text as string }
    : item.type === "AgentMessage" ? { kind: "agent", text: item.content[0].text as string } : undefined;
};
function wholeBufferPage(bytes: Buffer, agent: "claude" | "codex", before?: number) {
  const cutoff = before ?? bytes.length, end = cutoff;
  let start = cutoff, messages: { at: number; kind: string; text: string }[] = [];
  for (let window = BATCH; start > 0 && messages.length <= 200; window *= 2) {
    start = Math.max(0, cutoff - window);
    const lines: { at: number; text: string }[] = [], newline = bytes.indexOf(10, start);
    for (let from = !start ? 0 : newline < 0 || newline >= end ? end : newline + 1; from < end;) {
      const found = bytes.indexOf(10, from), next = found < 0 || found >= end ? end : found;
      if (next > from) lines.push({ at: from, text: bytes.toString("utf8", from, next) });
      from = next + 1;
    }
    messages = lines.flatMap(({ at, text }) => { const said = spoken(agent, text); return said ? [{ at, ...said }] : []; });
  }
  const page = messages.slice(-200), at = page[0]?.at;
  return { blocks: page.map(({ kind, text }) => [kind, text]), replyRevision: (page.findLast((message) => message.kind === "agent")?.at ?? -1) + 1,
    before: (start > 0 || messages.length > 200) && at !== undefined && at > 0 ? String(at) : null };
}

test("pages decoded in batches match the whole-buffer reading across batch boundaries", async (t) => {
  const { request, dir } = await setup(t);
  const shown = (blocks: { kind: string; text: string }[]) => blocks.map((block) => [block.kind, block.text]);
  for (const agent of ["claude", "codex"] as const) {
    await t.test(agent, async () => {
      const id = randomUUID(), path = `/api/conversations/${agent}/${id}`;
      const message = (kind: "user" | "agent", text: string, n: number) => agent === "claude"
        ? said(randomUUID(), n % 60, kind === "user" ? "user" : "assistant", kind === "user" ? text : [{ type: "text", text }])
        : codexItem(n % 60, kind === "user" ? "UserMessage" : "AgentMessage", text);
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
        const reference = wholeBufferPage(bytes, agent, Number(before));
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
        const reference = wholeBufferPage(bytes, agent, at);
        const page = await (await request(`${path}/history?before=${at}`)).json();
        assert.deepEqual({ blocks: shown(page.blocks), before: page.before }, { blocks: reference.blocks, before: reference.before });
      }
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

test("the update stream says a followed Codex conversation changed when Codex's status for it changes", async (t) => {
  const { app, codex, post, dir } = await setup(t);
  t.mock.method(console, "info", () => {}); // the send's record
  const id = randomUUID();
  transcript(dir, "codex", id, [...inFolder(codexLines(id), dir), { timestamp: at(4), type: "event_msg", payload: { type: "task_complete" } }]);
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: randomUUID() })).status, 200);
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "codex", id })).status, 200);
  const changed = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), changed); // the transcript watch's start
  const next = updates.next();
  const within = (ms: number) => Promise.race([next, new Promise((done) => setTimeout(done, ms, "quiet"))]);
  assert.equal(await within(200), "quiet");
  codex.notify("thread/status/changed", { threadId: id, status: { type: "active", activeFlags: [] } });
  assert.deepEqual(await within(5_000), changed);
});

test("a Codex conversation this app's connection follows takes Codex's own status in both its row and header", async (t) => {
  const { codex, request, post, dir } = await setup(t);
  const id = "44444444-4444-4444-8444-444444444445";
  transcript(dir, "codex", id, codexLines(id));
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "Go on.", requestId: "44444444-4444-4444-8444-444444444446" })).status, 200);
  codex.notify("thread/status/changed", { threadId: id, status: { type: "active", activeFlags: ["waitingOnUserInput"] } });
  const statuses = async () => {
    const row = await recentConversation(request, id);
    const { session } = await (await request(`/api/conversations/codex/${id}`)).json();
    return [row, session].map((entry) => [entry.status, entry.asking]);
  };
  for (let tries = 0; JSON.stringify(await statuses()) !== JSON.stringify([["waiting", true], ["waiting", true]]) && tries < 200; tries++)
    await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(await statuses(), [["waiting", true], ["waiting", true]]);
});

test("the first prompt after a time is found however much came after it, and a later look reads on from the last", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "first-prompt-")), path = join(dir, "one.jsonl");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const line = (second: number, role: "user" | "assistant", text: string) => JSON.stringify(said(randomUUID(), second, role, [{ type: "text", text }])) + "\n";
  const time = (second: number) => Date.parse(at(second)), long = "x".repeat(700_000);
  const look = (after: number, from = 0, refused = "sent") => {
    const file = { id: "one", path, mtime: 0, size: statSync(path).size };
    return messages({ size: file.size, mtime: 0, about: {} }, file, () => decoder()).firstPrompt(time(after), from, (text) => !text.startsWith(refused));
  };
  writeFileSync(path, line(1, "user", "Before") + line(2, "user", "sent one") + line(3, "assistant", long) + line(4, "assistant", "Done."));
  const none = await look(1);
  assert.equal(none.at, undefined);
  // Lines from before the last look are not read again: this one would count there.
  assert.equal((await look(1, none.end, "nothing")).at, undefined);
  const next = line(5, "user", "First"), half = next.length >> 1;
  appendFileSync(path, next.slice(0, half));
  const cut = await look(1, none.end);
  assert.equal(cut.at, undefined);
  appendFileSync(path, next.slice(half) + line(6, "assistant", long) + line(7, "user", "Second") + line(8, "assistant", "Done."));
  assert.equal((await look(1, cut.end)).at, time(5), "also one that was half written at the last look");
  assert.deepEqual([(await look(1)).at, (await look(5)).at, (await look(7)).at], [time(5), time(7), undefined]);
  // What the user does in the agent's terminal asks it nothing, so it is no new work, nor an end of what it was told.
  for (const [second, text] of [[9, "[Request interrupted by user]"], [10, "[Request interrupted by user for tool use]"], [11, "<bash-input>ls</bash-input>"], [12, "<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>"]] as const) appendFileSync(path, line(second, "user", text));
  assert.equal((await look(7)).at, undefined);
  appendFileSync(path, line(13, "user", "<bash-stdout>a.txt</bash-stdout>\nRemove that file"));
  assert.equal((await look(7)).at, time(13), "but what stands beside such a line does");
});
