import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDecisions } from "../src/decisions.ts";
import { SettledQuestions } from "../src/store.ts";

test("a delivered answer settles its question though it cannot be saved, and a dismissal that cannot be saved says so", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "questions-")), warned = t.mock.method(console, "warn", () => {});
  t.after(() => rmSync(dir, { recursive: true }));
  const one = { agent: "claude" as const, id: randomUUID() }, settled = new SettledQuestions(dir);
  const questions = createDecisions({ settled, queued: () => false,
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

test("a question a finish set aside comes back with its Undo, but not once its answer arrived after all", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "questions-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const one = { agent: "claude" as const, id: randomUUID() };
  const questions = createDecisions({ settled: new SettledQuestions(dir), queued: () => false,
    mailbox: { question: (id) => ({ id, session: `claude:${one.id}`, at: 1, text: "Which?", choices: [] }) } });
  let late = () => {};
  await questions.answer("a", one, "r1", async (delivered) => { late = delivered; }); // not confirmed
  assert.equal(questions.setAside(["a", "b"], one), undefined);
  late();
  questions.putBack(["a", "b"]);
  assert.deepEqual(["a", "b"].map(questions.stands), ["settled", "open"]);
  let sent = () => {};
  const answering = questions.answer("a", one, "r2", async () => {}), under = questions.answer("b", one, "r3", () => new Promise<void>((done) => { sent = done; }));
  assert.deepEqual(await answering, { refused: "settled" });
  assert.deepEqual(questions.setAside(["b"], one), { refused: "answering" });
  sent();
  await under;
});

test("while the record of answered questions is damaged no answer goes, because it may be the second one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "questions-")), file = join(dir, "settled-questions.json");
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(file, "{");
  const one = { agent: "claude" as const, id: randomUUID() }, send = async () => assert.fail("it went out");
  const questions = createDecisions({ settled: new SettledQuestions(dir), queued: () => false,
    mailbox: { question: (id) => ({ id, session: `claude:${one.id}`, at: 1, text: "Which?", choices: [] }) } });
  assert.deepEqual(await questions.answer("a", one, "r1", send), { refused: "unreadable" });
  writeFileSync(file, '["a"]');
  assert.deepEqual(await questions.answer("a", one, "r2", send), { refused: "settled" });
  assert.deepEqual(await questions.answer("b", one, "r3", async () => "sent"), { sent: "sent" });
});

test("while that record is damaged a session without open questions can still be finished and restored", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "questions-")), one = { agent: "claude" as const, id: randomUUID() };
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "settled-questions.json"), "{");
  const questions = createDecisions({ settled: new SettledQuestions(dir), queued: () => false, mailbox: { question: () => undefined } });
  assert.equal(questions.setAside([], one), undefined);
  assert.doesNotThrow(() => questions.putBack([]));
});
