import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { at, codexItem, codexLines, said, setup, transcript } from "./fixture.ts";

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
  assert.deepEqual(blocks.at(-1).approval, { requestId: "old-approval", state: "pending", asks: JSON.stringify({ file_path: "older.txt" }, null, 2) });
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
  for (const agent of ["claude", "codex"] as const) {
    const id = randomUUID(), path = `/api/conversations/${agent}/${id}`;
    const message = (text: string) => agent === "claude" ? said(randomUUID(), 1, "user", text) : codexItem(1, "UserMessage", text);
    const lines: object[] = Array.from({ length: 205 }, (_, index) => message(`Message ${index + 1}`));
    // The model's own copy of a reply, which only Codex's completed item shows, is no entry of a page.
    if (agent === "codex") lines.splice(5, 0, { timestamp: at(1), type: "response_item", payload: { type: "message", role: "assistant",
      phase: "final_answer", content: [{ type: "output_text", text: "Not shown" }] } });
    const file = transcript(dir, agent, id, [...(agent === "codex" ? codexLines(id).slice(0, 1) : []), ...lines]);
    const { before, blocks } = await (await request(path)).json();
    assert.match(before, /^\d+$/);
    assert.equal(blocks[0].text, "Message 6");
    assert.equal(blocks.at(-1).text, "Message 205");
    hapi.calls.length = 0;
    const appended = message("New message");
    appendFileSync(file, JSON.stringify(appended) + "\n");
    const older = await (await request(`${path}/history?before=${before}`)).json();
    assert.equal(older.before, null);
    assert.deepEqual(older.blocks.map((block: { text: string }) => block.text),
      ["Message 1", "Message 2", "Message 3", "Message 4", "Message 5"]);
    assert.deepEqual(hapi.calls, []);
    assert.equal((await request(`${path}/history?before=999999999`)).status, 404);
    for (const invalid of ["", "0", "12:3", "-1", "1.5", "9007199254740992"])
      assert.equal((await request(`${path}/history?before=${invalid}`)).status, 400);
  }
});
