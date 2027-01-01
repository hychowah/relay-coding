import assert from "node:assert/strict";
import { test } from "node:test";
import { catchUpOf } from "../src/catch-up.ts";
import type { Decision } from "../src/for-you.ts";
import type { GraphSession } from "../src/session-graph.ts";

// Where each session stands in the catch-up. What the assistant writes of them is tested in assistant-report.test.ts.
const account = { source: "reply:1", what: "Reads files.", now: "It reads.", gets: "Old files", says: "can be read." };
const session = (id: string, state: GraphSession["state"], more: Partial<GraphSession> = {}): GraphSession => ({ key: `claude:${id}`, conversation: { agent: "claude", id }, title: id, agentName: "Claude Code", status: "idle", state, since: 10, lastUsedAt: 10, replyRevision: 1, ...more });
const needs = (id: string, kind: string, more: object = {}) => ({ id: kind, kind, session: `claude:${id}`, at: 1, says: "It asks", ...more }) as unknown as Decision;
const catchUp = (sessions: GraphSession[], { decisions = [], accounts = { [sessions[0]!.key]: account }, from, projects = {} }: { decisions?: Decision[]; accounts?: object; from?: number; projects?: Record<string, string> } = {}) =>
  catchUpOf({ projects: [{ key: "orchestrator:/srv/a", name: "Atlas", sessions }], ...(from !== undefined ? { away: { id: "a", from, to: 99, changed: [] } } : {}) }, decisions, { projects, accounts: accounts as any, explained: {}, found: [] });
const states = (...given: Parameters<typeof catchUp>) => Object.fromEntries(Object.entries(catchUp(...given)!.lines).map(([key, { state }]) => [key.slice("claude:".length), state]));

test("each session has one state, worked out from what the app knows", () => {
  assert.deepEqual(states([session("asks", "asking"), session("halted", "halted"), session("later", "later"), session("handed", "waiting", { stage: "handed-back" }), session("reviewed", "working", { stage: "in-review" }),
    session("works", "working", { stage: "fixing-findings" }), session("told", "waiting"), session("idle", "idle"), session("sleeps", "asleep"), session("merged", "merged"), session("closed", "closed")]),
  { asks: "needs", halted: "stopped", later: "stopped", handed: "nearly", reviewed: "nearly", works: "moving", told: "waiting", idle: "waiting", sleeps: "waiting", merged: "done", closed: "done" });
  assert.deepEqual(states([session("idle", "idle"), session("kept", "asleep", { kept: true })]), { idle: "waiting" }, "one that only stays as one of its project's newest has no line");
});

test("a decision the app knows makes its session need the user; what the assistant found, a stop and an answer on its way do not", () => {
  const ids = ["project", "found", "stopped", "answering"], sessions = ids.map((id) => session(id, id === "stopped" ? "halted" : "working"));
  assert.deepEqual(states(sessions, { decisions: [needs("project", "project"), needs("found", "found"), needs("stopped", "stopped"), needs("answering", "project", { answering: true })] }),
    { project: "needs", found: "moving", stopped: "stopped", answering: "moving" });
});

test("sessions that wait in a circle, or for one that stopped, are stuck, and so is who waits for them; one that waits for work is not", () => {
  const waits = (id: string, waitsFor: string, more: object = {}) => session(id, "waiting", { waitsFor: `claude:${waitsFor}`, ...more });
  assert.deepEqual(states([waits("a", "b", { stage: "handed-back" }), waits("b", "a"), waits("behind", "a"), waits("on-halted", "halted"), session("halted", "halted"), waits("on-work", "works"), session("works", "working"), waits("behind-work", "on-work"), waits("elsewhere", "hidden"), waits("on-you", "asks"), session("asks", "asking")]),
    { a: "stuck", b: "stuck", behind: "stuck", "on-halted": "stuck", halted: "stopped", "on-work": "waiting", works: "moving", "behind-work": "waiting", elsewhere: "waiting", "on-you": "waiting", asks: "needs" });
});

test("what changed since the user was here is fresh, and there is no catch-up without a word of the assistant's on a session that shows", () => {
  const sessions = [session("old", "idle", { since: 10, lastUsedAt: 20 }), session("new", "working", { lastUsedAt: 60 }), session("merged", "merged", { since: 70 })];
  const found = catchUp(sessions, { from: 50, projects: { "orchestrator:/srv/a": "A map app", "orchestrator:/srv/gone": "Another" } })!;
  assert.deepEqual(found, { projects: { "orchestrator:/srv/a": "A map app" }, lines: { "claude:old": { state: "waiting", account: { what: "Reads files.", now: "It reads.", gets: "Old files", says: "can be read." } }, "claude:new": { state: "moving", fresh: true }, "claude:merged": { state: "done", fresh: true } } });
  assert.equal(Object.values(catchUp(sessions)!.lines).every(({ fresh }) => fresh), true, "with no absence known, nothing is called old");
  assert.equal(catchUp(sessions)!.current, undefined);
  assert.equal(catchUp(sessions, { accounts: { "claude:gone": account } }), undefined);
});
