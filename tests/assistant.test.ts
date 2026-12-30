import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistant, type AssistantSession, type AssistantSettings } from "../src/assistant.ts";
import type { Notes } from "../src/assistant-notes.ts";
import type { ReportDecision, ReportSession, ReportText } from "../src/assistant-report.ts";
import type { StartOutcome } from "../src/config.ts";
import { AssistantStore } from "../src/store.ts";

// When the assistant runs and what it keeps, over a session that only this file plays. What the agents do is in assistant-agents.test.ts.
const minute = 60_000;
type Row = Pick<ReportSession, "key" | "conversation" | "title" | "project" | "state">;
const key = "claude:one", one: Row = { key, conversation: { agent: "claude", id: "one" }, title: "Read the format", project: { key: "orchestrator:/srv/a", name: "Atlas" }, state: "working" };
const borealis = { key: "orchestrator:/srv/b", name: "Borealis" }, two: Row = { ...one, key: "claude:two", conversation: { agent: "claude", id: "two" }, title: "Draw the lights", project: borealis };

function assisted(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "assistant-"));
  t.after(() => rmSync(dir, { recursive: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000_000 });
  t.mock.method(console, "warn", () => {});
  const world = {
    hides: new Set<string>(), texts: [] as ReportText[], decisions: {} as Record<string, ReportDecision[]>, changes: 0,
    starts: [] as { settings: AssistantSettings; trust?: string }[], stops: [] as string[], checks: [] as { session: string; id: string; text: string }[],
    turn: false, full: 0.1, replies: new Map<string, string>(),
    begin: undefined as undefined | (() => Promise<StartOutcome>),
    tell: async (_: string, _wanted: () => boolean): Promise<any> => ({ kind: "sent" }), stop: async () => {},
    unfit: {} as Record<string, { version?: string } | undefined>, ends: [] as (string | undefined)[], end: async () => {}, gone: false, sessions: [one] as Row[], mark: 0, readHides: undefined as undefined | (() => void),
  };
  const build = () => createAssistant({ store: new AssistantStore(dir), hiddenMark: () => world.mark, hidden: async () => { world.readHides?.(); return world.hides; }, changed: () => { world.changes++; },
    look: async () => ({ now: new Map(world.sessions.map(({ key }) => [key, { basis: String(world.texts.filter(({ session }) => session === key).length), message: 0, decisions: (world.decisions[key] ?? []).map(({ id }) => id) }])),
      facts: async (keys: string[], notes: Notes) => ({ projects: world.sessions.filter(({ key }) => keys.includes(key)).map(({ project }) => project.key), facts: { projects: {}, ...(notes.summary ? { summary: notes.summary.text } : {}),
        sessions: keys.map((key) => ({ ...world.sessions.find((one) => one.key === key)!, ...(notes.sessions[key]?.account ? { said: notes.sessions[key]!.account } : {}), found: notes.found.filter(({ session }) => session === key),
          decisions: (world.decisions[key] ?? []).map((one) => ({ ...one, ...(notes.explained[one.id] ? { explained: true as const } : {}) })), texts: world.texts.filter(({ session, at }) => session === key && at > (notes.sessions[key]?.at ?? 0)) })) } }) }),
    sessions: {
      start: async (settings, _text, _wanted, trust) => { world.starts.push({ settings, trust }); return world.begin ? world.begin() : { kind: "started", conversationId: `s${world.starts.length}` }; },
      tell: async (session, text, wanted) => { const id = /^(?:Check|Question) (\S+)/.exec(text)![1]!; world.checks.push({ session: session.id, id, text }); return world.tell(id, wanted); },
      stop: async ({ id }: AssistantSession) => { world.stops.push(id); await world.stop(); },
      end: async ({ short }) => { world.ends.push(short); await world.end(); },
      look: async () => world.gone ? undefined : { turn: world.turn, contextUsed: world.full },
      reply: async (_, check) => ({ arrived: world.replies.has(check), ...(world.replies.get(check) ? { text: world.replies.get(check)! } : {}) }), unfit: async (agent) => world.unfit[agent] } });
  let assistant = build();
  const api = { world, dir, get it() { return assistant; }, restart: () => { assistant = build(); },
    says(text: string, session = key) { world.texts.push({ id: `r${world.texts.length}`, kind: "reply", session, at: Date.now() + 1, text }); },
    answer(decisions: object[] = [], summary = "One session works.", more: object = {}) { const { id } = world.checks.at(-1)!; world.replies.set(id, JSON.stringify({ check: id, summary, decisions, ...more })); },
    found: async () => (await assistant.notes()).found,
    /** Time in the timer's steps. */
    async pass(ms: number) { for (let gone = 0; gone < ms; gone += 15_000) { t.mock.timers.tick(15_000); await assistant.check(); } },
    saved: () => JSON.parse(readFileSync(join(dir, "assistant.json"), "utf8")) };
  return api;
}
/** A decision of the assistant's own, about the text T1. */
const keep = (quote = "Should old files stay readable?", source = "T1") => ({ source, quote, ask: "Keep old files readable?", why: "It asked this before.", answers: [{ text: "Yes, keep them", leads: null }, { text: "No, drop them", leads: null }] });
/** Turned on, with its first check answered. */
async function running(t: TestContext) {
  const a = assisted(t);
  a.says("The parser reads the format.");
  await a.it.on();
  await a.pass(15_000);
  a.answer();
  await a.pass(15_000);
  assert.deepEqual([a.world.starts.length, a.world.checks.length, (await a.it.view()).summary, (await a.it.view()).checking], [1, 1, "One session works.", undefined]);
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

test("no check without a change, none before the time is up, and a new decision is a change while one that is gone is none", async (t) => {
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
  a.world.decisions[key] = [{ id: "stop", at: 4, kind: "stopped", text: "It stopped.", answers: ["Continue", "Mark as finished"] }]; // without another word
  await a.pass(6 * minute);
  assert.equal(a.world.checks.length, 4, "once more when the session stops");
  a.answer();
  a.world.decisions[key] = [];
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 4, "the user's own answer costs nothing");
});

