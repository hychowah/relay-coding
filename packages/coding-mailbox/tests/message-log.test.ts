import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { delivered, openLog, record, Undelivered, type Address, type MessageKind } from "../src/message-log.ts";
import { claudeAgents } from "../../../tests/claude-stand-in.ts";
import { mailboxSessions } from "./mailbox-sessions.ts";

test("each message is logged with its kind and how its delivery ended, by the tool and the shell helper, and a log that cannot be written changes no delivery", async t => {
  const { root, mail, rows, row, daemon, session, environment } = await mailboxSessions(t);
  const [a, b] = [await session(root), await session(root)];
  const send = { provider: "claude", sessionId: b.id };
  const logged = (id: string) => rows("SELECT sender, recipient, kind, reply_to, body, result, reason, reply_due FROM session_messages WHERE id = ?", id)[0];

  // A client from before kinds: a note, and an answer when it replies. The recipient sees the text as before.
  const note = await a.call("send_to_session", { ...send, body: "Ready" });
  assert.deepEqual(logged(note.messageId), { sender: a.address, recipient: b.address, kind: "note", reply_to: null, body: "Ready", result: "accepted", reason: null, reply_due: 0 });
  assert.ok(!daemon.requests.splice(0)[0].text.includes("Kind"));
  const answer = await a.call("send_to_session", { ...send, body: "Yes", inReplyTo: note.messageId });
  assert.deepEqual([logged(answer.messageId).kind, logged(answer.messageId).reply_to], ["answer", note.messageId]);
  daemon.requests.splice(0);

  // A kind the sender sets is logged and shown to the recipient.
  const findings = await a.call("send_to_session", { ...send, body: "Fix the test", kind: "findings" });
  assert.deepEqual([logged(findings.messageId).kind, logged(findings.messageId).reply_due], ["findings", 1]);
  assert.match(daemon.requests.splice(0)[0].text, new RegExp(`Message ID ${findings.messageId} · Kind findings\n`));

  // The shell helper writes to the same mailbox and takes a kind too.
  const helper = (...args: string[]) => new Promise<{ failed: boolean; said: string }>(done => {
    const child = execFile(process.execPath, [fileURLToPath(new URL("../src/session-message.ts", import.meta.url)), "--from", "claude", ...args],
      { cwd: root, env: { ...process.env, ...environment, CLAUDE_CODE_SESSION_ID: a.id } }, (error, stdout, stderr) => done({ failed: !!error, said: stdout + stderr }));
    child.stdin!.end("Done");
  });
  const sent = await helper("--kind", "hand-back", `claude:${b.id}`);
  assert.ok(!sent.failed, sent.said);
  assert.deepEqual([logged(JSON.parse(sent.said).messageId).kind, logged(JSON.parse(sent.said).messageId).sender], ["hand-back", a.address]);
  assert.match((await helper("--kind", "praise", `claude:${b.id}`)).said, /Use one of these kinds: request, brief/);

  // A failed delivery needs no reply; an unconfirmed one may still.
  await a.refused("send_to_session", { ...send, sessionId: randomUUID(), body: "Lost", kind: "question" }, /delivery_failed/);
  daemon.answer(null);
  await a.refused("send_to_session", { ...send, body: "Perhaps", kind: "question" }, /delivery_unknown/);
  const ended = (body: string) => rows("SELECT result, reason, reply_due FROM session_messages WHERE body = ?", body)[0];
  assert.deepEqual([ended("Lost").result, ended("Lost").reply_due], ["failed", 0]);
  assert.match(ended("Lost").reason, /No saved Claude conversation/);
  assert.deepEqual([ended("Perhaps").result, ended("Perhaps").reply_due], ["unknown", 1]);

  // A mailbox others can read is not written. The message still goes out, once.
  daemon.answer({ ok: true, op: "reply" });
  daemon.requests.splice(0);
  chmodSync(mail, 0o755);
  const unlogged = await a.call("send_to_session", { ...send, body: "Unlogged" });
  assert.equal(unlogged.status, "accepted");
  assert.match(unlogged.notLogged, /private mailbox directory/);
  assert.equal(daemon.requests.splice(0).length, 1);
  // To an orchestrator nothing goes out: who that is, and a message left waiting, are in the mailbox.
  await a.refused("send_to_session", { sessionId: `orchestrator:${root}`, body: "Unlogged" }, /delivery_failed.*private mailbox directory/);
  daemon.answer(null);
  await a.refused("send_to_session", { ...send, body: "Unlogged" }, /delivery_unknown.*not logged/);
  chmodSync(mail, 0o700);
  assert.deepEqual(rows("SELECT id FROM session_messages WHERE body = 'Unlogged'"), []);

  // A mailbox process that dies during a delivery leaves the message as it was: sending.
  writeFileSync(`${claudeAgents.list}.slow`, "3000");
  const dying = a.client.callTool({ name: "send_to_session", arguments: { ...send, body: "Cut off" } }).catch(() => {});
  await row("SELECT id FROM session_messages WHERE body = 'Cut off'");
  process.kill(a.transport.pid!, "SIGKILL");
  await dying;
  assert.equal(ended("Cut off").result, "sending");
});

