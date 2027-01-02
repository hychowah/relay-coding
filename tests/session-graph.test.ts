import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { LoggedMessage, MailboxState, Report } from "../src/mailbox-log.ts";
import { createProjectAsks, type AskRecord } from "../src/project-asks.ts";
import { createSessionGraph, graphOf, happenedIn, recordsOf, type Graph, type GraphFacts, quietIn, type GraphSession, type GraphWaiting } from "../src/session-graph.ts";
import type { QuietRecord } from "../src/quiet-sessions.ts";
import { placesOf } from "../src/workspaces/places.ts";
import { atlas, separateGit } from "./repositories.ts";
import type { FullRow } from "../src/session-list.ts";
import type { ChangeRecord, GraphChoice } from "../src/store.ts";

const now = new Date(2026, 11, 28, 12).getTime(), minute = 60_000, hour = 60 * minute, day = 24 * hour;
const project = "/srv/relay", role = `orchestrator:${project}`, atlasRole = `orchestrator:${separateGit}`;
const places = placesOf([{ target: { id: "relay", name: "Relay", directory: project, agents: [] } as any,
  trees: ["", "/.claude/worktrees/one", "/.claude/worktrees/gone"].map((end) => ({ folder: project + end }) as any) }], (folder) => !folder.endsWith("gone"));
const linked = `${project}/.claude/worktrees/one`;

/** A small world: sessions, what they told each other in order, and the graph those make. */
function world() {
  const rows: FullRow[] = [], messages: LoggedMessage[] = [], choices = new Map<string, GraphChoice>(), settled = new Set<string>(), kept = new Map<string, ChangeRecord>();
  const quiet = new Map<string, QuietRecord>(), quietOf = (path: string) => quiet.get(path) ?? { from: 0, named: {} };
  const log: MailboxState = { messages, reports: new Map(), questions: [], orchestrators: new Map(), formerOrchestrators: new Set() };
  const session = (fields: Partial<FullRow> = {}) => {
    const row: FullRow = { agent: "claude", id: randomUUID(), title: "A change", folder: linked, running: true, status: "idle", asking: undefined, asked: undefined,
      lastWriteAt: now - hour, startedAt: 1, replyRevision: 10, lastReply: "Done so far.", pinned: false, uncertain: false, finished: false, lastEntryAt: fields.lastWriteAt ?? now - hour, ...fields } as FullRow;
    rows.push(row);
    return `${row.agent}:${row.id}`;
  };
  /** The orchestrator was asked about these sessions `ago`, or with `asked` false the user was at once. */
  const askedAbout = (sides: string[], { ago = 3 * hour, asked = true, path = project } = {}) => {
    const before = quietOf(path), at = now - ago;
    quiet.set(path, { ...before, named: { ...before.named, ...Object.fromEntries(sides.map((side) => [side, at])) }, question: { id: before.question?.id ?? "quiet", at, ...(asked ? { asked: "These are quiet." } : {}), sessions: [...before.question?.sessions ?? [], ...sides] } });
  };
  return { rows, log, choices, settled, kept, session, quiet, askedAbout,
    /** One that was briefed, went quiet, and about which its orchestrator gave no answer. */
    stopped(fields: Partial<FullRow> = {}) {
      const side = session(fields);
      this.say(role, side, "brief", { replyDue: true, at: now - 5 * hour });
      askedAbout([side]);
      return side;
    },
    orchestrator(fields: Partial<FullRow> = {}) {
      const side = session({ folder: project, ...fields });
      log.orchestrators.set(project, side);
      return side;
    },
    say(from: string, to: string, kind: LoggedMessage["kind"], fields: Partial<LoggedMessage> = {}) {
      messages.push({ seq: messages.length + 1, id: randomUUID(), at: now - 2 * hour + messages.length, from, to, kind, replyDue: false, delivery: "accepted", ...fields });
    },
    report(side: string, fields: Partial<Report> = {}) { log.reports.set(side, { at: now - hour, done: [], next: [], decided: [], reviewing: [], ...fields }); },
    ask(side: string, at = now - minute) {
      const id = randomUUID();
      log.questions.push({ id, session: side, at, text: "Which one?", choices: ["A", "B"] });
      return id;
    },
    graph: (fields: Partial<GraphFacts> = {}) => graphOf({ rows, takeovers: new Map(), mailbox: log, recordOf: (side) => recordsOf(log, (own) => kept.get(own)).get(side) ?? kept.get(side), places, now, choiceOf: (agent, id) => choices.get(`${agent}:${id}`), stands: (id) => settled.has(id) ? "settled" : "open", hideAfterHours: 24, hidden: new Set(), quiet: { of: quietOf }, ...fields }),
    /** One that shows by itself, not only as one of its project's newest: two newer sessions stand beside it. */
    find(side: string, fields: Partial<GraphFacts> = {}): GraphSession | undefined {
      const row = rows.find((row) => side === `${row.agent}:${row.id}`), leads = [...log.orchestrators.values()].includes(side);
      const newer = row && !leads ? [0, 1].map((): FullRow => ({ ...row, id: randomUUID(), status: "idle", pinned: false, uncertain: false, finished: false, lastWriteAt: now, lastEntryAt: now })) : [];
      return this.graph({ rows: [...rows, ...newer], ...fields }).projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions]).find(({ key }) => key === side);
    } };
}

/** How much waits in the projects that show, and in hidden ones. */
const tally = (waiting: GraphWaiting[]) => ({ asking: waiting.filter((item) => item.kind !== "stopped" && !("answering" in item)).length, stopped: waiting.filter(({ kind }) => kind === "stopped").length });
const countsOf = ({ waiting }: Pick<Graph, "waiting">) => tally(waiting);
const hiddenCount = ({ waitingHidden }: Pick<Graph, "waitingHidden">, key: string) => { const { asking, stopped } = tally(waitingHidden.get(key) ?? []); return asking + stopped; };

test("a change's stage follows the messages between it and its orchestrator", () => {
  const w = world(), lead = w.orchestrator(), one = w.session(), peer = w.session();
  const stage = () => w.find(one)?.stage;
  assert.equal(stage(), "building");
  w.say(role, one, "brief", { replyDue: true });
  w.say(one, peer, "hand-back");
  assert.equal(stage(), "building", "a hand-back to another session is no hand-back");
  w.say(one, role, "hand-back", { delivery: "failed" });
  assert.equal(stage(), "building", "one that never arrived changes nothing");
  w.say(one, role, "hand-back");
  assert.equal(stage(), "handed-back");
  w.report(lead, { reviewing: [one] });
  assert.equal(stage(), "in-review");
  w.say(role, one, "findings", { delivery: "failed" });
  assert.equal(stage(), "in-review");
  w.say(role, one, "findings");
  assert.equal(stage(), "fixing-findings");
  w.say(one, role, "hand-back");
  assert.equal(stage(), "in-review");
  w.say(role, one, "merged", { delivery: "failed" });
  assert.equal(stage(), "merged", "a merge counts however its message went");
  w.say(one, role, "hand-back");
  assert.equal(stage(), "merged", "what crosses the merge does not undo it");
  w.say(role, one, "brief");
  assert.equal(stage(), "building", "a later brief is new work");
  w.say(one, role, "hand-back");
  assert.equal(stage(), "in-review");
  w.say(role, one, "merged");
  assert.equal(stage(), "merged");
});

test("a session the user gave new work after its merge is one at rest, with no stage until the work is handed back", () => {
  const w = world(), merge = now - 21 * hour, resumedAt = now - hour, one = w.session({ lastWriteAt: now - 30 * minute }), hidden = { hideAfterHours: 4 };
  w.orchestrator();
  w.say(role, one, "merged", { at: merge });
  w.report(one, { at: merge + minute, purpose: "Fix x", now: "Merged" });
  assert.equal(w.find(one, hidden), undefined, "it wrote since, but not for the user");
  w.kept.set(one, { project, stage: "merged", at: merge, resumedAt });
  const found = w.find(one, hidden)!;
  assert.deepEqual([found.state, found.stage, found.since, found.report?.purpose, found.report?.now], ["idle", undefined, now - 30 * minute, "Fix x", undefined], "nor does its status from the merge say what it does now");
  assert.deepEqual(w.graph(hidden).waiting, [], "it is not unfinished");
  assert.equal(w.find(one, { ...hidden, now: now + 4 * hour }), undefined, "from its last message");
  w.report(one, { at: now - 40 * minute, now: "Adding the export" });
  assert.equal(w.find(one, hidden)?.report?.now, "Adding the export");
  w.choices.set(one, { choice: "closed", at: now - minute, replyRevision: 10 });
  assert.equal(w.find(one, hidden)?.state, "closed");
  w.choices.clear();

  w.say(one, role, "hand-back", { at: now - 30 * minute });
  assert.deepEqual([w.find(one, hidden)?.state, w.find(one, hidden)?.stage], ["idle", "handed-back"]);
  w.say(role, one, "findings", { at: now - 20 * minute });
  assert.equal(w.find(one, hidden)?.stage, "fixing-findings");
  w.say(role, one, "merged", { at: now - 10 * minute });
  assert.deepEqual([w.find(one, hidden)?.state, w.find(one, hidden)?.since], ["merged", now - 10 * minute]);
  // What was kept from all of this gives the same answer when the same messages are gone through again.
  w.kept.set(one, recordsOf(w.log, (side) => w.kept.get(side)).get(one)!);
  assert.deepEqual([w.find(one, hidden)?.state, w.find(one, hidden)?.since], ["merged", now - 10 * minute]);
});

/** What the app would ask about now, by project: each session's key. */
const dueIn = (w: ReturnType<typeof world>, fields: Partial<GraphFacts> = {}) => {
  const facts: GraphFacts = { rows: w.rows, takeovers: new Map(), mailbox: w.log, recordOf: (side) => recordsOf(w.log, () => undefined).get(side) ?? w.kept.get(side), places, now, choiceOf: (agent, id) => w.choices.get(`${agent}:${id}`), stands: (id) => w.settled.has(id) ? "settled" : "open", hideAfterHours: 24, hidden: new Set(),
    quiet: { of: (path) => w.quiet.get(path) ?? { from: 0, named: {} } }, ...fields };
  return quietIn(facts).projects.get(project) ?? { led: false, stuck: false, due: [], over: false };
};
const keysDue = (w: ReturnType<typeof world>, fields: Partial<GraphFacts> = {}) => dueIn(w, fields).due.map(({ key }) => key);