test("a check carries only the sessions with something new, and the others keep their words", async (t) => {
  const a = await running(t), what = async () => Object.fromEntries(Object.entries((await a.it.notes()).accounts).map(([key, { what }]) => [key, what])), account = (what: string, session = "S1", source = "T1") => ({ session, source, what, now: "It goes on.", gets: "Files", says: "are read." });
  a.world.sessions = [one, two];
  a.says("The lights are drawn.", two.key);
  await a.pass(5 * minute);
  assert.doesNotMatch(a.world.checks[1]!.text, /Read the format|Atlas/);
  a.answer([], "Two go on.", { accounts: [account("Draws the lights.")] });
  await a.pass(15_000);
  a.says("The format is read.");
  await a.pass(5 * minute);
  assert.doesNotMatch(a.world.checks[2]!.text, /Draw the lights/);
  a.answer([], "Two go on.", { accounts: [account("Reads the format.")] });
  await a.pass(15_000);
  assert.deepEqual(await what(), { [two.key]: "Draws the lights.", [key]: "Reads the format." });
  a.restart();
  assert.equal((await what())[key], "Reads the format.", "also after a restart");
  // They count as kept up to date while it is on and can run; one bad answer does not change that.
  const current = async () => (await a.it.notes()).current;
  assert.equal(await current(), true);
  a.says("More.");
  await a.pass(5 * minute);
  a.world.replies.set(a.world.checks.at(-1)!.id, "No.");
  await a.pass(15_000);
  assert.match((await a.it.view()).problem!.text, /left out/);
  assert.equal(await current(), true);
  a.world.tell = async () => ({ kind: "refused", reason: "Not yet checked with Claude Code 9.9.9" });
  a.says("And more.");
  await a.pass(5 * minute);
  assert.equal(await current(), undefined);
  await a.it.pause();
  assert.deepEqual([await current(), (await what())[key]], [undefined, "Reads the format."]);
});

