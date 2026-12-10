import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { at, codexItem, codexLines, said, setup, transcript } from "./fixture.ts";

test("history uses a stable transcript boundary and only serves the app origin", async (t) => {
  const { request, dir } = await setup(t);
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
    const appended = message("New message");
    appendFileSync(file, JSON.stringify(appended) + "\n");
    assert.equal((await request(`${path}/history?before=${before}`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await request(`http://elsewhere.test${path}/history?before=${before}`)).status, 421);
    const older = await (await request(`${path}/history?before=${before}`)).json();
    assert.equal(older.before, null);
    assert.deepEqual(older.blocks.map((block: { text: string }) => block.text),
      ["Message 1", "Message 2", "Message 3", "Message 4", "Message 5"]);
    assert.equal((await request(`${path}/history?before=999999999`)).status, 404);
    for (const invalid of ["", "0", "12:3", "-1", "1.5", "9007199254740992"])
      assert.equal((await request(`${path}/history?before=${invalid}`)).status, 400);
  }
});
