import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistant, type AssistantSession, type AssistantSettings } from "../src/assistant.ts";
import type { ReportSession, ReportText } from "../src/assistant-report.ts";
import type { StartOutcome } from "../src/config.ts";
import { AssistantStore } from "../src/store.ts";

// When the assistant runs and what it keeps, over a session that only this file plays. What the agents do is in assistant-agents.test.ts.
const minute = 60_000;
const key = "claude:one", one: ReportSession = { key, conversation: { agent: "claude", id: "one" }, title: "Read the format", project: { key: "orchestrator:/srv/a", name: "Atlas" }, state: "working" };

function assisted(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "assistant-"));
  t.after(() => rmSync(dir, { recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  t.mock.method(console, "warn", () => {});
  const world = {
    working: true, state: "s", hides: new Set<string>(), revision: 1, texts: [] as ReportText[], sinces: [] as number[], changes: 0,
    starts: [] as { settings: AssistantSettings; trust?: string }[], stops: [] as string[], checks: [] as { session: string; id: string; text: string }[],
    turn: false, full: 0.1, replies: new Map<string, string>(),
    begin: undefined as undefined | (() => Promise<StartOutcome>),
    tell: async (_: string, _wanted: () => boolean): Promise<any> => ({ kind: "sent" }), stop: async () => {},
    ends: [] as (string | undefined)[], end: async () => {}, gone: false, sessions: [one], mark: 0, readHides: undefined as undefined | (() => void),
  };
  const build = () => createAssistant({ store: new AssistantStore(dir), hiddenMark: () => world.mark, hidden: async () => { world.readHides?.(); return world.hides; }, changed: () => { world.changes++; },
    look: async () => ({ mark: { texts: { [key]: world.revision }, message: 0, state: world.state, working: world.working }, facts: async (since) => { world.sinces.push(since); return { sessions: world.sessions, texts: world.texts.filter(({ at }) => at > since) }; } }),
    sessions: {
      start: async (settings, _text, _wanted, trust) => { world.starts.push({ settings, trust }); return world.begin ? world.begin() : { kind: "started", conversationId: `s${world.starts.length}` }; },
      tell: async (session, text, wanted) => { const id = /^Check (\S+)/.exec(text)![1]!; world.checks.push({ session: session.id, id, text }); return world.tell(id, wanted); },
      stop: async ({ id }: AssistantSession) => { world.stops.push(id); await world.stop(); },
      end: async ({ short }) => { world.ends.push(short); await world.end(); },
      look: async () => world.gone ? undefined : { turn: world.turn, contextUsed: world.full },
      reply: async (_, check) => ({ arrived: world.replies.has(check), ...(world.replies.get(check) ? { text: world.replies.get(check)! } : {}) }) } });
  let assistant = build();
  const api = { world, dir, get it() { return assistant; }, restart: () => { assistant = build(); },
    says(text: string) { world.revision++; world.texts.push({ id: `r${world.revision}`, kind: "reply", session: key, at: Date.now() + 1, text }); },
    answer(items: object[] = [], recap = "One session works.") { const { id } = world.checks.at(-1)!; world.replies.set(id, JSON.stringify({ check: id, recap, items })); },
    /** Time in the timer's steps. */
    async pass(ms: number) { for (let gone = 0; gone < ms; gone += 15_000) { t.mock.timers.tick(15_000); await assistant.check(); } },
    saved: () => JSON.parse(readFileSync(join(dir, "assistant.json"), "utf8")) };
  return api;
}
/** Turned on, with its first check answered. */
async function running(t: TestContext) {
  const a = assisted(t);
  a.says("The parser reads the format.");
  await a.it.on();
  await a.pass(15_000);
  a.answer();
  await a.pass(15_000);
  assert.deepEqual([a.world.starts.length, a.world.checks.length, (await a.it.view()).recap, (await a.it.view()).checking], [1, 1, "One session works.", undefined]);
  return a;
}

test("off until the user turns it on, also after a restart", async (t) => {
  const a = assisted(t);
  a.says("Something new.");
  await a.pass(30 * minute);
  a.it.set({ agent: "codex", minutes: 1 });
  a.restart();
  await a.pass(30 * minute);
  assert.deepEqual([(await a.it.view()).on, a.world.starts, a.world.checks], [false, [], []]);
  await a.it.on();
  assert.equal(a.world.starts.length, 1);
  a.restart();
  await a.pass(15_000);
  assert.deepEqual([(await a.it.view()).on, a.world.starts.length, a.world.checks.length], [true, 1, 1], "once on, it goes on after a restart, in the same session");
});

test("no check without a change, none while no session works but the last one, and none before the time is up", async (t) => {
  const a = await running(t);
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 1);
  a.says("The reader is next.");
  await a.pass(5 * minute);
  assert.equal(a.world.checks.length, 2);
  a.answer();
  a.says("Straight after it.");
  await a.pass(4 * minute);
  assert.equal(a.world.checks.length, 2);
  await a.pass(2 * minute);
  assert.equal(a.world.checks.length, 3);
  a.answer();
  a.world.working = false;
  a.world.state = "stopped"; // without another word
  await a.pass(6 * minute);
  assert.equal(a.world.checks.length, 4, "once more when the last session stops");
  a.answer();
  a.world.state = "gone";
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 4);
});

