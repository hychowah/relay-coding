import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgents, claudeLines, said, setup, transcript, updateStream } from "./fixture.ts";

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

// Claude Code saves a background job's state by replacing state.json.
function savedJob(dir: string, id: string) {
  const folder = join(dir, "claude/jobs", id.slice(0, 8)), state = join(folder, "state.json");
  mkdirSync(folder, { recursive: true });
  return (fields: object) => {
    writeFileSync(state + ".tmp", JSON.stringify({ sessionId: id, template: "bg", ...fields }));
    renameSync(state + ".tmp", state);
  };
}

test("a saved job's model and effort show in the header and refresh the open conversation", {
  skip: process.platform !== "linux" && "saved job settings use the format read on Linux",
  timeout: 10_000,
}, async (t) => {
  const { app, dir, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  const save = savedJob(dir, id);
  // `-m` is not re-applied on restart, and the last `--model` counts.
  save({ respawnFlags: ["--model", "haiku", "--effort=max", "--settings", "private-flag-value", "--model", "opus", "-m", "sonnet"] });
  transcript(dir, "claude", id, claudeLines);
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, kind: "background", sessionId: id, pid: process.pid, status: "idle" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 }); // past the roster and version caches
  await request("/api/sessions");
  claudeAgents.ran();
  const snapshot = async () => (await (await request(path)).json()).session;
  const initial = await snapshot();
  assert.deepEqual(initial.claudeSettings, { model: "opus", effort: "max" });
  assert.deepEqual([initial.model, initial.effort], [null, null]); // the composer asks for a choice
  assert.ok(!JSON.stringify(initial).includes("private-flag-value"));

  // A Default effort leaves no flag.
  save({ respawnFlags: ["--model=opus"] });
  assert.deepEqual((await snapshot()).claudeSettings, { model: "opus", effort: "default" });
  // The latest reply says what Default was, beside the choice, which stays as saved.
  transcript(dir, "claude", id, [...claudeLines, said("used", 6, "assistant", [], { effort: "medium", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "Done." }] } })]);
  const lastUsed = { model: "claude-opus-5-6", effort: "medium" };
  assert.deepEqual((await snapshot()).claudeSettings, { model: "opus", effort: "default", lastUsed });

  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "claude", id })).status, 200);
  const event = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), event); // the transcript watch's start
  const next = updates.next();
  const quiet = () => Promise.race([next.then(() => "event"), new Promise((done) => setTimeout(done, 300, "quiet"))]);
  // Claude Code writes the job's state for other reasons; only a model or effort change refreshes the page.
  save({ respawnFlags: ["--model=opus"], updatedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(await quiet(), "quiet");
  save({ respawnFlags: ["--model", "sonnet[1m]", "--effort", "high"] });
  assert.deepEqual(await next, event);
  assert.deepEqual((await snapshot()).claudeSettings, { model: "sonnet[1m]", effort: "high", lastUsed });
  assert.deepEqual(claudeAgents.ran(), []);
});

test("saved settings are read only for a matching job's plain file on a listed version", {
  skip: process.platform !== "linux" && "saved job settings use the format read on Linux",
}, async (t) => {
  const { dir, request } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  const save = savedJob(dir, id), state = join(dir, "claude/jobs", id.slice(0, 8), "state.json");
  transcript(dir, "claude", id, claudeLines);
  const version = claudeAgents.list + ".version";
  t.after(() => rmSync(version, { force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 240_000 }); // past the version cache of earlier tests
  const settings = async () => (await (await request(path)).json()).session.claudeSettings;
  const unknown = { model: null, effort: null };
  const flags = ["--model=opus", "--effort=high"];

  save({ respawnFlags: flags });
  assert.deepEqual(await settings(), { model: "opus", effort: "high" });
  // Default leaves no flag, which a readable flag list shows; a job without one says nothing.
  save({ respawnFlags: [] });
  assert.deepEqual(await settings(), { model: "default", effort: "default" });
  save({});
  assert.deepEqual(await settings(), unknown);
  // Values this app does not know count for nothing.
  save({ respawnFlags: ["--model=<synthetic>", "--effort", "ultra"] });
  assert.deepEqual(await settings(), unknown);
  // A job whose state names another conversation.
  save({ respawnFlags: flags, resumeSessionId: randomUUID() });
  assert.deepEqual(await settings(), unknown);
  save({ respawnFlags: flags, sessionId: randomUUID() });
  assert.deepEqual(await settings(), unknown);
  // A symlinked or oversized state file is not read.
  const elsewhere = join(dir, "elsewhere.json");
  writeFileSync(elsewhere, JSON.stringify({ sessionId: id, template: "bg", respawnFlags: flags }));
  rmSync(state);
  symlinkSync(elsewhere, state);
  assert.deepEqual(await settings(), unknown);
  rmSync(state);
  writeFileSync(state, JSON.stringify({ sessionId: id, template: "bg", respawnFlags: flags, padding: "a".repeat(8 * 1024 * 1024) }));
  assert.deepEqual(await settings(), unknown);
  // An unlisted version: the header falls back to what else reports the model.
  save({ respawnFlags: flags });
  writeFileSync(version, "2.1.999 (Claude Code)");
  t.mock.timers.tick(61_000);
  assert.deepEqual(await settings(), unknown);
  writeFileSync(version, "2.1.334 (Claude Code)");
  t.mock.timers.tick(61_000);
  assert.deepEqual(await settings(), { model: "opus", effort: "high" });
  // 2.1.340's format was observed by hand, not read (docs/development.md).
  writeFileSync(version, "2.1.340 (Claude Code)");
  t.mock.timers.tick(61_000);
  assert.deepEqual(await settings(), { model: "opus", effort: "high" });
});
