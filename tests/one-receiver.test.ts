import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createOneReceiver, type Words } from "../src/one-receiver.ts";
import { MessageTries } from "../src/store.ts";

const meant = `claude:${randomUUID()}`, lead = `claude:${randomUUID()}`, line = "This is for the session “A change”. That session cannot go on, so it goes to you:";
type How = "sent" | "queued" | "refused" | "unconfirmed";

const folders = mkdtempSync(join(tmpdir(), "one-receiver-"));
after(() => rmSync(folders, { recursive: true }));

/** Sends whose ends the test gives, and the requests they were made with. `dir`: the data folder, another world's for a restart. */
function world(dir = mkdtempSync(join(folders, "data-"))) {
  const ids: string[] = [], later: (() => void)[] = [], one = createOneReceiver(new MessageTries(dir)), file = join(dir, "message-tries.json");
  return { ids, later, one, dir, file, saved: () => JSON.parse(readFileSync(file, "utf8")), async send(fields: Partial<Words>, how: How = "sent", requestId: string = randomUUID()) {
    ids.push(requestId);
    const sent = await one.send({ meant, to: meant, text: "Go on.", ...fields }, requestId, async (delivered) => { later.push(delivered); if (how === "sent") delivered(); return { kind: how }; });
    return typeof sent === "string" ? sent : sent.kind;
  } };
}

test("words that may have arrived at one receiver do not go to another, until it is known", async () => {
  const w = world(), toLead = { to: lead, text: `${line}\n\nGo on.` };
  assert.equal(await w.send({}, "unconfirmed"), "unconfirmed");
  assert.equal(await w.send(toLead), "elsewhere");
  assert.equal(await w.send({}, "refused"), "refused", "its own receiver may be tried again");
  assert.equal(await w.send(toLead), "elsewhere", "which says nothing about the first try");
  assert.equal(await w.send({ to: lead, text: `${line}\n\nStop.` }), "sent", "other words are another message");
  assert.equal(await w.send({ ...toLead, meant: `claude:${randomUUID()}` }), "sent", "and so are those for another session");
  w.later[0]!();
  assert.equal(await w.send(toLead), "sent", "it arrived after all, so this is a new message");
});

test("the same holds the other way round, for files alone, and for any answer to one decision", async () => {
  const w = world();
  await w.send({ to: lead, text: `${line}\n\nGo on.` }, "unconfirmed");
  assert.equal(await w.send({}), "elsewhere");
  const files = world();
  await files.send({ text: "" }, "unconfirmed");
  assert.equal(await files.send({ to: lead, text: line }), "elsewhere");
  assert.equal(await files.send({ to: lead, text: `${line}\n\nGo on.` }), "sent");
  const card = world();
  await card.send({ text: "A", decision: "d" }, "unconfirmed");
  assert.equal(await card.send({ to: lead, text: `${line}\n\nB`, decision: "d" }), "elsewhere");
  assert.equal(await card.send({ to: lead, text: `${line}\n\nB`, decision: "e" }), "sent");
});

test("one that was refused or arrived holds nothing back, and one in a queue may arrive until it is taken out unwritten", async () => {
  const w = world(), toLead = { to: lead, text: `${line}\n\nGo on.` };
  for (const how of ["sent", "refused"] as const) { assert.equal(await w.send({}, how), how); assert.equal(await w.send(toLead), "sent"); }
  assert.equal(await w.send({}, "queued"), "queued");
  assert.equal(await w.send(toLead), "elsewhere");
  w.one.withdrawn(meant, w.ids.at(-2)!);
  assert.equal(await w.send(toLead), "sent");
});

test("a retry of a message that arrived goes nowhere else, and one that is confirmed at last ends every try of it", async () => {
  const w = world(), toLead = { to: lead, text: `${line}\n\nGo on.` }, lost = randomUUID();
  await w.send({}, "sent", lost); // the page never heard
  assert.equal(await w.send(toLead, "sent", lost), "elsewhere");
  assert.equal(await w.send({}, "sent", lost), "sent", "the agent knows its own request");
  const late = randomUUID();
  await w.send({}, "unconfirmed", late);
  await w.send({}, "sent", late);
  assert.equal(await w.send(toLead), "sent", "the same words anew");
});