test("one check at a time, and none while the user has it answer something", async (t) => {
  const a = await running(t);
  a.says("More.");
  await a.pass(5 * minute);
  a.world.turn = true;
  a.says("Even more.");
  await a.pass(30 * minute);
  assert.equal(a.world.checks.length, 2);
  a.answer();
  a.world.turn = false;
  await a.pass(15_000);
  a.world.turn = true;
  a.says("And more.");
  await a.pass(30 * minute);
  assert.equal(a.world.checks.length, 2);
  a.world.turn = false;
  await a.pass(15_000);
  assert.equal(a.world.checks.length, 3);
  for (const words of [/Even more\./, /And more\./]) assert.match(a.world.checks[2]!.text, words);
});

test("a changed interval holds at once, and another agent, model or effort takes a new session for the next check", async (t) => {
  const a = await running(t);
  a.says("More.");
  await a.pass(minute);
  a.it.set({ agent: "claude", minutes: 1 });
  await a.pass(15_000);
  assert.equal(a.world.checks.length, 2);
  a.answer();
  for (const [index, settings] of ([{ agent: "claude", model: "haiku", minutes: 1 }, { agent: "claude", model: "haiku", effort: "low", minutes: 1 }, { agent: "codex", minutes: 1 }] as AssistantSettings[]).entries()) {
    a.it.set(settings);
    await a.pass(3 * minute);
    assert.equal(a.world.starts.length, index + 1, "nothing starts before there is something to check");
    a.says("New words.");
    await a.pass(2 * minute);
    assert.deepEqual([a.world.starts.length, a.world.starts.at(-1)!.settings, a.world.stops.at(-1), a.world.checks.at(-1)!.session], [index + 2, settings, `s${index + 1}`, `s${index + 2}`]);
    a.answer();
    await a.pass(15_000);
  }
});

test("a new session takes over at half context, with the last recap and what still holds", async (t) => {
  const a = await running(t);
  a.says("Should old files stay readable?");
  await a.pass(5 * minute);
  a.answer([{ kind: "question", source: "T1", quote: "Should old files stay readable?", text: "It asks about old files." }], "It asks something.");
  a.world.full = 0.5;
  await a.pass(15_000);
  a.world.begin = async () => { a.world.full = 0; return { kind: "started", conversationId: "fresh" }; };
  a.says("I go on meanwhile.");
  await a.pass(6 * minute);
  const last = a.world.checks.at(-1)!;
  assert.deepEqual([a.world.stops, last.session, a.world.checks.length], [["s1"], "fresh", 3]);
  assert.match(last.text, /"yourLastRecap":"It asks something\."/);
  assert.match(last.text, /"yourEarlierItem":\{"kind":"question","quote":"Should old files stay readable\?"\}/);
});

