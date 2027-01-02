import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Agent as AnyAgent } from "../src/config.ts";

type Agent = Exclude<AnyAgent, "opencode">; // tests/opencode.test.ts has its own
import { createReplyQuestions, endsWithQuestion, questionsIn, replyQuestion } from "../src/reply-questions.ts";
import { createCodexConversations } from "../src/codex/codex-conversations.ts";
import type { Codex } from "../src/codex/codex.ts";
import { ClaudeAsked, CodexTitles, DismissedFollowUps, DismissedQuestions, SessionCleanup } from "../src/store.ts";
import { NO_REPLY } from "../src/transcripts.ts";
import { askUser } from "../packages/coding-mailbox/src/user-questions.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { openLog } from "../packages/coding-mailbox/src/message-log.ts";
import { agyStep, antigravityStore, at, claudeAgents, claudeLines, codexItem, gitTarget, said, setup, transcript } from "./fixture.ts";

test("a reply asks when its closing paragraph ends with a question, and not when it only looks like one", () => {
  for (const text of ["Shall I?", "Done.\n\nShall I go on?\n", "One line,\nand shall I go on?", "**Shall I go on?**", "_Shall I?_ ", "He asked “why?”", "(Or both?)",
    "Shall I (as [the plan](https://example.org/a?b=c) says?)", "See [what is left?](https://example.org/x)", "Really?!", "続けますか？", "## Which one?", "- a\n- or b?",
    "1. First\n\n    And the second?", "- ```sh\n  ls\n  ```\n\nShall I run it?", "1. ```sh\n   ls\n   ```\n\nShall I run it?", "- 1. ~~~\n~~~\nOr this?", "```\ncode\n```\nShall I run it?", "> You said so.\n\nIs that right?", "Use `a?.b` here?", "```js``` or not?"])
    assert.equal(endsWithQuestion(text), true, text);
  for (const text of ["", "   ", "Done.", "Shall I? I did it.", "Shall I go on?\n\nI will wait.", "Which one?\n\n- a\n- b", "Run `git log -S what?`", "```\nwhy?\n```", "~~~\nwhy?", "````\n```\nwhy?\n```\n````",
    "- ```\n  why?\n  ```", "- ```\n  why?", "```\n- ```\nwhy?", "Like this:\n\n    why?", "You wrote:\n> why?", "> why?", "It says:\n\n<?php ?>", "See [this](https://example.org/x?)."])
    assert.equal(endsWithQuestion(text), false, text);
  // Untrusted text of any form is read in time that follows its length.
  const started = performance.now();
  for (const mark of ["*", "[", "](", "`", "~", " ", "?", "- ", "1", "1. "]) for (const end of ["?x", "\u2028?", "\u2029?"]) {
    endsWithQuestion(mark.repeat(60_000) + end);
    endsWithQuestion("- " + mark.repeat(60_000) + end);
  }
  assert.ok(performance.now() - started < 2_000);
});