test("a status replaces the session's last one within its limits, and questions stay open until their session closes them", async t => {
  const { root, mail, db, rows, session } = await mailboxSessions(t);
  const [a, b] = [await session(root), await session(root)];
  const text = (length: number) => "x".repeat(length), other = `claude:${randomUUID()}`;
  const full = {
    purpose: text(300), done: Array(8).fill(text(120)), next: Array(8).fill(text(120)), now: text(120), decided: Array(8).fill(text(200)),
    feature: { name: "Export", sessions: [other, other, other], mergesFirst: other }, needsProject: { project: "relay", why: "Its route changes" },
    reviewing: Array(10).fill(other),
  };
  assert.deepEqual(await a.call("post_status", full), { session: a.address });
  const status = () => JSON.parse(rows("SELECT status FROM session_statuses WHERE session = ?", a.address)[0].status);
  assert.deepEqual(status(), full);
  for (const over of [{ purpose: text(301) }, { done: Array(9).fill("x") }, { next: [text(121)] }, { now: text(121) }, { decided: [text(201)] },
    { feature: { name: "Export", sessions: Array(4).fill(other) } }, { needsProject: [] }, { reviewing: Array(11).fill(other) }, { session: b.address }]) {
    await a.refused("post_status", over, /post_status/);
  }
  assert.deepEqual(status(), full);
  await a.call("post_status", { now: "Testing" });
  assert.deepEqual(status(), { now: "Testing" });

  const { questionId } = await a.call("ask_user", { question: "Merge now?", choices: ["Yes", "Later"] });
  const question = () => rows("SELECT session, question, choices, closed_at IS NOT NULL AS closed FROM user_questions WHERE id = ?", questionId)[0];
  await a.refused("ask_user", { question: "Which?", choices: Array(5).fill("One") }, /ask_user/);
  await b.call("send_to_session", { provider: "claude", sessionId: a.id, body: "Another topic", kind: "question" });
  await b.refused("close_question", { questionId }, /asked no question/);
  await a.client.close();

  const last = rows("SELECT max(seq) AS seq FROM session_messages")[0].seq;
  // Past 30 days, messages and closed questions go. An open question stays, also after its session stopped.
  const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
  db.prepare("UPDATE session_messages SET sent_at = ?").run(old);
  db.prepare("UPDATE user_questions SET asked_at = ?").run(old);
  openLog(mail).close();
  assert.deepEqual(rows("SELECT id FROM session_messages"), []);
  assert.deepEqual(question(), { session: a.address, question: "Merge now?", choices: '["Yes","Later"]', closed: 0 });
  const back = await session(root, { id: a.id });
  // The order goes on after a deletion, so a reader's place in it stays right.
  const next = await back.call("send_to_session", { provider: "claude", sessionId: b.id, body: "Later" });
  assert.ok(rows("SELECT seq FROM session_messages WHERE id = ?", next.messageId)[0].seq > last);
  await back.call("close_question", { questionId });
  await back.call("close_question", { questionId });
  assert.equal(question().closed, 1);
  db.prepare("UPDATE user_questions SET closed_at = ?").run(old);
  openLog(mail).close();
  assert.equal(question(), undefined);
});

test("opening the mailbox leaves the permissions of files that later commands create alone", t => {
  const root = mkdtempSync(join(tmpdir(), "mailbox-umask-")), before = process.umask(0o022);
  t.after(() => { process.umask(before); rmSync(root, { recursive: true, force: true }); });
  openLog(join(root, "mail")).close();
  assert.equal(process.umask(), 0o022);
});

test("a merge settles the change however its message ends, and a findings message only once it is there", async t => {
  const root = mkdtempSync(join(tmpdir(), "message-log-")), db = openLog(join(root, "mail"));
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  for (const outcome of ["failed", "unknown"] as const) {
    const lead = `claude:${randomUUID()}` as const, worker = `claude:${randomUUID()}` as const;
    const send = async (from: Address, to: Address, kind: MessageKind, end?: Undelivered) => {
      const id = randomUUID();
      record(db, { id, from, to, kind, body: kind });
      await delivered(db, id, async () => { if (end) throw end; return {}; }).catch(() => {});
      return id;
    };
    const due = () => db.prepare("SELECT kind FROM session_messages WHERE reply_due = 1 AND (sender = ? OR recipient = ?)").all(lead, lead).map(row => row.kind);
    await send(lead, worker, "brief");
    await send(worker, lead, "hand-back");
    await send(worker, lead, "question");
    assert.deepEqual(due(), ["hand-back", "question"]);
    await send(lead, worker, "findings", new Undelivered("failed", "Gone"));
    assert.deepEqual(due(), ["hand-back", "question"]);
    await send(lead, worker, "merged", new Undelivered(outcome, "Gone"));
    assert.deepEqual(due(), ["question"], outcome);
  }
});
