import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createOneReceiver, type Words } from "../src/one-receiver.ts";

const meant = `claude:${randomUUID()}`, lead = `claude:${randomUUID()}`, line = "This is for the session “A change”. That session cannot go on, so it goes to you:";
type How = "sent" | "queued" | "refused" | "unconfirmed";

/** Sends whose ends the test gives, and the requests they were made with. */
function world() {
  const ids: string[] = [], later: (() => void)[] = [], one = createOneReceiver();
  return { ids, later, one, async send(fields: Partial<Words>, how: How = "sent", requestId: string = randomUUID()) {
    ids.push(requestId);
    const sent = await one.send({ meant, to: meant, text: "Go on.", ...fields }, requestId, async (delivered) => { later.push(delivered); if (how === "sent") delivered(); return { kind: how }; });
    return sent === "elsewhere" ? sent : sent.kind;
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