test("only work on the mailbox's record is asked about, once it was quiet for half an hour", () => {
  const w = world(), lead = w.orchestrator(), one = w.session(), plain = w.session();
  w.report(plain);
  assert.deepEqual(keysDue(w), [], "a worktree and a status alone are no open work");
  w.say(role, one, "brief", { replyDue: true });
  assert.deepEqual(dueIn(w), { led: true, stuck: false, due: [{ key: one, since: now - hour }], over: false });
  assert.deepEqual([w.find(one)?.state, w.graph().waiting], ["idle", []], "before it was asked about it only stays on the graph");
  assert.equal(w.find(one, { hideAfterHours: 1, now: now + 9 * hour })?.key, one);
  const row = w.rows[1]!, still = (fields: Partial<FullRow>) => { const before = { ...row }; Object.assign(row, fields); const found = keysDue(w); Object.assign(row, before); return found; };
  for (const fields of [{ lastWriteAt: now - 29 * minute }, { status: "running" }, { status: "waiting" }, { uncertain: true }, { asking: true, asked: "q" }, { finished: true }] as Partial<FullRow>[])
    assert.deepEqual(still(fields), [], JSON.stringify(fields));
  assert.deepEqual(still({ lastWriteAt: now - 30 * minute }), [one]);
  assert.deepEqual(keysDue(w, { mailbox: undefined, incomplete: true }), []);
  const question = w.ask(one);
  assert.deepEqual(keysDue(w), []);
  w.settled.add(question);
  w.choices.set(one, { choice: "closed", at: now, replyRevision: 10 });
  assert.deepEqual(keysDue(w), []);
  w.choices.clear();

  w.say(one, role, "hand-back", { replyDue: true });
  w.log.messages[0]!.replyDue = false;
  assert.deepEqual(keysDue(w), [role], "the one who owes the review is next, and may be asked about itself");
  w.say(role, one, "wait");
  assert.deepEqual(keysDue(w), [], "telling it to wait answers what it waits for");
  w.say(one, role, "hand-back", { replyDue: true });
  assert.deepEqual(keysDue(w), [role], "a later one is another matter");
  assert.equal(lead, `claude:${w.rows[0]!.id}`);
});

test("who waits for a reply is asked about only when nobody at the end of that can still act", () => {
  const w = world(), [one, two, three] = [w.session(), w.session(), w.session()];
  w.orchestrator();
  for (const side of [one, two, three]) w.say(role, side!, "brief", { replyDue: true });
  w.say(one!, two!, "question", { replyDue: true });
  assert.deepEqual([keysDue(w), w.find(one!)?.state, w.find(one!)?.waitsFor], [[two, three], "waiting", two]);
  w.say(two!, three!, "question", { replyDue: true });
  assert.deepEqual(keysDue(w), [three]);
  w.say(three!, one!, "question", { replyDue: true });
  assert.deepEqual(keysDue(w), [one, two, three], "in a circle each waits for itself");
  w.rows[2]!.status = "running";
  assert.deepEqual(keysDue(w), []);
  w.rows[2]!.status = "idle";
  w.log.messages.at(-1)!.replyDue = false;
  w.rows[2]!.finished = true;
  assert.deepEqual(keysDue(w), [one, two], "the end is finished");
  w.say(two!, role, "question", { replyDue: true });
  assert.deepEqual(keysDue(w), [role], "an orchestrator is an end that can act");
});

test("a session asked about waits for two hours, then the project has one card, and not while its orchestrator asks the user itself", () => {
  const w = world(), lead = w.orchestrator(), one = w.session({ title: "One" }), two = w.session({ title: "Two" });
  for (const side of [one, two]) w.say(role, side, "brief", { replyDue: true, at: now - 5 * hour });
  w.askedAbout([one, two], { ago: 2 * hour - minute });
  const at = now - 2 * hour + minute, asked = { since: now - hour, asked: { at, text: "These are quiet.", until: now + minute } };
  assert.deepEqual([w.find(one)?.state, w.find(one)?.waitsFor, w.find(one)?.quiet, w.graph().waiting, dueIn(w)], ["waiting", undefined, asked, [], { led: true, stuck: false, due: [], over: false }]);
  assert.ok(w.find(one, { hideAfterHours: 1, now: now + minute }), "it stays");
  const later = { now: now + minute }, card = { kind: "stopped", session: role, id: "quiet", at: now + minute, asked: at, again: true, sessions: [{ key: one, title: "One", since: now - hour }, { key: two, title: "Two", since: now - hour }] };
  assert.deepEqual([w.find(one, later)?.state, w.graph(later).waiting], ["stopped", [card]]);
  const question = w.ask(lead);
  assert.deepEqual([w.find(one, later)?.state, w.graph(later).waiting.map(({ kind }) => kind)], ["waiting", ["question"]]);
  w.settled.add(question);
  // What the orchestrator or the user does about one leaves the other.
  w.say(role, one, "note", { at: now - minute });
  assert.deepEqual([w.find(one, later)?.state, (w.graph(later).waiting[0] as any).sessions.map(({ key }: any) => key), dueIn(w, later)], ["idle", [two], { led: true, stuck: false, due: [], over: false }]);
  w.say(role, two, "wait", { at: now - minute, delivery: "failed" });
  assert.deepEqual([w.find(two, later)?.state, w.graph(later).waiting, dueIn(w, later).over], ["waiting", [], true]);
  assert.deepEqual(keysDue(w, { now: now + hour }), [one], "the note gave it something new, and it is quiet again");
  w.log.orchestrators.clear();
  w.log.messages.length = 0;
  w.say(role, one, "brief", { at: now - 5 * hour });
  assert.equal("again" in w.graph(later).waiting[0]!, false, "nobody is there to ask again");
});

test("an agent that could not be read now names nobody, blames no orchestrator and ends only questions of others", () => {
  const w = world(), one = w.session({ lastWriteAt: now - 3 * hour }), other = "opencode:ses_gone", unread = { unread: new Set(["opencode" as const]) };
  const lead = w.orchestrator({ agent: "opencode", status: "running" });
  w.say(role, one, "brief", { replyDue: true, at: now - 5 * hour });
  w.say(one, other, "question", { replyDue: true, at: now - 4 * hour });
  assert.deepEqual([keysDue(w), keysDue(w, unread), keysDue(w, { unread: new Set(["codex"]) })], [[one], [], [one]], "the one it waits for may work");
  w.askedAbout([one], { ago: hour });
  assert.deepEqual([dueIn(w, unread).over, w.find(one, unread)?.state], [false, "waiting"], "nor does that guess end its question");
  w.quiet.clear();
  w.log.messages.pop();
  w.rows.splice(w.rows.findIndex(({ id }) => lead.endsWith(id)), 1);
  assert.deepEqual([dueIn(w).stuck, dueIn(w, unread).stuck, dueIn(w, { unread: new Set(["codex"]) }).stuck], [true, false, true], "its orchestrator may work");
  w.askedAbout([other], { ago: hour });
  assert.deepEqual([dueIn(w, unread).over, dueIn(w, { unread: new Set(["antigravity"]) }).over], [false, true], "its session may still be quiet");
});

test("a session that waits for one nobody will be asked about is quiet itself", () => {
  const w = world(), one = w.session(), there = w.session({ folder: "/srv/else", lastWriteAt: now - 29 * minute });
  w.orchestrator();
  w.say(role, one, "brief", { replyDue: true, at: now - 5 * hour });
  w.say(one, there, "question", { replyDue: true, at: now - 4 * hour });
  assert.deepEqual([keysDue(w), keysDue(w, { now: now + minute })], [[], [one]], "once that one is quiet too");
  const lead = w.session({ folder: "/srv/else", lastWriteAt: now - 5 * hour }), later = { now: now + minute };
  w.log.orchestrators.set("/srv/else", lead);
  assert.deepEqual(keysDue(w, later), [], "its orchestrator is asked about it");
  const shown = (path: string) => w.quiet.get(path) ?? { from: 0, named: {} };
  assert.deepEqual(keysDue(w, { ...later, quiet: { of: (path) => path === "/srv/else" ? undefined : shown(path) } }), [one], "but not while its project is hidden");
});

test("many sessions that wait for each other cost one look at each", { timeout: 5_000 }, () => {
  const w = world(), all = Array.from({ length: 30 }, () => w.session());
  w.orchestrator();
  for (const from of all) for (const to of all) if (from !== to) w.say(from, to, "question", { replyDue: true, at: now - 4 * hour });
  for (const side of all) w.say(role, side, "brief", { replyDue: true, at: now - 5 * hour });
  assert.equal(keysDue(w).length, all.length);
});

test("an orchestrator that could not be asked and then gives its role up leaves the card", () => {
  const w = world(), one = w.stopped();
  w.orchestrator();
  const { asked: _, ...question } = w.quiet.get(project)!.question!;
  w.quiet.set(project, { ...w.quiet.get(project)!, question: { ...question, unreached: true } });
  assert.deepEqual([w.find(one)?.state, (w.graph().waiting[0] as any).again], ["stopped", true]);
  w.log.orchestrators.clear();
  assert.deepEqual([w.find(one)?.state, dueIn(w).over, "again" in w.graph().waiting[0]!], ["stopped", false, false]);
  w.orchestrator();
  assert.equal((w.graph().waiting[0] as any).again, true, "the next one can be asked");
});

test("a matter is asked about once, and only new work makes another", () => {
  const w = world(), one = w.session();
  w.orchestrator();
  w.say(role, one, "brief", { replyDue: true, at: now - 5 * hour });
  w.quiet.set(project, { from: 0, named: { [one]: now - 3 * hour } });
  assert.deepEqual([keysDue(w), w.find(one)?.state], [[], "idle"], "asked about before, and the question is settled");
  assert.equal(w.find(one, { hideAfterHours: 1 }), undefined, "it rests");
  assert.deepEqual(keysDue(w, { prompted: (side, at) => side === one && at === now - 3 * hour }), [one], "the user wrote to it since");
  w.say(role, one, "note", { at: now - 2 * hour, delivery: "failed" });
  assert.deepEqual(keysDue(w), []);
  w.say(role, one, "note", { at: now - 2 * hour });
  assert.deepEqual(keysDue(w), [one]);
  w.quiet.set(project, { from: now - hour, named: {} });
  assert.deepEqual(keysDue(w), [], "it was quiet before the app first looked");
  w.quiet.set(project, { from: now - hour - 1, named: {} });
  assert.deepEqual(keysDue(w), [one]);
  assert.deepEqual([keysDue(w, { hidden: new Set([project]) }), keysDue(w, { quiet: { of: () => undefined } })], [[], []]);
});

