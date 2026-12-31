// Messages of other sessions to OpenCode conversations (opencode-queue.ts, opencode-delivery.ts): none is lost or goes out
// twice, the user goes first, and one that cannot go on stops in sight. The server is the stand-in, the database synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import { deliverToOpencode, listenForDeliveries, type MailboxMessage } from "../src/opencode/opencode-delivery.ts";
import type { OpencodeDrive } from "../src/opencode/opencode-drive.ts";
import { createOpencodeQueue, mayHaveArrived } from "../src/opencode/opencode-queue.ts";
import { OpencodeQueued } from "../src/store.ts";
import { opencodeId } from "./fixture.ts";
import { until, world } from "./opencode-world.ts";

const mail = (text: string, more: Partial<MailboxMessage> = {}): MailboxMessage => ({ messageId: randomUUID(), from: `claude:${randomUUID()}`, text, resume: true, ...more });
const says = (type: typeof RpcUnavailable | typeof RpcUnconfirmed, reason: RegExp) => (error: Error) => error instanceof type && reason.test(error.message);

function queues(t: TestContext) {
  const base = world(t), dataDir = join(base.dir, "data"), file = join(dataDir, "opencode-queued.json");
  /** The queue over `drive`, whose conversations go by its own rules. A new one over the same folder is the app after a restart. */
  const queue = (drive: OpencodeDrive = base.drive, waits: object = {}, begin = true) => {
    const made = createOpencodeQueue({ store: new OpencodeQueued(dataDir), drive, send: (id, message, yields) => drive.send(id, message, yields), waits: { again: 20, ...waits } });
    if (begin) made.begin();
    return { ...made, press: (id: string, text: string) => made.first(id, () => drive.send(id, { text, requestId: randomUUID() }, () => {})) };
  };
  const busy = (id: string) => base.put({ status: { [id]: { type: "busy" } } }), idle = () => base.put({ status: {} });
  return { ...base, dataDir, file, queue, busy, idle };
}

test("a message goes in at once, or when the turn ends, in order, and its text is kept no longer", async (t) => {
  const { drive, queue, started, texts, busy, idle, file } = queues(t), id = await started(), { take, waiting } = queue();
  assert.equal(await take(id, mail("Second")), "sent");
  assert.deepEqual([texts(id), waiting(id)], [["First", "Second"], undefined]);
  await busy(id);
  await until(() => drive.live(id));
  const third = mail("Third");
  assert.deepEqual([await take(id, third), await take(id, mail("Fourth"))], ["queued", "queued"]);
  assert.deepEqual([waiting(id)!.queued.map(({ text }) => text), waiting(id)!.queued[0]!.from, statSync(file).mode & 0o777], [["Third", "Fourth"], third.from, 0o600]);
  assert.deepEqual(texts(id), ["First", "Second"]);
  await idle();
  await until(() => !waiting(id));
  assert.deepEqual(texts(id), ["First", "Second", "Third", "Fourth"]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /Second|Third|Fourth/);
});

test("the user goes first, also right after a restart, and is not refused because a message waits", async (t) => {
  const { app, queue, started, texts, idle, dataDir, prompts } = queues(t), id = await started();
  await idle();
  new OpencodeQueued(dataDir).set(id, { queued: [mail("From a session")] });
  // The queue has begun with its message when the user presses.
  const { press, waiting } = queue(app());
  assert.equal(waiting(id)!.sending, true);
  await press(id, "From the user");
  await until(() => !waiting(id));
  assert.deepEqual([texts(id), prompts().length], [["First", "From the user", "From a session"], 3]);
});

test("a message that arrived before this app noted it is not sent again after a restart, not even once the user has sent", async (t) => {
  const { drive, app, queue, started, texts, dataDir } = queues(t), id = await started();
  for (const stopped of [undefined, { reason: "Held", at: 1 }]) {
    const sent = mail(`Arrived, ${stopped ? "stopped" : "waiting"}`);
    await drive.send(id, { text: sent.text, requestId: sent.messageId });
    new OpencodeQueued(dataDir).set(id, { queued: [sent], ...(stopped ? { stopped } : {}) });
    const { press, waiting, goOn } = queue(app());
    await press(id, `User, ${stopped ? "stopped" : "waiting"}`);
    goOn(id);
    await until(() => !waiting(id));
  }
  assert.deepEqual(texts(id), ["First", "Arrived, waiting", "User, waiting", "Arrived, stopped", "User, stopped"]);
});