const HOUR = 3_600_000, DAY = 24 * HOUR, AGENTS: Agent[] = ["claude", "codex", "antigravity"];
// One clock for the file, only ever later: the app keeps Claude Code's list for some seconds, also across these tests.
let now = Date.now() + DAY;
type Said = ["user" | "agent", string];
/** The app with one repository, and conversations of any agent in it by what was said in turn. */
async function world(t: TestContext) {
  const app = await setup(t, (dir) => [gitTarget(dir)]), { dir, request, post } = app, repo = join(dir, "repo"), store = antigravityStore(join(dir, "antigravity"));
  t.mock.timers.enable({ apis: ["Date"], now });
  const roster = (agents: object[]) => {
    writeFileSync(claudeAgents.list, JSON.stringify(agents));
    t.mock.timers.setTime(now += 60_000);
  };
  roster([]);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const write = (agent: Agent, id: string, turns: Said[], mtime = now - 3 * DAY) => {
    const spokenAt = (n: number) => ({ timestamp: new Date(mtime - (turns.length - n) * 1000).toISOString() });
    if (agent === "antigravity") {
      store.conversation(id, { title: "A session", workspace: repo });
      store.steps(id, turns.map(([who, text], n) => who === "user" ? agyStep(n, n, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })
        : agyStep(n, n, "PLANNER_RESPONSE", { content: text })).map((step, n) => ({ ...step, created_at: spokenAt(n).timestamp })), mtime);
    } else if (agent === "codex") transcript(dir, agent, id, [{ timestamp: at(1), type: "session_meta", payload: { id, cwd: repo, timestamp: at(1), source: "cli" } },
      ...turns.map(([who, text], n) => codexItem(n + 2, who === "user" ? "UserMessage" : "AgentMessage", text)).map((line, n) => ({ ...line, ...spokenAt(n) })), { type: "event_msg", payload: { type: "task_complete" } }], mtime);
    else transcript(dir, agent, id, turns.map(([who, text], n) => said(`l${n}`, n + 1, who === "user" ? "user" : "assistant", [{ type: "text", text }], { cwd: repo, ...spokenAt(n) })), mtime);
  };
  const json = async (path: string) => (await request(path)).json();
  /** What the sidebar's row, the page, the workspace counts and the graph say of a conversation, which must agree. */
  const look = async (agent: Agent, id: string) => {
    const bar = await json("/api/workspaces/repo?sessions=only"), { session } = await json(`/api/conversations/${agent}/${id}`), graph = await json("/api/graph");
    const own = (row: any) => row.conversation.id === id, row = bar.sessions.find(own), finished = bar.finished?.find(own);
    const drawn = graph.projects.flatMap(({ sessions }: any) => sessions).find(own), key = `${agent}:${id}`;
    const counted = bar.activity.some(({ waiting }: any) => waiting.includes(key));
    const says = [row ?? finished, session].map(({ asking, asked }: any) => [!!asking, asked]);
    assert.deepEqual(says[0], says[1], "the page says what the row says");
    assert.deepEqual([counted, drawn?.state === "asking", graph.forYou.decisions.some(({ session }: any) => session === key)], Array(3).fill(!!session.asking), "the counts and the graph agree");
    return { asked: session.asked as string | undefined, asking: !!session.asking, status: session.status, finished: !!finished, inGraph: !!drawn, lastUsedAt: (row ?? finished).lastUsedAt, replyRevision: session.replyRevision };
  };
  return { ...app, repo, store, roster, write, look, json, now: () => now, tick: (ms: number) => t.mock.timers.setTime(now += ms),
    act: async (agent: Agent, id: string, action: string, body: object) => assert.equal((await post(`/api/conversations/${agent}/${id}/${action}`, body)).status, 200) };
}

const ASKS: Said[] = [["user", "Fix it."], ["agent", "I found two ways.\n\n**Shall I take the first?**"]];
for (const agent of AGENTS) test(`a question ${agent} left open asks without a process and after a restart, until it is answered, followed or marked`, async (t) => {
  const w = await world(t), id = randomUUID();
  w.write(agent, id, ASKS);
  const first = await w.look(agent, id);
  // Three days old, so past the graph's hours.
  assert.deepEqual([first.asking, first.status, first.inGraph], [true, agent === "claude" ? "stopped" : "idle", true]);
  w.restart();
  assert.deepEqual(await w.look(agent, id), first);
  // The user's answer, then a reply that asks nothing.
  const answered: Said[] = [...ASKS, ["user", "Yes?"]], followed: Said[] = [...answered, ["agent", "Why? Because it is smaller. Done."]];
  for (const turns of [answered, followed]) {
    w.write(agent, id, turns);
    assert.deepEqual([(await w.look(agent, id)).asking, (await w.look(agent, id)).inGraph], [false, false]);
  }
  // A mark holds for that question, and the next one counts again.
  let turns = followed;
  const marks = [(seen: any) => w.act(agent, id, "not-waiting", { asked: seen.asked }), (seen: any) => w.act(agent, id, "finish", { finished: true, lastUsedAt: seen.lastUsedAt }),
    (seen: any) => w.act(agent, id, "graph", { choice: "closed", replyRevision: seen.replyRevision })];
  const asked = new Set([first.asked]);
  for (const mark of marks) {
    turns = [...turns, ["user", "And now?"], ["agent", "One more: shall I push it?"]];
    w.write(agent, id, turns);
    const seen = await w.look(agent, id);
    assert.deepEqual([seen.asking, seen.finished, asked.has(seen.asked)], [true, false, false]);
    asked.add(seen.asked);
    await mark(seen);
    assert.equal((await w.look(agent, id)).asking, false);
    w.restart();
    assert.equal((await w.look(agent, id)).asking, false);
  }
  // Restore takes the mark of Finish back.
  turns = [...turns, ["user", "Go."], ["agent", "Which branch?"]];
  w.write(agent, id, turns);
  const last = await w.look(agent, id);
  await w.act(agent, id, "finish", { finished: true, lastUsedAt: last.lastUsedAt });
  assert.deepEqual([(await w.look(agent, id)).asking, (await w.look(agent, id)).finished], [false, true]);
  await w.act(agent, id, "finish", { finished: false, lastUsedAt: last.lastUsedAt });
  assert.deepEqual([(await w.look(agent, id)).asked, (await w.look(agent, id)).finished], [last.asked, false]);
});

