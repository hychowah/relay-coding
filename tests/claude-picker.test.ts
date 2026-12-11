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

test("a switch notice that reaches the screen in parts is confirmed once drawn, and a picker gone without one gets no Enter", { timeout: 30_000 }, async (t) => {
  // Each frame comes in two parts 100 ms apart: after the screen is cleared, neither the picker nor the notice shows.
  for (const flags of [[".attach-split", ".attach-notice"], [".attach-split"]]) {
    const { id, change } = worker(t, flags);
    await change({ model: "haiku" });
    // No `stray`: no Enter reached the input box once the picker had gone without a notice.
    assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], applied: { model: "haiku" } }]);
    for (const flag of flags) rmSync(claudeAgents.list + flag);
  }
});

test("the footer is read again from a picker drawn whole, while the picker redraws itself", { timeout: 30_000 }, async (t) => {
  // The picker draws itself again just after each key, and the redraw takes 500 ms to reach its footer.
  const { id, change } = worker(t, [".attach-redraw"]);
  await change({ effort: "xhigh" });
  await change({ model: "sonnet" });
  assert.deepEqual(claudeAgents.ran(), [{ effort: "xhigh" }, { model: "sonnet" }]
    .map((applied) => ({ cwd: tmpdir(), args: ["attach", id], applied })));
});

test("a picker's footer is read only below its title, not from conversation that reads like one", { timeout: 30_000 }, async (t) => {
  // The conversation holds a line that reads like a footer offering `s`; the picker's own footer, drawn a second after
  // the rest of it, offers none.
  const { id, change } = worker(t, [".attach-split-footer", ".attach-no-session-only"]);
  await assert.rejects(change({ effort: "xhigh" }), { message: "Choose this effort level in Claude Code's terminal." });
  // No `stray` `s` and nothing `open`.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a picker that an Esc left open gets a second Esc, decided from a screen drawn whole", { timeout: 30_000 }, async (t) => {
  // The first Esc only redraws the picker, in two parts; the change fails because the picker offers no session-only key.
  const { id, change } = worker(t, [".attach-split", ".attach-first-esc", ".attach-no-session-only"]);
  await assert.rejects(change({ effort: "max" }), { message: "Choose this effort level in Claude Code's terminal." });
  // Nothing `open` and no `stray` Esc.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a switch notice in the conversation is not taken for Claude Code's own, so no Enter reaches the picker", { timeout: 30_000 }, async (t) => {
  // The conversation above the picker reads like the notice; `s` leaves the picker open, whose Enter saves a default.
  const { id, change } = worker(t, [".attach-said-notice", ".attach-silent"]);
  await assert.rejects(change({ model: "haiku" }), { message: UNCONFIRMED });
  // No `applied` and no `savedDefault`, and nothing `open`.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a switch notice drawn without a bar above its title gets no Enter, and is closed", { timeout: 30_000 }, async (t) => {
  const { id, change } = worker(t, [".attach-notice", ".attach-notice-no-bar"]);
  await assert.rejects(change({ model: "haiku" }), { message: UNCONFIRMED });
  // No `applied`, and no `open` notice after the hang-up.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a quiet screen with the notice's title only in the conversation gets no Esc", { timeout: 30_000 }, async (t) => {
  // Enter on /model shows a question with no input box instead of a picker; the conversation above says "Switch model?".
  const { id, change } = worker(t, [".attach-said-title", ".attach-question-on-enter"]);
  await assert.rejects(change({ model: "haiku" }), { message: UNCONFIRMED });
  // No `stray` Esc reached the question.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a footer left from the level the selection moved from is not read: `s` goes once the footer settles", { timeout: 30_000 }, async (t) => {
  // From max, whose footer offers Enter for the session only, to high, where Enter saves; max's footer stays 450 ms.
  const { id, change } = worker(t, [".attach-enter-session-only", ".attach-stale-footer"]);
  await change({ effort: "high" });
  // No `savedDefault`: Enter never went to high.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], applied: { effort: "high" } }]);
});

test("a footer left from the level the selection moved from for the whole wait refuses the change and closes the picker", { timeout: 30_000 }, async (t) => {
  const { id, change } = worker(t, [".attach-enter-session-only", ".attach-stuck-footer"]);
  await assert.rejects(change({ effort: "high" }), { message: "Choose this effort level in Claude Code's terminal." });
  // No `applied`, no `savedDefault` and nothing `open`.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
});

test("a switch notice drawn no further than its Yes row is confirmed", { timeout: 30_000 }, async (t) => {
  const { id, change } = worker(t, [".attach-notice", ".attach-notice-cut"]);
  await change({ model: "haiku" });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], applied: { model: "haiku" } }]);
});

test("Enter goes only once three reads of the chosen value's footer agree, never `s` from the footer just left", { timeout: 30_000 }, async (t) => {
  // From high to max, whose footer offers Enter for the session only; high's footer, offering `s`, stays 250 ms after
  // the selection reaches max, so the first read sees it.
  const { id, change } = worker(t, [".attach-enter-session-only", ".attach-opens-at-high", ".attach-brief-stale-footer"]);
  await change({ effort: "max" });
  // No `stray` `s` at max and no `savedDefault`.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id], applied: { effort: "max" } }]);
});

test("a selection that leaves the chosen value before the reads agree gets no key: the change is refused and the picker closed", { timeout: 30_000 }, async (t) => {
  // high to xhigh; 100 ms later the selection moves back to high by itself.
  const { id, change } = worker(t, [".attach-wander"]);
  await assert.rejects(change({ effort: "xhigh" }), { message: "Choose this effort level in Claude Code's terminal." });
  // No `applied` and nothing `open`.
  assert.deepEqual(claudeAgents.ran(), [{ cwd: tmpdir(), args: ["attach", id] }]);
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