test("one that is stored late is found, and the user's next message does not make it go out twice", async (t) => {
  const { app, queue, opencode, started, texts, prompts } = queues(t), id = await started(), { take, waiting, press } = queue(app(50), { again: 60_000 });
  await opencode.put({ prompt: { after: 300 } });
  assert.equal(await take(id, mail("Late")), "queued");
  await opencode.put({ prompt: { after: 0 } });
  await until(() => texts(id).length === 2);
  await press(id, "User");
  await until(() => !waiting(id));
  assert.deepEqual([texts(id), prompts().length], [["First", "Late", "User"], 3]);
});

test("one that is not known to have arrived stops, and Go on only looks before a second press sends it", async (t) => {
  const { app, queue, opencode, started, texts, prompts } = queues(t), id = await started(), { take, waiting, goOn } = queue(app(50), { unsure: 100 });
  await opencode.put({ prompt: "never" });
  const lost = mail("Lost");
  assert.equal(await take(id, lost), "queued");
  await until(() => waiting(id)?.stopped);
  assert.match(waiting(id)!.stopped!.reason, /not known whether the first message arrived/);
  assert.deepEqual([waiting(id)!.stopped!.about, prompts().length], [lost.messageId, 2]);
  await assert.rejects(take(id, mail("Next")), says(RpcUnavailable, /stopped until the user lets them go on/));
  const settled = () => until(() => !waiting(id)?.sending);
  goOn(id);
  await settled();
  assert.deepEqual([waiting(id)!.stopped!.look, prompts().length], [true, 2]);
  // Its server ends, so it can no longer arrive.
  process.kill(opencode.starts().findLast(({ args }) => args[0] === "serve")!.pid);
  await until(() => { if (!waiting(id)!.sending && waiting(id)!.stopped?.look) goOn(id); return /did not arrive/.test(waiting(id)!.stopped?.reason ?? ""); });
  assert.deepEqual(texts(id), ["First"]);
  goOn(id);
  await until(() => !waiting(id));
  assert.deepEqual(texts(id), ["First", "Lost"]);
});

test("a refusal reaches the sender once, or stops the queue once the sender was told it waits, without what OpenCode said", async (t) => {
  const { drive, queue, opencode, started, texts, busy, idle, put } = queues(t), id = await started(), { take, waiting, remove } = queue();
  await opencode.put({ prompt: { fails: "Refused: Second" } });
  await assert.rejects(take(id, mail("Second")), (error: Error) => says(RpcUnavailable, /OpenCode refused the message/)(error) && !/Second/.test(error.message));
  assert.equal(waiting(id), undefined);
  await busy(id);
  await until(() => drive.live(id));
  const third = mail("Third"), fourth = mail("Fourth");
  await take(id, third);
  await take(id, fourth);
  await idle();
  await until(() => waiting(id)?.stopped);
  assert.doesNotMatch(waiting(id)!.stopped!.reason, /Second|Third/);
  // Taking out the one it was about lets the rest go on.
  await put({ prompt: { after: 0 } });
  assert.equal(remove(id, third.messageId), true);
  assert.equal(remove(id, third.messageId), false);
  await until(() => !waiting(id));
  assert.deepEqual(texts(id), ["First", "Fourth"]);
});

test("what the user holds waits, also over a restart, until they let it go on", async (t) => {
  const { drive, app, queue, started, texts, busy, idle } = queues(t), id = await started(), { take, waiting, hold, press } = queue();
  hold(id);
  assert.equal(waiting(id), undefined);
  await busy(id);
  await until(() => drive.live(id));
  await take(id, mail("Second"));
  hold(id);
  await idle();
  await until(() => !drive.live(id));
  await press(id, "User");
  assert.deepEqual([texts(id), waiting(id)!.queued.length], [["First", "User"], 1]);
  const again = queue(app());
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(texts(id), ["First", "User"]);
  again.goOn(id);
  await until(() => !again.waiting(id));
  assert.deepEqual(texts(id), ["First", "User", "Second"]);
});