test("an open decision keeps its first explanation and is not asked about again, and one the assistant left out does not repeat the check", async (t) => {
  const a = await running(t), pick = (id: string): ReportDecision => ({ id, at: 4, kind: "question", text: `Which of ${id}?`, answers: ["Old", "New"] });
  a.world.decisions[key] = [pick("q1"), pick("q2")];
  await a.pass(5 * minute);
  a.answer([], "It asks.", { explains: [{ decision: "D1", ask: "Which format?", why: "Both work.", leads: [null, null] }] });
  await a.pass(60 * minute);
  assert.deepEqual([a.world.checks.length, Object.keys((await a.it.notes()).explained)], [2, ["q1"]]);
  a.says("I wait.");
  await a.pass(5 * minute);
  assert.match(a.world.checks[2]!.text, /"text":"Which of q1\?","answers":\["Old","New"\],"explained":true/);
  a.answer([], "It asks.", { explains: [{ decision: "D2", ask: "Which one?", why: "Both work.", leads: [null, null] }] });
  await a.pass(15_000);
  assert.deepEqual(Object.values((await a.it.notes()).explained).map(({ ask }) => ask), ["Which format?", "Which one?"], "the one without words has a label of its own");
  a.world.decisions[key] = [pick("q2")];
  a.says("One is settled.");
  await a.pass(5 * minute);
  assert.deepEqual(Object.keys((await a.it.notes()).explained), ["q2"], "what is over goes");
});

test("Check now sends what changed at once, also what an earlier check brought no answer on, and says when there is nothing", async (t) => {
  const a = await running(t);
  assert.equal(await a.it.checkNow(), "nothing");
  a.says("The news.");
  assert.equal(await a.it.checkNow(), undefined);
  assert.equal(a.world.checks.length, 2);
  assert.equal(await a.it.checkNow(), "running");
  a.world.replies.set(a.world.checks[1]!.id, "Sure!");
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 2, "not by itself");
  a.world.turn = true;
  assert.equal(await a.it.checkNow(), "soon");
  a.world.turn = false;
  await a.pass(15_000);
  assert.match(a.world.checks[2]!.text, /The news\./);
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
  a.it.set({ agent: "claude", model: "sonnet", minutes: 1 });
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

test("a new session takes over at half context, with the last summary and what still holds", async (t) => {
  const a = await running(t);
  a.says("Should old files stay readable?");
  await a.pass(5 * minute);
  a.answer([keep()], "It asks something.");
  a.world.full = 0.5;
  await a.pass(15_000);
  a.world.begin = async () => { a.world.full = 0; return { kind: "started", conversationId: "fresh" }; };
  a.says("I go on meanwhile.");
  await a.pass(6 * minute);
  const last = a.world.checks.at(-1)!;
  assert.deepEqual([a.world.stops, last.session, a.world.checks.length], [["s1"], "fresh", 3]);
  assert.match(last.text, /"yourLastSummary":"It asks something\."/);
  assert.match(last.text, /"yourDecision":\{"ask":"Keep old files readable\?","quote":"Should old files stay readable\?"\}/);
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
  const { summary, problem, ...view } = (await a.it.view());
  assert.deepEqual([summary, view.checked, problem!.text], ["One session works.", checked, "The assistant’s last answer was left out: it was not in the right form"]);
  await a.pass(30 * minute);
  assert.equal(a.world.checks.length, 2, "it is not asked again about the same");
  a.says("The second news.");
  await a.pass(5 * minute);
  assert.match(a.world.checks[2]!.text, /The second news\.[^]*The first news\./);
  a.answer();
  await a.pass(15_000);
  assert.equal((await a.it.view()).problem, undefined);
});

test("an invented quote never shows, and what the user dismissed or answered stays away", async (t) => {
  const a = await running(t);
  a.says("Should old files stay readable? I need to know.");
  await a.pass(5 * minute);
  a.answer([keep(), keep("I will delete the folder.")]);
  await a.pass(15_000);
  const [found, ...others] = await a.found();
  assert.deepEqual([found!.explained.ask, others], ["Keep old files readable?", []]);
  a.world.hides.add(one.project.key);
  assert.deepEqual([await a.found(), (await a.it.view()).summary], [[], undefined], "nothing of a project the user hides");
  a.world.hides.clear();
  a.it.settle([found!]);
  assert.deepEqual(await a.found(), []);
  a.says("More.");
  await a.pass(5 * minute);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /"yourDecision":/);
  Object.assign(a.world.texts[1]!, { at: Date.now() + 1 }); // its words are in another check
  a.answer();
  a.says("Still waiting.");
  await a.pass(5 * minute + 15_000);
  a.answer([keep("Should old files stay", "T2")]);
  await a.pass(15_000);
  assert.deepEqual(await a.found(), [], "also when a later check finds it again, in part of the words");
});

