import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMailboxQuestions } from "../src/mailbox-questions.ts";
import { SettledQuestions } from "../src/store.ts";

test("a delivered answer settles its question though it cannot be saved, and a dismissal that cannot be saved says so", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "questions-")), warned = t.mock.method(console, "warn", () => {});
  t.after(() => rmSync(dir, { recursive: true }));
  const one = { agent: "claude" as const, id: randomUUID() }, settled = new SettledQuestions(dir);
  const questions = createMailboxQuestions({ settled, queued: () => false,
    mailbox: { question: (id) => ({ id, session: `claude:${one.id}`, at: 1, text: "Which?", choices: [] }) } });
  mkdirSync(join(dir, "settled-questions.json")); // no file can take its place
  assert.throws(() => questions.dismiss("a"));
  assert.equal(questions.stands("a"), "open");
  let sends = 0;
  const send = async (delivered: () => void) => { sends++; delivered(); return "sent"; };
  assert.deepEqual(await questions.answer("a", one, "r1", send), { sent: "sent" });
  assert.deepEqual(await questions.answer("a", one, "r2", send), { refused: "settled" });
  assert.deepEqual([sends, warned.mock.callCount()], [1, 1]);
  rmSync(join(dir, "settled-questions.json"), { recursive: true });
  questions.dismiss("b"); // saves what could not be saved before too
  assert.deepEqual(["a", "b"].map((id) => new SettledQuestions(dir).has(id)), [true, true]);
});
