import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agyLines, antigravityStore, claudeAgents, claudeLines, codexLines, gitTarget, said, setup, transcript } from "./fixture.ts";

const day = 86_400_000, now = Math.floor(Date.now() / 1000) * 1000;
const workspace = "/api/workspaces/repo?sessions=only";
const claudeIn = (dir: string) => claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo") }));
const codexIn = (dir: string, id: string) => codexLines(id).map((line) =>
  line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: join(dir, "repo") } } : line);
const ids = (rows: any[] = []) => rows.map((row) => row.conversation.id);
const complete = { type: "event_msg", payload: { type: "task_complete" } };

test("Finish survives a restart, reading and title changes, until a new message in that agent's session", async (t) => {
  const { post, request, dir, restart } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  const file = transcript(dir, "claude", id, claudeIn(dir), now - day);
  transcript(dir, "codex", id, [...codexIn(dir, id), complete], now);
  const before = readFileSync(file);
  const choice = { finished: true, lastUsedAt: now - day };
  assert.equal((await post(path + "/finish", choice, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(path + "/finish", { ...choice, finished: 1 })).status, 400);
  assert.equal((await post(path + "/finish", { ...choice, lastUsedAt: now })).status, 409);
  assert.equal((await post(path + "/finish", choice)).status, 200);
  restart();
  assert.equal((await request(path)).status, 200);
  assert.deepEqual(readFileSync(file), before);
  appendFileSync(file, JSON.stringify({ type: "ai-title", aiTitle: "Edited", sessionId: "x" }) + "\n");
  // Bookkeeping can push the latest message beyond the page the conversation shows.
  const bookkeeping = Array.from({ length: 250 }, (_, n) => JSON.stringify(said("tool" + n, n, "user",
    [{ type: "tool_result", tool_use_id: "r", content: ".".repeat(1200) }])) + "\n").join("");
  appendFileSync(file, bookkeeping);
  for (const listing of ["/api/sessions", workspace, "/api/workspaces/repo"]) {
    const result = await (await request(listing)).json();
    assert.deepEqual(result.finished.map((row: any) => row.conversation), [{ agent: "claude", id }]);
    assert.deepEqual((result.sessions ?? result.groups[0].sessions).map((row: any) => row.conversation), [{ agent: "codex", id }]);
  }
  appendFileSync(file, JSON.stringify(said("u2", 5, "user", "One more thing.")) + "\n" + bookkeeping);
  const recent = await (await request(workspace)).json();
  assert.equal(recent.finished, undefined);
  assert.equal(recent.sessions.length, 2);
});

test("cleanup uses whole days, protects pins and live work, and lets Restore restart the clock", async (t) => {
  const { post, request, restart, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  t.mock.timers.enable({ apis: ["Date"], now });
  const old = randomUUID(), pin = randomUUID(), waiting = randomUUID(), busy = randomUUID(), fresh = randomUUID();
  transcript(dir, "claude", old, claudeIn(dir), now - 2 * day);
  transcript(dir, "claude", fresh, claudeIn(dir), now - day);
  transcript(dir, "claude", pin, claudeIn(dir), now - 3 * day);
  const store = antigravityStore(join(dir, "antigravity"));
  store.conversation(busy, { title: "Working", workspace: join(dir, "repo"), working: true });
  store.steps(busy, agyLines(), now - 4 * day);
  transcript(dir, "codex", waiting, [...codexIn(dir, waiting),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask", arguments: "{}" } }], now - 2 * day);
  const list = async () => (await request(workspace)).json();
  assert.equal((await list()).finished, undefined);
  for (const days of [undefined, -1, 0, 2.5, "3"]) assert.equal((await post("/api/session-cleanup", { days })).status, 400);
  assert.equal((await post(`/api/conversations/claude/${pin}/pin`, { pinned: true })).status, 200);
  assert.equal((await post("/api/session-cleanup", { days: 2 })).status, 200);
  restart();
  const bar = await list();
  assert.equal(bar.cleanupDays, 2);
  assert.deepEqual(ids(bar.finished), [old]);
  assert.deepEqual(ids(bar.sessions), [fresh, waiting, pin, busy]);
  for (const row of bar.sessions.filter((row: any) => [busy, waiting].includes(row.conversation.id))) {
    assert.equal((await post(`/api/conversations/${row.conversation.agent}/${row.conversation.id}/finish`,
      { finished: true, lastUsedAt: row.lastUsedAt })).status, 409);
  }
  assert.equal((await post(`/api/conversations/claude/${old}/finish`, { finished: false, lastUsedAt: now - 2 * day })).status, 200);
  assert.equal((await list()).sessions[0].conversation.id, old);
  t.mock.timers.tick(2 * day);
  assert.ok(ids((await list()).finished).includes(old));
  assert.equal((await post("/api/session-cleanup", { days: null })).status, 200);
  assert.equal((await list()).finished, undefined);
});

test("a finished session frees a recent slot and a confirmed send brings it back before the rollout changes", async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), path = `/api/conversations/codex/${id}`;
  transcript(dir, "codex", id, [...codexIn(dir, id), complete], now);
  for (let index = 1; index <= 30; index++) transcript(dir, "claude", randomUUID(), claudeIn(dir), now - index * 1000);
  const list = async () => (await request(workspace)).json();
  assert.equal((await post(path + "/finish", { finished: true, lastUsedAt: now })).status, 200);
  assert.equal((await post(path + "/messages", { text: "", requestId: randomUUID() })).status, 400);
  const bar = await list();
  assert.equal(bar.sessions.length, 30);
  assert.deepEqual(ids(bar.finished), [id]);
  assert.equal((await post(path + "/messages", { text: "Continue", requestId: randomUUID() })).status, 200);
  const recent = await list();
  assert.equal(recent.finished, undefined);
  assert.equal(recent.sessions[0].conversation.id, id);
});

test("cleanup filters the same recent rows without surfacing older questions or changing activity", async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const fresh = randomUUID(), inside = randomUUID(), outside = randomUUID();
  transcript(dir, "codex", fresh, [...codexIn(dir, fresh), complete], now);
  const old = Array.from({ length: 28 }, () => randomUUID());
  old.forEach((id, i) => transcript(dir, "claude", id, claudeIn(dir), now - 30 * day - i * 1000));
  // Questions on either side of the cut, both past Codex's three-day activity window.
  for (const [id, age] of [[inside, 31], [outside, 32]] as const)
    transcript(dir, "codex", id, [...codexIn(dir, id),
      { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask", arguments: "{}" } }], now - age * day);
  const listing = async (path: string) => {
    const bar = await (await request(path)).json();
    return { recent: ids(bar.sessions ?? bar.groups.flatMap((group: any) => group.sessions)),
      finished: ids(bar.finished), activity: bar.activity };
  };
  for (const path of [workspace, "/api/sessions"]) {
    const before = await listing(path);
    assert.deepEqual(before, { recent: [fresh, ...old, inside], finished: [],
      activity: [{ id: "repo", working: [], waiting: [`codex:${inside}`] }] });
    assert.equal((await post("/api/session-cleanup", { days: 7 })).status, 200);
    assert.deepEqual(await listing(path), { recent: [fresh, inside], finished: old, activity: before.activity });
    assert.equal((await post("/api/session-cleanup", { days: null })).status, 200);
    assert.deepEqual(await listing(path), before);
  }
});

test("Claude Code Resume reopens a finished session without a transcript write", async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  const file = transcript(dir, "claude", id, claudeIn(dir), now - day);
  const before = readFileSync(file);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  assert.equal((await post(path + "/finish", { finished: true, lastUsedAt: now - day })).status, 200);
  assert.deepEqual(ids((await (await request(workspace)).json()).finished), [id]);
  assert.equal((await post(path + "/resume", {})).status, 200);
  const bar = await (await request(workspace)).json();
  assert.deepEqual(ids(bar.sessions), [id]);
  assert.equal(bar.sessions[0].status, "idle");
  assert.deepEqual(readFileSync(file), before);
});

test("replaying a confirmed Antigravity send does not undo a later Finish", async (t) => {
  const { post, request, dir, agy } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["antigravity"] }]);
  const id = randomUUID(), path = `/api/conversations/antigravity/${id}`;
  const store = antigravityStore(join(dir, "antigravity"));
  store.conversation(id, { workspace: join(dir, "repo") });
  store.steps(id, agyLines(), now - day);
  const message = { text: "Check", requestId: randomUUID() };
  assert.equal((await post(path + "/messages", message)).status, 200);
  const bar = await (await request(workspace)).json();
  assert.equal((await post(path + "/finish", { finished: true, lastUsedAt: bar.sessions[0].lastUsedAt })).status, 200);
  assert.equal((await post(path + "/messages", message)).status, 200);
  assert.equal(agy.sent("session/prompt").length, 1);
  assert.deepEqual(ids((await (await request(workspace)).json()).finished), [id]);
});