test("a session that cannot be stopped is not joined by a second one", async (t) => {
  const a = await running(t);
  a.world.full = 0.6;
  a.world.stop = async () => { throw new Error("it did not answer"); };
  a.says("More.");
  await a.pass(6 * minute);
  assert.deepEqual([a.world.starts.length, a.world.checks.length, (await a.it.view()).problem!.text], [1, 1, "The assistant’s session could not be stopped: it did not answer"]);
});

test("a bad reply keeps the last good answer, and what it was about goes with the next check", async (t) => {
  const a = await running(t), { checked } = (await a.it.view());
  a.says("The first news.");
  await a.pass(5 * minute);
  a.world.replies.set(a.world.checks.at(-1)!.id, "Sure! Here is what I think.");
  await a.pass(15_000);
  const { recap, problem, ...view } = (await a.it.view());
  assert.deepEqual([recap, view.checked, problem!.text], ["One session works.", checked, "The assistant’s last answer was left out: it was not in the right form"]);
  await a.pass(30 * minute);
  assert.equal(a.world.checks.length, 2, "it is not asked again about the same");
  a.says("The second news.");
  await a.pass(5 * minute);
  assert.match(a.world.checks[2]!.text, /The second news\.[^]*The first news\./);
  a.answer();
  await a.pass(15_000);
  assert.equal((await a.it.view()).problem, undefined);
});

test("an invented quote never shows, and a dismissed item stays away", async (t) => {
  const a = await running(t);
  a.says("Should old files stay readable? I need to know.");
  await a.pass(5 * minute);
  const items = [{ kind: "question", source: "T1", quote: "Should old files stay readable?", text: "It asks." }, { kind: "problem", source: "T1", quote: "I will delete the folder.", text: "It deletes." }];
  a.answer(items);
  await a.pass(15_000);
  const [found, ...others] = (await a.it.view()).items;
  assert.deepEqual([found!.text, others], ["It asks.", []]);
  a.world.hides.add(one.project.key);
  assert.deepEqual([(await a.it.view()).items, (await a.it.view()).recap], [[], undefined], "nothing of a project the user hides");
  a.world.hides.clear();
  assert.deepEqual([a.it.dismiss("0".repeat(32)), a.it.dismiss(found!.id)], [false, true]);
  assert.deepEqual((await a.it.view()).items, []);
  a.says("More.");
  await a.pass(5 * minute);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /yourEarlierItem/);
});

test("a check is saved before it is sent, and one of unknown outcome is never sent again, also after a restart", async (t) => {
  const a = await running(t);
  a.says("The news.");
  let savedFirst = "";
  a.world.tell = async () => { savedFirst = a.saved().check?.id; throw new Error("the connection closed"); };
  await a.pass(5 * minute);
  const lost = a.world.checks.at(-1)!.id;
  assert.equal(savedFirst, lost);
  a.restart();
  await a.pass(30 * minute);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).problem!.text], [2, "It is not known whether the last check reached the assistant, so it is not sent again"]);
  a.world.tell = async () => ({ kind: "sent" });
  a.says("Newer.");
  await a.pass(5 * minute);
  assert.notEqual(a.world.checks[2]!.id, lost);
  assert.match(a.world.checks[2]!.text, /The news\./);
});

test("one of unknown outcome that did arrive counts, and its answer is read after a restart", async (t) => {
  const a = await running(t);
  a.says("The news.");
  a.world.tell = async () => ({ kind: "unconfirmed", reason: "no answer" });
  await a.pass(5 * minute);
  a.restart();
  a.answer([], "It is read.");
  await a.pass(15_000);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).recap], [2, "It is read."]);
});