test("what it found stands until a check of that session answers without it", async (t) => {
  const a = await running(t);
  a.world.sessions = [one, two];
  a.says("Should old files stay readable?");
  await a.pass(5 * minute);
  a.answer([keep(undefined, "T1")]);
  a.says("The lights are drawn.", two.key);
  await a.pass(6 * minute);
  a.answer();
  await a.pass(15_000);
  const [found] = await a.found();
  assert.ok(found, "a check of another session says nothing of it");
  a.says("I still wait for that.");
  await a.pass(5 * minute);
  a.answer([keep("old files stay readable", "T2")]); // after its newest text
  await a.pass(15_000);
  assert.deepEqual((await a.found()).map(({ id }) => id), [found!.id], "in other words it is still the same card");
  a.says("It is settled.");
  await a.pass(5 * minute);
  a.answer();
  await a.pass(15_000);
  assert.deepEqual(await a.found(), []);
});

test("two decisions that come of one earlier decision are two cards", async (t) => {
  const a = await running(t);
  a.says("Shall I delete the data? Shall I restart the server?");
  await a.pass(5 * minute);
  a.answer([keep("Shall I delete the data? Shall I restart the server?")]);
  await a.pass(15_000);
  const [before] = await a.found();
  a.says("I still wait.");
  await a.pass(5 * minute);
  a.answer([keep("Shall I delete the data?", "T2"), keep("Shall I restart the server?", "T2")]);
  await a.pass(15_000);
  const ids = (await a.found()).map(({ id }) => id);
  assert.deepEqual([ids.length, new Set(ids).size, ids.includes(before!.id)], [2, 2, true]);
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
  assert.deepEqual([a.world.checks.length, (await a.it.view()).summary], [2, "It is read."]);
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
  assert.deepEqual([(await a.it.view()).summary, a.world.checks.length], ["One session works.", 2]);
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

test("once a project it was told of is hidden, a new session takes over without its words", async (t) => {
  const a = await running(t);
  a.world.hides.add(one.project.key);
  a.world.sessions = [{ ...one, project: borealis }]; // what still shows
  a.says("News.");
  await a.pass(6 * minute);
  assert.deepEqual([a.world.stops, a.world.starts.length, a.world.checks.at(-1)!.session], [["s1"], 2, "s2"]);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /yourLastSummary/);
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
  a.world.sessions = [one, two];
  a.says("News.");
  await a.pass(5 * minute); // never answered
  await a.pass(5 * minute);
  a.world.sessions = [one];
  a.says("News of Atlas alone.");
  await a.pass(5 * minute);
  a.answer([], "Borealis goes on too.");
  await a.pass(15_000);
  assert.equal((await a.it.view()).summary, "Borealis goes on too.");
  a.world.hides.add("orchestrator:/srv/b");
  assert.equal((await a.it.view()).summary, undefined);
  a.says("Still Atlas.");
  await a.pass(6 * minute);
  assert.deepEqual([a.world.stops, a.world.checks.at(-1)!.session], [["s1"], "s2"]);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /Borealis/);
});