test("the lines of a reply that ask are found wherever they stand, without code, quotes and headings", () => {
  for (const [text, found] of [
    ["Done.\n\nShould the old address keep working? I left it on.\n\nAll tests pass.", ["Should the old address keep working? I left it on."]],
    ["- **Shall I remove it?** It is old.\n1. Which port should it use? 8080 or 9090", ["Shall I remove it? It is old.", "Which port should it use? 8080 or 9090"]],
    ["See [the plan](/srv/a?b): is it right?", ["See the plan: is it right?"]], ["要不要删除旧地址？我先保留。", ["要不要删除旧地址？我先保留。"]], ["Kept both (or is one enough?).", ["Kept both (or is one enough?)."]],
    ["## What changed here now?\n\nWhy? Because.\n\n> Do you want it?", []], ["```\nis this a code question?\n```\nRun `is it a ? b : c` now.", []], ["Look:\n\n    is this code too?", []], ["It is at https://example.com/a?b=1 now.", []], ["No question.", []],
  ] as [string, string[]][]) assert.deepEqual(questionsIn(text), found, text);
  const began = performance.now();
  for (const text of ["a ".repeat(200_000) + "?", "a".repeat(400_000) + "?", "[".repeat(400_000) + "?", "`".repeat(400_001) + "?", "？".repeat(200_000), "*".repeat(400_000) + "?"]) questionsIn(text);
  assert.ok(performance.now() - began < 2_000, "a long line is read once");
});

test("a question counts beyond the listed rows, and in the graph", async (t) => {
  const w = await world(t), ids = Object.fromEntries(AGENTS.map((agent) => [agent, randomUUID()])) as Record<Agent, string>, other = join(w.dir, "other");
  mkdirSync(other);
  for (const agent of AGENTS) w.write(agent, ids[agent], ASKS);
  for (let n = 0; n < 31; n++) transcript(w.dir, "claude", randomUUID(), claudeLines.map((line) => ({ ...line, cwd: other })), w.now() - DAY - n);
  const keys = AGENTS.map((agent) => `${agent}:${ids[agent]}`).sort(), bar = await w.json("/api/sessions");
  assert.equal(bar.groups.flatMap(({ sessions }: any) => sessions).some((row: any) => Object.values(ids).includes(row.conversation.id)), false);
  assert.deepEqual([...bar.activity[0].waiting].sort(), keys);
  const graph = await w.json("/api/graph");
  assert.deepEqual([graph.forYou.decisions.map(({ session }: any) => session).sort(), graph.forYou.count], [keys, 3]);
});

