import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appText, TEXTS } from "../src/orchestrator.ts";
import { createQuietSessions, quietText, type QuietNow, type QuietRecord } from "../src/quiet-sessions.ts";
import { QuietStore } from "../src/store.ts";

const project = "/srv/example/repo", other = "/srv/example/atlas", lead = `claude:${randomUUID()}`, minute = 60_000;

/** The module over a saved record, with what a look finds and whether the orchestrator is free set by a test. */
function asking(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "quiet-sessions-"));
  t.after(() => rmSync(dir, { recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  t.mock.method(console, "info", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const world = { found: undefined as QuietNow | undefined, free: true, outcome: "sent" as "sent" | "refused" | "unconfirmed", told: [] as [string, string][], looks: 0, fails: false, asked: undefined as QuietRecord | undefined };
  let store: QuietStore, app: ReturnType<typeof createQuietSessions>;
  const build = () => {
    store = new QuietStore(dir);
    app = createQuietSessions({ store, look: async (asked) => { world.looks++; world.asked = structuredClone(asked?.of(project)); if (world.fails) throw new Error("no"); return world.found; },
      orchestrators: { whenFree: async (_, work) => { if (world.free) await work(lead); } },
      tell: async (side, text) => { assert.ok(new QuietStore(dir).of(project)?.question, "it is saved before it goes out"); world.told.push([side, text]); return { kind: world.outcome }; } });
  };
  build();
  return { world, dir, build, warn, store: () => store, app: () => app, told: () => world.told.splice(0).map(([, text]) => text),
    /** What a look finds: these sessions of the project to ask about, or nothing. */
    due: (sides: string[], { led = true, stuck = false, over = false, hidden = [] as string[] } = {}) => { world.found = { at: Date.now() - 3_000, hidden: new Set(hidden), projects: new Map(hidden.includes(project) ? [] : [[project, { led, stuck, over, due: sides.map((key) => ({ key, since: Date.now() - 30 * minute })) }]]) }; },
    /** The app's timer, a minute later. */
    async pass(ms = minute) { t.mock.timers.tick(ms); await app.check(); } };
}

test("the message names each session by id and time, and its reader knows it for this app's", () => {
  const since = new Date(2026, 0, 2, 9, 5).getTime(), text = quietText([{ key: "codex:a", since }, { key: `orchestrator:${project}`, since }]);
  assert.equal(text, `${TEXTS.quiet}\n\n- codex:a, quiet since 2026-01-02 09:05\n- this session, quiet since 2026-01-02 09:05`);
  assert.ok(!text.includes(project));
  assert.deepEqual([appText(text), appText(`${TEXTS.quiet} And more.`), appText(`Look:\n${text}`)], [{}, undefined, undefined]);
});

test("nothing happens before the app is told to ask, and then a project gets one question at a time", async (t) => {
  const { world, app, store, due, pass, told, build } = asking(t);
  due(["claude:a"]);
  await pass();
  assert.deepEqual([world.looks, app().records], [0, undefined]);
  app().begin();
  await pass();
  assert.equal(world.told.length, 1);
  const question = app().records!.of(project)!.question!;
  assert.deepEqual([question.asked === world.told[0]?.[1], question.at, question.sessions, store().of(project)!.named], [true, world.found!.at, ["claude:a"], { "claude:a": world.found!.at }], "what came since the look is new");
  told();
  due(["claude:b"]);
  await pass();
  assert.deepEqual(told(), [], "the first is not answered yet");
  due(["claude:b"], { over: true });
  await pass(minute - 1);
  assert.deepEqual(told(), [], "at most one look a minute");
  await pass(1);
  assert.match(told().join(), /claude:b/);
  assert.deepEqual(Object.keys(store().of(project)!.named), ["claude:a", "claude:b"]);
  build();
  app().begin();
  assert.deepEqual(app().records!.of(project)!.question!.sessions, ["claude:b"], "kept over a restart");
  due([], { over: true });
  await pass();
  assert.deepEqual([store().of(project)!.question, told()], [undefined, []]);
});

test("one that was refused or may have arrived counts as asked, and a busy orchestrator is asked once it is free", async (t) => {
  const { world, app, store, due, pass, told } = asking(t);
  app().begin();
  due(["claude:a"]);
  world.free = false;
  await pass();
  assert.deepEqual([told(), store().of(project)!.question], [[], undefined]);
  world.free = true;
  for (const outcome of ["refused", "unconfirmed"] as const) {
    world.outcome = outcome;
    due([`claude:${outcome}`]);
    await pass();
    assert.equal(told().length, 1);
    await pass();
    assert.deepEqual([told(), store().of(project)!.question!.sessions], [[], [`claude:${outcome}`]]);
    app().settle(store().of(project)!.question!.id);
  }
});

test("without an orchestrator the question is the user's at once", async (t) => {
  const { app, store, due, pass, told } = asking(t);
  app().begin();
  due(["claude:a"], { led: false });
  await pass();
  assert.deepEqual([told(), store().of(project)!.question!.asked, store().of(project)!.question!.sessions], [[], undefined, ["claude:a"]]);
});

test("asking again leaves the card as it is while the orchestrator cannot be asked, and waits for one that works", async (t) => {
  const { world, app, store, due, pass, told } = asking(t), saved = () => store().of(project)!;
  app().begin();
  world.free = false;
  due(["claude:a"], { stuck: true });
  await pass();
  const before = structuredClone(saved());
  assert.equal(before.question!.unreached, true);
  assert.equal(await app().askAgain(before.question!.id), "stuck");
  const look = world.found;
  world.found = undefined;
  assert.equal(await app().askAgain(before.question!.id), "unreadable");
  assert.deepEqual([saved(), told()], [before, []]);
  world.found = look;
  due(["claude:a"]);
  assert.equal(await app().askAgain(before.question!.id), undefined);
  assert.deepEqual(saved(), { from: before.from, named: {} }, "it is asked as soon as it is free");
  world.free = true;
  await pass();
  assert.deepEqual([told().length, !!saved().question!.asked], [1, true]);
  assert.equal(await app().askAgain("gone"), undefined);
});

test("asking again forgets the question and looks at once; settling it leaves its sessions alone", async (t) => {
  const { world, app, store, due, pass, told } = asking(t);
  app().begin();
  due(["claude:a"]);
  await pass();
  told();
  const { id } = store().of(project)!.question!;
  await app().askAgain(id);
  assert.equal(told().length, 1, "with no minute's wait");
  assert.deepEqual([world.asked!.named, world.asked!.question], [{}, undefined], "it looks as if nobody was asked yet");
  const next = store().of(project)!.question!;
  assert.notEqual(next.id, id);
  app().settle(id);
  assert.ok(store().of(project)!.question, "only its own");
  app().settle(next.id);
  assert.deepEqual([store().of(project)!.question, Object.keys(store().of(project)!.named)], [undefined, ["claude:a"]]);
});

test("when an orchestrator could not be asked for hours, the question goes to the user", async (t) => {
  const { world, app, store, due, pass, told } = asking(t);
  app().begin();
  world.free = false;
  due(["claude:a"]);
  await pass();
  assert.equal(store().of(project)!.question, undefined, "it may still get free");
  due(["claude:a"], { stuck: true });
  await pass();
  const { asked, sessions } = store().of(project)!.question!;
  assert.deepEqual([told(), asked, sessions], [[], undefined, ["claude:a"]]);
  app().settle(store().of(project)!.question!.id);
  world.free = true;
  await pass();
  assert.equal(told().length, 1, "one that is free is asked, however late");
});

test("a hidden project is asked nothing, and begins anew once it is shown again", async (t) => {
  const { app, store, due, pass } = asking(t);
  app().begin();
  due(["claude:a"]);
  await pass();
  const { from } = store().of(project)!;
  due([], { hidden: [project, other] });
  await pass();
  assert.deepEqual([store().of(project), store().of(other)], [undefined, undefined]);
  due([]);
  await pass();
  const shown = store().of(project)!;
  assert.deepEqual([shown.question, Object.keys(shown.named), shown.from, store().of(other)!.from], [undefined, ["claude:a"], Date.now(), Date.now()]);
  assert.ok(from < shown.from);
  assert.equal(store().of("/srv/example/new")!.from, from, "one never hidden counts from the first look");
});

test("nobody is asked from a damaged record, nor while nothing can be told, and a failed look is only logged", async (t) => {
  const { world, dir, app, due, pass, told, build, warn } = asking(t), file = join(dir, "quiet-sessions.json");
  app().begin();
  await pass();
  assert.deepEqual(told(), []);
  world.fails = true;
  await pass();
  assert.equal(warn.mock.calls.length, 1);
  world.fails = false;
  for (const damaged of ["{", "null", '{"from":"x","projects":{}}', '{"from":1,"projects":{"/a":{"named":{"s":"x"}}}}', '{"from":1,"projects":{"/a":{"question":{"id":"q","at":1}}}}']) {
    writeFileSync(file, damaged);
    build();
    app().begin();
    due(["claude:a"]);
    await pass();
    assert.deepEqual([told(), app().records, readFileSync(file, "utf8")], [[], undefined, damaged], damaged);
  }
});