test("an orchestrator is stuck when it should have been asked two hours ago and has done nothing since", () => {
  const w = world(), lead = w.orchestrator({ lastWriteAt: now - 5 * hour, lastEntryAt: now - 5 * hour }), one = w.session({ lastWriteAt: now - 3 * hour, lastEntryAt: now - 3 * hour });
  w.say(role, one, "brief", { replyDue: true, at: now - 5 * hour });
  const stuck = (fields: Partial<FullRow> = {}) => { const row = w.rows.find(({ id }) => lead.endsWith(id))!, before = { ...row }; Object.assign(row, fields); const { stuck, due } = dueIn(w)!; Object.assign(row, before); return [stuck, due.length]; };
  assert.deepEqual([stuck(), stuck({ status: "running" }), stuck({ asking: true, asked: "q" }), stuck({ uncertain: true }), stuck({ lastWriteAt: now - hour })], [[true, 1], [false, 1], [false, 1], [false, 1], [false, 1]]);
  w.rows.splice(w.rows.findIndex(({ id }) => lead.endsWith(id)), 1);
  assert.deepEqual([dueIn(w)!.stuck, dueIn(w)!.led], [true, true], "also one whose record is gone");
});

test("what is only kept of messages that the mailbox dropped is not asked about", () => {
  const w = world(), one = w.session();
  w.orchestrator();
  w.kept.set(one, { stage: "building", at: now - 40 * 24 * hour });
  assert.deepEqual(keysDue(w), []);
  w.say(role, one, "brief", { replyDue: true, at: now - 5 * hour });
  assert.deepEqual(keysDue(w), [one]);
});

test("without an orchestrator only a change that was cut off has a card, and at once", () => {
  const w = world(), briefed = w.session(), cut = w.session({ cutOff: true, title: "Cut" }), helper = w.session({ cutOff: true, folder: project }), merged = w.session({ cutOff: true });
  w.say(role, briefed, "brief", { replyDue: true, at: now - 5 * hour });
  w.say(role, merged, "merged", { at: now - 5 * hour });
  assert.deepEqual(dueIn(w), { led: false, stuck: false, due: [{ key: cut, since: now - hour }], over: false });
  assert.equal(w.rows.find(({ id }) => helper.endsWith(id))!.cutOff, true);
  w.askedAbout([cut], { ago: 0, asked: false });
  const found = w.graph();
  assert.deepEqual(found.waiting, [{ kind: "stopped", session: role, id: "quiet", at: now, cutOff: true, sessions: [{ key: cut, title: "Cut", since: now - hour }] }]);
  assert.deepEqual([w.find(cut)?.state, w.find(cut)?.quiet, w.find(briefed)?.state], ["stopped", { since: now - hour, cutOff: true }, "idle"]);
  w.orchestrator();
  assert.deepEqual([keysDue(w), w.graph().waiting.length], [[briefed], 1], "an orchestrator that comes does not take the card away");
  w.rows[1]!.cutOff = undefined;
  assert.deepEqual([dueIn(w).over, w.graph().waiting], [true, []], "it went on");
});

test("one that owes a reply stays on the graph; an orchestrator that owes nothing is only asleep", () => {
  const w = world(), one = w.session();
  w.orchestrator();
  const state = () => w.find(role)?.state;
  w.say(role, one, "brief", { replyDue: true });
  assert.equal(state(), "asleep");
  w.say(one, role, "hand-back", { replyDue: true, at: now - 4 * hour });
  w.askedAbout([role]);
  assert.deepEqual([state(), w.graph().waiting.map((item) => item.kind === "stopped" && item.sessions.map(({ title }) => title))], ["stopped", [["Relay orchestrator"]]]);
  assert.equal(w.find(one)?.state, "waiting", "the one that waits for it is not");
  w.log.messages.at(-1)!.at = now - minute;
  assert.equal(state(), "asleep", "a newer message is another matter");
});

test("a closed session stays closed until a newer reply or question", () => {
  const w = world(), one = w.stopped(), id = one.slice("claude:".length);
  w.orchestrator();
  const state = (at = now) => w.find(one, { now: at })?.state;
  assert.equal(state(), "stopped");
  w.choices.set(one, { choice: "closed", at: now - hour, replyRevision: 10 });
  assert.deepEqual([state(), w.graph().waiting], ["closed", []]);
  assert.equal(state(now + 12 * hour), undefined, "it leaves 12 hours after it was closed");
  w.ask(one, now - minute);
  assert.equal(state(), "asking");
  w.log.questions.length = 0;
  w.rows.find((row) => row.id === id)!.replyRevision = 11;
  assert.equal(state(), "stopped");
});

test("finished sessions leave by age, and a project with its last one", () => {
  const w = world(), one = w.session({ lastWriteAt: now - 5 * day }), other = w.session({ folder: project, lastWriteAt: now - 25 * hour });
  w.orchestrator();
  assert.equal(w.find(other), undefined);
  w.say(role, one, "merged", { at: now - 11 * hour });
  assert.deepEqual([w.find(one)?.state, w.find(one)?.since], ["merged", now - 11 * hour]);
  assert.equal(w.graph().projects.length, 1);
  const later = w.graph({ now: now + 2 * hour }).projects;
  assert.deepEqual(later, [], "its orchestrator at rest does not keep it");
});

test("messages the mailbox drops one by one do not change what came after a merge", () => {
  const w = world(), one = w.session();
  w.orchestrator();
  w.say(role, one, "merged", { at: now - 3 * day });
  w.say(one, role, "hand-back", { at: now - 3 * day + minute });
  w.say(role, one, "brief", { at: now - 2 * day });
  for (let left = 3; left >= 0; left--) {
    for (const [side, record] of recordsOf(w.log, (own) => w.kept.get(own))) w.kept.set(side, record);
    assert.equal(w.find(one)?.stage, "building", `${left} left`);
    w.log.messages.shift();
  }
});

test("new work that was found stays found when readings overlap or its save fails", async () => {
  const w = world(), at = Date.now(), merge = at - 21 * hour, quick = w.session({ lastWriteAt: at - hour }), slow = w.session({ lastWriteAt: at - hour });
  w.orchestrator();
  for (const side of [quick, slow]) w.say(role, side, "merged", { at: merge });
  let release = () => {}, keepFails = true;
  const held = new Promise<void>((done) => { release = done; });
  const row = (side: string) => w.rows.find(({ id }) => side.endsWith(id))!;
  row(quick).firstPrompt = async () => ({ at: at - 2 * hour, end: 10 });
  row(slow).firstPrompt = async () => { await held; return { end: 10 }; };
  const graph = createSessionGraph({ listing: async () => ({ rows: w.rows, older: [] }), mailbox: { read: () => w.log }, choices: { get: () => undefined }, questions: { stands: () => "open" },
    records: { get: (side) => w.kept.get(side), keep: (records) => { if (keepFails) throw new Error("disk full"); for (const [side, record] of records) w.kept.set(side, record); } },
    asks: { of: () => [], covers: () => false, sessions: () => [], possible: () => [] } as any, hideAfter: { hours: 4 }, hidden: { projects: new Set(), certain: new Set() }, placed: { projects: new Map() }, places: async () => places, takeovers: async () => new Map(), absence: () => undefined });
  const newer = [w.session({ lastWriteAt: at }), w.session({ lastWriteAt: at })]; // the project's two newest, which show whatever they are
  const shown = async () => (await graph.read()).projects.flatMap(({ sessions }) => sessions.flatMap(({ key }) => newer.includes(key) ? [] : [key]));
  const first = [shown(), shown()];
  await new Promise(setImmediate);
  release();
  assert.deepEqual(await Promise.all(first), [[quick], [quick]]);
  keepFails = false;
  assert.deepEqual([await shown(), await shown()], [[quick], [quick]]);
  assert.ok(w.kept.get(quick)!.resumedAt);
});

test("the quiet reading draws the same graph, saves nothing and says what the graph leaves out", async () => {
  const w = world(), at = Date.now(), away = "/srv/away", lead = w.orchestrator({ lastWriteAt: at, status: "running" }), drawn = w.session({ lastWriteAt: at - hour });
  w.say(role, drawn, "brief", { at: at - 3 * hour });
  w.say(drawn, role, "hand-back", { at: at - 2 * hour });
  w.say(role, drawn, "note", { at: at - hour, delivery: "failed" });
  const hidden = w.session({ folder: away, lastWriteAt: at }), old = [["old", project, {}], ["cleaned", "/srv/else", { cleaned: true }], ["worker", "/srv/gone", {}], ["handed", "/srv/gone", {}]] as const;
  w.report("claude:handed"); // handed back after the user gave it new work, which the graph shows as a stage
  w.say(role, "claude:worker", "brief", { at: at - 50 * hour });
  const spaces = placesOf([{ target: { id: "relay", name: "Relay", directory: project, agents: [] } as any, trees: ["", "/.claude/worktrees/one"].map((end) => ({ folder: project + end }) as any) }, { target: { id: "away", name: "Away", directory: away, agents: [] } as any, trees: [] }], () => true);
  const quiet: unknown[] = [], graph = createSessionGraph({ listing: async (_, asked) => { quiet.push(asked); return { rows: w.rows, older: old.map(([id, folder, more]) => ({ agent: "claude" as const, id, folder, lastWriteAt: at - 90 * hour, ...more, read: async () => undefined })) }; },
    mailbox: { read: () => w.log }, choices: { get: () => undefined }, questions: { stands: () => "open" }, records: { get: (side) => side === "claude:handed" ? { project, stage: "handed-back", at: 1, resumedAt: 2 } : undefined, keep: () => { quiet.push("kept"); } },
    asks: { of: () => [], covers: () => false, sessions: () => [], possible: () => [] } as any, hideAfter: { hours: 4 }, hidden: { projects: new Set([away]), certain: new Set([away]) }, placed: { projects: new Map() }, places: async () => spaces, takeovers: async () => new Map(), absence: () => undefined });
  const { graph: seen, beside } = await graph.quietly();
  assert.deepEqual(quiet, [true]);
  assert.deepEqual(seen, await graph.read());
  assert.deepEqual(quiet, [true, false, "kept"]);
  assert.deepEqual([...beside.of], [[lead, { folder: project, toldAt: at - 2 * hour }], [drawn, { folder: linked, toldAt: at - 2 * hour }]], "a message that never arrived told nothing");
  // No folder here exists, so beside a hidden project nobody can say of any that it is its project's.
  const mayBeHidden = true, rested = beside.rest.map(({ conversation: { id }, project, lastWriteAt, ...rest }) => [`claude:${id}`, project, at - lastWriteAt, rest]);
  assert.deepEqual(rested, [[hidden, `orchestrator:${away}`, 0, { mayBeHidden }], ["claude:old", role, 90 * hour, { mayBeHidden }], ["claude:cleaned", "orchestrator:/srv/else", 90 * hour, { mayBeHidden }], ["claude:worker", role, 90 * hour, { mayBeHidden }], ["claude:handed", role, 90 * hour, { stage: "handed-back", mayBeHidden }]], "a brief alone is no change, as on the graph");
});

