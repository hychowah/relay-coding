import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deliverToCodex } from "../src/codex/codex-delivery.ts";
import { ASSISTANT_CLIENT } from "../src/codex/codex-transcript.ts";
import { claudeAgents, claudeLines, codexLines, gitTarget, inFolder, setup, standInDaemon, transcript } from "./fixture.ts";

// This app once had a page assistant. Its records and sessions may still be there: the app opens as ever, shows and
// starts nothing of it, and leaves its files as they are.
const ROUTES = ["/api/graph", "/api/graph/waiting", "/api/sessions", "/api/workspaces", "/api/workspaces/around"];

test("a data folder and sessions of the page assistant are shown nowhere, take nothing, and stay as they are", { timeout: 60_000 }, async (t) => {
  const now = Date.now(), claudeId = randomUUID(), stopped = randomUUID(), byName = randomUUID(), byFolder = randomUUID(), own = randomUUID(), old = [claudeId, stopped, byName, byFolder];
  const warned = t.mock.method(console, "warn", () => {}), failed = t.mock.method(console, "error", () => {});
  const saved: Record<string, unknown> = {
    "assistant.json": { on: true, settings: { agent: "claude", model: "haiku", minutes: 5 }, session: { conversation: { agent: "claude", id: claudeId }, startedAt: now - 60_000, told: [] }, check: { id: "c1", at: now - 1000 },
      notes: { projects: {}, accounts: {}, explained: {}, found: [{ id: "found:1", quote: "Is it done?" }] }, dismissed: ["a"], turns: [{ id: "asked:1", told: [] }] },
    "assistant-codex.json": { [`codex:${byName}`]: "assistant" },
    "for-you.json": { later: { "found:1": now }, dismissed: ["found:2", "asked:1"], tells: false },
    "message-tries.json": [{ requestId: "r", meant: `claude:${own}`, to: `claude:${own}`, at: now, words: ["h"], decision: "found:1" }] };
  const app = await setup(t, (dir) => {
    mkdirSync(join(dir, "data", "assistant"), { recursive: true });
    for (const [name, value] of Object.entries(saved)) writeFileSync(join(dir, "data", name), JSON.stringify(value));
    // A workspace around the data folder, in which the assistant's sessions would be listed.
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    return [{ ...gitTarget(dir), id: "around", name: "Around", directory: dir }];
  }), { dir, request, post, check, codex } = app, folder = join(dir, "data", "assistant");
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key");
  const daemon = await standInDaemon(t, join(dir, "claude")), files = [
    ...[claudeId, stopped].map((id) => transcript(dir, "claude", id, claudeLines.map((line: any) => ({ ...line, cwd: folder })), now)),
    transcript(dir, "codex", byName, inFolder(codexLines(byName), folder).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, originator: ASSISTANT_CLIENT } } : line), now),
    transcript(dir, "codex", byFolder, inFolder(codexLines(byFolder), folder), now),
    ...["assistant.json", "assistant-codex.json", "for-you.json"].map((name) => join(dir, "data", name))], before = files.map((file) => readFileSync(file, "utf8"));
  transcript(dir, "claude", own, claudeLines.map((line: any) => ({ ...line, cwd: join(dir, "repo") })), now);
  // One still runs, as after a restart without Pause.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: claudeId.slice(0, 8), kind: "background", sessionId: claudeId, pid: process.pid, status: "idle", state: "done", cwd: folder }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  // The app keeps Claude Code's list for some seconds, also from a test before this one.
  t.mock.timers.enable({ apis: ["Date"], now: now + 60_000 });
  claudeAgents.ran();

  const look = async () => {
    for (const path of ROUTES) {
      const answer = await request(path), text = await answer.text();
      assert.equal(answer.status, 200, path);
      for (const id of old) assert.ok(!text.includes(id), `${path} shows ${old.indexOf(id)}`);
      assert.doesNotMatch(text, /assistant|found:|could not be read|damaged/i, path);
    }
    const { forYou } = await (await request("/api/graph")).json();
    assert.deepEqual(forYou.decisions, []);
    assert.ok((await (await request("/api/sessions")).text()).includes(own), "the user's own session shows");
    assert.deepEqual([(await request("/api/assistant")).status, (await post("/api/assistant/on", {})).status], [404, 404]);
  };
  await look();
  await check();
  await look();
  for (const id of old) {
    const path = `/api/conversations/${id === byName || id === byFolder ? "codex" : "claude"}/${id}`;
    assert.equal((await request(path)).status, 404, path);
    for (const [what, body] of [["messages", { text: "Hello.", requestId: randomUUID() }], ["resume", {}], ["settings", { model: "opus" }]] as const) {
      const { status } = await post(`${path}/${what}`, body);
      assert.ok(status >= 400 && status < 600, `${what} ${status}`);
    }
  }
  // Nor does a message of another session, through the coding mailbox.
  await assert.rejects(deliverToCodex(codex.socketPath, byName, { text: "Hello.", messageId: "m1", resume: true }), /page assistant/);
  app.restart();
  await look();
  await check();
  assert.ok(!claudeAgents.ran().some(({ args }) => ["--bg", "attach", "stop", "--resume"].includes(args[0]!)), "nothing starts, resumes or stops");
  assert.deepEqual(daemon.requests, []);
  assert.ok(!codex.calls.some(({ method, params }: any) => /^(thread\/(start|resume)|turn\/)/.test(method) || old.includes(params?.threadId)));
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before, "byte for byte");
  // A send that is refused writes the record of tries again, with the old entry in it.
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "data", "message-tries.json"), "utf8")), saved["message-tries.json"]);
  // One that an earlier version left running can still be stopped.
  assert.equal((await post(`/api/conversations/claude/${claudeId}/stop`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran().filter(({ args }) => args[0] === "stop").map(({ args }) => args[1]), [claudeId.slice(0, 8)]);
  assert.deepEqual([warned.mock.calls.map(({ arguments: [text] }) => text), failed.mock.callCount()], [[], 0]);
});

test("a fresh data folder has no assistant to set up", async (t) => {
  const { dir, request, check } = await setup(t, (dir) => [gitTarget(dir)]);
  for (const path of ["/api/graph", "/api/sessions", "/api/workspaces"]) assert.doesNotMatch(await (await request(path)).text(), /assistant/i, path);
  await check();
  assert.equal((await request("/api/assistant")).status, 404);
  for (const name of ["assistant", "assistant.json", "assistant-codex.json"]) assert.equal(existsSync(join(dir, "data", name)), false, name);
});
