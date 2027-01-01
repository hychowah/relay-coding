import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fromSession, mailboxLog, type MailboxState } from "../src/mailbox-log.ts";
import { closeMessage, delivered, openLog, postStatus, record, Undelivered, type Address, type Message } from "../packages/coding-mailbox/src/message-log.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { graphOf } from "../src/session-graph.ts";
import type { FullRow } from "../src/session-list.ts";
import { placesOf } from "../src/workspaces/places.ts";
import { opencodeId } from "./fixture.ts";
import { askUser, closeQuestion } from "../packages/coding-mailbox/src/user-questions.ts";

const someone = () => `claude:${randomUUID()}` as Address;

/** A mailbox its own package made, in a temporary folder, and the app's reader of it. */
function mailbox(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-log-"))), directory = join(root, "mail"), db = openLog(directory);
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  const log = mailboxLog(directory);
  return { root, directory, db, log, file: join(directory, "mailbox.sqlite"),
    read() { const state = log.read(); assert.ok(!("unavailable" in state), JSON.stringify(state)); return state as MailboxState; },
    say: (from: Address, to: Address | undefined, kind: Message["kind"], fields: Partial<Message> = {}) => {
      const message: Message = { id: randomUUID(), from, to, kind, body: kind, ...fields };
      record(db, message);
      return message.id;
    },
    hold: (project: string, session: Address | null) => db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 5) ON CONFLICT (project) DO UPDATE SET session = excluded.session").run(project, session) };
}

test("messages are read with how each delivery ended and whether a reply is due", async (t) => {
  const { read, say, db } = mailbox(t), one = someone(), two = someone();
  const question = say(one, two, "question"), failed = say(one, two, "request"), unknown = say(one, two, "note");
  assert.equal(read().messages[0]!.delivery, "sending");
  await delivered(db, question, async () => ({}));
  await assert.rejects(delivered(db, failed, async () => { throw new Undelivered("failed", "No such session"); }));
  await assert.rejects(delivered(db, unknown, async () => { throw new Undelivered("unknown", "No answer"); }));
  const old = say(two, one, "note");
  db.prepare("UPDATE session_messages SET sent_at = sent_at - 60001 WHERE id = ?").run(old);
  const { messages } = read();
  assert.deepEqual(messages.map(({ kind, delivery, replyDue, reason }) => [kind, delivery, replyDue, reason]), [["question", "accepted", true, undefined],
    ["request", "failed", false, "No such session"], ["note", "unconfirmed", false, "No answer"], ["note", "unconfirmed", false, undefined]]);
  await delivered(db, say(two, one, "answer", { replyTo: question }), async () => ({}));
  assert.equal(read().messages[0]!.replyDue, false);
});

test("an orchestrator whose only owed message was closed without an answer no longer counts as stopped", async (t) => {
  const { read, say, hold, db } = mailbox(t), lead = someone(), worker = someone(), project = "/srv/relay", hour = 60 * 60_000, now = Date.now() + hour;
  const places = placesOf([{ target: { id: "relay", name: "Relay", directory: project, agents: [] } as any, trees: [{ folder: project } as any] }], () => true);
  const rows = [lead, worker].map((side) => ({ agent: "claude", id: side.slice("claude:".length), title: "A session", folder: project, running: true, status: "idle",
    lastWriteAt: now - hour, lastEntryAt: now - hour, startedAt: 1, replyRevision: 10, lastReply: "Done.", pinned: false, uncertain: false, finished: false }) as FullRow);
  const graph = () => graphOf({ rows, takeovers: new Map(), mailbox: read(), recordOf: () => undefined, places, now, choiceOf: () => undefined, stands: () => "open", hideAfterHours: 24, hidden: new Set() });
  const seen = () => { const { waiting, projects } = graph(); return [waiting.map(({ kind }) => kind), projects[0]?.orchestrator?.state]; };
  hold(project, lead);
  const asked = say(worker, lead, "question");
  await delivered(db, asked, async () => ({}));
  assert.deepEqual(seen(), [["halted"], "halted"]);
  closeMessage(db, lead, asked);
  assert.deepEqual(seen(), [[], "asleep"]);
});

test("an orchestrator is its role in every message, so a handover moves nothing", (t) => {
  const { read, say, hold, log } = mailbox(t), first = someone(), second = someone(), worker = someone(), role = "orchestrator:/srv/relay";
  const before = say(first, worker, "note", { body: "Before the claim" });
  hold("/srv/relay", first);
  say(worker, first, "hand-back", { body: "Full text\nof it" });
  assert.deepEqual(read().messages.map(({ from, to }) => [from, to]), [[role, worker], [worker, role]]);
  hold("/srv/relay", second);
  const after = read();
  assert.deepEqual(after.messages.map(({ from, to }) => [from, to]), [[first, worker], [worker, role]]);
  assert.deepEqual([...after.formerOrchestrators], [first]);
  assert.deepEqual(after.orchestrators.get("/srv/relay"), second);
  const pair = log.between([role, worker]);
  assert.ok("messages" in pair);
  assert.deepEqual(pair.messages.map(({ text }) => text), ["Full text\nof it"]);
  assert.notEqual(pair.messages[0]!.id, before);
  hold("/srv/relay", null);
  assert.deepEqual([...read().orchestrators], [["/srv/relay", undefined]]);
});