/** One session in each state at rest, the last message of each `age` ago, in a project that a working session keeps. */
function atRest(age: number) {
  const w = world(), lastWriteAt = now - age;
  w.orchestrator({ lastWriteAt });
  w.session({ status: "running" });
  const idle = w.session({ folder: project, lastWriteAt }), waiting = w.session({ lastWriteAt }), handedBack = w.session({ lastWriteAt }), told = w.session({ lastWriteAt });
  w.say(waiting, idle, "question", { replyDue: true });
  w.log.messages.at(-1)!.to = "claude:gone";
  w.say(handedBack, role, "hand-back");
  w.say(role, told, "brief");
  w.say(role, told, "wait");
  return { w, sides: { idle, waiting, handedBack, told } };
}

test("a session at rest leaves after the hours the user set, whatever its state", () => {
  const states = { idle: "idle", waiting: "waiting", handedBack: "idle", told: "waiting" };
  for (const hideAfterHours of [1, 24, 100]) {
    const before = atRest(hideAfterHours * hour - minute), after = atRest(hideAfterHours * hour);
    for (const [name, state] of Object.entries(states)) {
      const side = name as keyof typeof states;
      assert.equal(before.w.find(before.sides[side], { hideAfterHours })?.state, state, `${name} within ${hideAfterHours} h`);
      assert.equal(after.w.find(after.sides[side], { hideAfterHours }), undefined, `${name} after ${hideAfterHours} h`);
    }
    assert.equal(after.w.find(role, { hideAfterHours })?.state, "asleep", "the orchestrator keeps its ring while its project shows");
    assert.equal(after.w.graph({ hideAfterHours }).hideAfterHours, hideAfterHours);
  }
});

test("a merged or closed session leaves after 12 hours or the user's, whichever comes first", () => {
  const shown = (ago: number, hideAfterHours: number) => {
    const w = world(), merged = w.session({ lastWriteAt: now - 13 * hour }), closed = w.session({ lastWriteAt: now - 13 * hour });
    w.say(role, merged, "merged", { at: now - ago });
    w.choices.set(closed, { choice: "closed", at: now - ago, replyRevision: 10 });
    return [w.find(merged, { hideAfterHours })?.state, w.find(closed, { hideAfterHours })?.state];
  };
  assert.deepEqual(shown(11 * hour, 100), ["merged", "closed"]);
  assert.deepEqual(shown(12 * hour, 100), [undefined, undefined]);
  assert.deepEqual(shown(2 * hour, 3), ["merged", "closed"], "from the merge or the choice, not from the last message");
  assert.deepEqual(shown(3 * hour, 3), [undefined, undefined]);
});

test("what works, asks or stopped before it finished always stays", () => {
  const w = world(), lastWriteAt = now - 90 * day, find = (side: string, fields: Partial<GraphFacts> = {}) => w.find(side, { hideAfterHours: 1, ...fields })?.state;
  const working = w.session({ lastWriteAt, status: "running" }), prompt = w.session({ lastWriteAt, status: "waiting" }), blocked = w.session({ lastWriteAt, status: "blocked" });
  const reply = w.session({ lastWriteAt, asking: true, asked: "q" } as any), question = w.session({ lastWriteAt, folder: project }), stopped = w.stopped({ lastWriteAt });
  const answered = w.ask(question);
  assert.deepEqual([working, prompt, blocked, reply, question, stopped].map((side) => find(side)), ["working", "asking", "asking", "asking", "asking", "stopped"]);
  assert.deepEqual(countsOf(w.graph({ hideAfterHours: 1 })), countsOf(w.graph({ hideAfterHours: 720 })), "the number on Graph does not depend on the setting");
  assert.equal(find(question, { stands: () => "answering" }), "idle", "its answer is still on its way");
  w.settled.add(answered);
  assert.equal(find(question), undefined);
  w.rows.at(-1)!.uncertain = true;
  assert.equal(find(stopped), "idle", "nobody can say now that it stopped, which hides it no more than before");
});

test("a project leaves with its last shown session, its orchestrator included", () => {
  const w = world(), hideAfterHours = 5, lead = w.orchestrator({ lastWriteAt: now - 6 * hour }), one = w.session({ folder: project, lastWriteAt: now - 6 * hour });
  const projects = () => w.graph({ hideAfterHours }).projects.map(({ orchestrator, sessions }) => [orchestrator?.state, sessions.length]);
  assert.deepEqual([w.graph().projects.length, projects()], [1, []]);
  w.rows[0]!.status = "running";
  assert.deepEqual(projects(), [["working", 1]], "with its newest session");
  w.rows[0]!.status = "idle";
  const question = w.ask(lead);
  assert.deepEqual(projects(), [["asking", 1]]);
  w.settled.add(question);
  w.say(one, role, "question", { replyDue: true });
  assert.deepEqual(projects(), [["asleep", 1]], "it owes a reply");
});

test("a project on the graph shows at least its two newest sessions, however old, and they do not keep it there", () => {
  const w = world(), old = (days: number, fields: Partial<FullRow> = {}) => w.session({ folder: project, lastWriteAt: now - days * day, ...fields });
  w.orchestrator({ lastWriteAt: now - 9 * day });
  const merged = old(3), second = old(4), third = old(5), finished = old(1, { finished: true }), led = old(1), closed = old(1);
  w.say(role, merged, "merged", { at: now - 3 * day });
  w.log.formerOrchestrators.add(led);
  w.choices.set(closed, { choice: "closed", at: now - day, replyRevision: 10 });
  const shown = (fields: Partial<GraphFacts> = {}) => w.graph(fields).projects.flatMap(({ sessions }) => sessions.map(({ key }) => key)).sort();
  assert.deepEqual(shown(), [], "by themselves they keep no project");
  assert.equal(w.graph().quiet[0]!.brings, 2);
  const chosen = new Map([[project, "up" as const]]);
  assert.deepEqual(shown({ chosen }), [merged, second].sort(), "not the orchestrator, a former one, a finished or a closed one");
  // Those that show by themselves count among the two, and any other of those shows too.
  const fresh = [1, 2, 3].map((ago) => w.session({ folder: project, lastWriteAt: now - ago * hour }));
  assert.deepEqual(shown(), [...fresh].sort());
  w.rows.pop(); w.rows.pop();
  assert.deepEqual(shown(), [fresh[0]!, merged].sort());
  // An agent also writes to an idle transcript: the last message counts.
  w.rows.find(({ id }) => third.endsWith(id))!.lastWriteAt = now;
  assert.ok(!shown().includes(third) && !shown().includes(finished));
});

test("no more old transcripts are read than it takes to know a project's two newest", async () => {
  const w = world(), at = Date.now(), read: string[] = [], old: FullRow[] = [], a = "/srv/a", b = "/srv/b", c = "/srv/c";
  // [id, folder, hours since it was written, hours since its last message]
  const row = (id: string, folder: string, written: number, said = written, fields: Partial<FullRow> = {}) => { w.session({ id, folder, lastWriteAt: at - written * hour, lastEntryAt: at - said * hour, ...fields }); return w.rows.pop()!; };
  for (const one of [row("a1", a, 10, 40), row("b1", b, 10), row("c1", c, 10), row("c2", c, 11, 11, { finished: true }), row("c3", c, 12), row("c4", c, 13), row("c5", c, 14), row("a2", a, 20), row("a3", a, 30), row("a4", a, 50)]) old.push(one);
  w.rows.push(row("fresh", a, 1), row("closed", a, 2));
  w.log.formerOrchestrators.add("claude:c1");
  w.choices.set("claude:closed", { choice: "closed", at: at - hour, replyRevision: 10 });
  const graph = createSessionGraph({ listing: async () => ({ rows: [...w.rows], older: old.map((one) => ({ agent: one.agent, id: one.id, folder: one.folder, lastWriteAt: one.lastWriteAt, ...(one.id === "r1" ? { cleaned: true as const } : {}), read: async () => { read.push(one.id); return one; } })) }), mailbox: { read: () => w.log },
    choices: { get: (agent, id) => w.choices.get(`${agent}:${id}`) }, questions: { stands: () => "open" }, records: { get: () => undefined, keep: () => {} },
    asks: { of: () => [], covers: () => false, sessions: () => [], possible: () => [] } as any, hideAfter: { hours: 4 }, hidden: { projects: new Set(), certain: new Set() }, placed: { projects: new Map([[c, "up"]]) }, places: async () => places, takeovers: async () => new Map(), absence: () => undefined });
  const shown = async () => { read.length = 0; return (await graph.read()).projects.map(({ name, sessions }) => [name, sessions.map(({ conversation }) => conversation.id).sort()]); };
  // What cleanup finished is not read either, and says when its project was last active.
  old.push(row("r1", project, 30));
  assert.deepEqual((await graph.read()).quiet.map(({ name, restedAt, brings }) => [name, restedAt, brings]), [["Relay", at - 30 * hour, undefined]]);
  // a1 was written to after its last message, so a2 may be newer, and is; nothing shows b; c1 led, and c2 is finished.
  assert.deepEqual(await shown(), [["a", ["a2", "closed", "fresh"]], ["c", ["c3", "c4"]]]);
  assert.deepEqual(read, ["a1", "c1", "c2", "c3", "c4", "a2"]);
  // A newer question ends the user's Close, so that session is one of the two.
  w.ask("claude:closed", at - minute);
  assert.deepEqual([(await shown())[0], read], [["a", ["closed", "fresh"]], ["c1", "c2", "c3", "c4"]]);
});