test("a check that was refused was not sent: the panel says why, and it is tried after the usual time", async (t) => {
  const a = await running(t);
  a.says("The news.");
  a.world.tell = async () => ({ kind: "refused", reason: "Not yet checked with Claude Code 9.9.9" });
  await a.pass(5 * minute + 15_000);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).problem!.text, (await a.it.view()).checking], [2, "The assistant’s check was not sent: Not yet checked with Claude Code 9.9.9", undefined]);
  await a.pass(4 * minute);
  assert.equal(a.world.checks.length, 2);
  a.world.tell = async () => ({ kind: "refused", reason: "a stale record is in the way", lost: true });
  await a.pass(minute);
  a.world.tell = async () => ({ kind: "sent" });
  await a.pass(6 * minute);
  assert.deepEqual([a.world.starts.length, a.world.checks.at(-1)!.session], [2, "s2"], "a session that takes no message again is replaced");
});

test("an unknown start waits for the user's press, and a refused one offers the folder to trust", async (t) => {
  const a = assisted(t);
  a.says("News.");
  a.world.begin = async () => { assert.ok(a.saved().starting); return { kind: "unknown", reason: "no answer in time" }; };
  await a.it.on();
  a.restart();
  await a.pass(60 * minute);
  assert.deepEqual([a.world.starts.length, (await a.it.view()).starting, a.world.checks.length], [1, "unknown", 0]);
  a.world.begin = async () => ({ kind: "refused", reason: "Workspace not trusted", trustDirectory: "/srv/data" });
  await a.it.on();
  assert.deepEqual([(await a.it.view()).starting, (await a.it.view()).problem!.trustDirectory], [undefined, "/srv/data"]);
  a.restart();
  await a.pass(60 * minute);
  assert.equal(a.world.starts.length, 2, "a refused start is not made again by itself either");
  a.it.set({ agent: "codex", minutes: 5 });
  assert.equal((await a.it.view()).problem, undefined, "Codex asks for no trust");
  a.it.set({ agent: "claude", minutes: 5 });
  a.world.begin = undefined;
  await a.it.on("/srv/data");
  assert.deepEqual([a.world.starts.map(({ trust }) => trust), (await a.it.view()).problem], [[undefined, undefined, "/srv/data"], undefined]);
});

test("Pause stops a check under way and drops its answer", async (t) => {
  const a = await running(t);
  a.says("The news.");
  await a.pass(5 * minute);
  a.world.turn = true;
  await a.it.pause();
  assert.deepEqual([a.world.stops, (await a.it.view()).on, (await a.it.view()).checking], [["s1"], false, undefined]);
  a.world.turn = false;
  a.answer([], "Too late.");
  await a.pass(60 * minute);
  assert.deepEqual([(await a.it.view()).recap, a.world.checks.length], ["One session works.", 2]);
  a.restart();
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 2);
  await a.it.on();
  await a.pass(15_000);
  assert.deepEqual([a.world.starts.length, a.world.checks.length], [1, 3], "what the stopped check carried is still to be told");
  assert.match(a.world.checks[2]!.text, /The news\./);
  a.answer();
  await a.pass(15_000);
  await a.it.pause();
  await a.it.on();
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 3, "turned on again after an answered one, it waits for a change");
});

test("Pause while a start or a message is on its way stops what it left running", async (t) => {
  const a = assisted(t);
  let go = () => {};
  const held = new Promise<void>((done) => { go = done; });
  a.world.begin = async () => { await held; return { kind: "started", conversationId: "late" }; };
  const on = a.it.on();
  await new Promise((done) => setImmediate(done));
  await a.it.pause();
  go();
  await on;
  assert.deepEqual([(await a.it.view()).on, a.world.stops], [false, ["late"]]);

  a.world.begin = undefined;
  await a.it.on();
  a.says("News.");
  let paused: Promise<void> | undefined;
  a.world.tell = async () => { paused = a.it.pause(); return { kind: "sent" }; };
  await a.pass(5 * minute);
  await paused;
  assert.deepEqual([(await a.it.view()).on, a.world.checks.length, a.world.stops], [false, 1, ["late", "late", "late"]]);
});

