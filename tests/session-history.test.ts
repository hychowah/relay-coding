import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { at, codexLines, said, setup, transcript } from "./fixture.ts";

test("history uses the hub's two-part cursor and only serves the app origin", async (t) => {
  const { hapi, request } = await setup(t);
  const id = "history", path = `/api/sessions/${id}`;
  hapi.behaviour.session[id] = { id, active: true, metadata: { flavor: "claude" },
    agentState: { requests: { "old-approval": { tool: "Read", arguments: { file_path: "older.txt" }, createdAt: 500 } } } };
  hapi.behaviour.messagePage = (query) => {
    assert.equal(query.limit, "200");
    if (query.beforeSeq) assert.deepEqual({ ...query }, { limit: "200", beforeAt: "1000", beforeSeq: "3" });
    const messages = query.beforeSeq ? [] : [{ id: "latest", localId: null, seq: 3, createdAt: 1_000,
      content: { role: "user", content: { type: "text", text: "Latest message" } } }];
    return { messages, page: query.beforeSeq ? { hasMore: false, epoch: 2 } :
      { hasMore: true, nextBeforeAt: 1_000, nextBeforeSeq: 3, epoch: 2, readThroughRevision: 12 } };
  };
  const { before, historyEpoch, session, blocks } = await (await request(path)).json();
  assert.deepEqual([before, historyEpoch, session.replyRevision], ["1000:3", 2, 12]);
  assert.deepEqual(blocks.at(-1).approval, { requestId: "old-approval", state: "pending" });
  assert.deepEqual(await (await request(`${path}/history?before=${before}`)).json(),
    { blocks: [], before: null, historyEpoch: 2 });
  const calls = hapi.calls.length;
  assert.equal((await request(`${path}/history?before=1000:3`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  for (const invalid of ["", "1000", "1000:0", "1000:2.5", "1000:3:4", "-1:3", "9007199254740992:1"]) {
    assert.equal((await request(`${path}/history?before=${invalid}`)).status, 400);
  }
  assert.equal(hapi.calls.length, calls);
  hapi.behaviour.session[id].metadata = { flavor: "claude", claudeLiveAttachment: true, claudeSessionId: randomUUID() };
  assert.equal((await request(`${path}/history?before=1000:3`)).status, 404);
  assert.equal(hapi.calls.length, calls + 1);
});

test("native history uses a stable transcript boundary and makes no hapi calls", async (t) => {
  const { request, hapi, dir } = await setup(t);
  const event = (type: string, message: string) => ({ timestamp: at(1), type: "event_msg", payload: { type, message } });
  for (const agent of ["claude", "codex"] as const) {
    const id = randomUUID(), path = `/api/conversations/${agent}/${id}`;
    const lines: object[] = Array.from({ length: 205 }, (_, index) => agent === "claude"
      ? said(randomUUID(), 1, "user", `Message ${index + 1}`)
      : event("user_message", `Message ${index + 1}`));
    // Codex buffers these two replies and emits them with the next user event.
    const replies = agent === "codex" ? ["Buffered one", "Buffered two"].map((text) => ({
      timestamp: at(1), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
        content: [{ type: "output_text", text }] },
    })) : [];
    lines.splice(5, 0, ...replies);
    const file = transcript(dir, agent, id, [...(agent === "codex" ? codexLines(id).slice(0, 1) : []), ...lines]);
    const { before, blocks } = await (await request(path)).json();
    assert.match(before, /^\d+:\d+$/);
    assert.equal(blocks[0].text, agent === "claude" ? "Message 6" : "Buffered one");
    assert.equal(blocks.at(-1).text, "Message 205");
    hapi.calls.length = 0;
    const appended = agent === "claude" ? said(randomUUID(), 2, "user", "New message") : event("user_message", "New message");
    appendFileSync(file, JSON.stringify(appended) + "\n");
    const older = await (await request(`${path}/history?before=${before}`)).json();
    assert.equal(older.before, null);
    assert.deepEqual(older.blocks.map((block: { text: string }) => block.text),
      ["Message 1", "Message 2", "Message 3", "Message 4", "Message 5"]);
    assert.deepEqual(hapi.calls, []);
    assert.equal((await request(`${path}/history?before=999999999:0`)).status, 404);
  }
});

test("Codex history recovers a reply buffered outside the latest decode window", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/codex/${id}`;
  const user = (message: string) => ({ timestamp: at(1), type: "event_msg", payload: { type: "user_message", message } });
  transcript(dir, "codex", id, [
    codexLines(id)[0], user("Before the buffer"),
    { timestamp: at(2), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "A buffered answer" }] } },
    { type: "ignored", padding: "x".repeat(270_000) },
    { timestamp: at(3), type: "event_msg", payload: { type: "token_count", info: {} } },
    { timestamp: at(3), type: "event_msg", payload: { type: "token_count", info: {} } },
    ...Array.from({ length: 199 }, (_, index) => user(`Later ${index}`)),
  ]);
  const latest = await (await request(path)).json();
  assert.equal(latest.blocks[0].text, "Later 0");
  assert.equal(latest.blocks.some((block: { text: string }) => block.text === "A buffered answer"), false);
  const older = await (await request(`${path}/history?before=${latest.before}`)).json();
  assert.deepEqual(older.blocks.map((block: { text: string }) => block.text), ["Before the buffer", "A buffered answer"]);
  assert.equal(older.before, null);
});