test("nothing written by one that knew of a hidden project shows or is sent, and its sessions are told anew", async (t) => {
  const a = await running(t);
  a.world.sessions = [one, two];
  a.says("Should old files stay readable?");
  a.says("The lights are drawn.", two.key);
  await a.pass(5 * minute);
  a.answer([keep(undefined, "T2")], "Atlas waits for Borealis.", { accounts: [{ session: "S2", source: "T2", what: "Reads for Borealis.", now: "It asks.", gets: "Files", says: "are read." }], projects: [{ project: "P1", what: "A map for Borealis" }] });
  await a.pass(15_000);
  assert.equal((await a.found()).length, 1);
  a.world.hides.add(borealis.key);
  a.world.sessions = [one];
  assert.deepEqual(await a.it.notes(), { current: true, on: true, projects: {}, accounts: {}, explained: {}, found: [] });
  await a.pass(6 * minute);
  const last = a.world.checks.at(-1)!;
  assert.deepEqual([last.session, a.world.checks.length], ["s2", 3], "without another word of the session");
  assert.match(last.text, /Should old files stay readable\?/);
  assert.doesNotMatch(last.text, /Borealis|"(yourDecision|yourAccount|yourWords|yourLastSummary)":/);
  await a.pass(60 * minute);
  assert.equal(a.world.checks.length, 3, "once, also when no answer comes");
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
  const { summary, problem } = await a.it.view();
  assert.deepEqual([a.world.checks.length, summary, await a.found(), problem!.text], [1, undefined, [], "The list of hidden workspaces could not be read"]);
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
  writeFileSync(join(a.dir, "assistant.json"), '{"on":true,"check":{},"notes":{}}');
  a.restart();
  await a.pass(30 * minute);
  assert.ok(a.it.unavailable);
  assert.deepEqual([(await a.it.view()).on, a.world.starts.length, a.world.checks.length], [false, 1, 1]);
  await assert.rejects(a.it.on());
  assert.equal(readFileSync(join(a.dir, "assistant.json"), "utf8"), '{"on":true,"check":{},"notes":{}}', "nothing is written over it");
});

test("an agent that cannot run now is named with its version, and with the one that can", async (t) => {
  const a = await running(t);
  a.says("News.");
  a.world.tell = async () => ({ kind: "refused", reason: "Not yet checked with Claude Code 9.9.9" });
  await a.pass(5 * minute);
  a.world.unfit = { claude: { version: "9.9.9" } };
  assert.deepEqual((await a.it.view()).unfit, { version: "9.9.9", other: { agent: "codex" } });
  a.world.unfit.codex = {};
  assert.deepEqual((await a.it.view()).unfit, { version: "9.9.9" });
  a.it.set({ agent: "codex", minutes: 5 });
  a.world.unfit = { codex: {} };
  assert.deepEqual((await a.it.view()).unfit, { other: { agent: "claude", model: "sonnet" } }, "with the model someone who never chose one gets");
  a.world.unfit = {};
  assert.equal((await a.it.view()).unfit, undefined, "any other problem says itself what it is");
});

test("a record from before the notes keeps the choices, the session and what was dismissed, and one full check follows", async (t) => {
  const a = assisted(t), file = join(a.dir, "assistant.json"), source = { id: "r0", kind: "reply", session: key, at: 5, text: "Should old files stay readable?" };
  const old = { on: true, settings: { agent: "claude", minutes: 7 }, session: { agent: "claude", id: "s0", startedAt: 1, checks: 2, replied: true, told: [one.project.key] }, last: { at: 5, mark: { texts: { [key]: 1 }, message: 0, state: "s", working: false } }, covered: 5,
    check: { id: "old", at: 5, sources: [{ ...source, label: "T1" }], sessions: [one] }, answer: { recap: "Old words.", items: [{ id: "f", kind: "question", text: "It asks.", quote: "Should old files", source, about: [one.project.key], session: one }], at: 5, projects: [one.project.key] },
    dismissed: [{ source: "r0", quote: "Should old files stay readable?" }] };
  writeFileSync(file, JSON.stringify(old));
  a.restart();
  assert.deepEqual([a.it.unavailable, a.it.settings, (await a.it.view()).session, (await a.it.view()).summary, await a.found()], [undefined, { agent: "claude", model: "sonnet", minutes: 7 }, { agent: "claude", id: "s0" }, undefined, []]);
  a.says("Should old files stay readable? I wait.");
  a.world.replies.set("old", JSON.stringify({ check: "old", recap: "Late.", items: [] }));
  await a.pass(30_000);
  assert.deepEqual([a.world.stops, a.world.checks.length], [["s0"], 1], "another model takes a new session");
  a.answer([keep()]);
  await a.pass(15_000);
  assert.deepEqual([(await a.it.view()).summary, await a.found()], ["One session works.", []], "Dismiss from before still holds");
  // From now on no model means that the user chose Default.
  a.it.set({ agent: "claude", minutes: 7 });
  a.restart();
  assert.deepEqual(a.it.settings, { agent: "claude", minutes: 7 });
  writeFileSync(file, JSON.stringify({ ...old, settings: { agent: "claude", model: "haiku", minutes: 7 } }));
  a.restart();
  assert.equal(a.it.settings.model, "haiku");
  rmSync(file);
  a.restart();
  assert.deepEqual(a.it.settings, { agent: "claude", model: "sonnet", minutes: 5 });
});