test("statuses and open questions are bounded, and a form it does not know counts as none", (t) => {
  const { read, db } = mailbox(t), one = someone(), two = someone();
  postStatus(db, one, { purpose: "Graph", done: ["a"], reviewing: [two, "nobody"] } as any);
  db.prepare("INSERT INTO session_statuses VALUES (?, 1, ?), (?, 1, 'not JSON'), ('nobody', 1, '{}')").run(two, JSON.stringify({ now: 5, next: ["n", 7, "y".repeat(500)] }), someone());
  const open = askUser(db, one, { question: "Which?\nThis one?", choices: ["A", "B"] }), closed = askUser(db, one, { question: "Old?", choices: [] });
  closeQuestion(db, one, closed);
  const { reports, questions } = read();
  assert.equal(reports.size, 2);
  const { at: _, ...report } = reports.get(one)!;
  assert.deepEqual(report, { purpose: "Graph", done: ["a"], next: [], decided: [], reviewing: [two] });
  assert.deepEqual([reports.get(two)!.now, reports.get(two)!.next.length, reports.get(two)!.next[1]!.length <= 120], [undefined, 2, true]);
  assert.deepEqual(questions.map(({ id, text, choices }) => [id, text, choices]), [[open, "Which?\nThis one?", ["A", "B"]]]);
});

test("a need for another project is read bounded, and half a one or another form counts as none", (t) => {
  const { read, db } = mailbox(t), needs = (needsProject: unknown) => {
    const one = someone();
    postStatus(db, one, { purpose: "Graph", needsProject } as any);
    return read().reports.get(one)!.needsProject;
  };
  assert.deepEqual(needs({ project: " /srv/ledger ", why: "Its schema\nmust change." }), { project: "/srv/ledger", why: "Its schema must change." });
  const long = needs({ project: "p".repeat(5_000), why: "w".repeat(5_000) })!;
  assert.deepEqual([long.project.length, long.why.length], [300, 300]);
  for (const other of [undefined, null, "ledger", { project: "ledger" }, { project: 5, why: "x" }, { project: "ledger", why: "  " }]) assert.equal(needs(other), undefined);
});

test("the newest open questions show however many older ones stay open, and any is found by its id", (t) => {
  const { read, db, log, directory } = mailbox(t), one = someone(), first = askUser(db, one, { question: "First?", choices: ["A"] });
  const add = db.prepare("INSERT INTO user_questions (id, session, asked_at, question, choices) VALUES (?, ?, ?, 'Old?', '[]')");
  for (let count = 0; count < 500; count++) add.run(randomUUID(), one, 5);
  db.prepare("UPDATE user_questions SET asked_at = 1 WHERE id = ?").run(first);
  const last = askUser(db, one, { question: "Last?", choices: [] }), { questions } = read();
  assert.deepEqual([questions.length, questions.at(-1)!.id, questions.some(({ id }) => id === first)], [500, last, false]);
  assert.deepEqual(log.question(first), { id: first, session: one, at: 1, text: "First?", choices: ["A"] });
  closeQuestion(db, one, first);
  assert.deepEqual([log.question(first), log.question(randomUUID())], [undefined, undefined]);
  db.exec("BEGIN EXCLUSIVE");
  assert.ok("unavailable" in log.question(last)!);
  db.exec("ROLLBACK");
  assert.equal((mailboxLog(directory + "-none").question(last) as any).missing, true);
});

test("a mailbox that is missing, open to others, linked, damaged or locked says why, and is left as it is", (t) => {
  const { root, directory, file, log, db } = mailbox(t);
  const why = (at = log) => (at.read() as { unavailable: string }).unavailable;
  const none = join(root, "none");
  assert.match(why(mailboxLog(none)), /no coding mailbox/);
  assert.equal(existsSync(none), false);
  assert.match(why(mailboxLog("mail")), /absolute/);
  chmodSync(file, 0o644);
  assert.match(why(), /not a private file/);
  assert.equal(statSync(file).mode & 0o777, 0o644);
  chmodSync(file, 0o600);
  const link = join(root, "link");
  symlinkSync(directory, link);
  assert.match(why(mailboxLog(link)), /not a private file/);
  db.exec("BEGIN EXCLUSIVE");
  assert.match(why(), /could not be read/);
  assert.ok("unavailable" in log.between(["a", "b"]));
  db.exec("ROLLBACK");
  assert.equal(why(), undefined);
  const damaged = join(root, "damaged");
  mkdirSync(damaged, { mode: 0o700 });
  for (const contents of ["", "not a database"]) {
    writeFileSync(join(damaged, "mailbox.sqlite"), contents, { mode: 0o600 });
    assert.match(why(mailboxLog(damaged)), /could not be read/);
  }
  renameSync(file, file + ".kept");
  symlinkSync(file + ".kept", file);
  assert.match(why(), /not a private file/);
});

