import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationNow } from "../src/agent-conversations.ts";
import type { StartOutcome } from "../src/config.ts";
import type { Role } from "../src/mailbox-log.ts";
import { createOrchestrators, TEXTS, type Offer, type OrchestratorChoices } from "../src/orchestrator.ts";
import { OrchestratorStore } from "../src/store.ts";

const OLD = "claude:00000000-0000-4000-8000-000000000001", NEW = "claude:00000000-0000-4000-8000-000000000002", OTHER = "claude:00000000-0000-4000-8000-000000000003";
const PROJECT = "/srv/example/repo", minute = 60_000;
const choices: OrchestratorChoices = { agent: "claude", permissionMode: "auto", message: "Lead." };
const started: StartOutcome = { kind: "started", conversationId: NEW.slice("claude:".length) };

/** The lifecycle over a saved record, with sessions and a mailbox a test sets. `crash` ends an action as a killed server
    does: it never answers, and `restart` goes on from what was saved. */
function lifecycle(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-"));
  t.after(() => rmSync(dir, { recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  const log = t.mock.method(console, "info", () => {});
  const events = () => log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  const world = {
    usual: choices,     role: { kind: "held", by: OLD, since: 1 } as Role, old: { folder: PROJECT, runs: "process", needsUser: false } as ConversationNow | undefined,
    reviewing: false as boolean | undefined, did: [] as string[], start: started as StartOutcome, tell: { kind: "sent" } as { kind: "sent" } | { kind: "refused" | "unconfirmed"; reason: string },
    stopFails: false, cannot: "", turnBegan: false, preparing: (() => {}) as () => unknown, looking: () => {}, crash: "" as "" | "tell" | "start" | "stop", during: () => {},
  };
  const never = new Promise<never>(() => {});
  const act = (what: "tell" | "start" | "stop", said: string) => { world.did.push(said); world.during(); return world.crash === what; };
  const build = () => createOrchestrators({ store: new OrchestratorStore(dir), mailbox: { role: () => world.role },
    reviewing: () => world.reviewing, defaults: async () => world.usual, skipsApprovals: ({ permissionMode }) => permissionMode === "yolo",
    sessions: {
      look: async () => { const old = world.old && { ...world.old }; world.looking(); return old; },
      prepare: async (_project, _folder, chosen) => {
        await world.preparing();
        return world.cannot ? { refused: world.cannot } : { start: async (text) => act("start", `start ${chosen.permissionMode}${text.endsWith(TEXTS.replace) ? " replace" : text.endsWith(TEXTS.claim) ? "" : " ?"}`) ? never : world.start };
      },
      tell: async (to, text) => act("tell", `${text === TEXTS.request ? "ask" : text === TEXTS.keep ? "keep" : text === TEXTS.claim ? "remind" : "?"} ${to === OLD ? "old" : "new"}`) ? never : world.tell,
      stopIdle: async (session) => world.turnBegan ? "working" : (await stop(session), "stopped"), stop,
    } });
  const stop = async (session: string) => { if (act("stop", `stop ${session === OLD ? "old" : "?"}`)) return never; if (world.stopFails) throw new Error("it would not"); world.old!.runs = "nothing"; };
  let app = build();
  const hold = (by: string) => { world.role = { kind: "held", by, since: Date.now() }; };
  const view = async () => (await app.read(PROJECT)).takeover;
  return { world, dir, hold, events, log, release: () => { world.role = { kind: "released" }; }, view,
    did: () => world.did.splice(0), pass: (ms: number) => t.mock.timers.tick(ms),
    app: () => app, restart: () => { world.crash = ""; app = build(); }, check: () => app.check(),
    handOver: async (as = OLD) => app.handOver(PROJECT, as, (await app.read(PROJECT)).choices?.permissionMode),
    async press(action: Offer, as: { id?: string; rev?: number; permissionMode?: string } = {}) { const { choices, takeover } = await app.read(PROJECT); return app.press(PROJECT, { id: takeover!.id, rev: takeover!.rev, action, permissionMode: choices?.permissionMode, ...as }); },
    /** A crash leaves its action unanswered, so nothing waits for it. */
    async cut(work: () => unknown) { void work(); for (let turn = 0; turn < 30; turn++) await Promise.resolve(); } };
}

test("a handover by click asks, starts one session, and stops the old one only once the new one holds the role", async (t) => {
  const { world, handOver, did, check, release, hold, view, app } = lifecycle(t);
  assert.deepEqual(await app().handOver(PROJECT, OTHER), { refused: "This has changed meanwhile. Look at it again.", why: "stale" });
  world.old!.runs = "turn";
  await handOver();
  assert.deepEqual([did(), (await view())!.step, (await view())!.oldBusy], [[], "waiting", "working"]);
  world.old!.runs = "process";
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"]);
  release();
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.session], [["start auto"], "claiming", NEW]);
  world.old!.runs = "turn";
  hold(NEW);
  await check();
  assert.deepEqual([did(), (await view())!.step], [[], "stopping"], "it ends its turn first");
  world.old!.runs = "process";
  await check();
  assert.deepEqual([did(), await view(), (await app().read(PROJECT)).previous], [["stop old"], undefined, OLD]);
  hold(OTHER);
  assert.equal((await app().read(PROJECT)).previous, undefined);
});

test("a refused look at the new session is not repeated by itself, also when the old one began a turn meanwhile", async (t) => {
  const { world, handOver, did, check, restart, press, view } = lifecycle(t);
  let looks = 0;
  Object.assign(world, { cannot: "It lacks something", preparing: () => { looks++; world.old!.runs = "turn"; } });
  await handOver();
  world.old!.runs = "process";
  await check();
  restart();
  await check();
  assert.deepEqual([looks, did(), (await view())!.step, (await view())!.problem, (await view())!.offers], [1, [], "waiting", "It lacks something.", ["retry", "cancel"]]);
  Object.assign(world, { cannot: "", preparing: () => { looks++; } });
  await press("retry");
  assert.deepEqual([looks, did()], [2, ["ask old"]]);
});

test("a review in hand is waited for until the user says not to, and so is an answer of theirs", async (t) => {
  const { world, handOver, did, check, press, view } = lifecycle(t);
  world.reviewing = true;
  await handOver();
  assert.deepEqual([did(), (await view())!.offers, (await view())!.needsUser], [[], ["ask-now", "cancel"], false]);
  Object.assign(world.old!, { needsUser: true, runs: "turn" });
  await check();
  assert.deepEqual([(await view())!.offers, (await view())!.oldBusy], [["cancel"], "asking"], "its turn stands at a prompt");
  world.old!.runs = "process";
  world.old!.needsUser = false;
  world.reviewing = undefined;
  await check();
  assert.deepEqual(did(), [], "what is in review cannot be told");
  world.reviewing = true;
  await check();
  await press("ask-now");
  assert.deepEqual(did(), ["ask old"]);
});

test("cancel is free before the request, tells the session after it, and comes too late once the role is free", async (t) => {
  const { world, handOver, did, check, press, view, release, hold, pass, app } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  await press("cancel");
  assert.deepEqual([did(), await view()], [[], undefined]);
  world.old!.runs = "process";
  await handOver();
  await press("cancel");
  assert.deepEqual([did(), (await view())!.step], [["ask old", "keep old"], "keeping"]);
  // It had released already: nothing starts, and the record stays until it has the role again.
  release();
  pass(2 * minute);
  await check();
  assert.deepEqual([did(), (await view())!.step], [[], "keeping"]);
  hold(OLD);
  await check();
  assert.equal(await view(), undefined);
  await handOver();
  did();
  release();
  assert.match(((await press("cancel")) as { refused: string }).refused, /already gave up the role/);
  await check();
  assert.deepEqual(did(), ["start auto"]);
  assert.deepEqual(await app().press(PROJECT, { id: "x", rev: (await view())!.rev, action: "leave" }), { refused: "This has changed meanwhile. Look at it again.", why: "stale" });
});

test("no release: after 10 minutes the user may ask again or start fresh, and a late release still counts", async (t) => {
  const { handOver, did, check, press, view, release, hold, pass } = lifecycle(t);
  await handOver();
  assert.deepEqual((await view())!.offers, ["cancel"]);
  pass(10 * minute);
  await check();
  assert.deepEqual([did(), (await view())!.offers, (await view())!.needsUser], [["ask old"], ["retry", "fresh", "cancel"], true]);
  await press("retry");
  assert.deepEqual([did(), (await view())!.late], [["ask old"], false]);
  pass(11 * minute);
  await press("fresh");
  assert.deepEqual([did(), (await view())!.step], [["start auto replace"], "claiming"]);
  await check();
  assert.deepEqual([did(), (await view())!.step], [[], "claiming"], "the old session still holds the role");
  hold(NEW);
  await check();
  assert.deepEqual([did(), await view()], [["stop old"], undefined]);
  hold(OLD);
  await handOver();
  pass(30 * minute);
  release();
  await check();
  assert.deepEqual(did(), ["ask old", "start auto"]);
});

test("a refused request or start says why and waits for the user", async (t) => {
  const { world, handOver, did, check, press, view, release, hold } = lifecycle(t);
  world.tell = { kind: "refused", reason: "Not reached" };
  await handOver();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.problem, (await view())!.offers], [["ask old"], "waiting", "Not reached.", ["retry", "cancel"]]);
  world.tell = { kind: "unconfirmed", reason: "No answer" };
  await press("retry");
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [["ask old"], "asked", ["retry", "fresh", "cancel"]]);
  world.tell = { kind: "refused", reason: "Not reached" };
  await press("retry");
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"], "the first request may still have arrived");
  world.start = { kind: "refused", reason: "Not trusted", trustDirectory: PROJECT };
  release();
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.problem, (await view())!.trustDirectory, (await view())!.offers], [["start auto"], "ready", "Not trusted.", PROJECT, ["retry", "give-back"]]);
  // The role is taken before the page or the timer knows: the press starts nothing.
  hold(OLD);
  assert.equal(((await press("retry")) as { why: string }).why, "stale");
  assert.deepEqual([did(), (await view())!.step], [[], "ended"]);
  await press("dismiss");
  world.tell = { kind: "sent" };
  await handOver();
  release();
  await check();
  assert.deepEqual([did(), (await view())!.step], [["ask old", "start auto"], "ready"]);
  world.start = started;
  await press("retry");
  assert.deepEqual([did(), (await view())!.step, (await view())!.problem], [["start auto"], "claiming", undefined]);
  hold(OLD);
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "ended", ["dismiss"]]);
});

