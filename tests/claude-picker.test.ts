import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { changeSessionSetting, type ClaudeSetting } from "../src/claude/claude-picker.ts";
import { claudeAgents } from "./fixture.ts";

const DRAFT = "Finish the draft in Claude Code's terminal before changing model or effort.";
const PROMPT = "Finish the Claude Code prompt before changing model or effort.";
const UNCONFIRMED = "Claude Code did not confirm the change. Check the conversation in Claude Code before trying again";

// One listed background worker; `flags` are the stand-in attach's misbehaviours (claude-attach-stand-in.cjs).
function worker(t: { after: (fn: () => void) => void }, flags: string[] = []) {
  const sessionId = randomUUID(), id = sessionId.slice(0, 8);
  writeFileSync(claudeAgents.list, JSON.stringify([{ id, kind: "background", sessionId, pid: process.pid, status: "idle" }]));
  for (const flag of flags) writeFileSync(claudeAgents.list + flag, "");
  claudeAgents.ran();
  t.after(() => {
    writeFileSync(claudeAgents.list, "[]");
    for (const flag of flags) rmSync(claudeAgents.list + flag, { force: true });
  });
  return { id, change: (setting: ClaudeSetting) => changeSessionSetting(claudeAgents.command, { id }, tmpdir(), setting) };
}

test("a model or effort change goes through Claude Code's picker for the session only and leaves the attach closed", { timeout: 20_000 }, async (t) => {
  const { id, change } = worker(t);
  for (const setting of [{ model: "sonnet" }, { model: "default" }, { effort: "xhigh" }, { effort: "low" }]) await change(setting);
  assert.deepEqual(claudeAgents.ran(), [{ model: "sonnet" }, { model: "default" }, { effort: "xhigh" }, { effort: "low" }]
    .map((applied) => ({ cwd: tmpdir(), args: ["attach", id], applied })));
});

test("Claude Code's switch notice is confirmed, and a worker that draws late is waited for", { timeout: 20_000 }, async (t) => {
  const { id, change } = worker(t, [".attach-notice", ".attach-late"]);
  await change({ model: "haiku" });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], applied: { model: "haiku" } }]);
});

test("the session-only key is read from the footer of the chosen value, so Enter goes only where it saves nothing", { timeout: 20_000 }, async (t) => {
  // The picker opens at max, whose footer offers Enter for the session only; at high it offers `s` and Enter to save.
  const { id, change } = worker(t, [".attach-enter-session-only"]);
  await change({ effort: "high" });
  await change({ effort: "max" });
  await change({ model: "sonnet" });
  // No `savedDefault`: Enter went only to the picker that said it uses the choice for this session only.
  assert.deepEqual(claudeAgents.ran(), [{ effort: "high" }, { effort: "max" }, { model: "sonnet" }]
    .map((applied) => ({ cwd: tmpdir(), args: ["attach", id], applied })));
});

test("a draft or a question in Claude Code's terminal stops the change before anything is typed", { timeout: 30_000 }, async (t) => {
  for (const [flag, phrase, left] of [[".attach-draft", DRAFT, { input: "a draft" }], [".attach-prompt", PROMPT, {}]] as const) {
    const { id, change } = worker(t, [flag]);
    await assert.rejects(change({ model: "opus" }), { message: phrase });
    assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], ...left }]);
    rmSync(claudeAgents.list + flag);
  }
});

test("a picker without its session-only action, or one that never confirms, is closed and changes nothing", { timeout: 30_000 }, async (t) => {
  for (const [flag, phrase] of [[".attach-no-session-only", "Choose this effort level in Claude Code's terminal."],
    [".attach-silent", UNCONFIRMED]]) {
    const { id, change } = worker(t, [flag]);
    await assert.rejects(change({ effort: "max" }), { message: phrase });
    // No `applied`, no saved default and nothing `open`: `s` took no effect, Enter never went to the picker, and Esc
    // closed it before the hang-up.
    assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
    rmSync(claudeAgents.list + flag);
  }
});

test("a command Enter did not take is cleared, and a picker that opens after the host stopped waiting is closed", { timeout: 40_000 }, async (t) => {
  for (const flag of [".attach-deaf", ".attach-slow-picker"]) {
    const { id, change } = worker(t, [flag]);
    await assert.rejects(change({ model: "haiku" }), { message: UNCONFIRMED });
    // Neither `/model` left in the input nor an `open` picker.
    assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
    rmSync(claudeAgents.list + flag);
  }
});

test("an attach that Claude Code refuses says why", { timeout: 20_000 }, async () => {
  writeFileSync(claudeAgents.list, "[]");
  await assert.rejects(changeSessionSetting(claudeAgents.command, { id: "0badc0de" }, tmpdir(), { model: "opus" }),
    { message: "Claude Code could not attach to this session: No session matching '0badc0de'. Run 'claude agents' to list running sessions." });
});

test("an attach that ends after drawing any of the conversation answers a fixed phrase, with none of its text", { timeout: 20_000 }, async (t) => {
  for (const flag of [".attach-ends", ".attach-partial"]) {
    const { change } = worker(t, [flag]);
    await assert.rejects(change({ effort: "high" }),
      { message: "Claude Code closed the attach before confirming the change. Check the conversation in Claude Code before trying again" });
    rmSync(claudeAgents.list + flag);
  }
});

test("the server holds no PTY while a change runs", { timeout: 20_000, skip: !existsSync("/proc/self/fd") && "needs /proc" }, async (t) => {
  const { change } = worker(t, [".attach-late"]);
  const running = change({ effort: "high" });
  await new Promise((done) => setTimeout(done, 800));
  const own = readdirSync("/proc/self/fd").flatMap((fd) => { try { return [readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; } });
  assert.deepEqual(own.filter((link) => /^\/dev\/(ptmx|pts\/)/.test(link)), []);
  await running;
});