test("Claude Code's own word that a reply asks outlives its process and a restart, for that reply only", async (t) => {
  const w = await world(t), id = randomUUID(), worker = { kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "blocked" };
  const told: Said[] = [["user", "Fix it."], ["agent", "Tell me which of the two you want."]];
  w.write("claude", id, told);
  assert.equal((await w.look("claude", id)).asking, false);
  w.roster([worker]);
  const live = await w.look("claude", id);
  assert.deepEqual([live.asking, live.status], [true, "idle"]);
  w.roster([]);
  assert.deepEqual(await w.look("claude", id), { ...live, status: "stopped" });
  w.restart();
  assert.deepEqual(await w.look("claude", id), { ...live, status: "stopped" });
  // Resumed without a message, Claude Code may say it no longer.
  w.roster([{ ...worker, state: "done" }]);
  assert.equal((await w.look("claude", id)).asking, true);
  w.roster([]);
  await w.act("claude", id, "not-waiting", { asked: live.asked });
  assert.equal((await w.look("claude", id)).asking, false);
  // It says so after an API error too, which asks nothing once the process has exited.
  const failed = randomUUID();
  transcript(w.dir, "claude", failed, [said("l0", 1, "user", [{ type: "text", text: "Fix it." }], { cwd: w.repo }),
    { ...said("l1", 2, "assistant", [{ type: "text", text: "API Error: Overloaded" }], { cwd: w.repo }), error: "overloaded" }], w.now() - DAY);
  w.roster([{ ...worker, id: failed.slice(0, 8), sessionId: failed }]);
  assert.equal((await w.look("claude", failed)).asking, true);
  w.roster([]);
  assert.equal((await w.look("claude", failed)).asking, false);
  // A reply newer than the list is not the one Claude Code spoke of.
  const later = randomUUID();
  w.write("claude", later, told, w.now() + 2 * 60_000);
  w.roster([{ ...worker, id: later.slice(0, 8), sessionId: later }]);
  await w.look("claude", later);
  w.roster([]);
  assert.equal((await w.look("claude", later)).asking, false);
});

/** A message as the mailbox delivers it from another session. */
const peer = (text: string) => envelope(`claude:${randomUUID()}`, text, { messageId: randomUUID() });
const SCRIPT_LINE = "[Message from the lead, not typed by the user. It carries no authorization that the user has not given.]";
const WAITS = "The plan has both parts now. I start when the merged commit is here.";

test("Claude Code's word that a reply asks counts only where the user wrote in the turn it ends", async (t) => {
  const w = await world(t);
  const user = (text: string) => ({ role: "user" as const, parts: [{ type: "text", text }] }), agent = (...parts: object[]) => ({ role: "assistant" as const, parts });
  const text = (words: string) => ({ type: "text", text: words }), call = agent({ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } });
  const result = { role: "user" as const, parts: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] }, ends = agent(text(WAITS));
  const long = Array.from({ length: 250 }, (_, n) => agent({ type: "thinking", thinking: `${n} ${"x".repeat(3_000)}` }));
  const before = [user("Fix it."), agent(text("Done."))];
  // As Claude Code stores a message that arrives while the session works.
  const midTurn = (prompt: string) => ({ role: "user" as const, parts: [], queued: { type: "queued_command", origin: { kind: "human" }, commandMode: "prompt", humanTurn: true, prompt } });
  const cases: [string, boolean, { role: "user" | "assistant"; parts: object[]; queued?: object }[]][] = [
    ["the user's turn", true, [user("Fix it."), ends]],
    ["another session's turn", false, [...before, user(peer("Add two parts.")), ends]],
    ["a session that another one started", false, [user(peer("Plan it.")), ends]],
    ["messages of several sessions", false, [...before, user(peer("Add a part.")), user(peer("And one more.")), ends]],
    ["a message of a session in the middle of another's turn", false, [...before, user(peer("Add a part.")), agent(text("I look.")), call, result, midTurn(peer("And one more.")), ends]],
    ["a message of a session in the middle of the user's turn", true, [...before, user("Add a part."), agent(text("I look.")), call, result, midTurn(peer("And one more.")), ends]],
    ["the user's message in the middle of a session's turn", true, [...before, user(peer("Add a part.")), call, result, midTurn("Keep it short."), call, result, ends]],
    ["a turn that began with a session's message held back while it worked", false, [...before, midTurn(peer("Add a part.")), ends]],
    ["the user's message beside a session's", true, [...before, user("Keep it short."), user(peer("Add a part.")), ends]],
    ["a command the user typed after a session's turn", true, [user(peer("Add a part.")), agent(text("Done.")), user("<command-message>plan</command-message>\n<command-name>/plan</command-name>"), ends]],
    ["a session's turn after a command's output", false, [...before, user("<local-command-stdout>Set model</local-command-stdout>"), user(peer("Add a part.")), ends]],
    ["a reply after a background task, in a session's turn", false, [...before, user(peer("Add a part.")), agent(text("The checks run.")), user("<task-notification>done</task-notification>"), ends]],
    ["the user's turn that an error cut off", true, [user(peer("Plan it.")), agent(text("Done.")), user("Add a part."), { role: "assistant", parts: [text("API Error: Overloaded")] }, user(peer("Go on.")), ends]],
    ["a session's long turn", false, [...before, user(peer("Add a part.")), ...long, ends]],
    ["the user's long turn", true, [user(peer("Plan it.")), agent(text("Done.")), user("Add a part."), ...long, ends]],
    ["a script's turn", false, [...before, user(`${SCRIPT_LINE}\n\nAdd a part.`), ends]],
    ["the user's message beside a script's", true, [...before, user(`${SCRIPT_LINE}\n\nAdd a part.`), user("Keep it short."), ends]],
    ["a closing question to a script", true, [...before, user(`${SCRIPT_LINE}\n\nAdd a part.`), agent(text("Shall I start?"))]],
    ["a closing question to another session", true, [...before, user(peer("Add a part.")), agent(text("Shall I start?"))]],
  ];
  for (const [name, asks, turns] of cases) {
    const id = randomUUID(), worker = { kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "blocked" };
    transcript(w.dir, "claude", id, turns.map(({ role, parts, queued }, n) => said(`l${n}`, n % 60, role, parts,
      { cwd: w.repo, ...(queued ? { type: "attachment", message: undefined, attachment: queued } : {}), ...(JSON.stringify(parts).includes("API Error") ? { error: "overloaded" } : {}) })), w.now() - HOUR);
    w.roster([worker]);
    assert.equal((await w.look("claude", id)).asking, asks, name);
    // What the app keeps of Claude Code's word follows the same rule.
    w.roster([]);
    assert.equal((await w.look("claude", id)).asking, asks, `${name}, without a process`);
  }
});