test("a new session that does not claim is reminded or given up, never started again", async (t) => {
  const { world, handOver, did, check, press, view, release, hold, pass, events } = lifecycle(t);
  await handOver();
  release();
  await check();
  assert.deepEqual((await view())!.offers, []);
  pass(5 * minute);
  assert.deepEqual((await view())!.offers, ["remind", "give-back", "leave"]);
  did();
  await press("remind");
  assert.deepEqual([did(), (await view())!.late], [["remind new"], false]);
  pass(5 * minute);
  world.tell = { kind: "refused", reason: "Not reached" };
  await press("remind");
  assert.deepEqual([did(), (await view())!.problem, (await view())!.offers, (await view())!.needsUser], [["remind new"], "Not reached.", ["remind", "give-back", "leave"], true]);
  world.tell = { kind: "sent" };
  pass(5 * minute);
  await press("give-back");
  assert.deepEqual([did(), (await view())!.step], [["keep old"], "keeping"]);
  // The new one claims after all: nobody is stopped by itself.
  hold(NEW);
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "ended", ["stop", "leave"]]);
  world.stopFails = true;
  await press("stop");
  assert.deepEqual([did(), (await view())!.problem], [["stop old"], "it would not."]);
  world.stopFails = false;
  world.old!.runs = "nothing";
  await press("stop");
  assert.deepEqual([did(), await view()], [[], undefined], "it ended meanwhile, so nothing is stopped");
  const [stopped, end] = events().slice(-2);
  assert.deepEqual([stopped.action, end.action, end.rev, end.problem], ["stop", "end", stopped.rev, false]);
});