test("the user's choice puts a project on the graph or in the bar, and what needs them or works stays on the graph", () => {
  const stand = (change: (w: ReturnType<typeof world>, one: string, lead: string) => void, fields: Partial<GraphFacts> = {}, age = hour) => {
    const w = world(), lead = w.orchestrator({ lastWriteAt: now - age }), one = w.session({ folder: project, lastWriteAt: now - age });
    change(w, one, lead);
    const { projects, quiet } = w.graph(fields);
    assert.equal(projects.length + quiet.length, 1, "in one of the two");
    return projects.length ? ["up", projects[0]!.stays] : ["down"];
  };
  const put = (place: "up" | "down") => ({ chosen: new Map([[project, place]]) }), nothing = () => {};
  assert.deepEqual([stand(nothing), stand(nothing, {}, 30 * hour)], [["up", undefined], ["down"]], "without a choice, by age");
  assert.deepEqual([stand(nothing, put("down")), stand(nothing, put("up"), 30 * hour)], [["down"], ["up", undefined]]);
  const stays: [Parameters<typeof stand>[0], string, Partial<GraphFacts>?][] = [
    [(w, one) => w.ask(one), "a session there asks you"], [(w) => { w.rows[1]!.status = "running"; }, "something works there now"], [(w) => { w.rows[1]!.status = "blocked"; }, "a session there asks you"],
    [(w, one) => { w.say(role, one, "question", { replyDue: true, at: now - 4 * hour }); w.askedAbout([one]); }, "a session there is quiet and needs you"],
    [(w, one) => w.say(role, one, "question", { replyDue: true }), "a session there has work left"],
    [(w, one) => { w.say(role, one, "question", { replyDue: true }); w.rows[1]!.lastWriteAt = now; }, "a session there has work left"],
    [(w, one) => w.ask(one), "your answer there is on its way", { stands: () => "answering" }],
    [(w, one) => w.say(one, role, "note", { delivery: "waiting" }), "its orchestrator has something to do"],
    [nothing, "its orchestrator is changing", { takeovers: new Map([[project, { needsUser: false, at: 1 } as any]]) }],
    [(w) => { w.rows[1]!.uncertain = true; }, "nobody can say now what runs there"],
    [(w, one) => { w.ask(one); w.rows[0]!.status = "running"; }, "a session there asks you"],
  ];
  for (const [change, why, fields] of stays) assert.deepEqual(stand(change, { ...put("down"), ...fields }), ["up", why]);
  // That one has no end of its own, so it holds a project only for as long as its session shows by its age.
  assert.deepEqual(stand((w) => { w.rows[1]!.uncertain = true; }, put("down"), 30 * hour), ["down"]);
  // While the mailbox cannot be read nobody can say who holds a role, and being put down does not count.
  const w = world();
  w.session({ folder: project, lastWriteAt: now - 30 * hour });
  assert.equal(w.graph({ ...put("down"), incomplete: true, now: now - 29 * hour }).projects.length, 1);
});

test("a project put down stands in the bar also without an orchestrator, in no workspace, and with what waits there", () => {
  const w = world(), folder = "/srv/apart", one = w.session({ folder, lastWriteAt: now - 40 * day }), chosen = new Map([[folder, "down" as const], ["/srv/nowhere", "down" as const], [project, "down" as const]]);
  w.say(one, `orchestrator:${folder}`, "note", { delivery: "waiting" });
  const { projects, quiet, workspaces } = w.graph({ chosen });
  assert.deepEqual([projects, quiet], [[], [{ key: `orchestrator:${folder}`, name: "apart", kind: "free", restedAt: now - 40 * day, messagesWaiting: 1, brings: 1 }, { key: role, name: "Relay", kind: "free" }]], "and one that nothing knows any more is gone");
  assert.ok(workspaces.some(({ name }) => name === "apart"));
  assert.deepEqual(w.graph({ chosen, hidden: new Set([folder]) }).quiet.map(({ name }) => name), ["Relay"], "hidden is hidden");
  assert.deepEqual(w.graph({ chosen: new Map([[project, "up"]]) }).projects.map(({ name, sessions }) => [name, sessions]), [["Relay", []]], "one put up shows its ring alone");
});

test("every workspace is on the graph, in the bar or hidden, and the bar says of each kind what it is, the last active first", () => {
  const w = world(), old = now - 25 * hour, git = (id: string, fields = {}) => ({ target: { id, name: id, directory: `/srv/${id}`, agents: ["claude"], ...fields } as any, trees: [{ folder: fields && "device" in fields ? `box:/srv/${id}` : `/srv/${id}`, branch: "main" }] });
  const places = placesOf([git("led"), git("free"), git("busy"), git("read", { agents: [] }), git("away", { device: "box" }), { ...git("plain"), trees: [] }], () => true);
  const hold = (id: string, fields: object) => { const side = w.session({ folder: `/srv/${id}`, ...fields }); w.log.orchestrators.set(`/srv/${id}`, side); return side; };
  const led = hold("led", { lastWriteAt: old }), finished = hold("done", { finished: true });
  w.session({ folder: "/srv/busy" });
  w.log.orchestrators.set("/srv/gone", "claude:gone");
  w.log.orchestrators.set("/srv/released", undefined);
  const graph = (fields: Partial<GraphFacts> = {}) => w.graph({ places, ...fields });
  const quiet = (fields?: Partial<GraphFacts>) => graph(fields).quiet.map(({ key, name, kind, orchestrator }) => [key, name, kind, orchestrator && `claude:${orchestrator.conversation.id}`]);
  // `done` has a finished orchestrator, and that of `gone` is nowhere. Those without a session come in menu order, then what no workspace lists.
  const untouched = [["orchestrator:/srv/free", "free", "free", undefined], ["orchestrator:/srv/read", "read", "free", undefined], ["orchestrator:box:/srv/away", "away", "free", undefined],
    ["orchestrator:/srv/plain", "plain", "folder", undefined], ["orchestrator:/srv/gone", "gone", "led", undefined]];
  assert.deepEqual(quiet(), [["orchestrator:/srv/done", "done", "led", finished], ["orchestrator:/srv/led", "led", "led", led], ...untouched]);
  assert.deepEqual(graph().projects.map(({ name }) => name), ["busy"]);
  assert.ok(["done", "gone"].every((id) => graph().workspaces.some(({ name }) => name === id)), "so they can be hidden");
  assert.deepEqual(quiet({ hidden: new Set(["/srv/led", "/srv/free", "/srv/gone"]) }).map(([, name]) => name), ["done", "read", "away", "plain"]);
  assert.deepEqual(quiet({ incomplete: true, mailbox: undefined }).map(([, name, kind, lead]) => [name, kind, lead]), ["led", "free", "read", "away", "plain"].map((name) => [name, undefined, undefined]), "nobody can say who holds a role");
  for (const fields of [{}, { incomplete: true, mailbox: undefined }, { hidden: new Set(["/srv/led", "/srv/plain", "/srv/busy", "/srv/old"]) }, { chosen: new Map([["/srv/plain", "up"], ["/srv/busy", "down"], ["/srv/led", "down"]]) }] as Partial<GraphFacts>[]) {
    const { projects, quiet, workspaces } = graph(fields);
    assert.deepEqual([...projects, ...quiet, ...workspaces.filter(({ hidden }) => hidden)].map(({ key }) => key).sort(), workspaces.map(({ key }) => key).sort(), "each in one place");
  }
  // What no reading opened counts by when it was written, unless it was read after all.
  const older = [{ agent: "claude" as const, id: "a", folder: "/srv/plain/notes", lastWriteAt: old - day }, { agent: "claude" as const, id: "b", folder: "/srv/plain", lastWriteAt: old + hour },
    { agent: "claude" as const, id: led.slice(7), folder: "/srv/led", lastWriteAt: now }];
  assert.deepEqual(graph({ older }).quiet.slice(0, 3).map(({ name, restedAt }) => [name, restedAt]), [["done", now - hour], ["plain", old + hour], ["led", old]]);
  // A role from before its Git data moved out of the folder makes no second project.
  const own = { ...atlas().own, target: { ...atlas().own.target, agents: ["claude"] } }, stale = world(), side = stale.session({ folder: "/srv/atlas", lastWriteAt: old });
  stale.log.orchestrators.set("/srv/atlas", side);
  const movedOut = stale.graph({ places: placesOf([own], () => true) });
  assert.deepEqual([movedOut.quiet, movedOut.workspaces.length], [[{ key: atlasRole, name: "Atlas", kind: "free", restedAt: old, brings: 1 }], 1]);
  // While it works, the orchestrator is on the graph instead.
  w.rows[0]!.status = "running";
  assert.deepEqual([graph().projects.map(({ name, orchestrator }) => [name, orchestrator?.state]), quiet().map(([, name]) => name)], [[["led", "working"], ["busy", undefined]], ["done", "free", "read", "away", "plain", "gone"]]);
});

test("an orchestrator alone is at rest unless it has something to do, however short or long ago that was", () => {
  /** Whether the project of an orchestrator that last wrote `age` ago is on the graph or at rest, after `change`. */
  const stands = (change: (w: ReturnType<typeof world>, lead: string) => void, { age = minute, ...fields }: Partial<GraphFacts> & { age?: number } = {}) => {
    const w = world(), lead = w.orchestrator({ lastWriteAt: now - age });
    change(w, lead);
    const { projects, quiet } = w.graph(fields), [rests] = quiet;
    assert.equal(projects.length + quiet.length, 1, "in one of the two");
    if (!rests) return "on the graph";
    assert.equal(rests.restedAt, now - age);
    return "at rest";
  };
  const long = { age: 40 * hour };
  assert.deepEqual([stands(() => {}), stands(() => {}, long), stands((w, lead) => w.settled.add(w.ask(lead)))], ["at rest", "at rest", "at rest"]);
  assert.equal(stands((w) => { w.rows[0]!.finished = true; }), "at rest");
  // What needs it or the user keeps it on the graph without end.
  const needed: Record<string, Parameters<typeof stands>[0]> = {
    works: (w) => { w.rows[0]!.status = "running"; }, prompts: (w) => { w.rows[0]!.status = "waiting"; }, blocked: (w) => { w.rows[0]!.status = "blocked"; },
    "asks in its reply": (w) => { Object.assign(w.rows[0]!, { asking: true, asked: "q" }); }, "asks through the mailbox": (w, lead) => { w.ask(lead); },
    "asks though finished": (w, lead) => { w.rows[0]!.finished = true; w.ask(lead); },
    "owes a reply": (w) => w.say("claude:other", role, "hand-back", { replyDue: true }), "was just asked": (w) => w.say("claude:other", role, "request", { replyDue: true, at: now - 1 }),
    "has a message on its way": (w) => w.say("claude:other", role, "note", { delivery: "sending" }), "has a message waiting": (w) => w.say("claude:other", role, "note", { delivery: "waiting" }),
  };
  for (const [what, change] of Object.entries(needed)) assert.deepEqual([stands(change), stands(change, long)], ["on the graph", "on the graph"], `one that ${what}`);
  assert.equal(stands((w, lead) => w.ask(lead), { stands: () => "answering" }), "on the graph", "the user's answer is on its way");
  // What it waits for keeps it for the user's hours.
  const waits: Record<string, Parameters<typeof stands>[0]> = {
    "for a reply": (w) => w.say(role, "orchestrator:/srv/other", "request", { replyDue: true }), "for its message to arrive": (w) => w.say(role, "claude:other", "note", { delivery: "sending" }),
    "for the next orchestrator of another project": (w) => w.say(role, "orchestrator:/srv/other", "note", { delivery: "waiting" }),
    "for a session that starts": (w) => w.say(role, "claude:new", "brief", { replyDue: true }), "to be known": (w) => { w.rows[0]!.uncertain = true; },
  };
  for (const [what, change] of Object.entries(waits)) assert.deepEqual([stands(change), stands(change, long)], ["on the graph", "at rest"], `one that waits ${what}`);
  // A brief to a session that left, a message that failed and work the user closed keep nothing.
  assert.equal(stands((w) => { w.say(role, w.session({ finished: true }), "brief", { replyDue: true }); }), "at rest");
  assert.equal(stands((w) => w.say(role, "claude:other", "note", { delivery: "failed" })), "at rest");
  assert.equal(stands((w, lead) => { w.say("claude:other", role, "question", { replyDue: true }); w.choices.set(lead, { choice: "closed", at: now, replyRevision: 10 }); }), "at rest");
  // A start or a handover keeps it, and nobody knows of a role while the mailbox cannot be read.
  assert.equal(stands(() => {}, { takeovers: new Map([[project, { needsUser: false, at: 1 } as any]]) }), "on the graph");
  const w = world();
  w.orchestrator({ lastWriteAt: now - minute });
  const unread = w.graph({ mailbox: undefined, incomplete: true });
  assert.deepEqual([unread.quiet, unread.projects.map(({ sessions }) => sessions.length)], [[], [1]]);
});