test("the line above the words may change between two tries at two orchestrators", async () => {
  const w = world(), next = `claude:${randomUUID()}`, other = "About “Go on?”, which the session “A change” wrote. That session cannot go on, so my answer is for you:";
  await w.send({ to: lead, text: `${other}\n\nGo on.` }, "unconfirmed");
  assert.equal(await w.send({ to: next, text: `${line}\n\nGo on.` }), "elsewhere");
  assert.equal(await w.send({ to: next, text: `${line}\n\nStop.` }), "sent");
});

const toLead = { to: lead, text: `${line}\n\nGo on.` };

test("after a restart a try that may have arrived still keeps its words from another receiver, and one that is settled does not", async () => {
  for (const how of ["unconfirmed", "queued"] as const) {
    const before = world(), lost = randomUUID();
    await before.send({}, how, lost);
    const w = world(before.dir);
    assert.equal(await w.send(toLead), "elsewhere", "also from a page that has a new request");
    assert.equal(await w.send({ to: lead, text: `${line}\n\nAbout it:\n\nGo on.` }), "elsewhere", "also under a card's own line");
    assert.equal(await w.send({ to: lead, text: `${line}\n\nStop.` }), "sent");
    assert.equal(await w.send({}, "refused", lost), "refused");
    assert.equal(await world(w.dir).send(toLead), "elsewhere", "a refusal after the restart says nothing about the try before it");
    assert.equal(await w.send({}, "sent", lost), "sent");
    assert.equal(await world(w.dir).send(toLead), "sent", "the request arrived, so these words are a new message");
  }
  for (const how of ["sent", "refused"] as const) {
    const w = world();
    await w.send({}, how);
    assert.equal(await world(w.dir).send(toLead), "sent");
  }
  const long = world();
  await long.send({ text: "About it:\n\nOne.\n\n\nTwo é." }, "unconfirmed");
  for (const [text, goes] of [["Two é.", "elsewhere"], ["\nTwo é.", "elsewhere"], ["One.\n\n\nTwo é.", "elsewhere"], ["wo é.", "sent"], ["One.", "sent"], ["", "sent"]])
    assert.equal(await world(long.dir).send({ to: lead, text: `${line}\n\n${text}` }), goes, JSON.stringify(text));
  const card = world();
  await card.send({ text: "A", decision: "d" }, "unconfirmed");
  assert.equal(await world(card.dir).send({ to: lead, text: `${line}\n\nB`, decision: "d" }), "elsewhere");
  assert.equal(await world(card.dir).send({ to: lead, text: `${line}\n\nB`, decision: "e" }), "sent");
});

test("after a restart a retry of a message that arrived goes nowhere else, and taking a new one out of a queue frees no try from before", async () => {
  const before = world(), lost = randomUUID();
  await before.send({}, "sent", lost);
  assert.equal(await world(before.dir).send(toLead, "sent", lost), "elsewhere");
  const queued = world(), again = randomUUID();
  await queued.send({}, "queued", again);
  const w = world(queued.dir);
  await w.send({}, "queued", again);
  w.one.withdrawn(meant, again);
  assert.equal(await w.send(toLead), "elsewhere", "the first may have been written before the restart");
  const late = world();
  await late.send({}, "unconfirmed");
  late.later[0]!();
  assert.equal(await world(late.dir).send(toLead), "sent", "a late word that it arrived is saved too");
  await late.send({}, "queued", again);
  late.one.withdrawn(meant, again);
  assert.equal(await world(late.dir).send(toLead), "sent", "and so is taking it out");
});