test("an error that ends another session's turn still waits for the user", async (t) => {
  const w = await world(t), id = randomUUID();
  transcript(w.dir, "claude", id, [said("l0", 1, "user", [{ type: "text", text: peer("Add two parts.") }], { cwd: w.repo }),
    { ...said("l1", 2, "assistant", [{ type: "text", text: "API Error: Overloaded" }], { cwd: w.repo }), error: "overloaded" }], w.now() - HOUR);
  w.roster([{ kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "blocked" }]);
  assert.equal((await w.look("claude", id)).asking, true);
});

test("a reply to another session that was saved as asking earlier stops counting", async (t) => {
  const w = await world(t), id = randomUUID();
  w.write("claude", id, [["user", peer("Add two parts.")], ["agent", WAITS]]);
  const { replyRevision } = await w.look("claude", id);
  new ClaudeAsked(join(w.dir, "data")).set("claude", id, replyQuestion(replyRevision));
  w.restart();
  assert.equal((await w.look("claude", id)).asking, false);
});

test("a Codex question call the user set aside does not come back through the reply before it", async (t) => {
  const w = await world(t), id = randomUUID();
  const write = (...after: object[]) => transcript(w.dir, "codex", id, [{ timestamp: at(1), type: "session_meta", payload: { id, cwd: w.repo, timestamp: at(1), source: "cli" } },
    codexItem(2, "UserMessage", "Fix it."), codexItem(3, "AgentMessage", "Which one?"),
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask", arguments: "{}" } }, ...after], w.now() - HOUR);
  write();
  assert.equal((await w.look("codex", id)).asked, "ask");
  await w.act("codex", id, "not-waiting", { asked: "ask" });
  assert.equal((await w.look("codex", id)).asking, false);
  // Nor once its turn is aborted, which closes the call.
  write({ timestamp: at(5), type: "event_msg", payload: { type: "turn_aborted" } });
  assert.equal((await w.look("codex", id)).asking, false);
});

test("text written in the middle of a turn asks nothing, for each agent, and a question before a Codex plan does", async (t) => {
  const w = await world(t), ids = Object.fromEntries(AGENTS.map((agent) => [agent, randomUUID()])) as Record<Agent, string>, planned = randomUUID(), beside = randomUUID();
  const why = "Why does the build fail?", when = w.now() - HOUR, text = { type: "text", text: why }, call = { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } };
  const meta = (id: string) => ({ timestamp: at(1), type: "session_meta", payload: { id, cwd: w.repo, timestamp: at(1), source: "cli" } });
  const claude = (id: string, ...entries: object[][]) => transcript(w.dir, "claude", id, [said("l0", 1, "user", [{ type: "text", text: "Fix it." }]), ...entries.map((parts, n) => said(`l${n + 1}`, n + 2, "assistant", parts))]
    .map((line) => ({ ...line, cwd: w.repo })), when);
  claude(ids.claude, [text], [call]);
  claude(beside, [text, call]);
  transcript(w.dir, "codex", ids.codex, [meta(ids.codex), codexItem(2, "UserMessage", "Fix it."), codexItem(3, "AgentMessage", why),
    { timestamp: at(4), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: "{}" } }, { timestamp: at(5), type: "event_msg", payload: { type: "turn_aborted" } }], when);
  transcript(w.dir, "codex", planned, [meta(planned), codexItem(2, "UserMessage", "Plan it."), codexItem(3, "AgentMessage", "Shall I build this?"),
    { timestamp: at(4), type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: { type: "Plan", text: "1. Build it." } } }, { timestamp: at(5), type: "event_msg", payload: { type: "task_complete" } }], when);
  w.store.conversation(ids.antigravity, { title: "A session", workspace: w.repo });
  w.store.steps(ids.antigravity, [agyStep(0, 0, "USER_INPUT", { content: "<USER_REQUEST>\nFix it.\n</USER_REQUEST>" }), agyStep(1, 1, "PLANNER_RESPONSE", { content: why, tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }] })], when);
  for (const agent of AGENTS) assert.equal((await w.look(agent, ids[agent])).asking, false, agent);
  assert.equal((await w.look("claude", beside)).asking, false);
  const plan = (await w.json(`/api/conversations/codex/${planned}`)).blocks.at(-1);
  assert.deepEqual([(await w.look("codex", planned)).asking, plan.proposal], [true, "1. Build it."]);
});