test("a press that comes after the claim does not undo it", async (t) => {
  for (const action of ["give-back", "leave"] as const) await t.test(action, async (t) => {
    const { handOver, did, check, press, view, release, hold, pass, app } = lifecycle(t);
    await handOver();
    release();
    await check();
    pass(5 * minute);
    did();
    hold(NEW);
    assert.equal(((await press(action)) as { why: string }).why, "stale");
    assert.deepEqual([did(), await view(), (await app().read(PROJECT)).previous], [["stop old"], undefined, OLD]);
  });
});

test("after an unclear start nothing starts again, and whoever takes the role stops nobody", async (t) => {
  const { world, handOver, did, check, press, view, release, hold, pass } = lifecycle(t);
  world.start = { kind: "unknown", reason: "No answer in time" };
  await handOver();
  release();
  for (let turn = 0; turn < 3; turn++) { await check(); pass(10 * minute); }
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [["ask old", "start auto"], "claiming", ["give-back", "leave"]]);
  hold(NEW);
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "ended", ["stop", "leave"]]);
  // The one that took it gave it up again: then the old one is not to be stopped.
  release();
  assert.deepEqual((await view())!.offers, ["dismiss"]);
  await press("dismiss");
  assert.equal(await view(), undefined);
});

test("a failed stop is not repeated by itself", async (t) => {
  const { world, handOver, did, check, press, view, release, hold } = lifecycle(t);
  world.stopFails = true;
  await handOver();
  release();
  await check();
  hold(NEW);
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.problem, (await view())!.offers], [["ask old", "start auto", "stop old"], "it would not.", ["stop", "leave"]]);
  hold(OLD);
  await check();
  assert.deepEqual([(await view())!.step, (await view())!.offers], ["ended", ["dismiss"]], "the holder is never offered for a stop");
  await press("dismiss");
  assert.deepEqual(did(), []);
});

test("a restart at every step goes on, and one handover starts one session", async (t) => {
  const { world, handOver, did, check, cut, view, release, pass, restart } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  restart();
  world.old!.runs = "process";
  // Cut while the request is on its way: it may have arrived.
  world.crash = "tell";
  await cut(check);
  restart();
  await check();
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"]);
  release();
  // Cut while the start is on its way: a session may run.
  world.crash = "start";
  await cut(check);
  restart();
  for (let turn = 0; turn < 3; turn++) { await check(); pass(10 * minute); restart(); }
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [["start auto"], "claiming", ["give-back", "leave"]]);
});

test("a restart after the claim stops the old session once", async (t) => {
  const { world, handOver, did, check, cut, view, release, hold, restart } = lifecycle(t);
  await handOver();
  release();
  await check();
  restart();
  hold(NEW);
  world.crash = "stop";
  await cut(check);
  restart();
  await check();
  assert.deepEqual([did(), (await view())!.offers], [["ask old", "start auto", "stop old"], ["stop", "leave"]]);
  world.old!.runs = "nothing";
  await check();
  assert.equal(await view(), undefined);
});

test("what the mailbox cannot say moves nothing", async (t) => {
  const { world, handOver, did, check, view, release } = lifecycle(t);
  await handOver();
  did();
  for (const kind of ["unreadable", "never"] as const) {
    world.role = { kind };
    await check();
    assert.deepEqual([did(), (await view())!.step, (await view())!.unknown, (await view())!.offers], [[], "asked", true, ["leave"]]);
  }
  release();
  await check();
  assert.deepEqual(did(), ["start auto"]);
});

test("automatic begins at 80%, only where it is on, and leaves alone a session it was cancelled for", async (t) => {
  const { world, did, check, press, view, pass, app } = lifecycle(t);
  world.old!.contextUsed = .85;
  await check();
  assert.equal(await view(), undefined);
  app().automatic(PROJECT, true);
  world.old!.contextUsed = .79;
  await check();
  world.old!.contextUsed = .8;
  await check();
  assert.equal(await view(), undefined, "read once a minute");
  pass(minute);
  await check();
  assert.deepEqual([did(), (await view())!.by, (await view())!.step], [["ask old"], "auto", "asked"]);
  await press("cancel");
  pass(2 * minute);
  await check();
  pass(2 * minute);
  await check();
  assert.deepEqual([did(), await view()], [["keep old"], undefined]);
  app().automatic(PROJECT, false);
  app().automatic(PROJECT, true);
  await check();
  assert.deepEqual(did(), ["ask old"]);
});