test("a choice another program overruled stops the queue instead of sending with another mode", async (t) => {
  const { drive, queue, started, texts, busy, idle, store, rows } = queues(t), id = await started(), { take, waiting, goOn } = queue();
  await busy(id);
  await until(() => drive.live(id));
  await take(id, mail("Second"));
  assert.equal(drive.choose(id, { mode: "plan" }), "done");
  store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(JSON.stringify({ id: "other", providerID: "example" }), id));
  await idle();
  await until(() => waiting(id)?.stopped);
  assert.match(waiting(id)!.stopped!.reason, /Another program changed the model, effort or mode/);
  assert.deepEqual(texts(id), ["First"]);
  goOn(id);
  await until(() => !waiting(id));
  assert.deepEqual([texts(id), rows("SELECT agent FROM session WHERE id = ?", id)[0]!.agent], [["First", "Second"], "build"]);
});

test("a message is refused when the queue is full, when it cannot be saved, or for live-only delivery with no server", async (t) => {
  const { app, drive, queue, started, busy, prompts, dataDir } = queues(t), id = await started(), { take } = queue();
  await busy(id);
  await until(() => drive.live(id));
  for (let count = 0; count < 20; count++) assert.equal(await take(id, mail(`Message ${count}`)), "queued");
  await assert.rejects(take(id, mail("One more")), says(RpcUnavailable, /20 messages already wait/));
  const other = opencodeId("ses", 7);
  await assert.rejects(queue({ ...app(), awake: () => false }).take(other, mail("Live only", { resume: false })), says(RpcUnavailable, /sleeps/));
  chmodSync(dataDir, 0o500);
  await assert.rejects(take(other, mail("Unsaved")), says(RpcUnavailable, /could not save the message/)).finally(() => chmodSync(dataDir, 0o700));
  assert.equal(prompts().length, 1);
});

test("the socket hands over one checked message and says what became of it", async (t) => {
  const { dir } = world(t), folder = join(dir, "mail"), id = opencodeId("ses", 5), path = join(folder, "opencode.sock"), seen: unknown[] = [];
  let take = async (to: string, message: MailboxMessage): Promise<"sent" | "queued"> => { seen.push([to, message]); return "queued"; };
  const message = mail("Größe\nTwo lines"), send = () => deliverToOpencode(folder, id, message);
  await assert.rejects(send(), says(RpcUnavailable, /app does not run/));
  const first = await listenForDeliveries(folder, (to, given) => take(to, given));
  t.after(() => first.close());
  assert.deepEqual([await send(), seen, statSync(folder).mode & 0o777, statSync(path).mode & 0o777], ["queued", [[id, { id, ...message }]], 0o700, 0o600]);
  take = async () => { throw new RpcUnavailable("20 messages already wait"); };
  await assert.rejects(send(), says(RpcUnavailable, /already wait/));
  // Another running app keeps its socket.
  await assert.rejects(listenForDeliveries(folder, take), /Another running coding sessions app/);
  assert.ok(existsSync(path));
  // What is not such a message is not taken.
  const raw = (line: string) => new Promise<string>((done) => { const socket = connect(path, () => socket.write(line)); let text = ""; socket.on("data", (part) => { text += part; }); socket.on("error", () => {}); socket.on("close", () => done(text)); });
  seen.length = 0;
  take = async (to, given) => { seen.push([to, given]); return "sent"; };
  for (const wrong of ["no JSON", "null", { ...message, id: "ses_1" }, { ...message, id, messageId: "1" }, { ...message, id, text: " " }, { ...message, id, from: "x" }, { ...message, id, resume: 1 }])
    assert.match(await raw(`${typeof wrong === "string" ? wrong : JSON.stringify(wrong)}\n`), /does not know this form/);
  assert.equal(await raw("x".repeat(600 * 1024)), "");
  assert.deepEqual(seen, []);
  // A folder others can open is not used.
  chmodSync(folder, 0o755);
  await assert.rejects(send(), says(RpcUnavailable, /not private/));
  chmodSync(folder, 0o700);
});

test("a hand-over that is cut off after the message was written is not known, and a left-over socket is replaced", async (t) => {
  const { dir } = world(t), folder = join(dir, "data"), path = join(folder, "opencode.sock"), id = opencodeId("ses", 5);
  const app = createServer((socket) => { socket.once("data", () => socket.destroy()); });
  await new Promise<void>((done) => app.listen(path, done));
  chmodSync(path, 0o600);
  await assert.rejects(deliverToOpencode(folder, id, mail("Cut")), says(RpcUnconfirmed, /did not say/));
  await new Promise((done) => app.close(done));
  writeFileSync(path, "");
  const again = await listenForDeliveries(folder, async () => "sent");
  t.after(() => again.close());
  assert.equal(await deliverToOpencode(folder, id, mail("Now")), "sent");
});

