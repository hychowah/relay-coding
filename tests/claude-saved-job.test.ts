import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { versionGate } from "../src/claude/claude-version.ts";
import { claudeAgents, claudeLines, said, setup, transcript, updateStream } from "./fixture.ts";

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
  writeFileSync(version, "not a version");
  assert.deepEqual(await versionGate(claudeAgents.command, new Set(["2.1.334"]), true),
    { kind: "unchecked", reason: "Claude Code's version could not be read." });
  writeFileSync(version, "2.1.334 (Claude Code)");
  t.mock.timers.tick(61_000);
  assert.deepEqual(await settings(), { model: "opus", effort: "high" });
  // 2.1.340's format was observed by hand, not read (docs/development.md).
  writeFileSync(version, "2.1.340 (Claude Code)");
  t.mock.timers.tick(61_000);
  assert.deepEqual(await settings(), { model: "opus", effort: "high" });
});