test("turning automatic off stops it before each step that starts or stops, and one press allows one action", async (t) => {
  const { world, did, check, press, view, pass, app, release, hold } = lifecycle(t);
  world.old!.contextUsed = .9;
  world.old!.runs = "turn";
  app().automatic(PROJECT, true);
  await check();
  assert.equal((await view())!.step, "waiting");
  app().automatic(PROJECT, false);
  assert.equal(await view(), undefined, "nothing was sent, so nothing is left");
  world.old!.runs = "process";
  app().automatic(PROJECT, true);
  await check();
  pass(10 * minute);
  await press("retry");
  assert.deepEqual([did(), (await view())!.by], [["ask old", "ask old"], "auto"]);
  app().automatic(PROJECT, false);
  release();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.paused, (await view())!.offers, (await view())!.needsUser], [[], "ready", "off", ["continue", "give-back"], true]);
  app().automatic(PROJECT, true);
  await check();
  app().automatic(PROJECT, false);
  hold(NEW);
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [["start auto"], "stopping", ["stop", "leave"]]);
  await press("stop");
  assert.deepEqual([did(), await view()], [["stop old"], undefined]);
});

test("automatic turned off while the request is on its way starts nothing", async (t) => {
  const { world, did, check, view, app, release } = lifecycle(t);
  world.old!.contextUsed = .9;
  world.during = () => { app().automatic(PROJECT, false); release(); };
  app().automatic(PROJECT, true);
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "ready"]);
});

test("automatic asks the user before it uses a mode that skips approvals, and before it asks the session", async (t) => {
  const { world, did, check, press, view, app, release } = lifecycle(t);
  app().choose(PROJECT, { ...choices, permissionMode: "yolo" });
  world.old!.contextUsed = .9;
  app().automatic(PROJECT, true);
  await check();
  assert.deepEqual([did(), (await view())!.paused, (await view())!.offers, (await view())!.needsUser], [[], "mode", ["continue", "cancel"], true]);
  await press("continue");
  release();
  await check();
  assert.deepEqual(did(), ["ask old", "start yolo"]);
});

test("a first start needs a free role, saves its choices, and a refused one leaves nothing", async (t) => {
  const { world, did, check, view, app, hold, dir, pass, events } = lifecycle(t);
  assert.match(((await app().start(PROJECT, choices)) as { refused: string }).refused, /already has an orchestrator/);
  world.role = { kind: "unreadable" };
  assert.equal(((await app().start(PROJECT, choices)) as { why: string }).why, "unavailable");
  world.role = { kind: "never" };
  world.start = { kind: "refused", reason: "Not trusted", trustDirectory: PROJECT };
  assert.deepEqual(await app().start(PROJECT, { ...choices, message: "Go." }), world.start);
  assert.deepEqual([await view(), (await app().read(PROJECT)).choices!.message], [undefined, "Go."]);
  const [ready, end] = events().slice(-2);
  assert.deepEqual([ready.step, end.id, end.action, end.outcome], ["ready", ready.id, "end", "dropped"]);
  world.start = started;
  const both = await Promise.all([app().start(PROJECT, choices), app().start(PROJECT, choices)]);
  assert.deepEqual([both[0], (both[1] as { why: string }).why, did()], [started, "stale", ["start auto", "start auto"]]);
  assert.equal(JSON.parse(readFileSync(join(dir, "orchestrators.json"), "utf8"))[PROJECT].takeover.step, "claiming");
  pass(6 * minute);
  assert.deepEqual((await view())!.offers, ["remind", "leave"]);
  hold(NEW);
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
});

test("records that cannot be read or saved start nothing and are not written over", async (t) => {
  const { world, dir, did, check, app, handOver, restart, release } = lifecycle(t), file = join(dir, "orchestrators.json");
  await handOver();
  did();
  writeFileSync(file, "{");
  restart();
  release();
  await check();
  assert.match(app().unavailable!, /could not be read/);
  assert.equal(((await app().start(PROJECT, choices)) as { why: string }).why, "unavailable");
  assert.equal(app().automatic(PROJECT, true)!.why, "unavailable");
  assert.deepEqual([did(), readFileSync(file, "utf8")], [[], "{"]);
  // Without its data folder a step cannot be saved, so its action does not happen.
  rmSync(file);
  restart();
  world.role = { kind: "never" };
  rmSync(dir, { recursive: true });
  assert.equal(((await app().start(PROJECT, choices)) as { why: string }).why, "unavailable");
  assert.deepEqual(did(), []);
  restart(); // makes the folder again, for the end of the test
});

test("an orchestrator whose last reply asks hands over on the user's word, also when it sleeps", async (t) => {
  for (const runs of ["process", "nothing"] as const) await t.test(runs, async (t) => {
    const { world, handOver, did, press, view } = lifecycle(t);
    Object.assign(world.old!, { needsUser: true, runs });
    await handOver();
    assert.deepEqual([did(), (await view())!.offers], [[], ["ask-now", "cancel"]]);
    await press("ask-now");
    assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"]);
  });
});

test("automatic waits for the user's answer to the orchestrator's last reply", async (t) => {
  const { world, did, check, view, app } = lifecycle(t);
  Object.assign(world.old!, { needsUser: true, contextUsed: .9 });
  app().automatic(PROJECT, true);
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.by, (await view())!.step, (await view())!.offers], [[], "auto", "waiting", ["ask-now", "cancel"]]);
});