/** The session's answer to the question that went last. */
const talked = (a: Awaited<ReturnType<typeof running>>, more: object = {}) => { const { id } = a.world.checks.at(-1)!; a.world.replies.set(id, JSON.stringify({ check: id, lead: "One waits for you.", points: [{ text: "It asks about old files.", source: "T1", about: [] }], ...more })); return id; };

test("a question goes at once, before its time, and its answer stays with the app, not with the session", async (t) => {
  const a = await running(t), { summary, checked } = await a.it.view();
  a.says("Should old files stay?");
  assert.equal(a.it.ask("Who waits for me?"), undefined);
  assert.equal(a.it.ask("And who else?"), "busy");
  await a.pass(15_000);
  assert.match(a.world.checks.at(-1)!.text, /^Question \S+[\s\S]*"Who waits for me\?"[\s\S]*Should old files stay\?/);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).talk[0]!.state, (await a.it.view()).checking], [2, "asked", undefined]);
  talked(a);
  await a.pass(15_000);
  const { talk: [turn] } = await a.it.view();
  assert.deepEqual([turn!.state, turn!.answer], ["answered", { lead: "One waits for you.", points: [{ text: "It asks about old files.", session: key, at: a.world.texts[1]!.at, about: [key] }] }]);
  assert.deepEqual([(await a.it.view()).summary, (await a.it.view()).checked, a.it.asking], [summary, checked, false], "it is no check");
  // The next one is told of it, also in another session, and the conversation outlives both.
  a.world.full = 0.9;
  a.it.ask("Why?");
  await a.pass(15_000);
  a.world.full = 0.1;
  await a.pass(15_000);
  assert.equal(a.world.starts.length, 2);
  assert.match(a.world.checks.at(-1)!.text, /One waits for you\. It asks about old files\./);
  a.restart();
  assert.deepEqual((await a.it.view()).talk.map(({ state }) => state), ["answered", "asked"]);
});

test("a question waits for the check under way, and one session's question carries that one alone", async (t) => {
  const a = await running(t);
  a.world.sessions = [one, two];
  a.says("The lights are drawn.", two.key);
  await a.pass(5 * minute);
  a.it.ask("What is left?", { key: two.key, project: two.project.key });
  await a.pass(minute);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).talk[0]!.state], [2, "waits"]);
  a.answer();
  await a.pass(30_000);
  assert.equal(a.world.checks.length, 3);
  assert.match(a.world.checks[2]!.text, /The lights are drawn/);
  assert.doesNotMatch(a.world.checks[2]!.text, /The parser reads the format/);
  // One about a session that left goes nowhere and says so.
  talked(a);
  await a.pass(15_000);
  a.world.sessions = [one];
  a.it.ask("And now?", { key: two.key, project: two.project.key });
  await a.pass(15_000);
  assert.deepEqual([a.world.checks.length, (await a.it.view()).talk.at(-1)!.failed], [3, "That session is not on the graph now"]);
});

test("a question that is lost, refused, badly answered or paused says so and is never sent again", async (t) => {
  const a = await running(t), last = async () => (await a.it.view()).talk.at(-1)!;
  a.it.ask("One?");
  await a.pass(5 * minute);
  assert.match((await last()).failed!, /not known whether the question reached/);
  a.it.ask("Two?");
  await a.pass(15_000);
  a.world.replies.set(a.world.checks.at(-1)!.id, "No JSON.");
  await a.pass(15_000);
  assert.match((await last()).failed!, /left out/);
  a.world.tell = async () => ({ kind: "refused", reason: "it is busy" });
  a.it.ask("Three?");
  await a.pass(15_000);
  assert.match((await last()).failed!, /it is busy/);
  a.world.tell = async () => ({ kind: "sent" });
  a.it.ask("Four?");
  await a.pass(15_000);
  await a.it.pause();
  assert.match((await last()).failed!, /You paused/);
  const sent = a.world.checks.length;
  assert.equal(a.it.ask("Five?"), "off");
  await a.it.on();
  await a.pass(10 * minute);
  assert.equal(a.world.checks.slice(sent).some(({ text }) => text.startsWith("Question")), false);
});