test("the user's message that arrived unnoticed is not sent again, however many messages of other sessions went after it", async (t) => {
  const { app, queue, opencode, started, texts, prompts } = queues(t), id = await started(), drive = app(50), { take, waiting, first } = queue(drive);
  const mine = { text: "Mine", requestId: randomUUID() }, press = () => first(id, () => drive.send(id, mine, () => {}));
  await opencode.put({ prompt: { after: 300 } });
  await assert.rejects(press(), RpcUnconfirmed);
  await until(() => texts(id).length === 2);
  await opencode.put({ prompt: { after: 0 } });
  for (const text of ["One", "Two", "Three"]) await take(id, mail(text));
  await until(() => !waiting(id));
  await press();
  assert.deepEqual([texts(id), prompts().length], [["First", "Mine", "One", "Two", "Three"], 5]);
});

test("one that counted as refused and was stored after all is not sent again by Go on, also after the user's own message", async (t) => {
  const { drive, queue, opencode, started, texts, prompts, busy, idle } = queues(t), id = await started(), { take, waiting, press, goOn } = queue();
  await busy(id);
  await until(() => drive.live(id));
  await take(id, mail("Second"));
  await opencode.put({ prompt: { fails: "The provider failed", after: 1_200 } });
  await idle();
  await until(() => waiting(id)?.stopped);
  await opencode.put({ prompt: { after: 0 } });
  await press(id, "User");
  await until(() => texts(id).includes("Second"));
  if (waiting(id)) goOn(id);
  await until(() => !waiting(id));
  assert.deepEqual([[...texts(id)].sort(), prompts().length], [["First", "Second", "User"], 3]);
});

test("nothing goes out before the app may begin, because another one may have the same messages", async (t) => {
  const { queue, app, started, prompts, dataDir, texts } = queues(t), id = await started();
  new OpencodeQueued(dataDir).set(id, { queued: [mail("Second")] });
  const { begin, waiting } = queue(app(), {}, false);
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual([waiting(id)!.sending, prompts().length], [false, 1]);
  begin();
  await until(() => !waiting(id));
  assert.deepEqual(texts(id), ["First", "Second"]);
});

test("when the data folder cannot be written, a hold says so, and a refused message is not called unsent", async (t) => {
  const { drive, queue, opencode, started, busy, idle, dataDir, texts } = queues(t), id = await started(), { take, hold, waiting } = queue(drive, { again: 60_000 });
  const unwritable = async (work: () => Promise<void>) => { chmodSync(dataDir, 0o500); try { await work(); } finally { chmodSync(dataDir, 0o700); } };
  await busy(id);
  await until(() => drive.live(id));
  await take(id, mail("Second"));
  await unwritable(async () => { assert.throws(() => hold(id)); });
  assert.equal(waiting(id)!.stopped, undefined);
  await idle();
  await until(() => !waiting(id));
  // Refused for good, but still in the file.
  await opencode.put({ prompt: { fails: "Refused" , after: 60_000 } });
  const refused = take(id, mail("Third"));
  await until(() => waiting(id)?.sending && opencode.requests().filter(({ path }) => path.endsWith("/prompt_async")).length === 3);
  await unwritable(() => assert.rejects(refused, RpcUnconfirmed));
  assert.deepEqual(texts(id), ["First", "Second"]);
});

test("after the user's message that leaves Ask first for Plan, a waiting one goes out in Plan, however late OpenCode stores the rules", async (t) => {
  const { drive, queue, opencode, started, texts, prompts } = queues(t), { take, waiting, press } = queue();
  await started(); // its server runs
  await opencode.put({ agent: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "allow" }] }] });
  const id = await started("ask-first");
  await opencode.put({ rulesAfter: 60 });
  assert.equal(drive.choose(id, { mode: "plan" }), "done");
  const pressed = press(id, "From the user");
  await until(() => texts(id).length === 2);
  assert.equal(await take(id, mail("From a session")), "queued");
  await pressed;
  assert.equal(drive.next(id)!.mode, "plan");
  await until(() => !waiting(id));
  assert.deepEqual([texts(id), prompts().slice(-2).map(({ body }) => body.agent)], [["First", "From the user", "From a session"], ["plan", "plan"]]);
});