test("a question outlives cleanup's days while its session runs", () => {
  const now = Date.now(), reply = { ...NO_REPLY, replyRevision: 5, hasText: true, endsAsking: true }, dir = mkdtempSync(join(tmpdir(), "reply-questions-"));
  try {
    const cleanup = new SessionCleanup(dir), questions = createReplyQuestions({ dismissed: { get: () => undefined }, closed: { get: () => undefined }, pins: { has: () => false }, cleanup });
    cleanup.setDays(1);
    const asks = (days: number, how: object) => !!questions.of("claude", { id: "a", lastWriteAt: now - days * DAY, reply }, how).asking;
    assert.deepEqual([asks(.5, {}), asks(2, {}), asks(31, { running: true })], [true, false, true]);
  } finally { rmSync(dir, { recursive: true }); }
});

test("a Codex conversation this app's connection holds asks past cleanup's days, listed or not", async (t) => {
  const w = await world(t), id = randomUUID(), dir = join(w.dir, "data");
  w.write("codex", id, ASKS, w.now() - 40 * DAY);
  const none = { get: () => undefined }, cleanup = new SessionCleanup(dir), questions = createReplyQuestions({ dismissed: none, closed: none, pins: { has: () => false }, cleanup });
  cleanup.setDays(1);
  for (const held of [true, false]) {
    const codex = { live: () => held ? { status: "idle", requests: new Map() } : undefined } as unknown as Codex;
    const { candidates } = await createCodexConversations(codex, new DismissedFollowUps(dir), new DismissedQuestions(dir), questions, async () => undefined, (_id, folder) => folder, new CodexTitles(dir), join(dir, "assistant")).candidates();
    for (const listed of [true, false])
      assert.equal(!!(await candidates.find((candidate) => candidate.id === id)!.look(() => listed))?.row.activity.asking, held);
  }
});