test("nothing asked of a project the user hides shows or goes along, and comes back with it", async (t) => {
  const a = await running(t);
  a.it.ask("What is it?");
  await a.pass(15_000);
  talked(a);
  await a.pass(15_000);
  a.world.sessions = [two];
  a.says("The lights are drawn.", two.key);
  a.world.hides = new Set([one.project.key]);
  a.world.mark++;
  assert.deepEqual((await a.it.view()).talk, []);
  a.it.ask("What else?");
  await a.pass(minute);
  assert.match(a.world.checks.at(-1)!.text, /^Question/);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /old files|What is it/);
  a.world.hides = new Set();
  assert.equal((await a.it.view()).talk.length, 2);
});

test("the message an answer offers goes once, to its session alone", async (t) => {
  const a = await running(t), to = one.conversation, sent = async () => (await a.it.view()).talk.at(-1)!.sent;
  const offer = async () => { a.it.ask("Get it going."); await a.pass(15_000); const id = talked(a, { message: { session: "S1", text: "Go on.\nThen test it." } }); await a.pass(15_000); return id; };
  const id = await offer();
  assert.equal((await a.it.view()).talk[0]!.answer!.message!.text, "Go on.\nThen test it.");
  let go = () => {}, runs = 0;
  const send = async () => { runs++; await new Promise<void>((done) => { go = done; }); return { sent: "ok", how: "sent" as const }; };
  assert.deepEqual(await a.it.sendMessage(id, two.conversation, send), { refused: "gone" });
  const first = a.it.sendMessage(id, to, send);
  assert.deepEqual(await a.it.sendMessage(id, to, send), { refused: "gone" }, "from another page meanwhile");
  assert.equal(await sent(), "sending");
  go();
  assert.deepEqual([await first, runs, await sent(), await a.it.sendMessage(id, to, send)], [{ sent: "ok" }, 1, "sent", { refused: "gone" }]);
  // One refused can go again; one cut off by a restart is not known, and does not.
  const next = await offer();
  await a.it.sendMessage(next, to, async () => ({ sent: "no" }));
  assert.equal(await sent(), undefined);
  void a.it.sendMessage(next, to, send);
  await new Promise(setImmediate);
  a.restart();
  assert.deepEqual([await sent(), await a.it.sendMessage(next, to, send)], ["unknown", { refused: "gone" }]);
  // None goes while its project is hidden.
  const hidden = await offer(), before = runs;
  a.world.hides = new Set([one.project.key]);
  assert.deepEqual([await a.it.sendMessage(hidden, to, send), runs], [{ refused: "gone" }, before]);
  a.world.hides = new Set();
  const last = await offer();
  assert.deepEqual([a.it.dropMessage(last), a.it.dropMessage(last), await sent()], [true, false, "dropped"]);
});

test("a question goes anew without a project the user hides on its way, and not at all after a pause meanwhile", async (t) => {
  const a = await running(t);
  a.world.sessions = [one, two];
  a.says("The lights are drawn.", two.key);
  a.world.tell = async (_, wanted) => { a.world.hides = new Set([one.project.key]); a.world.mark++; return wanted() ? { kind: "sent" } : { kind: "refused", reason: "called off" }; };
  a.it.ask("What is new?");
  await a.pass(15_000);
  assert.deepEqual([(await a.it.view()).talk.map(({ state }) => state), a.world.checks.length], [["waits"], 2]);
  a.world.tell = async () => ({ kind: "sent" });
  await a.pass(minute);
  assert.match(a.world.checks.at(-1)!.text, /^Question/);
  assert.doesNotMatch(a.world.checks.at(-1)!.text, /The parser reads the format/);
  talked(a);
  await a.pass(15_000);
  // Paused and on again while the hidden projects are read.
  const sent = a.world.checks.length;
  a.it.ask("And now?");
  a.world.readHides = () => { a.world.readHides = undefined; void a.it.pause(); void a.it.on(); };
  await a.pass(minute);
  assert.equal(a.world.checks.slice(sent).some(({ text }) => text.startsWith("Question")), false);
  assert.match((await a.it.view()).talk.at(-1)!.failed!, /You paused/);
});