test("when the rules do not change in time, the message still counts as sent, a waiting one stops, and the user's next is refused once", async (t) => {
  const { drive, queue, opencode, started, texts, prompts } = queues(t), { take, waiting, press, goOn } = queue();
  await started(); // its server runs
  await opencode.put({ agent: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "allow" }] }], keepsRules: true });
  const id = await started("ask-first"), before = prompts().length;
  drive.choose(id, { mode: "plan" });
  const pressed = press(id, "Second");
  await until(() => texts(id).length === 2);
  // Not while the rules are read back.
  assert.notEqual(drive.choose(id, { mode: "own-rules" }), "done");
  assert.equal(await take(id, mail("From a session")), "queued");
  await pressed;
  await until(() => waiting(id)?.stopped);
  assert.match(waiting(id)!.stopped!.reason, /did not leave Ask first/);
  assert.equal(prompts().length, before + 1);
  await assert.rejects(press(id, "Third"), says(RpcUnavailable, /did not leave Ask first with your last message.*Nothing was sent/));
  await press(id, "Third");
  goOn(id);
  await until(() => !waiting(id));
  assert.deepEqual([texts(id), prompts().length], [["First", "Second", "Third", "From a session"], before + 3]);
});

test("a message that left Ask first and is found only later holds the next one back until its rules are there", async (t) => {
  const { app, opencode, started, texts, prompts } = queues(t), drive = app(50);
  await started(); // its server runs
  await opencode.put({ agent: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "allow" }] }] });
  const id = await started("ask-first");
  drive.choose(id, { mode: "plan" });
  await opencode.put({ prompt: { after: 200 }, rulesAfter: 60 });
  await assert.rejects(drive.send(id, { text: "Second", requestId: "2" }), RpcUnconfirmed);
  await until(() => texts(id).length === 2);
  await opencode.put({ prompt: { after: 0 } });
  await drive.send(id, { text: "Third", requestId: "3" });
  assert.deepEqual([texts(id), prompts().at(-1)!.body.agent, drive.next(id)!.mode], [["First", "Second", "Third"], "plan", "plan"]);
});

for (const name of ["opencode-sends.json", "opencode-choices.json", "opencode-queued.json"]) test(`messages wait while ${name} is damaged, none counts as not arrived, and they go on by themselves once it is repaired`, async (t) => {
  const { app, queue, started, texts, idle, dataDir, prompts } = queues(t), id = await started(), other = await started(), file = join(dataDir, name), arrived = mail("It arrived");
  await idle();
  const first = queue();
  assert.equal(await first.take(other, arrived), "sent");
  const kept = new OpencodeQueued(dataDir);
  kept.set(id, { queued: [mail("Second"), mail("Third")] });
  // One that had arrived before this app noted it, and that only a look is left for.
  kept.set(other, { queued: [arrived], stopped: { reason: "It is not known", at: 1, about: arrived.messageId, look: true } });
  const good = existsSync(file) ? readFileSync(file, "utf8") : "{}", before = prompts().length;
  writeFileSync(file, "{");
  const drive = app(), next = queue(drive);
  next.goOn(other);
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual([prompts().length, readFileSync(file, "utf8")], [before, "{"]);
  if (name === "opencode-queued.json") {
    assert.deepEqual([next.waiting(id), next.waiting(other)], [undefined, undefined]);
    await assert.rejects(next.take(id, mail("New")), says(RpcUnavailable, /could not read the messages that already wait, so it did not take this one/));
  } else {
    assert.deepEqual([next.waiting(id)!.queued.length, next.waiting(id)!.stopped, next.waiting(other)!.stopped!.reason], [2, undefined, "It is not known"]);
    assert.equal(await next.take(id, mail("New")), "queued");
  }
  writeFileSync(file, good);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["First", "Second", "Third", ...(name === "opencode-queued.json" ? [] : ["New"])]);
  next.goOn(other);
  await until(() => !next.waiting(other));
  assert.deepEqual(texts(other), ["First", "It arrived"]);
});

/** A session that has `Once`, which its queue still holds as when the app ended before it took it out, and `Next` behind it. */
async function unnoted(t: TestContext, stopped?: { reason: string; at: number; about?: string; look?: true }) {
  const all = queues(t), { queue, started, idle, dataDir } = all, id = await started(), once = mail("Once"), next = mail("Next");
  await idle();
  assert.equal(await queue().take(id, once), "sent");
  await idle();
  new OpencodeQueued(dataDir).set(id, { queued: [once, next], ...(stopped ? { stopped } : {}) });
  return { ...all, id, once, next, sends: join(dataDir, "opencode-sends.json"), saved: () => new OpencodeQueued(dataDir).get(id)?.stopped };
}
const LOST = /lost its record of what it sent, so the first message may have arrived already.*Go on sends it$/;