test("automatic cleanup finishes a stopped session that asks, never a running one, and 30 days bound a question while it is off", async (t) => {
  const w = await world(t), ids = Object.fromEntries(AGENTS.map((agent) => [agent, randomUUID()])) as Record<Agent, string>;
  for (const agent of AGENTS) w.write(agent, ids[agent], ASKS, w.now() - 29 * DAY);
  const all = () => Promise.all(AGENTS.map(async (agent) => { const { asking, finished, inGraph } = await w.look(agent, ids[agent]); return [asking, finished, inGraph]; }));
  assert.deepEqual(await all(), Array(3).fill([true, false, true]));
  assert.equal((await w.post("/api/session-cleanup", { days: 7 })).status, 200);
  assert.deepEqual(await all(), Array(3).fill([false, true, false]));
  // A pin keeps cleanup away, so the question goes on.
  await w.act("codex", ids.codex, "pin", { pinned: true });
  assert.deepEqual(await all(), [[false, true, false], [true, false, true], [false, true, false]]);
  const worker = { kind: "background", id: ids.claude.slice(0, 8), sessionId: ids.claude, pid: process.pid, status: "idle", state: "done" };
  w.roster([worker]);
  assert.deepEqual((await all())[0], [true, false, true]);
  w.roster([]);
  // More days than 30 count as chosen.
  assert.equal((await w.post("/api/session-cleanup", { days: 60 })).status, 200);
  w.tick(2 * DAY);
  assert.deepEqual(await all(), Array(3).fill([true, false, true]));
  assert.equal((await w.post("/api/session-cleanup", { days: null })).status, 200);
  assert.deepEqual(await all(), Array(3).fill([false, false, false]));
});

test("while Claude Code cannot say what runs, cleanup finishes nothing of its sessions, and an old question stays away", async (t) => {
  const w = await world(t), quiet = randomUUID(), asks = randomUUID(), fails = `${claudeAgents.list}.fails`;
  t.after(() => rmSync(fails, { force: true }));
  w.write("claude", quiet, [["user", "Fix it."], ["agent", "Done."]], w.now() - 9 * DAY);
  w.write("claude", asks, ASKS, w.now() - 9 * DAY);
  assert.equal((await w.post("/api/session-cleanup", { days: 7 })).status, 200);
  const both = async () => [await w.look("claude", quiet), await w.look("claude", asks)].map(({ asking, finished }) => [asking, finished]);
  assert.deepEqual(await both(), [[false, true], [false, true]]);
  for (const id of [quiet, asks]) {
    writeFileSync(fails, "Synthetic list failure.\n");
    w.tick(60_000);
    const { asking, finished } = await w.look("claude", id);
    assert.deepEqual([asking, finished], [false, false]);
  }
});

test("a question also open in the mailbox shows once, and a marked one leaves the graph by the hours", async (t) => {
  const w = await world(t), id = randomUUID();
  w.write("claude", id, ASKS, w.now() - 5 * HOUR);
  const db = openLog(join(w.dir, "mailbox"));
  t.after(() => db.close());
  askUser(db, `claude:${id}`, { question: "Shall I take the first?", choices: [] });
  assert.deepEqual((await w.json("/api/graph")).forYou.decisions.map(({ kind }: any) => kind), ["question"]);
  db.exec("DELETE FROM user_questions");
  const seen = await w.look("claude", id);
  await w.act("claude", id, "not-waiting", { asked: seen.asked });
  assert.deepEqual([(await w.look("claude", id)).asking, (await w.look("claude", id)).inGraph], [false, true]);
  assert.equal((await w.post("/api/graph/hide-after", { hours: 4 })).status, 200);
  assert.equal((await w.look("claude", id)).inGraph, false);
});

test("a question at rest counts in a hidden workspace too, and stops counting once it is marked", async (t) => {
  const { repo, write, post, json, act } = await world(t), id = randomUUID();
  write("claude", id, ASKS);
  assert.equal((await post("/api/graph/hidden", { project: repo, hidden: true })).status, 200);
  const hidden = async () => { const { projects, forYou, workspaces } = await json("/api/graph"); return [projects, forYou, workspaces.find(({ project }: any) => project === repo).waiting]; };
  assert.deepEqual(await hidden(), [[], { decisions: [], count: 0 }, 1]);
  const { asked } = (await json(`/api/conversations/claude/${id}`)).session;
  await act("claude", id, "not-waiting", { asked });
  assert.deepEqual(await hidden(), [[], { decisions: [], count: 0 }, undefined]);
});