test("Pause while Turn on still stops the old session starts no new one, and what is being prepared is not wanted any more", async (t) => {
  const a = await running(t);
  await a.it.pause();
  a.it.set({ agent: "claude", model: "haiku", minutes: 5 });
  let go = () => {};
  a.world.stop = () => new Promise<void>((done) => { go = done; });
  const on = a.it.on();
  await new Promise((done) => setImmediate(done));
  a.world.stop = async () => {};
  await a.it.pause();
  go();
  await on;
  assert.deepEqual([a.world.starts.length, (await a.it.view()).on], [1, false]);

  await a.it.on();
  a.says("News.");
  let before, after;
  a.world.tell = async (_, wanted) => { before = wanted(); await a.it.pause(); after = wanted(); return { kind: "refused", reason: "It was paused before anything was sent" }; };
  await a.pass(6 * minute);
  assert.deepEqual([before, after, (await a.it.view()).problem], [true, false, undefined]);
});

test("once a project it was told of is hidden, a new session takes over without the recap", async (t) => {
  const a = await running(t);
  a.world.hides.add(one.project.key);
  a.world.sessions = [{ ...one, project: { key: "orchestrator:/srv/b", name: "Borealis" } }]; // what still shows
  a.says("News.");
  await a.pass(6 * minute);
  assert.deepEqual([a.world.stops, a.world.starts.length, a.world.checks.at(-1)!.session], [["s1"], 2, "s2"]);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /yourLastRecap/);
});

test("a press made while a start runs starts no second one when that start ends unknown", async (t) => {
  const a = assisted(t);
  let go = () => {};
  a.world.begin = async () => { await new Promise<void>((done) => { go = done; }); return { kind: "unknown", reason: "no answer in time" }; };
  const first = a.it.on();
  await new Promise((done) => setImmediate(done));
  assert.equal((await a.it.view()).starting, "now", "a reloaded screen sees it");
  const second = a.it.on();
  go();
  await Promise.all([first, second]);
  assert.deepEqual([a.world.starts.length, (await a.it.view()).starting], [1, "unknown"]);
  a.world.begin = undefined;
  await a.it.on();
  assert.deepEqual([a.world.starts.length, a.world.ends.length], [2, 1], "a later press tries again, after what the first may have left was ended");
});

test("a session that has to go before it replied to a check is stopped, and the next waits for the user's press", async (t) => {
  for (const [why, spoil, mend] of [
    [/is gone/, (a: ReturnType<typeof assisted>) => { a.world.gone = true; }, (a: ReturnType<typeof assisted>) => { a.world.gone = false; }],
    [/was half full/, (a) => { a.world.full = 0.7; }, (a) => { a.world.full = 0.1; }],
    [/was not sent: no tools not confirmed/, (a) => { a.world.tell = async () => ({ kind: "refused", reason: "no tools not confirmed", lost: true }); }, (a) => { a.world.tell = async () => ({ kind: "sent" }); }],
  ] as [RegExp, (a: ReturnType<typeof assisted>) => void, (a: ReturnType<typeof assisted>) => void][]) {
    t.mock.timers.reset();
    const a = assisted(t);
    spoil(a);
    a.says("News.");
    await a.it.on();
    a.restart();
    for (let count = 0; count < 12; count++) { a.says("More."); await a.pass(5 * minute); }
    const { problem, session } = await a.it.view();
    assert.deepEqual([a.world.starts.length, a.world.stops, session], [1, ["s1"], undefined]);
    assert.match(problem!.text, why);
    assert.match(problem!.text, /until you press Try again/);
    mend(a);
    await a.it.on();
    await a.pass(minute);
    assert.deepEqual([a.world.starts.length, a.world.checks.at(-1)!.session], [2, "s2"]);
  }
});

