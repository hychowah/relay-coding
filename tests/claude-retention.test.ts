import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgents, claudeLines, setup, transcript } from "./fixture.ts";

test("the native idle setting preserves other pins, including concurrent updates, without waking either job", {
  skip: process.platform !== "linux" && "native Claude pins require Linux",
}, async (t) => {
  const { post, request, dir } = await setup(t);
  const jobs = join(dir, "claude/jobs"), pins = join(jobs, "pins.json");
  const ids = [randomUUID(), randomUUID()], shorts = ids.map(id => id.slice(0, 8));
  const base = (id: string) => `/api/conversations/claude/${id}`;
  const set = (id: string, enabled: boolean) => post(base(id) + "/keep-running", { enabled });
  for (const id of ids) {
    const folder = join(jobs, id.slice(0, 8));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "state.json"), JSON.stringify({ sessionId: id, template: "bg" }));
    transcript(dir, "claude", id, claudeLines.map(line => ({ ...line, cwd: dir })));
  }
  const snapshot = async () => (await (await request(base(ids[0]))).json()).session;
  assert.equal((await snapshot()).keepRunningWhenIdle, false);
  assert.equal(existsSync(pins), false);
  writeFileSync(pins, JSON.stringify(["another-job"]));
  const updates = await Promise.all(ids.map(id => set(id, true)));
  assert.deepEqual(updates.map(r => r.status), [200, 200]);
  const stored = () => new Set(JSON.parse(readFileSync(pins, "utf8")));
  assert.deepEqual(stored(), new Set(["another-job", ...shorts]));
  assert.equal((await snapshot()).keepRunningWhenIdle, true);
  const order = join(jobs, shorts[0], "order");
  writeFileSync(order, "5");
  assert.equal((await set(ids[0], false)).status, 200);
  assert.equal(existsSync(order), false);
  assert.deepEqual(stored(), new Set(["another-job", shorts[1]]));
  assert.equal((await snapshot()).keepRunningWhenIdle, false);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("the app refuses unknown native formats, mismatched jobs and damaged pin data", {
  skip: process.platform !== "linux" && "native Claude pins require Linux",
}, async (t) => {
  const { post, request, dir } = await setup(t);
  const id = randomUUID(), jobs = join(dir, "claude/jobs"), folder = join(jobs, id.slice(0, 8));
  const state = join(folder, "state.json"), pins = join(jobs, "pins.json");
  const base = `/api/conversations/claude/${id}`;
  const set = () => post(base + "/keep-running", { enabled: true });
  mkdirSync(folder, { recursive: true });
  transcript(dir, "claude", id, claudeLines);
  assert.equal((await post(base + "/pin", { pinned: true })).status, 200);
  assert.equal(existsSync(pins), false);
  assert.equal((await post(base + "/keep-running", { enabled: true }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(base + "/keep-running", { enabled: 1 })).status, 400);
  writeFileSync(state, JSON.stringify({ sessionId: id, resumeSessionId: randomUUID() }));
  assert.equal((await set()).status, 409);
  assert.equal(existsSync(pins), false);
  writeFileSync(state, JSON.stringify({ sessionId: id }));
  writeFileSync(pins, "invalid pin data");
  assert.equal((await set()).status, 409);
  assert.equal(readFileSync(pins, "utf8"), "invalid pin data");
  const full = JSON.stringify(["a".repeat(8 * 1024 * 1024 - 4)]);
  writeFileSync(pins, full);
  assert.equal((await set()).status, 409);
  assert.ok(readFileSync(pins, "utf8") === full);
  const version = claudeAgents.list + ".version";
  t.after(() => rmSync(version, { force: true }));
  writeFileSync(version, "2.1.999 (Claude Code)");
  writeFileSync(pins, "[]");
  assert.equal((await set()).status, 409);
  assert.equal(readFileSync(pins, "utf8"), "[]");
  // An unchecked version keeps the setting on screen, greyed out with the reason, and its pin file is not read:
  // reading this damaged file would drop the setting from the snapshot.
  writeFileSync(pins, "invalid pin data");
  const unchecked = (await (await request(base)).json()).session;
  assert.equal(unchecked.keepRunningWhenIdle, undefined);
  assert.equal(unchecked.keepRunningUnavailable, "Not yet checked with Claude Code 2.1.999.");
  writeFileSync(version, "not a version");
  assert.equal((await set()).status, 409);
  assert.equal((await (await request(base)).json()).session.keepRunningUnavailable, "Claude Code's version could not be read.");
  // 2.1.333's pin code was read and matches, so it is offered like 2.1.332.
  writeFileSync(pins, "[]");
  writeFileSync(version, "2.1.333 (Claude Code)");
  assert.equal((await set()).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(pins, "utf8")), [id.slice(0, 8)]);
  const checked = (await (await request(base)).json()).session;
  assert.deepEqual([checked.keepRunningWhenIdle, checked.keepRunningUnavailable], [true, undefined]);
});