test("Cancel before the request ends the handover, also once the role is free, and so does Leave", async (t) => {
  for (const [action, kind] of [["cancel", "released"], ["leave", "unreadable"]] as const) await t.test(action, async (t) => {
    const { world, handOver, did, check, view, app, release } = lifecycle(t);
    world.old!.runs = "turn";
    await handOver();
    world.role = kind === "released" ? world.role : { kind };
    const { id, rev } = (await view())!;
    release();
    assert.deepEqual(await app().press(PROJECT, { id, rev, action }), { ok: true });
    await check();
    assert.deepEqual([did(), await view()], [[], undefined]);
  });
});

test("nothing is asked of a session whose successor could not start", async (t) => {
  const { world, handOver, did, check, press, view, pass, release } = lifecycle(t);
  world.cannot = "No workspace here lists this project";
  await handOver();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.problem, (await view())!.offers], [[], "waiting", "No workspace here lists this project.", ["retry", "cancel"]]);
  world.cannot = "";
  await press("retry");
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"]);
  pass(10 * minute);
  world.cannot = "Gone again";
  await press("retry");
  assert.deepEqual([did(), (await view())!.step, (await view())!.problem], [[], "asked", "Gone again."]);
  release();
  await check();
  await press("retry");
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "ready", ["retry", "give-back"]]);
});

test("what changes while a start or a request is made ready stops it", async (t) => {
  for (const [name, change] of Object.entries({
    "automatic goes off": ({ app }: ReturnType<typeof lifecycle>) => { app().automatic(PROJECT, false); },
    "another session claims": ({ hold }: ReturnType<typeof lifecycle>) => hold(OTHER),
    "the choices change": ({ app }: ReturnType<typeof lifecycle>) => { app().choose(PROJECT, { ...choices, permissionMode: "yolo" }); },
  })) for (const step of ["ready", "waiting"] as const) await t.test(`${name}, ${step}`, async (t) => {
    const all = lifecycle(t), { world, did, check, view, app, release } = all;
    world.old!.contextUsed = .9;
    app().choose(PROJECT, choices);
    app().automatic(PROJECT, true);
    if (step === "ready") { await check(); did(); release(); }
    world.preparing = () => { world.preparing = () => {}; change(all); };
    await check();
    await check();
    assert.deepEqual([did(), (await view())?.step === "claiming"], [[], false]);
  });
});

test("a press of the user's own also starts nothing once another session has claimed", async (t) => {
  const { world, handOver, did, press, view, pass, hold, app } = lifecycle(t);
  await handOver();
  pass(10 * minute);
  did();
  world.preparing = () => hold(OTHER);
  await press("fresh");
  assert.deepEqual([did(), (await view())!.step], [[], "ended"]);
  await press("leave");
  world.role = { kind: "released" };
  assert.equal(((await app().start(PROJECT, choices)) as { kind: string }).kind, "refused");
  assert.deepEqual([did(), await view()], [[], undefined]);
});

test("a turn that began since the last look is not cut off, and the stop waits for it", async (t) => {
  const { world, handOver, did, check, view, release, hold, events } = lifecycle(t);
  await handOver();
  release();
  await check();
  hold(NEW);
  did();
  world.turnBegan = true;
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "stopping", []]);
  assert.equal(events().filter((line) => line.action === "stop" && line.reason === "turn-began").length, 1);
  world.turnBegan = false;
  await check();
  assert.deepEqual([did(), await view()], [["stop old"], undefined]);
});

test("the new session gives the role up again before the old one is stopped: nobody is stopped", async (t) => {
  const { world, handOver, did, check, view, release, hold } = lifecycle(t);
  await handOver();
  release();
  await check();
  hold(NEW);
  world.old!.runs = "turn";
  await check();
  did();
  release();
  world.old!.runs = "process";
  await check();
  assert.deepEqual([did(), (await view())!.step], [[], "stopping"]);
});

test("a press counts once, and only for the handover, the state and the offer the user saw", async (t) => {
  const { world, handOver, did, press, view, pass, app, release, check } = lifecycle(t), stale = "stale";
  const why = async (press: Promise<unknown>) => ((await press) as { why?: string }).why;
  world.tell = { kind: "unconfirmed", reason: "No answer" };
  const both = await Promise.all([handOver(), handOver()]);
  assert.deepEqual([did(), (both[1] as { why?: string }).why], [["ask old"], stale]);
  const { rev } = (await view())!;
  assert.deepEqual([await why(press("retry", { id: "x" })), await why(press("retry", { rev: rev - 1 })), await why(press("remind")), did()], [stale, stale, stale, []]);
  const twice = async (action: Offer) => { const seen = (await view())!, press = () => app().press(PROJECT, { id: seen.id, rev: seen.rev, action, permissionMode: choices.permissionMode }); return (await Promise.all([press(), press()])).map((done) => (done as { why?: string }).why); };
  assert.deepEqual([await twice("retry"), did()], [[undefined, stale], ["ask old"]]);
  await press("cancel");
  did();
  assert.deepEqual([await twice("retry"), did()], [[undefined, stale], ["keep old"]]);
  await press("leave");
  await handOver();
  release();
  await check();
  pass(5 * minute);
  did();
  assert.deepEqual([await twice("remind"), did()], [[undefined, stale], ["remind new"]]);
});

test("automatic drops a handover it has not asked for once the context is below 80% again", async (t) => {
  const { world, did, check, view, app } = lifecycle(t);
  Object.assign(world.old!, { contextUsed: .9, runs: "turn" });
  app().automatic(PROJECT, true);
  await check();
  assert.equal((await view())!.step, "waiting");
  Object.assign(world.old!, { contextUsed: .3, runs: "process" });
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
});