test("over one delivery a project comes up once and goes to rest once", () => {
  const w = world(), lead = w.orchestrator({ lastWriteAt: now - 3 * day }), places: string[] = [];
  const read = () => { const { projects, quiet } = w.graph(); assert.equal(projects.length + quiet.length, 1); const place = projects.length ? "up" : "at rest"; if (places.at(-1) !== place) places.push(place); };
  const leader = w.rows[0]!, last = () => w.log.messages.at(-1)!;
  /** What the mailbox does when a reply comes: what it answers is no longer due. */
  const answer = (...said: Parameters<typeof w.say>) => { last().replyDue = false; w.say(...said); };
  read();
  leader.status = "running"; read();
  w.say(role, "claude:new", "brief", { replyDue: true, delivery: "sending", at: now - 50 * minute }); read();
  last().delivery = "accepted"; Object.assign(leader, { status: "idle", lastWriteAt: now - 49 * minute, lastEntryAt: now - 49 * minute }); read();
  const one = w.session({ status: "running", lastWriteAt: now - 48 * minute }), worker = w.rows[1]!;
  last().to = one; read();
  Object.assign(worker, { status: "idle", lastWriteAt: now - 30 * minute, lastEntryAt: now - 30 * minute });
  answer(one, role, "hand-back", { replyDue: true, delivery: "sending", at: now - 30 * minute }); read();
  last().delivery = "accepted"; read();
  leader.status = "running"; answer(role, one, "findings", { replyDue: true, at: now - 20 * minute }); read();
  leader.status = "idle"; worker.status = "running"; read();
  worker.status = "idle"; answer(one, role, "hand-back", { replyDue: true, at: now - 10 * minute }); read();
  leader.status = "running"; answer(role, one, "merged", { at: now - 5 * minute }); read();
  leader.status = "idle"; read();
  assert.deepEqual(places, ["at rest", "up"], "its merged session is still there");
  worker.finished = true; read();
  assert.deepEqual(places, ["at rest", "up", "at rest"]);
  assert.equal(`claude:${w.graph().quiet[0]!.orchestrator?.conversation.id}`, lead);
});

test("the hours count from the last message or step, not from what an agent adds to an idle transcript", () => {
  const w = world(), one = w.session({ folder: project, lastWriteAt: now - minute, lastEntryAt: now - 25 * hour });
  assert.equal(w.find(one), undefined);
  assert.equal(w.find(one, { hideAfterHours: 26 })?.state, "idle");
  w.rows[0]!.lastEntryAt = 0;
  assert.equal(w.find(one)?.state, "idle", "a transcript without times counts by its last write");
});

test("a session the sidebar finished leaves the graph and its counts, unless a question of its is open", () => {
  const w = world(), one = w.stopped(), done = w.session({ finished: true }), merged = w.session({ finished: true }), closed = w.session({ finished: true });
  w.orchestrator();
  w.say(role, done, "brief", { replyDue: true });
  w.say(role, merged, "merged", { at: now - hour });
  w.choices.set(closed, { choice: "closed", at: now - hour, replyRevision: 10 });
  assert.deepEqual(w.graph().projects[0]!.sessions.map(({ key }) => key), [one]);
  assert.deepEqual([countsOf(w.graph()), w.graph().lines.length], [{ asking: 0, stopped: 1 }, 1]);
  const question = w.ask(done);
  assert.equal(w.find(done)?.state, "asking");
  assert.deepEqual(countsOf(w.graph()), { asking: 1, stopped: 1 });
  assert.notEqual(w.find(done, { stands: () => "answering" }), undefined, "its answer is still on its way");
  w.settled.add(question);
  assert.equal(w.find(done), undefined);
  assert.deepEqual(countsOf(w.graph()), { asking: 0, stopped: 1 });
});

test("a finished session or orchestrator keeps no project, and the orchestrator its ring while another does", () => {
  const w = world(), one = w.session({ finished: true });
  w.orchestrator({ finished: true });
  w.say(one, role, "hand-back", { replyDue: true });
  assert.deepEqual([w.graph().projects, w.graph().waiting], [[], []]);
  const other = w.stopped();
  assert.deepEqual([w.find(role)?.state, w.find(other)?.state, w.find(one)], ["asleep", "stopped", undefined]);
  assert.deepEqual(countsOf(w.graph()), { asking: 0, stopped: 1 }, "a reply the finished orchestrator owes does not count");
  w.rows[1]!.finished = false;
  w.rows[2]!.finished = true;
  assert.deepEqual([w.graph().projects.length, w.find(role)?.state], [1, "asleep"], "one that is not finished and owes a reply keeps it");
});

test("everything that may wait for the user is there: a question, a session that asks beside it, a stop", () => {
  const w = world(), stopped = w.stopped(), both = w.session({ asking: true, asked: "q" } as any), prompt = w.session({ status: "waiting" });
  w.orchestrator();
  const asked = w.ask(both, now - 2 * hour), beside = w.ask(prompt), done = w.ask(stopped);
  w.settled.add(done);
  w.say(both, role, "note", { at: now - hour });
  const { waiting } = w.graph(), of = (side: string) => waiting.filter(({ session }) => session === side).map((item) => [item.kind, "id" in item ? item.id : undefined]);
  assert.deepEqual([of(both), of(prompt), of(role)], [[["question", asked], ["request", undefined]], [["question", beside], ["request", undefined]], [["stopped", "quiet"]]]);
  assert.equal((waiting.find((item) => item.session === both) as any).laterMessages, 1);
});

test("a line keeps its light while any message of the pair waits, and ends at the role", () => {
  const w = world(), one = w.session(), two = w.session();
  w.say(role, one, "brief", { replyDue: true });
  assert.equal(w.graph().lines[0]!.due, undefined, "building is work, no reply to wait for");
  w.say(one, two, "question", { replyDue: true });
  w.say(one, two, "note", { delivery: "unconfirmed", reason: "No answer" });
  w.say(one, "claude:gone", "note");
  const { lines, projects } = w.graph(), line = lines.find(({ a, b }) => a !== role && b !== role)!;
  assert.equal(lines.length, 2);
  assert.deepEqual([line.newest.kind, line.newest.delivery, line.newest.reason, line.due?.from], ["note", "unconfirmed", "No answer", one]);
  assert.deepEqual([projects[0]!.key, projects[0]!.orchestrator], [role, undefined], "the project's end is there without a holder");
  w.say(one, role, "hand-back", { delivery: "waiting", replyDue: true });
  assert.equal(w.graph().projects[0]!.messagesWaiting, 1);
});

test("a former orchestrator is no unfinished change, and without a mailbox the sessions still show", () => {
  const w = world(), before = w.session({ lastWriteAt: now - 2 * day }), one = w.session();
  w.log.formerOrchestrators.add(before);
  w.report(before);
  assert.equal(w.find(before), undefined);
  assert.equal(w.find(one, { mailbox: undefined })?.state, "idle");
  assert.deepEqual(w.graph({ mailbox: undefined }).lines, []);
});

test("what the messages said of a change outlives them", () => {
  const w = world(), merged = w.session({ lastWriteAt: now - 40 * day }), handedBack = w.session({ lastWriteAt: now - 40 * day }), lead = w.session({ lastWriteAt: now - 40 * day });
  w.orchestrator();
  w.log.formerOrchestrators.add(lead);
  for (const side of [merged, handedBack, lead]) w.report(side);
  w.say(role, merged, "merged", { at: now - 40 * day });
  w.say(handedBack, role, "hand-back");
  for (const [side, record] of recordsOf(w.log, () => undefined)) w.kept.set(side, record);
  w.log.messages.length = 0;
  w.log.formerOrchestrators.clear();
  assert.deepEqual([w.find(merged), w.find(lead), w.find(handedBack, { hideAfterHours: 41 * 24 })?.stage, w.graph().waiting], [undefined, undefined, "handed-back", []]);
  w.say(role, merged, "brief", { at: now - 41 * day });
  assert.equal(w.find(merged), undefined, "a brief from before a merge the mailbox forgot does not undo it");
  w.say(role, merged, "brief");
  assert.equal(w.find(merged)?.stage, "building", "a later one is new work");
});

test("a change keeps its project once git no longer lists its worktree", () => {
  const w = world(), one = w.session({ folder: "/srv/relay-fix-x" });
  w.orchestrator();
  w.report(one);
  w.session();
  assert.deepEqual(w.graph().projects.map(({ name }) => name), ["Relay", "relay-fix-x"]);
  w.say(role, one, "merged", { delivery: "failed" });
  assert.deepEqual([w.find(one)?.stage, w.graph().projects.map(({ name }) => name)], ["merged", ["Relay"]]);
});

test("a wait counts however its delivery ended, until something new comes to the session", () => {
  const w = world(), one = w.session(), state = () => w.find(one)?.state;
  w.orchestrator();
  w.say(role, one, "brief", { replyDue: true });
  w.say(one, role, "answer");
  assert.deepEqual(keysDue(w), [one], "an answer hands no work back");
  w.say(role, one, "wait", { delivery: "failed" });
  assert.deepEqual([state(), keysDue(w)], ["waiting", []]);
  w.say(one, role, "answer");
  w.say(role, one, "note", { delivery: "failed" });
  assert.deepEqual([state(), keysDue(w)], ["waiting", []], "neither its own words nor what never arrived end the wait");
  assert.deepEqual(keysDue(w, { prompted: (side, at) => side === one && at === w.log.messages[2]!.at }), [one], "the user's do");
  w.say("claude:other", one, "answer");
  assert.deepEqual([state(), keysDue(w)], ["idle", [one]]);
});

