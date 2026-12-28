import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeLines, said, setup, transcript, updateStream } from "./fixture.ts";

test("a conversation's plan is in its snapshot as it is now, and a tool's result brings a changed one", { timeout: 10_000 }, async (t) => {
  const { app, request, dir } = await setup(t);
  const id = randomUUID(), log = transcript(dir, "claude", id, claudeLines);
  const plan = async () => (await (await request(`/api/conversations/claude/${id}`)).json()).session.plan;
  assert.equal(await plan(), undefined);

  const folder = join(dir, "claude", "plans", `${id}-drafts`), file = join(folder, "plan-for-review.md");
  mkdirSync(folder, { recursive: true });
  // The agent's other drafts are not the plan.
  writeFileSync(join(folder, "notes.md"), "# Private notes");
  assert.equal(await plan(), undefined);
  writeFileSync(file, " \n");
  assert.equal(await plan(), undefined);
  writeFileSync(file, "# Fix the login\n\n1. Add a test\n");
  utimesSync(file, 1_700_000_000, 1_700_000_000);
  assert.deepEqual(await plan(), { text: "# Fix the login\n\n1. Add a test\n", updatedAt: 1_700_000_000_000 });

  const stream = await updateStream(app, t);
  await stream.follow({ agent: "claude", id });
  assert.equal((await stream.next()).type, "conversation-changed");
  writeFileSync(file, "# Fix the login\n\n1. Reproduce it first\n");
  appendFileSync(log, JSON.stringify(said("r1", 6, "user", [{ type: "tool_result", tool_use_id: "c1", content: "" }])) + "\n");
  assert.equal((await stream.next()).type, "conversation-changed");
  assert.equal((await plan()).text, "# Fix the login\n\n1. Reproduce it first\n");
});

test("a long plan is cut between characters, and a link or a folder in its place is no plan", async (t) => {
  const { request, dir } = await setup(t);
  const id = randomUUID(), folder = join(dir, "claude", "plans", `${id}-drafts`), file = join(folder, "plan-for-review.md");
  transcript(dir, "claude", id, claudeLines);
  mkdirSync(folder, { recursive: true });
  const read = async () => {
    const response = await request(`/api/conversations/claude/${id}`);
    assert.equal(response.status, 200);
    return (await response.json()).session.plan?.text;
  };
  const whole = "a".repeat(64 * 1024);
  writeFileSync(file, whole);
  assert.equal(await read(), whole);
  // The last "é" straddles the limit.
  writeFileSync(file, "a".repeat(64 * 1024 - 1) + "é and more");
  assert.equal(await read(), "a".repeat(64 * 1024 - 1) + "\n\n…");

  rmSync(file);
  writeFileSync(join(dir, "elsewhere.md"), "# Another file");
  symlinkSync(join(dir, "elsewhere.md"), file);
  assert.equal(await read(), undefined);
  rmSync(file);
  mkdirSync(file);
  assert.equal(await read(), undefined);
});