test("saved records that are no records count as unreadable, and a check never fails", async (t) => {
  const { dir, check, app, restart } = lifecycle(t);
  for (const record of ["null", "5", "[]", '{"takeover":null}', '{"takeover":{"id":"x","rev":0,"at":1,"by":"user","step":"gone"}}', '{"takeover":{"step":"ready"}}',
    '{"takeover":{"id":"x","rev":0,"at":1,"step":"asked"}}', '{"takeover":{"id":"x","rev":0,"at":1,"by":"user","step":"asked","from":5}}', '{"choices":5}', '{"auto":true,"choices":{"agent":"zzz","permissionMode":"auto","message":"Lead."}}']) {
    writeFileSync(join(dir, "orchestrators.json"), `{"${PROJECT}":${record}}`);
    restart();
    await check();
    assert.match(app().unavailable!, /could not be read/, record);
  }
  // Repaired, it counts without a restart, and the check goes on.
  writeFileSync(join(dir, "orchestrators.json"), JSON.stringify({ [PROJECT]: { choices } }));
  assert.equal(app().unavailable, undefined);
});

test("a start uses the choices as they are when it goes out", async (t) => {
  const { world, handOver, did, check, app, release } = lifecycle(t);
  await handOver();
  did();
  release();
  world.preparing = () => { world.preparing = () => {}; app().choose(PROJECT, { ...choices, permissionMode: "plan" }); };
  await check();
  assert.deepEqual(did(), ["start plan"]);
});

test("automatic turned off stays off when it turns out that nothing could start", async (t) => {
  const { world, did, check, view, app } = lifecycle(t);
  world.old!.contextUsed = .9;
  world.cannot = "No workspace here lists this project";
  app().automatic(PROJECT, true);
  world.preparing = () => { app().automatic(PROJECT, false); };
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
});

test("an automatic handover that failed does not begin again by itself once the context fills up again", async (t) => {
  for (const [name, fail] of Object.entries({
    "nothing could start": (world: ReturnType<typeof lifecycle>["world"], on: boolean) => { world.cannot = on ? "No workspace here lists this project" : ""; },
    "the request was refused": (world: ReturnType<typeof lifecycle>["world"], on: boolean) => { world.tell = on ? { kind: "refused", reason: "Not reached" } : { kind: "sent" }; },
  })) await t.test(name, async (t) => {
    const { world, did, check, view, pass, app } = lifecycle(t);
    world.old!.contextUsed = .9;
    app().automatic(PROJECT, true);
    fail(world, true);
    await check();
    assert.ok((await view())!.problem);
    fail(world, false);
    did();
    for (const used of [.3, .9, .9]) { world.old!.contextUsed = used; await check(); pass(2 * minute); }
    assert.deepEqual([did(), await view()], [[], undefined]);
    app().automatic(PROJECT, true);
    await check();
    assert.deepEqual(did(), ["ask old"], "the user turned it on again");
  });
});

test("a turn that nothing ends leaves the user more than Cancel after 10 minutes, and calls for nobody", async (t) => {
  for (const by of ["user", "auto"] as const) await t.test(by, async (t) => {
    const { world, handOver, did, check, press, view, pass, hold, app } = lifecycle(t);
    Object.assign(world.old!, { runs: "turn", contextUsed: .9 });
    if (by === "auto") { app().automatic(PROJECT, true); await check(); } else await handOver();
    pass(10 * minute - 1);
    assert.deepEqual((await view())!.offers, ["cancel"]);
    pass(1);
    await check();
    assert.deepEqual([(await view())!.offers, (await view())!.needsUser, did()], [["fresh", "cancel"], false, []]);
    await press("fresh");
    assert.deepEqual([did(), (await view())!.step], [["start auto replace"], "claiming"]);
    hold(NEW);
    await check();
    pass(5 * minute);
    assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [[], "stopping", ["stop", "leave"]]);
    await press("stop");
    assert.deepEqual([did(), await view()], [["stop old"], undefined]);
  });
});

test("a Start that could not be saved, or that a restart cut off before it went out, starts nothing later", async (t) => {
  for (const how of ["not saved", "restart"] as const) await t.test(how, async (t) => {
    const { world, did, check, cut, view, app, dir, restart } = lifecycle(t), blocked = join(dir, "orchestrators.json.tmp");
    world.role = { kind: "never" };
    world.preparing = how === "restart" ? () => new Promise(() => {}) : () => { mkdirSync(blocked); };
    if (how === "restart") await cut(() => app().start(PROJECT, choices));
    else assert.equal(((await app().start(PROJECT, choices)) as { why: string }).why, "unavailable");
    world.preparing = () => {};
    if (how === "restart") restart(); else rmdirSync(blocked);
    await check();
    assert.deepEqual([did(), await view(), (await app().read(PROJECT)).choices], [[], undefined, choices]);
  });
});