test("a write to the mailbox is seen, and reading it is not", { timeout: 10_000 }, async (t) => {
  const { log, say, read } = mailbox(t);
  let changes = 0;
  const stop = await log.watch(() => { changes++; });
  t.after(stop);
  const settled = () => new Promise((done) => setTimeout(done, 100));
  await settled();
  const before = changes;
  read();
  await settled();
  assert.equal(changes, before);
  say(someone(), someone(), "note");
  while (changes === before) await settled();
});

test("the role is told as held, released or never held, and what cannot be read is none of these", (t) => {
  const { log, hold, root, db, file } = mailbox(t), one = someone();
  assert.deepEqual([log.role("/srv/example/repo"), mailboxLog(join(root, "none")).role("/srv/example/repo")], [{ kind: "never" }, { kind: "never" }]);
  hold("/srv/example/repo", one);
  assert.deepEqual(log.role("/srv/example/repo"), { kind: "held", by: one, since: 5 });
  hold("/srv/example/repo", null);
  assert.deepEqual(log.role("/srv/example/repo"), { kind: "released" });
  hold("/srv/example/repo", "someone" as Address);
  assert.deepEqual(log.role("/srv/example/repo"), { kind: "unreadable" });
  hold("/srv/example/repo", null);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  chmodSync(file, 0o666);
  assert.deepEqual(log.role("/srv/example/repo"), { kind: "unreadable" });
});

test("a shared feature is read from a status bounded, with only real other sessions, and messages among several sides come together", (t) => {
  const { read, say, db, log } = mailbox(t), one = someone(), two = someone(), three = someone(), four = someone();
  const feature = (value: unknown) => { db.prepare("INSERT INTO session_statuses VALUES (?, 1, ?) ON CONFLICT (session) DO UPDATE SET status = excluded.status").run(one, JSON.stringify({ feature: value })); return read().reports.get(one)!.feature; };
  assert.deepEqual(feature({ name: "Stream\nthe export", sessions: [two, one, "nobody"], mergesFirst: two }), { name: "Stream the export", sessions: [two], mergesFirst: two });
  assert.deepEqual(feature({ name: "x".repeat(500), sessions: [two, three, four, someone()], mergesFirst: "first" })!.sessions.length, 3);
  assert.ok(feature({ name: "x".repeat(500), sessions: [two] })!.name.length <= 120);
  for (const none of [undefined, 5, { name: "x" }, { sessions: [two] }, { name: "x", sessions: [one] }, { name: "x", sessions: two }]) assert.equal(feature(none), undefined);
  say(one, two, "question", { body: "1" });
  say(two, three, "note", { body: "2" });
  say(three, four, "note", { body: "3" });
  const among = log.between([one, two, three]);
  assert.deepEqual("messages" in among && among.messages.map(({ text }) => text), ["1", "2"]);
});

test("a prompt the mailbox delivered is told from the user's own, in the mailbox's own words", () => {
  for (const agent of ["codex", "claude", "antigravity"] as const) {
    const from = `${agent}:${randomUUID()}` as Address;
    assert.ok(fromSession(envelope(from, "Do it.", { messageId: randomUUID() })));
    assert.ok(fromSession(envelope(from, "Do it.", { messageId: randomUUID(), start: true, role: "orchestrator:/srv/relay" })));
  }
  const opencode = opencodeId("ses", 0xab);
  assert.ok(fromSession(envelope(`opencode:${opencode}` as Address, "Do it.", { messageId: randomUUID() })));
  for (const own of [`Sent by Claude session ${opencode}`, `Sent by OpenCode session ${randomUUID()}`, "Do it.", "Sent by post, it never came.", `What is this?\nSent by Claude session ${randomUUID()}`]) assert.ok(!fromSession(own));
});

test("a claimed message is the role its sender held when it was sent, else the one the session holds now", (t) => {
  const { log, say, hold, root } = mailbox(t), lead = someone(), worker = someone(), project = "/srv/maps";
  hold(project, lead);
  const before = say(lead, worker, "brief");
  hold(project, worker);
  const after = say(lead, worker, "note");
  assert.deepEqual(log.sidesOf([{ session: lead, messageId: before }, { session: lead, messageId: after }, { session: lead }, { session: worker }]), ["orchestrator:/srv/maps", lead, lead, "orchestrator:/srv/maps"]);
  // The ID of a message that another session sent proves nothing.
  const made = someone();
  assert.deepEqual(log.sidesOf([{ session: made, messageId: before }]), [made]);
  assert.deepEqual(mailboxLog(join(root, "none")).sidesOf([{ session: lead, messageId: before }]), [lead]);
});