test("an orchestrator whose own change was merged is asleep, like any orchestrator at rest", () => {
  const w = world(), lead = w.session({ lastWriteAt: now - 2 * hour });
  w.say(role, lead, "merged", { at: now - hour });
  assert.equal(w.find(lead)?.state, "merged");
  w.log.orchestrators.set(project, lead);
  w.log.messages.length = 0;
  w.kept.set(lead, { project, stage: "merged", at: now - hour });
  w.session();
  assert.deepEqual([w.find(role)?.state, w.find(role)?.stage], ["asleep", undefined]);
});

test("while the mailbox cannot be read no session counts as stopped, and an answer under way shows at its question", () => {
  const w = world(), one = w.stopped(), unread = { mailbox: undefined, incomplete: true };
  assert.deepEqual([w.find(one)?.state, w.find(one, unread)?.state, w.graph(unread).waiting], ["stopped", "idle", []]);
  w.ask(one);
  assert.equal("answering" in w.graph().waiting[0]!, false);
  assert.equal(w.find(one)?.state, "asking");
  assert.deepEqual([countsOf(w.graph()), countsOf(w.graph(unread))], [{ asking: 1, stopped: 0 }, { asking: 0, stopped: 0 }]);
  const under = { stands: () => "answering" as const };
  assert.equal((w.graph(under).waiting[0] as any).answering, true);
  assert.equal(w.graph(under).waiting.length, 1, "it does not count as stopped either");
  assert.equal(w.find(one, under)?.state, "idle");
});

test("a role and messages under the Git folder's path belong to the project, and hiding that name hides nothing", () => {
  const w = world(), found = placesOf([atlas().own], () => true), lead = w.session({ folder: "/srv/atlas" }), worker = w.session({ folder: "/srv/atlas" }), idle = w.session({ folder: separateGit });
  w.log.orchestrators.set(separateGit, lead);
  w.say(atlasRole, worker, "brief", { replyDue: true });
  const graph = (...hidden: string[]) => w.graph({ places: found, hidden: new Set(hidden) });
  for (const all of [graph(), graph(separateGit)]) {
    assert.deepEqual(all.projects.map(({ key, name, orchestrator, sessions }) => [key, name, orchestrator?.conversation.id, sessions.map(({ key }) => key).sort()]), [[atlasRole, "Atlas", lead.slice(7), [worker, idle].sort()]]);
    assert.deepEqual([all.workspaces, all.lines.length], [[{ key: atlasRole, project: "/srv/atlas", name: "Atlas", targets: ["atlas"] }], 1]);
  }
  const away = graph(separateGit, "/srv/atlas");
  assert.deepEqual([away.projects, away.workspaces.map(({ project, hidden }) => [project, hidden])], [[], [["/srv/atlas", true]]]);
});

test("a takeover keeps its project on the graph, and counts as waiting only when it needs the user", () => {
  const view = { id: "t", rev: 0, step: "asked" as const, by: "user" as const, at: 5, late: false, reviewing: false, oldBusy: null, offers: [], needsUser: false };
  const read = (needsUser: boolean) => graphOf({ rows: [], hideAfterHours: 24, hidden: new Set(), places: { projects: [{ path: "/srv/example/quiet", folder: "/srv/example/quiet", name: "Quiet", targets: ["quiet"] }], placeOf: (project) => ({ project, listed: true, linked: false }) }, now: 10,
    recordOf: () => undefined, choiceOf: () => undefined, stands: () => "open", takeovers: new Map([["/srv/example/quiet", { ...view, needsUser }]]) });
  assert.deepEqual([read(false).projects.map(({ name, takeover }) => [name, takeover?.step]), read(false).waiting], [[["Quiet", "asked"]], []]);
  assert.deepEqual(read(true).waiting, [{ kind: "handover", session: "orchestrator:/srv/example/quiet", at: 5, id: "t", rev: 0, first: true }]);
});

test("a hidden workspace leaves the graph whole, and only its entry says what waits there", () => {
  const other = "/srv/example/atlas", otherRole = `orchestrator:${other}`, w = world(), view = { id: "t", rev: 0, step: "asked" as const, by: "user" as const, at: 5, late: false, reviewing: false, oldBusy: null, offers: [], needsUser: true };
  const lead = w.orchestrator({ status: "running" }), asks = w.session(), idle = w.session(), prompt = w.session({ status: "waiting" });
  const there = w.session({ folder: other, title: "Draw the coast", lastWriteAt: now - minute });
  w.ask(asks);
  w.say(role, asks, "brief");
  w.say(there, role, "request", { replyDue: true });
  const takeovers = new Map([[project, view]]), graph = (...hidden: string[]) => w.graph({ takeovers, hidden: new Set(hidden) });

  const all = graph();
  assert.deepEqual(all.workspaces, [{ key: role, project, name: "Relay", targets: ["relay"] }, { key: otherRole, project: other, name: "atlas" }], "all show until the user hides one");
  assert.deepEqual([all.projects.length, all.lines.length, countsOf(all)], [2, 2, { asking: 3, stopped: 0 }]);
  assert.equal(w.find(there)?.waitsForName, undefined, "the graph names it itself");

  const without = graph(project);
  assert.deepEqual(without.workspaces, [{ key: role, project, name: "Relay", targets: ["relay"], hidden: true }, { key: otherRole, project: other, name: "atlas" }]);
  assert.deepEqual([without.projects.map(({ key }) => key), without.lines, without.waiting, countsOf(without)], [[otherRole], [], [], { asking: 0, stopped: 0 }]);
  assert.equal(hiddenCount(without, role), 3);
  const { waitsFor, waitsForName, state } = without.projects[0]!.sessions[0]!;
  assert.deepEqual([state, waitsFor, waitsForName], ["waiting", role, "Relay orchestrator"]);
  assert.equal([lead, asks, idle, prompt].some((side) => JSON.stringify(without).includes(side)), false, "its sessions are only in what for-you.ts counts");

  const none = graph(project, other);
  assert.deepEqual([none.projects, none.workspaces.map(({ key, hidden }) => [hidden, hiddenCount(none, key)])], [[], [[true, 3], [true, 0]]]);
  assert.deepEqual(countsOf(graph(other)), countsOf(all), "what another workspace waits for counts as before");
  // An answer on its way waits for nobody, and what the mailbox alone knows is missing while it cannot be read.
  assert.equal(hiddenCount(w.graph({ hidden: new Set([project]), stands: () => "answering" }), role), 1);
  assert.equal(hiddenCount(w.graph({ hidden: new Set([project]), mailbox: undefined, incomplete: true }), role), 1);
});

test("a session that waits for another session in a hidden workspace names that session", () => {
  const w = world(), other = "/srv/example/atlas", there = w.session({ folder: other, title: "Draw the coast" }), one = w.session({ lastWriteAt: now - minute });
  w.say(one, there, "question", { replyDue: true });
  assert.equal(w.find(one, { hidden: new Set([other]) })?.waitsForName, "Draw the coast");
});

test("the list has every workspace of the menu, what else is on the graph, and hidden ones no workspace lists", () => {
  const w = world(), names = (...hidden: string[]) => w.graph({ hidden: new Set(hidden), places: placesOf([
    { target: { id: "b", name: "Beta", directory: "/srv/b", agents: [] } as any, trees: [{ folder: "/srv/b" }] as any },
    { target: { id: "fix", name: "Beta fix", directory: "/srv/b-fix", agents: [] } as any, trees: [{ folder: "/srv/b" }, { folder: "/srv/b-fix" }] as any },
    { target: { id: "a", name: "Alpha", directory: "/srv/a", agents: [] } as any, trees: [] }], () => true) }).workspaces.map(({ name, hidden }) => [name, !!hidden]);
  w.session({ folder: "/srv/new", lastWriteAt: now - minute });
  assert.deepEqual(names(), [["Beta", false], ["Alpha", false], ["new", false]], "two workspaces of one repository are one");
  assert.deepEqual(names("/srv/gone", "/srv/b"), [["Beta", true], ["Alpha", false], ["gone", true], ["new", false]]);
});

/** The asks over `log`, with these records. */
const asksOver = (log: MailboxState, records: AskRecord[] = []) => createProjectAsks({ mailbox: { read: () => log }, projects: async () => places.projects, queued: () => false, sameRequest: () => false,
  store: { all: () => records, get: () => undefined, set() {}, keep() {} } });
const needsProject = { project: "ledger", why: "Its schema must change." }, ledger = "/srv/ledger";

test("a need for another project waits for the user, keeps its session, and counts also in a hidden workspace", () => {
  const it = world(), { session, report, graph, log } = it, own = world();
  const one = session({ lastWriteAt: now - 40 * day, finished: true, title: "Read it" }), lead = session({ folder: ledger, title: "Ledger lead" });
  report(one, { at: now - 40 * day, needsProject });
  log.orchestrators.set(ledger, lead);
  const asks = asksOver(log), found = graph({ asks }), { waiting, projects } = found;
  assert.deepEqual(waiting.map((item) => [item.kind, item.session, item.at]), [["project", one, now - 40 * day]]);
  assert.deepEqual(countsOf(found), { asking: 1, stopped: 0 });
  const { ask } = waiting[0] as Extract<typeof waiting[0], { kind: "project" }>;
  assert.deepEqual([ask.from, ask.project, ask.orchestrator?.title, ask.offers], ["Relay", { key: `orchestrator:${ledger}`, name: "ledger" }, "Ledger lead", ["ask", "keep", "dismiss"]]);
  const drawn = projects.flatMap(({ sessions }) => sessions).find(({ key }) => key === one)!;
  assert.deepEqual([drawn.state, "needsProject" in drawn.report!], ["asking", false]);

  const hidden = graph({ asks, hidden: new Set([project]) });
  assert.deepEqual([hidden.waiting, hiddenCount(hidden, role)], [[], 1]);
  const aside = graph({ asks, hidden: new Set([ledger]) }).waiting[0] as typeof waiting[0] & { ask: typeof ask };
  assert.equal(aside.ask.orchestrator?.title, "Ledger lead", "an orchestrator in a hidden workspace can still be asked");

  log.orchestrators.set(ledger, "claude:" + randomUUID());
  const lost = graph({ asks }).waiting[0] as typeof aside;
  assert.deepEqual([lost.ask.problem, lost.ask.offers], ["no-session", ["keep", "dismiss"]]);
  log.reports.clear();
  assert.deepEqual([graph({ asks }).waiting, it.find(one, { asks })], [[], undefined]);
  assert.deepEqual(own.graph({ asks: asksOver(own.log) }).waiting, []);
});