test("a handover that turning automatic off removed does not come back from a look that was under way", async (t) => {
  const { world, did, check, view, app, pass } = lifecycle(t);
  Object.assign(world.old!, { contextUsed: .9, runs: "turn" });
  app().automatic(PROJECT, true);
  await check();
  // Meanwhile the role is free too, which would take it to its next step.
  world.looking = () => { world.looking = () => {}; app().automatic(PROJECT, false); world.role = { kind: "released" }; };
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
  // And so for a press, during its look or while the start is made ready.
  for (const during of ["looking", "preparing"] as const) {
    world.role = { kind: "held", by: OLD, since: 1 };
    app().automatic(PROJECT, true);
    await check();
    pass(10 * minute);
    const { id, rev } = (await view())!;
    world[during] = () => { world[during] = () => {}; app().automatic(PROJECT, false); };
    const pressed = await app().press(PROJECT, { id, rev, action: "fresh", permissionMode: choices.permissionMode });
    assert.deepEqual([did(), await view(), (pressed as { why?: string }).why], [[], undefined, "stale"], during);
  }
  // Also for a press that only changes what is saved.
  world.role = { kind: "held", by: OLD, since: 1 };
  world.old!.runs = "process";
  world.cannot = "No workspace here lists this project";
  app().automatic(PROJECT, true);
  await check();
  const { id, rev, offers } = (await view())!;
  assert.deepEqual(offers, ["retry", "cancel"]);
  world.cannot = "";
  world.looking = () => { world.looking = () => {}; app().automatic(PROJECT, false); app().automatic(PROJECT, true); };
  assert.equal(((await app().press(PROJECT, { id, rev, action: "retry", permissionMode: choices.permissionMode })) as { why: string }).why, "stale");
  assert.deepEqual([did(), await view()], [[], undefined]);
  // Off and on again is another handover, which begins at the next check.
  world.preparing = () => { world.preparing = () => {}; app().automatic(PROJECT, false); app().automatic(PROJECT, true); };
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
  await check();
  assert.deepEqual(did(), ["ask old"]);
});

test("after a refused Start fresh the user can end the handover without a word to the old session", async (t) => {
  const { world, handOver, did, check, press, view, pass } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  pass(10 * minute);
  world.start = { kind: "refused", reason: "Not trusted", trustDirectory: PROJECT };
  await press("fresh");
  assert.deepEqual([did(), (await view())!.step, (await view())!.offers], [["start auto replace"], "ready", ["retry", "give-back", "leave"]]);
  await press("leave");
  await check();
  assert.deepEqual([did(), await view()], [[], undefined]);
});

test("a handover from a session that cannot be read waits, and offers Start fresh after 10 minutes without a card", async (t) => {
  const { world, handOver, did, check, press, view, pass, hold } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  world.old = undefined;
  await check();
  assert.deepEqual([(await view())!.oldBusy, (await view())!.offers], ["unknown", ["cancel"]]);
  pass(10 * minute);
  await check();
  assert.deepEqual([did(), (await view())!.offers, (await view())!.needsUser], [[], ["fresh", "cancel"], false]);
  await press("fresh");
  assert.deepEqual([did(), (await view())!.step], [["start auto replace"], "claiming"]);
  hold(NEW);
  await check();
  assert.deepEqual([did(), (await view())!.step, (await view())!.oldBusy], [[], "stopping", null], "nobody can say that it rests");
});

test("a press that leads to a start counts only while the saved mode is the one the user saw", async (t) => {
  const { world, handOver, did, press, view, pass, app } = lifecycle(t), yolo = { ...choices, permissionMode: "yolo" };
  const refused = async (done: Promise<unknown>, reason: RegExp) => { assert.match(((await done) as { refused: string }).refused, reason); assert.deepEqual(did(), []); };
  const changed = /permission mode has changed/;
  app().choose(PROJECT, yolo);
  await refused(app().handOver(PROJECT, OLD, "auto"), changed);
  await refused(app().handOver(PROJECT, OLD), /No workspace here lists/);
  assert.equal(await view(), undefined);
  app().choose(PROJECT, choices);
  await handOver();
  did();
  pass(10 * minute);
  app().choose(PROJECT, yolo);
  for (const action of ["fresh", "retry"] as const) await refused(press(action, { permissionMode: "auto" }), changed);
  await press("fresh");
  assert.deepEqual(did(), ["start yolo replace"]);
  // What starts nothing needs no mode, as the repeated message that the handover is off.
  pass(5 * minute);
  world.tell = { kind: "unconfirmed", reason: "No answer" };
  await press("give-back", { permissionMode: undefined });
  await press("retry", { permissionMode: undefined });
  assert.deepEqual(did(), ["keep old", "keep old"]);
});

test("Continue counts only for the mode the user saw", async (t) => {
  const { world, did, check, press, view, app } = lifecycle(t);
  app().choose(PROJECT, { ...choices, permissionMode: "yolo" });
  world.old!.contextUsed = .9;
  app().automatic(PROJECT, true);
  await check();
  assert.equal(((await press("continue", { permissionMode: "auto" })) as { why: string }).why, "stale");
  assert.deepEqual([did(), (await view())!.by, (await view())!.offers], [[], "auto", ["continue", "cancel"]]);
});

test("a handover starts with the choices the user saw at the press, also when the workspace's default changes before the start", async (t) => {
  const { world, handOver, did, check, release, app, restart } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  world.usual = { ...choices, permissionMode: "yolo" };
  restart();
  world.old!.runs = "process";
  await check();
  release();
  await check();
  assert.deepEqual(did(), ["ask old", "start auto"]);
  assert.deepEqual((await app().read(PROJECT)).choices, choices);
});

test("Ask now counts when nothing holds the request back any more", async (t) => {
  const { world, handOver, did, check, press, view } = lifecycle(t);
  world.old!.needsUser = true;
  await handOver();
  await check();
  assert.deepEqual((await view())!.offers, ["ask-now", "cancel"]);
  world.old!.needsUser = false;
  assert.deepEqual([await press("ask-now"), did(), (await view())!.step], [{ ok: true }, ["ask old"], "asked"]);
});