test("one session gets at most four checks", async (t) => {
  const a = await running(t);
  for (let count = 0; count < 8; count++) { a.says("More."); await a.pass(6 * minute); a.answer(); await a.pass(15_000); }
  assert.deepEqual(a.world.checks.map(({ session }) => session), ["s1", "s1", "s1", "s1", "s2", "s2", "s2", "s2", "s3"]);
  assert.deepEqual(a.world.stops, ["s1", "s2"]);
});

test("a session keeps what it was told of, also by a check without an answer, until a hidden project ends it", async (t) => {
  const a = await running(t);
  a.world.sessions = [one, { ...one, key: "claude:two", project: { key: "orchestrator:/srv/b", name: "Borealis" } }];
  a.says("News.");
  await a.pass(5 * minute); // never answered
  await a.pass(5 * minute);
  a.world.sessions = [one];
  a.says("News of Atlas alone.");
  await a.pass(5 * minute);
  a.answer([], "Borealis goes on too.");
  await a.pass(15_000);
  assert.equal((await a.it.view()).recap, "Borealis goes on too.");
  a.world.hides.add("orchestrator:/srv/b");
  assert.equal((await a.it.view()).recap, undefined);
  a.says("Still Atlas.");
  await a.pass(6 * minute);
  assert.deepEqual([a.world.stops, a.world.checks.at(-1)!.session], [["s1"], "s2"]);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /Borealis/);
});

test("a finding about a message to a project goes when that project is hidden, and the others keep only their quote", async (t) => {
  const a = await running(t), two: ReportSession = { ...one, key: "claude:two", project: { key: "orchestrator:/srv/b", name: "Borealis" } };
  a.world.sessions = [one, two];
  a.says("Rotate the signing key of Borealis.");
  Object.assign(a.world.texts.at(-1)!, { kind: "message", to: two.key });
  a.says("The parser needs a decision.");
  await a.pass(5 * minute);
  a.answer([{ kind: "problem", source: "T1", quote: "Rotate the signing key", text: "Atlas waits for Borealis." }, { kind: "question", source: "T2", quote: "The parser needs a decision.", text: "Borealis needs it too." }]);
  await a.pass(15_000);
  assert.equal((await a.it.view()).items.length, 2);
  a.world.hides.add(two.project.key);
  assert.deepEqual((await a.it.view()).items.map(({ quote, text }) => [quote, text]), [["The parser needs a decision.", ""]]);
  a.world.sessions = [one];
  a.says("Still Atlas.");
  await a.pass(6 * minute);
  assert.equal(a.world.checks.at(-1)!.session, "s2");
  assert.match(a.world.checks.at(-1)!.text, /"yourEarlierItem":\{"kind":"question"/);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /Borealis|signing key/);
});

test("a check called off by Pause is not revived by Turn on", async (t) => {
  const a = await running(t);
  a.says("News.");
  const asked: boolean[] = [];
  let on: Promise<unknown> | undefined;
  a.world.tell = async (_, wanted) => { asked.push(wanted()); await a.it.pause(); on = a.it.on(); asked.push(wanted()); return { kind: "refused", reason: "called off" }; };
  await a.pass(5 * minute);
  await on;
  a.world.tell = async () => ({ kind: "sent" });
  await a.pass(15_000);
  assert.deepEqual([asked, a.world.checks.length, (await a.it.view()).problem], [[true, false], 3, undefined]);
  assert.match(a.world.checks.at(-1)!.text, /News\./);
});