test("a process killed in the middle of a send leaves the try saved, and one killed while saving it sent nothing", async () => {
  const w = world(), went = join(w.dir, "went"), url = (name: string) => JSON.stringify(new URL(`../src/${name}.ts`, import.meta.url).href);
  const killed = (where: "before" | "during") => spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { default: fs } = await import("node:fs"), { syncBuiltinESMExports } = await import("node:module");
    const { MessageTries } = await import(${url("store")}), { createOneReceiver } = await import(${url("one-receiver")});
    const one = createOneReceiver(new MessageTries(${JSON.stringify(w.dir)})), end = () => process.kill(process.pid, "SIGKILL");
    if (${where === "before"}) { fs.renameSync = end; syncBuiltinESMExports(); }
    await one.send(${JSON.stringify({ meant, to: meant, text: "Go on." })}, "r", async () => { fs.writeFileSync(${JSON.stringify(went)}, ""); end(); await new Promise(() => setInterval(() => {}, 1000)); });`]).signal;
  assert.equal(killed("before"), "SIGKILL");
  assert.deepEqual([existsSync(`${w.file}.tmp`), existsSync(w.file), existsSync(went)], [true, false, false]);
  assert.equal(killed("during"), "SIGKILL");
  assert.ok(existsSync(went));
  writeFileSync(`${w.file}.tmp`, '[{"requestId":"r2"');
  assert.equal(await world(w.dir).send(toLead), "elsewhere");
});

test("the record has no words, only the user can read it, and a try ends by its age and never by the number after it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const w = world(), secret = "Rotate the invented-key now.", day = 86_400_000;
  await w.send({ text: `About it:\n\n${secret}`, decision: `${meant}:Shall I use invented-key?` }, "unconfirmed");
  assert.ok(!/invented|About|Shall/.test(readFileSync(w.file, "utf8")));
  assert.equal(statSync(w.file).mode & 0o777, 0o600);
  for (let count = 0; count < 600; count++) await w.send({ text: `Message ${count}` });
  assert.deepEqual(Object.keys(w.saved().at(-1)).sort(), ["at", "meant", "requestId", "to"], "what arrived keeps no hash");
  t.mock.timers.tick(7 * day - 1);
  assert.equal(await world(w.dir).send({ to: lead, text: `${line}\n\n${secret}` }), "elsewhere");
  t.mock.timers.tick(1);
  const later = world(w.dir);
  assert.equal(await later.send({ to: lead, text: `${line}\n\n${secret}` }), "sent");
  assert.equal(later.saved().length, 1, "and what is past leaves the file");

  const waits = world(), request = randomUUID();
  await waits.send({}, "queued", request);
  t.mock.timers.tick(8 * day);
  assert.equal(await waits.send(toLead), "elsewhere", "a queue of this run can still send it");
  waits.one.withdrawn(meant, request);
  assert.equal(await waits.send(toLead), "sent");
});

test("nothing goes out while the record cannot be saved or read, and a lost word of what became of a try keeps it", async () => {
  const w = world(), blocked = `${w.file}.tmp`;
  mkdirSync(blocked);
  assert.equal(await w.send({}), "unsaved");
  assert.equal(w.later.length, 0);
  rmSync(blocked, { recursive: true });
  assert.equal(await w.send(toLead), "sent", "what did not go holds nothing back");
  // The disk fails between the send and its end: this run knows the end, the next one does not.
  await w.send({ text: "Next." }, "unconfirmed");
  mkdirSync(blocked);
  w.later.at(-1)!();
  rmSync(blocked, { recursive: true });
  assert.equal(await world(w.dir).send({ to: lead, text: `${line}\n\nNext.` }), "elsewhere");
  assert.equal(await w.send({ to: lead, text: `${line}\n\nNext.` }), "sent");

  const good = readFileSync(w.file, "utf8");
  for (const damaged of ["", "{", "{}", "null", "[null]", '[{"requestId":"r","meant":"a","to":"b"}]', '[{"requestId":"r","meant":"a","to":"b","at":1,"words":[]}]']) {
    writeFileSync(w.file, damaged);
    const next = world(w.dir);
    assert.equal(await next.send({}), "unreadable", damaged);
    next.one.withdrawn(meant, "r");
    assert.equal(next.later.length, 0);
    assert.equal(readFileSync(w.file, "utf8"), damaged, "the file is left as it is");
    writeFileSync(w.file, good);
    next.one.withdrawn(meant, "r");
    assert.equal(readFileSync(w.file, "utf8"), good, "nothing replaces a repaired file it has not read");
    assert.equal(await next.send({ text: "Another." }), "sent", "a repaired file counts at once");
  }
  rmSync(w.file);
  assert.equal(await world(w.dir).send({}), "sent");
});