for (const when of ["while the app runs", "while it is stopped"]) test(`when the record of the sends is removed ${when}, what waits is stopped on disk until the user lets it go`, async (t) => {
  const { app, queue, texts, id, once, sends, saved } = await unnoted(t);
  if (when === "while the app runs") writeFileSync(sends, "{"); else rmSync(sends);
  const first = queue(app());
  if (when === "while the app runs") rmSync(sends);
  await until(() => first.waiting(id)?.stopped);
  assert.deepEqual([saved()!.about, saved()!.look, mayHaveArrived(saved()!), mayHaveArrived({ reason: "Held", at: 1 })], [once.messageId, undefined, true, false]);
  assert.match(saved()!.reason, LOST);
  // The same after another start, as a deploy makes.
  const next = queue(app());
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(texts(id), ["First", "Once"]);
  assert.equal(next.remove(id, once.messageId), true);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["First", "Once", "Next"]);
});

for (const [kind, look] of [["held", undefined], ["only to be looked for", true]] as const) test(`a message that was ${kind} asks again before it goes, once the record of the sends is gone, and never counts as not arrived`, async (t) => {
  const { app, queue, texts, id, sends, saved, once } = await unnoted(t, { reason: "Before", at: 1, ...(look ? { look } : {}) });
  writeFileSync(sends, "{");
  const next = queue(app());
  rmSync(sends);
  next.goOn(id); // the user saw only the reason of before
  assert.match(next.waiting(id)!.stopped!.reason, LOST);
  assert.match(saved()!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once"]);
  // Now they saw it: Go on sends, as it says.
  next.goOn(id);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id).filter((text) => text === once.text).length, 2);
});

for (const [kind, stopped] of [["stopped", { reason: "Before", at: 1 }], ["not stopped", undefined]] as const) test(`the user's own message hides nothing: what waited, ${kind}, still asks after the record of the sends is gone`, async (t) => {
  const { app, queue, texts, id, sends, saved } = await unnoted(t, stopped);
  writeFileSync(sends, "{");
  const next = queue(app(), { again: 60_000 }); // the user is quicker than the next look
  rmSync(sends);
  await next.press(id, "Mine");
  assert.match(saved()!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once", "Mine"]);
  const later = queue(app());
  await new Promise((done) => setTimeout(done, 60));
  assert.match(later.waiting(id)!.stopped!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once", "Mine"]);
});

test("the user's own stop outlasts the first message, once the record of the sends is gone", async (t) => {
  const { app, queue, texts, id, once, sends, saved } = await unnoted(t, { reason: "Held by the user", at: 1 });
  rmSync(sends);
  const next = queue(app());
  assert.match(saved()!.reason, LOST);
  next.remove(id, once.messageId);
  await new Promise((done) => setTimeout(done, 60));
  assert.match(saved()!.reason, /wait until you choose Go on$/);
  assert.deepEqual(texts(id), ["First", "Once"]);
  next.goOn(id);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["First", "Once", "Next"]);
});

test("one Go on is enough: a message let go stays so over another start, and goes once", async (t) => {
  const { app, queue, texts, id, sends } = await unnoted(t);
  rmSync(sends);
  // This one ends before it can send, as while the session is busy.
  const ends = queue(app(), {}, false);
  ends.goOn(id); // it shows why it stopped
  ends.goOn(id);
  assert.equal(ends.waiting(id)!.stopped, undefined);
  const next = queue(app());
  assert.equal(next.waiting(id)!.stopped, undefined);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["First", "Once", "Once", "Next"]);
});