test("a message of an ask that is on its way is listed, does not count and stops nothing; one not told stays past its status", () => {
  const it = world(), { session, log, graph } = it, one = session();
  const record: AskRecord = { id: "a", session: one, named: "ledger", project: ledger, why: needsProject.why, step: "ask", how: "sending", rev: 1, requestId: "r", at: now - minute, to: "claude:" + randomUUID() };
  const sending = asksOver(log, [record]), told = asksOver(log, [{ ...record, step: "tell", how: "open" }]);
  assert.deepEqual(graph({ asks: sending }).waiting.map((item) => "answering" in item), [true]);
  assert.deepEqual([countsOf(graph({ asks: sending })), it.find(one, { asks: sending })?.state], [{ asking: 0, stopped: 0 }, "idle"]);
  assert.deepEqual([countsOf(graph({ asks: told })), it.find(one, { asks: told })?.state], [{ asking: 1, stopped: 0 }, "asking"]);
});

test("a question that is the need itself shows once, and any other question stays", () => {
  const { session, report, log, graph, orchestrator } = world(), one = session();
  orchestrator();
  report(one, { needsProject });
  log.orchestrators.set(ledger, session({ folder: ledger }));
  const ask = (text: string) => log.questions.push({ id: randomUUID(), session: one, at: now - minute, text, choices: [] });
  ask(needsProject.why);
  assert.deepEqual(graph({ asks: asksOver(log) }).waiting.map(({ kind }) => kind), ["project"]);
  ask(`${needsProject.why} Should I also drop the old one?`);
  assert.deepEqual(graph({ asks: asksOver(log) }).waiting.map(({ kind }) => kind).sort(), ["project", "question"]);
});

test("sessions that share a feature are its halves, however few of them each one names", () => {
  const { session, report, graph } = world(), one = session(), two = session({ folder: ledger, title: "Schema" }), three = session({ folder: "/srv/atlas" });
  const share = (side: string, sessions: string[], name = "Stream it", mergesFirst?: string, at = now - hour) => report(side, { at, feature: { name, sessions, ...(mergesFirst ? { mergesFirst } : {}) } });
  assert.deepEqual(graph().features, []);
  share(one, [two], "Stream it", two);
  const both = graph().features;
  assert.deepEqual(both, [{ key: [one, two].sort().join("|"), name: "Stream it", first: two, halves: [one, two].sort().map((key) => ({ key, project: key === one ? "Relay" : "ledger" })) }]);
  share(two, [one, three], "Stream the export", undefined, now);
  const [all, ...rest] = graph().features;
  assert.deepEqual([all!.name, all!.halves.length, all!.first, rest], ["Stream the export", 3, two, []]);
  share(three, [two], "Other name", three, now - 2 * hour);
  assert.deepEqual([graph().features.length, graph().features[0]!.first], [1, "disagree"]);
  assert.equal(graph().projects.flatMap(({ sessions }) => sessions).some((drawn) => "feature" in (drawn.report ?? {})), false);
});

test("a half in a hidden workspace gives its name only, one at rest is there whole, an orchestrator is its role, and an unknown one says so", () => {
  const { session, report, graph, orchestrator, log } = world(), lead = orchestrator({ status: "running" }), hidden = session({ folder: ledger, title: "Schema", lastReply: "Secret" });
  const rested = session({ folder: "/srv/atlas", title: "Old", lastWriteAt: now - 9 * day }), lost = `codex:${randomUUID()}`;
  report(lead, { feature: { name: "Stream it", sessions: [hidden, rested, lost], mergesFirst: lead } });
  const [feature] = graph({ hidden: new Set([ledger]) }).features, half = (key: string) => feature!.halves.find((half) => half.key === key)!;
  assert.deepEqual([half(hidden), half(lost), half(role), feature!.first], [{ key: hidden, away: "hidden", name: "Schema" }, { key: lost, away: "unknown" }, { key: role, project: "Relay" }, role]);
  assert.deepEqual([half(rested).away, half(rested).session?.title], ["left", "Old"]);
  report(hidden, { at: now, feature: { name: "Its own words", sessions: [lead], mergesFirst: hidden } });
  assert.deepEqual(graph({ hidden: new Set([ledger]) }).features, [feature], "what a hidden one says is nowhere");
  assert.deepEqual(graph({ hidden: new Set([project]) }).features.map(({ name, halves }) => [name, halves.find(({ away }) => away)?.name]), [["Its own words", "Relay orchestrator"]]);
  assert.deepEqual(graph({ hidden: new Set([project, ledger]) }).features, []);
  log.reports.clear();
  assert.deepEqual(graph().features, []);
});

test("an absence tells the strongest thing each session did in it, and nothing from before, after or a hidden project", () => {
  const w = world(), from = now - 14 * hour, to = now - minute, at = now - 3 * hour, before = now - 20 * hour;
  const lead = w.orchestrator({ lastWriteAt: at }), change = (title: string, fields: Partial<FullRow> = {}) => w.session({ title, startedAt: before, lastWriteAt: at, ...fields });
  const kinds = (fields: Partial<GraphFacts> = {}, last?: string) => happenedIn({ rows: w.rows, takeovers: new Map(), mailbox: w.log, recordOf: (side) => recordsOf(w.log, () => undefined).get(side), places, now, choiceOf: () => undefined, quiet: { of: (path) => w.quiet.get(path) },
    stands: (id) => w.settled.has(id) ? "settled" : "open", hideAfterHours: 1, hidden: new Set(), ...fields }, { from, to, ...(last ? { last: { conversation: { agent: "claude", id: last.slice(7) } } } : {}) });
  const said = () => kinds().changed.map(({ kind, title }) => `${title}: ${kind}`);

  const asked = change("Asked"), merged = change("Merged", { lastWriteAt: now - 13 * hour, finished: true }), failed = change("Failed", { status: "running" }), found = change("Found", { status: "running" }), back = change("Back");
  const [stopped, early] = [change("Stopped"), change("Stopped before", { lastWriteAt: before })];
  for (const side of [stopped, early]) w.say(role, side, "brief", { at: now - 21 * hour });
  w.askedAbout([stopped]);
  change("Started", { startedAt: at, status: "running" });
  change("Active", { folder: project, lastWriteAt: at - 1 });
  change("Working", { folder: project, status: "running" });
  change("Finished", { folder: project, finished: true });
  w.ask(asked, at);
  w.say(role, merged, "merged", { at: now - 13 * hour });
  w.say(failed, role, "question", { at, delivery: "failed" });
  w.say(role, found, "findings", { at });
  w.say(back, role, "hand-back", { at: at + 1, replyDue: true });
  assert.deepEqual(said(), ["Asked: asked", "Merged: merged", "Stopped: stopped", "Failed: undelivered", "Found: findings", "Back: handed-back", "Started: started", "Finished: active", "Active: active"],
    "also what merged longer ago than the graph shows it");

  w.say(failed, role, "question", { at: at + 2 });
  assert.ok(!said().includes("Failed: undelivered"), "it went after all");
  w.settled.add(w.log.questions[0]!.id);
  assert.ok(!said().includes("Asked: asked"), "answered from elsewhere");
  w.ask(back, now);
  assert.ok(said().includes("Back: handed-back"), "a question from after the return is not of the absence");

  // An agent writes to an idle transcript: what counts is when the session came to rest.
  const idle = { lastEntryAt: before, lastWriteAt: at };
  change("Asked before", { ...idle, asking: true, asked: "Which?" });
  change("Rested before", idle);
  change("Unsure", { folder: project, uncertain: true });
  w.say(role, back, "merged", { at: at + 3, delivery: "failed" });
  assert.ok(!said().some((line) => /before|Unsure|orchestrator: undelivered/.test(line)), said().join());

  // A merge in the absence is told of also when new work came after it.
  const again = change("Merged, then briefed");
  w.say(role, again, "merged", { at });
  w.say(role, again, "brief", { at: at + 4, replyDue: true });
  assert.ok(said().includes("Merged, then briefed: merged"));

  for (let count = 0; count < 9; count++) change(`More ${count}`, { startedAt: at });
  assert.equal(kinds().changed.length > 12, true);
  assert.deepEqual(kinds({}, lead).left, { conversation: { agent: "claude", id: lead.slice(7) }, title: "Relay orchestrator", project, projectName: "Relay" });
  assert.equal(kinds({}, `claude:${randomUUID()}`).left, undefined, "a session that is gone");
  assert.deepEqual(kinds({ hidden: new Set([project]) }, lead), { changed: [] });
});

test("a session at rest whose folder is gone gets no message, and its project's orchestrator gets the words, if there is one that can", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-graph-")), gone = join(dir, "gone");
  t.after(() => rmSync(dir, { recursive: true }));
  const w = world(), at = Date.now(), rest = { needsFolder: true as const, lastWriteAt: at }, cut = w.session({ ...rest, folder: gone }), there = w.session({ ...rest, folder: dir }), works = w.session({ folder: gone, lastWriteAt: at }), away = w.session({ ...rest, folder: `laptop:${gone}` });
  const here = placesOf([{ target: { id: "relay", name: "Relay", directory: dir, agents: [] } as any, trees: [{ folder: dir }, { folder: gone }] as any }], () => true);
  const graph = createSessionGraph({ listing: async () => ({ rows: w.rows, older: [] }), mailbox: { read: () => w.log }, choices: { get: () => undefined }, questions: { stands: () => "open" }, records: { get: () => undefined, keep: () => {} },
    asks: { of: () => [], covers: () => false, sessions: () => [], possible: () => [] } as any, hideAfter: { hours: 4 }, hidden: { projects: new Set(), certain: new Set() }, placed: { projects: new Map() }, places: async () => here, takeovers: async () => new Map(), absence: () => undefined });
  const row = (side: string) => w.rows.find(({ id }) => side.endsWith(id))!;
  /** By the graph, and by itself, which must be the same. */
  const instead = async (side: string) => {
    const { agent, id, folder, needsFolder } = row(side), one = await graph.insteadOf({ agent, id }, { folder, activity: { status: "idle", running: false, ...(needsFolder ? { needsFolder } : {}) } });
    const drawn = (await graph.read()).projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions]).find(({ conversation }) => conversation.id === id);
    if (drawn) assert.deepEqual(drawn.instead, one);
    return one;
  };
  assert.deepEqual(await Promise.all([cut, there, works, away].map(instead)), [{ why: "folder-gone" }, undefined, undefined, undefined], "no orchestrator");
  const lead = w.session({ ...rest, folder: dir, status: "stopped" });
  w.log.orchestrators.set(dir, lead);
  assert.deepEqual(await instead(cut), { why: "folder-gone", to: { conversation: { agent: "claude", id: row(lead).id }, title: "Relay orchestrator", status: "stopped" } });
  assert.equal(await instead(lead), undefined);
  row(lead).folder = gone;
  assert.deepEqual([await instead(cut), await instead(lead)], [{ why: "folder-gone" }, { why: "folder-gone" }], "the orchestrator is cut off too, and has nobody to stand in for it");
  delete row(lead).needsFolder;
  assert.deepEqual([(await instead(cut))!.to!.title, await instead(lead)], ["Relay orchestrator", undefined], "it still runs");
});