test("a repeated finding keeps its recipient's project after that session left the graph", async (t) => {
  const a = await running(t), two: ReportSession = { ...one, key: "claude:two", project: { key: "orchestrator:/srv/b", name: "Borealis" } };
  a.world.sessions = [one, two];
  a.says("Rotate the signing key of Borealis.");
  Object.assign(a.world.texts.at(-1)!, { kind: "message", to: two.key });
  const found = () => a.answer([{ kind: "problem", source: "T1", quote: "Rotate the signing key", text: "It waits." }]);
  await a.pass(5 * minute);
  found();
  await a.pass(15_000);
  a.world.sessions = [one];
  a.says("Something else.");
  await a.pass(5 * minute);
  found();
  await a.pass(15_000);
  assert.equal((await a.it.view()).items.length, 1);
  a.world.hides.add(two.project.key);
  assert.deepEqual((await a.it.view()).items, []);
  a.says("Still Atlas.");
  await a.pass(6 * minute);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /signing key/);
});

test("hiding a project while a check is on its way calls it off", async (t) => {
  const a = await running(t);
  a.says("News.");
  const asked: boolean[] = [];
  a.world.tell = async (_, wanted) => { asked.push(wanted()); a.world.mark++; asked.push(wanted()); return { kind: "refused", reason: "called off" }; };
  await a.pass(5 * minute);
  assert.deepEqual([asked, (await a.it.view()).problem], [[true, false], undefined]);
  a.world.tell = async () => ({ kind: "sent" });
  await a.pass(6 * minute);
  assert.match(a.world.checks.at(-1)!.text, /News\./);
});

test("nothing is sent of a project hidden while the texts are read, or while nobody can tell what is hidden", async (t) => {
  const a = await running(t);
  a.says("News.");
  let reads = 0;
  a.world.readHides = () => { if (++reads === 2) a.world.hides.add(one.project.key); };
  await a.pass(5 * minute);
  assert.deepEqual([reads, a.world.checks.length], [2, 1]);
  a.world.hides.clear();
  a.world.readHides = () => { throw new Error("The list of hidden workspaces could not be read"); };
  await a.pass(30 * minute);
  const { recap, items, problem } = await a.it.view();
  assert.deepEqual([a.world.checks.length, recap, items, problem!.text], [1, undefined, [], "The list of hidden workspaces could not be read"]);
  a.world.readHides = undefined;
  await a.pass(15_000);
  assert.equal(a.world.checks.length, 2, "and it goes on once that can be told");
});

test("Pause ends what a start of unknown outcome may have left", async (t) => {
  const a = assisted(t);
  a.world.begin = async () => ({ kind: "unknown", reason: "its list does not show it", short: "abc123" });
  await a.it.on();
  a.restart();
  a.world.end = async () => { throw new Error("it did not answer"); };
  await a.it.pause();
  const { problem } = await a.it.view();
  assert.match(problem!.text, /could not be stopped: it did not answer/);
  assert.equal(problem!.unstopped, true);
  a.world.end = async () => {};
  await a.it.pause();
  await a.it.pause();
  assert.deepEqual([a.world.ends, (await a.it.view()).problem], [["abc123", "abc123", undefined], undefined]);
});

test("Pause holds when it cannot be saved, and a record that cannot be read keeps it off", async (t) => {
  const a = await running(t);
  rmSync(a.dir, { recursive: true });
  await assert.rejects(a.it.pause());
  a.says("News.");
  await a.pass(30 * minute);
  assert.deepEqual([(await a.it.view()).on, a.world.stops, a.world.checks.length], [false, ["s1"], 1]);

  mkdirSync(a.dir);
  writeFileSync(join(a.dir, "assistant.json"), '{"on":true,"check":{}}');
  a.restart();
  await a.pass(30 * minute);
  assert.ok(a.it.unavailable);
  assert.deepEqual([(await a.it.view()).on, a.world.starts.length, a.world.checks.length], [false, 1, 1]);
  await assert.rejects(a.it.on());
  assert.equal(readFileSync(join(a.dir, "assistant.json"), "utf8"), '{"on":true,"check":{}}', "nothing is written over it");
});