test("a record removed between two looks at it is gone, not repaired", async (t) => {
  const { app, queue, texts, id, sends, saved } = await unnoted(t);
  writeFileSync(sends, "{");
  const drive = app(), next = queue({ ...drive, get unreadable() { return drive.unreadable; }, get forgotten() { const forgotten = drive.forgotten; rmSync(sends, { force: true }); return forgotten; } });
  await until(() => next.waiting(id)?.stopped);
  assert.match(saved()!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once"]);
});

test("a new session started before the next look hides nothing either, and while the queue is damaged too nothing is sent", async (t) => {
  const { app, queue, texts, id, sends, saved, folder, file } = await unnoted(t), good = readFileSync(file, "utf8");
  rmSync(sends);
  writeFileSync(file, "{");
  const drive = app(), next = queue(drive, { again: 60_000 });
  const refused = await drive.start(folder, "New", "own-rules") as { kind: string; reason: string };
  assert.equal(refused.kind, "refused");
  assert.match(refused.reason, /opencode-queued\.json.*Nothing was sent/);
  await assert.rejects(next.press(id, "Mine"), says(RpcUnavailable, /opencode-queued\.json.*Nothing was sent/));
  assert.equal(existsSync(sends), false);
  writeFileSync(file, good);
  assert.equal((await drive.start(folder, "New", "own-rules")).kind, "started");
  assert.match(saved()!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once"]);
});

test("nothing leaves a queue until its stop is saved", async (t) => {
  const { app, queue, texts, id, sends, file } = await unnoted(t), warned = t.mock.method(console, "warn", () => {});
  rmSync(sends);
  mkdirSync(`${file}.tmp`); // so that it cannot be saved
  const next = queue(app());
  await until(() => warned.mock.callCount() > 2);
  await assert.rejects(next.press(id, "Mine"), RpcUnavailable);
  assert.deepEqual([texts(id), next.waiting(id)!.stopped, existsSync(sends)], [["First", "Once"], undefined, false]);
  rmSync(`${file}.tmp`, { recursive: true });
  await until(() => next.waiting(id)?.stopped);
  assert.match(next.waiting(id)!.stopped!.reason, LOST);
  assert.deepEqual(texts(id), ["First", "Once"]);
});

for (const name of ["opencode-sends.json", "opencode-choices.json"]) test(`a repaired ${name} is no lost one, also for a session this app never sent to`, async (t) => {
  const { app, queue, started, store, folder, texts, idle, dataDir } = queues(t), id = opencodeId("ses", 940), file = join(dataDir, name);
  await started(); // another session, so that there is a record
  await idle();
  store.session(id, { folder });
  new OpencodeQueued(dataDir).set(id, { queued: [mail("Hello")] });
  const good = existsSync(file) ? readFileSync(file, "utf8") : "{}";
  writeFileSync(file, "{");
  const next = queue(app());
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual([texts(id), next.waiting(id)!.stopped], [[], undefined]);
  writeFileSync(file, good);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["Hello"]);
});

test("a queue the user emptied by hand is none, also while another file is damaged", async (t) => {
  const { app, queue, started, idle, dataDir, file } = queues(t), id = await started(), sends = join(dataDir, "opencode-sends.json");
  await idle();
  writeFileSync(file, JSON.stringify({ [id]: { queued: [], stopped: { reason: "Held", at: 1 } } }));
  for (const damage of [() => writeFileSync(sends, "{"), () => rmSync(sends)]) {
    damage();
    const next = queue(app());
    assert.equal(next.waiting(id), undefined);
    await new Promise((done) => setTimeout(done, 40));
  }
  assert.equal(await queue(app()).take(id, mail("Second")), "sent");
});

test("a Stop while the waiting messages cannot be read says so, and holds them once they can", async (t) => {
  const { app, queue, started, texts, idle, dataDir } = queues(t), id = await started(), file = join(dataDir, "opencode-queued.json");
  await idle();
  new OpencodeQueued(dataDir).set(id, { queued: [mail("Later")] });
  const good = readFileSync(file, "utf8");
  writeFileSync(file, "{");
  const next = queue(app());
  assert.throws(() => next.hold(id), /opencode-queued\.json/);
  writeFileSync(file, good);
  await until(() => next.waiting(id)?.stopped);
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(texts(id), ["First"]);
  next.goOn(id);
  await until(() => !next.waiting(id));
  assert.deepEqual(texts(id), ["First", "Later"]);
});

test("such a Stop holds before the user's next message, too", async (t) => {
  const { app, queue, started, texts, idle, dataDir, file } = queues(t), id = await started();
  await idle();
  new OpencodeQueued(dataDir).set(id, { queued: [mail("Later")] });
  const good = readFileSync(file, "utf8");
  writeFileSync(file, "{");
  const next = queue(app(), { again: 60_000 });
  assert.throws(() => next.hold(id));
  writeFileSync(file, good);
  await next.press(id, "Mine");
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual([texts(id), next.waiting(id)!.stopped!.reason.includes("Go on")], [["First", "Mine"], true]);
});