test("a session not looked at yet, as after a restart, is not called unreadable", async (t) => {
  const { world, handOver, view, pass, restart, check } = lifecycle(t);
  world.reviewing = true;
  await handOver();
  pass(10 * minute);
  restart();
  assert.deepEqual([(await view())!.oldBusy, (await view())!.offers], [null, ["cancel"]]);
  await check();
  assert.deepEqual((await view())!.offers, ["ask-now", "cancel"]);
});

test("the journal explains a handover once per change, including a late turn, a restart and each side of the role transfer", async (t) => {
  const { world, handOver, view, check, pass, app, restart, release, hold, events } = lifecycle(t);
  world.old!.runs = "turn";
  await handOver();
  const { id } = (await view())!;
  await app().underWay();
  await check();
  pass(10 * minute);
  await check();
  await check();
  restart();
  await check();
  world.old!.needsUser = true;
  await check();
  Object.assign(world.old!, { runs: "process", needsUser: false });
  world.reviewing = true;
  await check();
  world.reviewing = false;
  await check();
  await check();
  release();
  await check();
  hold(NEW);
  await check();
  assert.deepEqual(events().map(({ action, outcome, step, reason, late }) =>
    [action, outcome, step, reason, late ? "late" : ""].filter(Boolean).join(" ")), [
    "handover saved waiting", "check waiting waiting turn", "check waiting waiting turn late",
    "check waiting waiting turn late", "check waiting waiting prompt late", "check waiting waiting review late",
    "step saved asked", "ask sent asked", "check waiting asked release", "step saved ready", "step saved claiming",
    "start started claiming", "check waiting claiming claim", "step saved stopping", "stop stopped stopping", "end done stopping",
  ]);
  for (const event of events()) {
    assert.deepEqual([event.event, event.id, event.by], ["orchestrator", id, "user"]);
    assert.ok(Number.isSafeInteger(event.rev) && new Date(event.at).toISOString() === event.at);
  }
});

test("an uncertain request, a stale press and a cancellation expose no private text or unchecked IDs", async (t) => {
  const { world, handOver, press, events, restart, dir, check, app } = lifecycle(t);
  world.tell = { kind: "unconfirmed", reason: "private detail" };
  app().choose(PROJECT, { ...choices, message: "private instructions" });
  await handOver();
  await press("retry", { id: "private input" });
  const file = join(dir, "orchestrators.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  saved[PROJECT].takeover.id = "private stored ID";
  writeFileSync(file, JSON.stringify(saved));
  restart();
  await check();
  world.tell = { kind: "sent" };
  await press("cancel");
  const lines = events();
  assert.ok(lines.some((e) => e.action === "ask" && e.outcome === "unconfirmed"));
  assert.ok(lines.some((e) => e.reason === "release" && e.problem && !e.id));
  assert.ok(lines.some((e) => e.action === "retry" && e.outcome === "refused" && e.reason === "stale"));
  assert.ok(lines.some((e) => e.action === "cancel" && e.outcome === "accepted"));
  assert.ok(lines.some((e) => e.action === "keep" && e.outcome === "sent"));
  for (const secret of ["private", OLD, PROJECT, TEXTS.request, TEXTS.keep]) assert.ok(!JSON.stringify(lines).includes(secret));
});

test("the journal names exceptions by code or class, and a broken journal never prevents an action", async (t) => {
  const { world, handOver, check, events, log, did, view } = lifecycle(t);
  const warnings = t.mock.method(console, "warn", () => {});
  world.preparing = () => { throw Object.assign(new Error("sensitive"), { code: "ENOSPC" }); };
  await handOver();
  await check();
  await check();
  world.preparing = () => { throw new TypeError("sensitive"); };
  await check();
  world.preparing = () => { throw Object.assign(new Error("sensitive"), { code: "EACCES: /sensitive", name: "sensitive" }); };
  await check();
  world.preparing = () => { throw Object.assign(new RangeError("sensitive"), { code: "E".repeat(100) }); };
  await check();
  assert.deepEqual(events().filter((e) => e.reason === "exception").map((e) => [e.action, e.outcome, e.error]), [
    ["handover", "failed", "ENOSPC"], ["check", "failed", "ENOSPC"], ["check", "failed", "TypeError"],
    ["check", "failed", "Error"], ["check", "failed", "RangeError"],
  ]);
  assert.ok(!JSON.stringify(events()).includes("sensitive"));
  assert.equal(warnings.mock.callCount(), 0);
  world.preparing = () => {};
  log.mock.mockImplementation(() => { throw new Error("log unavailable"); });
  await check();
  await check();
  assert.deepEqual([did(), (await view())!.step], [["ask old"], "asked"]);
});

test("other work with the holder waits for a takeover, a turn and the user's answer, and is given up when the role moves", async (t) => {
  const { world, app, handOver, hold, press } = lifecycle(t), got: string[] = [], work = async (by: string) => { got.push(by); };
  await app().whenFree(PROJECT, work);
  assert.deepEqual(got.splice(0), [OLD]);
  for (const busy of [{ runs: "turn" as const }, { needsUser: true }]) {
    const before = { ...world.old! };
    Object.assign(world.old!, busy);
    await app().whenFree(PROJECT, work);
    Object.assign(world.old!, before);
  }
  world.looking = () => hold(NEW);
  await app().whenFree(PROJECT, work);
  world.looking = () => {};
  hold(OLD);
  await handOver();
  await app().whenFree(PROJECT, work);
  await press("cancel");
  world.role = { kind: "released" };
  await app().whenFree(PROJECT, work);
  assert.deepEqual(got, []);
});
