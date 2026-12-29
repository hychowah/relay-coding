import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationNow } from "../src/agent-conversations.ts";
import type { Happened } from "../src/session-graph.ts";
import { VisitStore } from "../src/store.ts";
import { createVisits, type Absence } from "../src/visits.ts";

const minute = 60_000, one = { agent: "claude" as const, id: "one" }, two = { agent: "codex" as const, id: "two" };
const change = { kind: "merged" as const, at: 1, conversation: two, title: "A change", project: "/srv/a", projectName: "a" };

/** The visits over a synthetic clock and a store of their own. `world` says what a look and the graph answer. */
function visiting(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "visits-"));
  t.after(() => rmSync(dir, { recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  const world = { now: { folder: "/", runs: "nothing", needsUser: false } as ConversationNow | undefined, happened: { changed: [change] } as Happened | undefined, asked: [] as Absence[], looks: 0 };
  const build = () => createVisits({ store: new VisitStore(dir), look: async () => { world.looks++; return world.now; },
    happened: async (absence) => { world.asked.push(absence); return world.happened; } });
  let visits = build();
  const offers: string[] = [], settled = () => new Promise((done) => setImmediate(done));
  return { world, offers, dir, get visits() { return visits; }, restart: () => { visits = build(); },
    /** Time with the page open, in the timer's steps. */
    stay: async (ms: number) => { for (let gone = 0; gone < ms; gone += 15_000) { t.mock.timers.tick(15_000); await visits.check(); } },
    open: () => visits.opened((id) => offers.push(id)), settled, pass: (ms: number) => t.mock.timers.tick(ms) };
}

test("a quarter of an hour without a visible page is an absence, and less is none, over all pages", async (t) => {
  const v = visiting(t), first = v.open(), second = v.open();
  await v.stay(20 * minute);
  first();
  await v.stay(20 * minute);
  second();
  const from = Date.now();
  v.pass(14 * minute);
  v.open()();
  await v.settled();
  assert.equal(v.visits.absence(), undefined, "the other page was still open, and then too little time went by");
  v.pass(15 * minute);
  v.open();
  await v.settled();
  const absence = v.visits.absence()!;
  assert.deepEqual([absence.from, absence.to], [from + 14 * minute, from + 29 * minute]);
  assert.deepEqual([v.offers, v.world.asked.length], [[absence.id], 1]);
});

test("the first start has no absence, a crash loses about a minute, and a computer that slept with the page open was away", async (t) => {
  const v = visiting(t);
  v.open();
  await v.settled();
  assert.deepEqual(v.offers, []);
  await v.stay(2 * minute);
  const crashed = Date.now();
  v.restart();
  v.pass(30 * minute);
  v.open();
  await v.settled();
  const { from } = v.visits.absence()!;
  assert.ok(from <= crashed && from >= crashed - minute, "as last saved");
  v.pass(8 * 60 * minute);
  await v.visits.check();
  assert.equal(v.visits.absence()!.to - v.visits.absence()!.from, 8 * 60 * minute);
  assert.equal(v.offers.length, 2, "the page that stayed open hears of it");
});

test("the recap names the session the user was at and what it did just after they left, whatever it does later", async (t) => {
  const v = visiting(t), close = v.open();
  v.visits.at(two);
  v.visits.at(one);
  close();
  await v.visits.check();
  assert.equal(v.world.looks, 0, "a page that only reloads costs no look");
  v.world.now = { folder: "/", runs: "turn", needsUser: true };
  v.pass(2 * minute);
  await v.visits.check();
  v.world.now = { folder: "/", runs: "nothing", needsUser: false };
  v.pass(2 * minute);
  await v.visits.check();
  v.restart();
  await v.visits.check();
  assert.equal(v.world.looks, 1);
  v.pass(20 * minute);
  v.open();
  v.visits.at(two);
  await v.settled();
  assert.deepEqual(v.visits.absence()!.last, { conversation: one, was: "asking" });
});

test("a recap that cannot be told now is worked out later and then stays as it was, over a restart", async (t) => {
  const v = visiting(t);
  v.open()();
  v.pass(60 * minute);
  v.world.happened = undefined;
  v.open();
  await v.settled();
  assert.deepEqual([v.visits.absence(), v.offers], [undefined, []]);
  v.world.happened = { changed: [change] };
  await v.visits.check();
  const absence = v.visits.absence()!;
  assert.deepEqual(v.offers, [absence.id]);
  v.world.happened = { changed: [] };
  await v.visits.check();
  v.restart();
  assert.deepEqual(v.visits.absence(), absence);
});

test("one page opens a recap by itself, once, and one with nothing in it opens nowhere", async (t) => {
  const v = visiting(t);
  v.open()();
  v.pass(60 * minute);
  v.open();
  v.open();
  await v.settled();
  const { id } = v.visits.absence()!;
  assert.deepEqual([v.offers, v.visits.claim("other"), v.visits.claim(id), v.visits.claim(id)], [[id, id], false, true, false]);
  v.restart();
  v.open()();
  assert.deepEqual([v.offers.length, v.visits.claim(id)], [2, false]);
  v.pass(60 * minute);
  v.world.happened = { changed: [] };
  v.open();
  await v.settled();
  assert.deepEqual([v.offers.length, v.visits.absence()!.happened.changed], [2, []]);
});

test("a file that holds something else counts as no earlier visit", async (t) => {
  const v = visiting(t);
  for (const text of ["{", "[]", '{"seenAt":"now"}', '{"seenAt":1,"last":{}}', '{"seenAt":1,"absence":{"id":"a","from":1,"to":2,"happened":{"changed":[{}]}}}']) {
    writeFileSync(join(v.dir, "visits.json"), text);
    v.restart();
    v.open();
    await v.settled();
    assert.equal(v.visits.absence(), undefined, text);
  }
});
