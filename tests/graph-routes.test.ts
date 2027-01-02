import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLog, postStatus, record, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { askUser } from "../packages/coding-mailbox/src/user-questions.ts";
import { forgetList } from "../src/claude/claude.ts";
import { agyLines, agyStep, antigravityStore, claudeAgents, claudeLines, codexItem, codexLines, gitTarget, opencodeId, opencodeStore, said, setup, standInDaemon, transcript, updateStream } from "./fixture.ts";
import { HOLD } from "./agy-stand-in.ts";

const hour = 3_600_000;

/** The app over a repository with one linked worktree, and a synthetic mailbox. */
async function graphed(t: TestContext) {
  const app = await setup(t, (dir) => [gitTarget(dir)]), { dir, request } = app;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // past an earlier test's read of Claude Code's list
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  return { ...app, db, repo: join(dir, "repo"), linked: join(dir, "repo-fix-x"),
    claude: (folder: string, age: number, id: string = randomUUID(), written = age) => {
      const timestamp = new Date(Date.now() - age).toISOString();
      const file = transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, ...("timestamp" in line ? { timestamp } : {}), cwd: folder })), Date.now() - written);
      return { id, file, side: `claude:${id}` as Address, path: `/api/conversations/claude/${id}` };
    },
    /** Each one's latest reply asks the user something. */
    asks: (...sessions: { file: string; id: string }[]) => { for (const { file } of sessions) {
      const { mtimeMs } = statSync(file), last = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
      appendFileSync(file, JSON.stringify({ ...last, ...said("a9", 4, "assistant", [{ type: "text", text: "Shall I go on?" }]), cwd: last.cwd, timestamp: last.timestamp }) + "\n");
      utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    } },
    running: (id: string) => writeFileSync(claudeAgents.list, JSON.stringify([{ id: id.slice(0, 8), kind: "background", sessionId: id, pid: process.pid, status: "idle", state: "done" }])),
    say: (from: Address, to: Address, kind: any, body = kind) => record(db, { id: randomUUID(), from, to, kind, body }),
    graph: async () => { const answer = await request("/api/graph"); assert.equal(answer.status, 200); return answer.json(); } };
}

test("the graph lists sessions the sidebar's cut leaves out, with their last reply, and counts what waits", async (t) => {
  const { claude, say, db, graph, repo, linked, request, post, dir } = await graphed(t);
  const old = claude(linked, 40 * 24 * hour), lead = claude(repo, 30 * 24 * hour);
  for (let count = 0; count < 31; count++) claude("/srv/example/notes", hour);
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  say(lead.side, old.side, "brief");
  postStatus(db, old.side, { purpose: "Fix x", next: ["Test it"] });
  askUser(db, old.side, { question: "Which?", choices: ["A"] });
  const { projects, lines, forYou: { decisions: waiting }, notice } = await graph(), project = projects.find(({ name }: any) => name === "Repo");
  assert.equal(notice, undefined);
  const [session] = project.sessions;
  assert.deepEqual([project.key, project.orchestrator.conversation.id, project.orchestrator.state, project.sessions.length], [`orchestrator:${repo}`, lead.id, "asleep", 1]);
  assert.deepEqual([session.key, session.stage, session.state, session.status, session.lastReply, session.report.purpose], [old.side, "building", "asking", "stopped", "I will **fix** it.", "Fix x"]);
  assert.ok(session.replyRevision > 0);
  assert.deepEqual(lines.map(({ a, b }: any) => [a, b].sort()), [[`claude:${old.id}`, `orchestrator:${repo}`]]);
  assert.deepEqual(waiting.map(({ kind, text }: any) => [kind, text]), [["question", "Which?"]]);
  assert.equal((await (await request("/api/graph/waiting")).json()).count, 1);

  const pair = await request("/api/graph/messages?" + new URLSearchParams([["side", old.side], ["side", `orchestrator:${repo}`]]));
  assert.deepEqual((await pair.json()).messages.map(({ kind, text }: any) => [kind, text]), [["brief", "brief"]]);
  for (const wrong of ["side=x&side=y", `side=${old.side}`, `side=${old.side}&side=${old.side}`, [1, 2, 3, 4, 5].map(() => `side=claude:${randomUUID()}`).join("&")])
    assert.equal((await request(`/api/graph/messages?${wrong}`)).status, 400);
  for (const path of ["/api/graph", "/api/graph/waiting", "/api/graph/messages"]) assert.equal((await request(path, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);

  // Two files of one conversation are one session.
  const copy = join(dir, "claude", "projects", "-elsewhere");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, `${old.id}.jsonl`), claudeLines.map((line) => JSON.stringify({ ...line, cwd: linked }) + "\n").join(""));
  assert.equal((await graph()).forYou.decisions.length, 1);

  // A mailbox another program holds: nobody is called stopped, there is no count, and an answer or dismissal may be tried again.
  const question = askUser(db, old.side, { question: "And now?", choices: [] });
  db.exec("BEGIN EXCLUSIVE");
  const held = await graph();
  assert.deepEqual([held.incomplete, held.forYou], [true, { decisions: [] }]);
  assert.match(held.notice, /could not be read/);
  assert.equal((await (await request("/api/graph/waiting")).json()).count, undefined);
  assert.equal((await post("/api/for-you/dismiss", { id: question })).status, 502);
  const answer = await post(`${old.path}/messages`, { text: "A", requestId: randomUUID(), decision: question });
  assert.deepEqual([answer.status, /Try again/.test((await answer.json()).error)], [502, true]);
  db.exec("ROLLBACK");
  assert.equal((await graph()).incomplete, undefined);

  // Without a mailbox the sessions stay, and nothing makes one.
  rmSync(join(dir, "mailbox"), { recursive: true });
  const without = await graph();
  assert.match(without.notice, /no coding mailbox/);
  assert.equal(without.incomplete, undefined);
  assert.deepEqual([without.lines, without.projects.length > 0, existsSync(join(dir, "mailbox"))], [[], true, false]);
});

test("a session marked as finished is saved over a restart, and only this app keeps it", async (t) => {
  const { claude, linked, graph, post, restart } = await graphed(t);
  const { path } = claude(linked, hour), state = async () => (await graph()).projects[0]?.sessions[0];
  const { replyRevision, state: before } = await state();
  assert.equal(before, "idle");
  for (const body of [{}, { choice: "gone", replyRevision }, { choice: "later", replyRevision }, { choice: "closed" }, { choice: "closed", replyRevision: -1 }]) assert.equal((await post(`${path}/graph`, body)).status, 400);
  assert.equal((await post(`${path}/graph`, { choice: "closed", replyRevision }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(`${path}/graph`, { choice: "closed", replyRevision: replyRevision - 1 })).status, 200);
  assert.equal((await state()).state, "idle", "it replied after what the user saw");
  await post(`${path}/graph`, { choice: "closed", replyRevision });
  restart();
  assert.equal((await state()).state, "closed");
});

test("the user's hours decide what the graph shows, from the last message, and are kept over a restart", async (t) => {
  const { claude, repo, linked, dir, db, graph, post, request, restart } = await graphed(t), path = "/api/graph/hide-after";
  const fresh = claude(repo, 2 * hour), day = claude(repo, 23 * hour), old = claude(repo, 100 * hour), touched = claude(repo, 30 * hour, undefined, hour), asking = claude(linked, 200 * hour);
  askUser(db, asking.side, { question: "Which?", choices: [] });
  const other = claude("/srv/example/notes", 20 * hour);
  // Each project's two newest show at any age, so these stand in for them: what is counted below shows by its own.
  const newest = [claude(repo, hour), claude("/srv/example/notes", 18 * hour)];
  // Codex and Antigravity files written now, whose last messages are 30 hours old.
  const store = antigravityStore(join(dir, "antigravity")), agyId = randomUUID(), codexId = randomUUID(), timestamp = new Date(Date.now() - 30 * hour).toISOString();
  store.conversation(agyId, { title: "Old", workspace: repo });
  store.steps(agyId, agyLines().map((step) => ({ ...step, created_at: timestamp })), Date.now());
  transcript(dir, "codex", codexId, [...codexLines(codexId), { type: "event_msg", payload: { type: "task_complete" } }].map((line) => ({ ...line, timestamp })), Date.now() - hour);
  const shown = async () => { const { projects, hideAfterHours } = await graph(); return [hideAfterHours, projects.flatMap(({ sessions }: any) => sessions.flatMap(({ conversation }: any) => newest.some(({ id }) => id === conversation.id) ? [] : [conversation.id])).sort()]; };
  const ids = (...sessions: { id: string }[]) => sessions.map(({ id }) => id).sort();
  assert.deepEqual(await shown(), [24, ids(fresh, day, asking, other)]);
  assert.equal((await post(path, { hours: 5 })).status, 200);
  assert.deepEqual(await shown(), [5, ids(fresh, asking)]);
  assert.deepEqual((await graph()).projects.map(({ name }: any) => name), ["Repo"], "the workspace without a session left goes with it");
  assert.equal((await (await request("/api/graph/waiting")).json()).count, 1);
  restart();
  assert.equal((await shown())[0], 5);
  assert.equal((await post(path, { hours: 101 })).status, 200);
  assert.deepEqual(await shown(), [101, ids(fresh, day, old, touched, asking, other, { id: agyId }, { id: codexId })]);

  for (const hours of [undefined, null, 0, -1, 2.5, 721, "5"]) {
    const refused = await post(path, { hours });
    assert.deepEqual([refused.status, (await refused.json()).error], [400, "Enter a whole number of hours from 1 to 720."]);
  }
  assert.equal((await post(path, { hours: 5 }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  // A folder where the file goes first: the save fails and the setting stays.
  const saved = join(dir, "data", "graph-hide-after.json");
  mkdirSync(`${saved}.tmp`);
  const failed = await post(path, { hours: 5 });
  assert.deepEqual([failed.status, (await failed.json()).error, (await shown())[0]], [500, "The setting could not be saved.", 101]);
  rmSync(`${saved}.tmp`, { recursive: true });
  for (const text of ["{\"half", "{\"hours\":0}", "null"]) {
    writeFileSync(saved, text);
    restart();
    assert.equal((await shown())[0], 24, "a file that cannot be read stops nothing");
  }
});

test("the workspaces the user hides are off the graph for every screen, and are kept over a restart", async (t) => {
  const { claude, repo, db, dir, graph, post, request, restart } = await graphed(t), path = "/api/graph/hidden", notes = "/srv/example/notes";
  askUser(db, claude(repo, hour).side, { question: "Which?", choices: [] });
  claude(notes, hour);
  const hide = (project: unknown, hidden: unknown = true, headers = {}) => post(path, { project, hidden }, headers);
  const shown = async () => { const { projects, workspaces } = await graph(); return [projects.map(({ name }: any) => name), workspaces.filter(({ hidden }: any) => hidden).map(({ project, waiting }: any) => [project, waiting])]; };
  const count = async () => (await (await request("/api/graph/waiting")).json()).count;
  assert.deepEqual([await shown(), await count()], [[["Notes site", "Repo"], []], 1]);
  assert.equal((await hide(repo)).status, 200);
  assert.deepEqual([await shown(), await count()], [[["Notes site"], [[repo, 1]]], 0]);
  restart();
  assert.deepEqual(await shown(), [["Notes site"], [[repo, 1]]]);
  claude("/srv/example/new", hour);
  assert.deepEqual((await shown())[0], ["Notes site", "new"], "a new project shows by itself");

  // The menu's own hiding is another thing, and a workspace gone from it can still be shown again.
  const { id } = (await (await request("/api/workspaces")).json()).workspaces.find(({ name }: any) => name === "Repo");
  assert.equal((await post(`/api/workspaces/${id}/remove`, {})).status, 200);
  assert.deepEqual((await shown())[1], [[repo, 1]]);
  assert.equal((await hide(repo, false)).status, 200);
  assert.deepEqual(await shown(), [["Notes site", "new", "repo"], []]);

  // One on another device, by its place key.
  assert.equal((await hide("lab:/srv/example/far")).status, 200);
  assert.equal((await hide("lab:/srv/example/far", false)).status, 200);
  for (const [project, hidden] of [[undefined, true], ["", true], ["notes", true], ["lab:notes", true], [`/${"x".repeat(4096)}`, true], ["/srv/\n", true], [[notes], true], [notes, undefined], [notes, "true"]]) {
    const refused = await post(path, { project, hidden });
    assert.deepEqual([refused.status, (await refused.json()).error], [400, "Choose a workspace, and whether to hide it."]);
  }
  assert.equal((await hide(notes, true, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.deepEqual((await shown())[1], []);

  assert.equal((await hide(notes)).status, 200);
  const saved = join(dir, "data", "graph-hidden.json");
  mkdirSync(`${saved}.tmp`);
  const failed = await hide(repo);
  assert.deepEqual([failed.status, (await failed.json()).error, await shown()], [500, "The setting could not be saved.", [["new", "repo"], [[notes, undefined]]]]);
  rmSync(`${saved}.tmp`, { recursive: true });
  for (const text of ["[\"/srv", "[5]", "{}", "null"]) {
    writeFileSync(saved, text);
    restart();
    assert.deepEqual((await shown())[1], [], "a file that cannot be read hides nothing and stops nothing");
  }
});

test("a project that only a finished session with an open question keeps on the graph shows its newest too", async (t) => {
  const { claude, repo, db, graph, post } = await graphed(t), finished = claude(repo, 96 * hour), newer = claude(repo, 48 * hour);
  assert.equal((await post("/api/session-cleanup", { days: 3 })).status, 200);
  askUser(db, finished.side, { question: "Which?", choices: [] });
  const { projects } = await graph();
  assert.deepEqual(projects.flatMap(({ sessions }: any) => sessions.map(({ conversation }: any) => conversation.id)).sort(), [finished.id, newer.id].sort());
});

test("where the user puts a project holds for every screen and over a restart, until they put it elsewhere", async (t) => {
  const { claude, repo, db, dir, graph, post, restart } = await graphed(t), path = "/api/graph/place", notes = "/srv/example/notes";
  const old = [200, 300, 400].map((age) => claude(repo, age * hour)), put = (project: unknown, place: unknown, headers = {}) => post(path, { project, place }, headers);
  claude(notes, hour);
  const stands = async () => { const { projects, quiet } = await graph(); return [projects.map(({ name, sessions }: any) => [name, sessions.length]), quiet.filter(({ restedAt }: any) => restedAt).map(({ name, brings }: any) => [name, brings])]; };
  assert.deepEqual(await stands(), [[["Notes site", 1]], [["Repo", undefined]]], "one without an orchestrator rests by itself, and what it would bring was not read");
  assert.deepEqual([(await put(repo, "up")).status, (await put(notes, "down")).status], [200, 200]);
  const moved = [[["Repo", 2]], [["Notes site", 1]]];
  assert.deepEqual(await stands(), moved);
  const { sessions } = (await graph()).projects[0];
  assert.deepEqual(sessions.map(({ conversation }: any) => conversation.id).sort(), old.slice(0, 2).map(({ id }) => id).sort(), "its two newest, of any age");
  restart();
  assert.deepEqual(await stands(), moved);
  // What needs the user comes up by itself, and goes back after that.
  const asks = claude(notes, hour), question = askUser(db, asks.side, { question: "Which?", choices: [] });
  assert.deepEqual([(await stands())[1], (await graph()).projects.find(({ name }: any) => name === "Notes site").stays], [[], "a session there asks you"]);
  assert.equal((await post("/api/for-you/dismiss", { id: question })).status, 200);
  assert.deepEqual((await stands())[1], [["Notes site", 2]]);
  for (const [project, place] of [[undefined, "up"], ["notes", "up"], [`/${"x".repeat(4096)}`, "up"], [notes, undefined], [notes, "left"], [notes, true], [[notes], "up"]]) {
    const refused = await put(project, place);
    assert.deepEqual([refused.status, (await refused.json()).error], [400, "Choose a workspace, and whether it goes up or down."]);
  }
  assert.equal((await put(notes, "up", { "Sec-Fetch-Site": "cross-site" })).status, 403);
  mkdirSync(join(dir, "data", "graph-places.json.tmp"));
  const failed = await put(notes, "up");
  assert.deepEqual([failed.status, (await failed.json()).error, (await stands())[1]], [500, "Where you put it could not be saved.", [["Notes site", 2]]]);
});

test("a session under Finished in the sidebar is not in the graph, at once and until something brings it back", async (t) => {
  const { claude, asks, linked, running, db, graph, post, request } = await graphed(t);
  const one = claude(linked, 3 * hour), other = claude(linked, hour);
  asks(one, other);
  const shown = async () => (await graph()).projects.flatMap(({ sessions }: any) => sessions.map(({ conversation }: any) => conversation.id)).sort();
  const count = async () => (await (await request("/api/graph/waiting")).json()).count;
  const finish = async (finished: boolean) => {
    const { groups, finished: done = [] } = await (await request("/api/sessions")).json();
    const { lastUsedAt } = [...groups.flatMap(({ sessions }: any) => sessions), ...done].find(({ conversation }: any) => conversation.id === one.id);
    assert.equal((await post(`${one.path}/finish`, { finished, lastUsedAt })).status, 200);
  };
  const both = [one.id, other.id].sort();
  assert.deepEqual([await shown(), await count()], [both, 2]);
  await finish(true);
  assert.deepEqual([await shown(), await count()], [[other.id], 1]);
  await finish(false);
  assert.deepEqual([await shown(), await count()], [both, 2]);

  // By hand, then a question through the mailbox, then a new message.
  await finish(true);
  const question = askUser(db, one.side, { question: "Which?", choices: [] });
  assert.deepEqual([await shown(), await count()], [both, 2]);
  assert.equal((await post("/api/for-you/dismiss", { id: question })).status, 200);
  assert.deepEqual(await shown(), [other.id]);

  // Finished without an answer, in one step, and taken back with its question.
  await finish(false);
  const open = askUser(db, one.side, { question: "Which one?", choices: [] }), strange = askUser(db, other.side, { question: "Whose?", choices: [] });
  const waits = async () => (await graph()).forYou.decisions.flatMap(({ kind, id }: any) => kind === "question" ? [id] : []).sort();
  const session = async () => (await graph()).projects.flatMap(({ sessions }: any) => sessions).find(({ conversation }: any) => conversation.id === one.id);
  const { lastUsedAt } = await session();
  assert.equal((await post(`${one.path}/finish`, { finished: true, lastUsedAt: lastUsedAt - 1, questions: [open] })).status, 409);
  for (const questions of ["x", ["x"], [5]]) assert.equal((await post(`${one.path}/finish`, { finished: true, lastUsedAt, questions })).status, 400);
  assert.deepEqual(await waits(), [open, strange].sort(), "a refusal sets nothing aside");
  assert.equal((await post(`${one.path}/finish`, { finished: true, lastUsedAt, questions: [open, strange, question] })).status, 200);
  assert.deepEqual([await shown(), await waits()], [[other.id], [strange]], "only its own question goes with it");
  assert.equal((await post(`${one.path}/finish`, { finished: false, lastUsedAt, questions: [open, question] })).status, 200);
  assert.deepEqual([await shown(), await waits()], [both, [open, strange].sort()], "one the user dismissed before stays dismissed");
  // Taken back after the session wrote, which ended the finish by itself: its question comes back all the same.
  assert.equal((await post(`${one.path}/finish`, { finished: true, lastUsedAt, questions: [open] })).status, 200);
  assert.equal((await post(`${one.path}/finish`, { finished: false, lastUsedAt: lastUsedAt - 1, questions: [open] })).status, 409);
  assert.deepEqual(await waits(), [open, strange].sort());
  for (const id of [open, strange]) assert.equal((await post("/api/for-you/dismiss", { id: id })).status, 200);
  await finish(true);
  // It works: the finish by hand holds once its turn ends without a message.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: one.id.slice(0, 8), kind: "background", sessionId: one.id, pid: process.pid, status: "busy", state: "working" }]));
  t.mock.timers.tick(5_000);
  assert.deepEqual(await shown(), both);
  // It waits at a prompt.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: one.id.slice(0, 8), kind: "background", sessionId: one.id, pid: process.pid, status: "waiting", state: "blocked" }]));
  t.mock.timers.tick(5_000);
  assert.deepEqual([await shown(), (await graph()).forYou.decisions[0].kind], [both, "prompt"]);
  running(one.id);
  t.mock.timers.tick(5_000);
  assert.deepEqual(await shown(), [other.id]);
  // Claude Code cannot say what runs.
  writeFileSync(claudeAgents.list, "broken");
  t.mock.timers.tick(5_000);
  assert.deepEqual(await shown(), both);
  writeFileSync(claudeAgents.list, "[]");
  t.mock.timers.tick(5_000);
  assert.deepEqual(await shown(), [other.id]);
  appendFileSync(one.file, JSON.stringify({ ...said("u2", 9, "user", "One more thing."), cwd: linked }) + "\n");
  assert.deepEqual(await shown(), both);
});

test("automatic cleanup takes sessions off the graph too, also those past the sidebar's limits, but no pinned one", async (t) => {
  const { claude, linked, graph, post } = await graphed(t);
  const old = claude(linked, 72 * hour), pinned = claude(linked, 72 * hour), fresh = claude(linked, hour);
  for (let count = 0; count < 31; count++) claude("/srv/example/notes", hour);
  const shown = async () => (await graph()).projects.find(({ name }: any) => name === "Repo").sessions.map(({ conversation }: any) => conversation.id).sort();
  assert.equal((await post(`${pinned.path}/pin`, { pinned: true })).status, 200);
  assert.equal((await post("/api/graph/hide-after", { hours: 100 })).status, 200);
  assert.deepEqual(await shown(), [old.id, pinned.id, fresh.id].sort());
  assert.equal((await post("/api/session-cleanup", { days: 2 })).status, 200);
  assert.deepEqual(await shown(), [pinned.id, fresh.id].sort());
  assert.equal((await post("/api/session-cleanup", { days: null })).status, 200);
  assert.deepEqual(await shown(), [old.id, pinned.id, fresh.id].sort());
});

test("an answer settles its question only once the session has it", async (t) => {
  const { claude, linked, graph, post, db, dir, running, restart } = await graphed(t);
  const daemon = await standInDaemon(t, join(dir, "claude")), one = claude(linked, hour), other = claude(linked, hour);
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  running(one.id);
  const question = askUser(db, one.side, { question: "Which?", choices: [] });
  const answer = (fields: object = {}, path = one.path) => post(`${path}/messages`, { text: "About “Which?”: A", requestId: randomUUID(), decision: question, ...fields });
  const open = async () => (await graph()).forYou.decisions.filter(({ kind }: any) => kind === "question").length;
  for (const decision of ["", 5, null]) assert.equal((await answer({ decision })).status, 400);
  assert.equal((await answer({ decision: randomUUID() })).status, 409);
  assert.equal((await answer({}, other.path)).status, 409, "another session's question");
  assert.equal(daemon.requests.length, 0);
  daemon.answer({ ok: false, error: "no" });
  assert.equal((await answer()).status, 502);
  assert.equal(await open(), 1);
  assert.equal(daemon.requests.length, 1, "a refused send is not repeated");
  daemon.answer({ ok: true, op: "reply" });
  const [first, second] = await Promise.all([answer(), answer()]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal(daemon.requests.length, 2);
  assert.match(daemon.requests[1]!.text, /About “Which\?”: A/);
  assert.equal(await open(), 0);
  restart();
  assert.equal(await open(), 0);
  const again = await answer();
  assert.deepEqual([again.status, (await again.json()).error], [409, "You already answered or dismissed this."]);
});

test("two pages that answer one reply send one message, and Later keeps its place at the end over a restart", async (t) => {
  const { claude, asks, linked, graph, post, dir, running, restart } = await graphed(t);
  const daemon = await standInDaemon(t, join(dir, "claude")), one = claude(linked, 3 * hour), other = claude(linked, 2 * hour);
  asks(one, other);
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  running(one.id);
  const list = async () => (await graph()).forYou.decisions, [first, second] = await list();
  assert.deepEqual([first.session, second.session], [one.side, other.side]);
  assert.equal((await post("/api/for-you/later", { id: first.id })).status, 200);
  restart();
  assert.deepEqual((await list()).map(({ id, later }: any) => [id, later]), [[second.id, undefined], [first.id, true]]);
  const press = (fields: object = {}, path = one.path) => post(`${path}/messages`, { text: "Go on.", requestId: randomUUID(), decision: first.id, ...fields });
  assert.equal((await press({}, other.path)).status, 409, "another session's decision");
  assert.equal((await press({ decision: `${one.side}:stopped:1` })).status, 409, "a matter that is no longer the case");
  assert.equal(daemon.requests.length, 0);
  daemon.answer({ ok: true, op: "reply" });
  assert.deepEqual((await Promise.all([press(), press()])).map(({ status }) => status).sort(), [200, 409]);
  assert.equal(daemon.requests.length, 1);
});

test("Codex and Antigravity take an answer too, and a dismissed question goes without a message", async (t) => {
  const { dir, linked, db, post, graph, codex, agy } = await graphed(t);
  const codexId = randomUUID(), agyId = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  transcript(dir, "codex", codexId, codexLines(codexId).map((line: any) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: linked } } : line), Date.now());
  store.conversation(agyId, { title: "Third", workspace: linked });
  store.steps(agyId, agyLines(), Date.now());
  for (const [agent, id] of [["codex", codexId], ["antigravity", agyId]] as const) {
    const decision = askUser(db, `${agent}:${id}`, { question: "Which?", choices: [] });
    const response = await post(`/api/conversations/${agent}/${id}/messages`, { text: "A", requestId: randomUUID(), decision });
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual((await graph()).forYou.decisions.filter(({ kind }: any) => kind === "question"), []);
  const turns = codex.calls.length, prompts = agy.spawns.length;
  const id = askUser(db, `codex:${codexId}`, { question: "And this?", choices: [] });
  assert.equal((await post("/api/for-you/dismiss", { id: 1 })).status, 400);
  assert.equal((await post("/api/for-you/dismiss", { id: id }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("/api/for-you/dismiss", { id: id })).status, 200);
  assert.equal((await post("/api/for-you/dismiss", { id: id })).status, 409);
  assert.deepEqual([codex.calls.length, agy.spawns.length], [turns, prompts]);
});

test("an answer that waits in Antigravity's queue keeps its question until agy has it, and no second one goes", async (t) => {
  const { dir, linked, db, post, request, graph, agy } = await graphed(t);
  const id = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  store.conversation(id, { title: "Third", workspace: linked });
  store.steps(id, agyLines(), Date.now());
  const send = (body: object) => post(`/api/conversations/antigravity/${id}/messages`, { requestId: randomUUID(), ...body });
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send({ text: "Begin." })).status, 200);
  const decision = askUser(db, `antigravity:${id}`, { question: "Which?", choices: [] }), requestId = randomUUID();
  const open = async () => (await graph()).forYou.decisions.filter(({ kind }: any) => kind === "question").length;
  assert.deepEqual(await (await send({ text: "A", decision, requestId })).json(), { status: "queued" });
  assert.equal(await open(), 1);
  assert.equal((await graph()).forYou.decisions.find(({ kind }: any) => kind === "question").answering, true);
  assert.equal((await (await request("/api/graph/waiting")).json()).count, 0);
  assert.equal((await send({ text: "B", decision })).status, 409);
  assert.deepEqual(await (await send({ text: "A", decision, requestId })).json(), { status: "queued" });
  // Taken out of the queue, the question may be answered again.
  assert.equal((await post(`/api/conversations/antigravity/${id}/withdraw`, { requestId })).status, 200);
  assert.deepEqual(await (await send({ text: "C", decision })).json(), { status: "queued" });
  agy.finish();
  for (const deadline = performance.now() + 5_000; await open();) {
    assert.ok(performance.now() < deadline, "the delivered answer did not settle its question");
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.equal((await send({ text: "D", decision })).status, 409);
});

test("an answer agy confirms only after the wait settles its question, and one it never confirms leaves it open", async (t) => {
  const { dir, linked, db, post, graph, agy } = await graphed(t);
  const id = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  store.conversation(id, { title: "Third", workspace: linked });
  store.steps(id, agyLines(), Date.now());
  const answer = (decision: string, text: string) => post(`/api/conversations/antigravity/${id}/messages`, { requestId: randomUUID(), text, decision });
  const ask = () => askUser(db, `antigravity:${id}`, { question: "Which?", choices: [] });
  const open = async () => (await graph()).forYou.decisions.filter(({ kind }: any) => kind === "question").map(({ id, answering }: any) => [id, answering]);
  const until = async (done: () => Promise<boolean>) => { for (const deadline = performance.now() + 5_000; !await done();) { assert.ok(performance.now() < deadline); await new Promise((next) => setTimeout(next, 20)); } };
  agy.answers["session/prompt"] = () => HOLD; // nothing typed, so nothing confirms it in time
  const late = ask();
  assert.equal((await answer(late, "A")).status, 502);
  assert.deepEqual(await open(), [[late, undefined]]);
  assert.equal((await answer(late, "B")).status, 502, "nothing goes out while the first is in doubt");
  agy.finish();
  await until(async () => !(await open()).length);
  assert.equal((await answer(late, "C")).status, 409);
  assert.equal(agy.sent("session/prompt").length, 1);

  const never = ask();
  agy.answers["session/prompt"] = () => { throw "exit"; };
  assert.equal((await answer(never, "D")).status, 502);
  assert.deepEqual(await open(), [[never, undefined]]);
});

test("an answer in a queue that stopped leaves its question open, and one confirmed after that still settles it", async (t) => {
  const { dir, linked, db, post, request, graph, agy } = await graphed(t);
  const id = randomUUID(), store = antigravityStore(join(dir, "antigravity")), path = `/api/conversations/antigravity/${id}`;
  store.conversation(id, { title: "Third", workspace: linked });
  store.steps(id, agyLines(), Date.now());
  const send = async (text: string, decision?: string) => (await post(`${path}/messages`, { requestId: randomUUID(), text, decision })).json();
  const count = async () => (await (await request("/api/graph/waiting")).json()).count;
  const until = async (done: () => Promise<boolean>) => { for (const deadline = performance.now() + 5_000; !await done();) { assert.ok(performance.now() < deadline); await new Promise((next) => setTimeout(next, 20)); } };
  const session = async () => (await graph()).projects.flatMap(({ sessions }: any) => sessions).find(({ conversation }: any) => conversation.id === id);
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await send("Begin.");
  const question = askUser(db, `antigravity:${id}`, { question: "Which?", choices: [] });
  assert.deepEqual(await send("A", question), { status: "queued" });
  assert.equal(await count(), 0);
  // The next turn begins with the answer, and nothing confirms it in time: the queue stops and keeps it.
  agy.answers["session/prompt"] = () => HOLD;
  agy.finish();
  await until(async () => await count() === 1);
  assert.match((await (await request(path)).json()).session.messageQueue.error, /uncertain/);
  assert.equal((await session()).state, "asking");
  assert.equal("answering" in (await graph()).forYou.decisions[0], false);
  agy.finish(); // agy took it after all
  await until(async () => await count() === 0);
  assert.deepEqual((await graph()).forYou.decisions, []);
});

test("a record of the changes that cannot be read stops nothing", async (t) => {
  const { claude, linked, repo, say, db, dir, graph, restart, request } = await graphed(t), one = claude(linked, hour), lead = claude(repo, hour);
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  say(one.side, lead.side, "hand-back");
  assert.equal((await graph()).projects[0].sessions[0].stage, "handed-back");
  writeFileSync(join(dir, "data", "graph-changes.json"), "{\"half");
  restart();
  assert.equal((await request("/api/sessions")).status, 200);
  assert.equal((await graph()).projects[0].sessions[0].stage, "handed-back");
});

test("a stream that shows the graph hears of a mailbox write, once for a burst, and one that left does not", { timeout: 10_000 }, async (t) => {
  const { app, claude, dir, linked, say } = await graphed(t);
  const { id, side } = claude(linked, hour), updates = await updateStream(app, t);
  assert.equal((await updates.follow({ graph: "yes" })).status, 400);
  assert.equal((await updates.follow({ graph: true })).status, 200);
  assert.deepEqual(await updates.next(), { type: "graph-changed" }); // its watch started
  for (let count = 0; count < 5; count++) say(side, `claude:${randomUUID()}`, "note");
  assert.deepEqual(await updates.next(), { type: "graph-changed" });
  assert.equal((await updates.follow({ agent: "claude", id })).status, 200);
  assert.deepEqual(await updates.next(), { type: "conversation-changed" });
  say(side, `claude:${randomUUID()}`, "note");
  await new Promise((done) => setTimeout(done, 400));
  transcript(dir, "claude", id, claudeLines);
  assert.deepEqual(await updates.next(), { type: "conversation-changed" });
});

test("the user asks another project's orchestrator and then tells the session, each by its own message, once", async (t) => {
  const { claude, db, graph, linked, repo, post, request, dir } = await graphed(t), one = claude(linked, hour), ledger = join(dir, "ledger");
  mkdirSync(ledger);
  const lead = claude(ledger, hour), daemon = await standInDaemon(t, join(dir, "claude"));
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key");
  daemon.answer({ ok: true, op: "reply" });
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(ledger, lead.side);
  postStatus(db, one.side, { needsProject: { project: "ledger", why: "Its schema must change." } });
  const item = async () => (await graph()).forYou.decisions.find(({ kind }: any) => kind === "project"), first = (await item()).ask;
  assert.deepEqual([first.project.name, first.orchestrator.conversation.id, first.from], ["ledger", lead.id, "Repo"]);
  const press = (path: string, step: string, rev: number, more: object = {}) => post(`${path}/messages`, { text: `The ${step}`, requestId: randomUUID(), projectAsk: { id: first.id, rev, step, session: one.side }, ...more });
  for (const wrong of [{ projectAsk: 5 }, { projectAsk: { id: "x", rev: 0, step: "ask" } }, { projectAsk: { id: first.id, rev: 0, step: "arrived" } }, { decision: randomUUID() }, { projectAsk: { id: randomUUID(), rev: 0, step: "ask", session: one.side, own: { project: repo, why: "x".repeat(2_001) } } }])
    assert.equal((await press(lead.path, "ask", 0, wrong)).status, 400);
  assert.equal((await press(one.path, "ask", 0)).status, 409);
  assert.equal((await press(one.path, "tell", 0)).status, 409);
  const refused = await press(lead.path, "ask", 0);
  assert.deepEqual([refused.status >= 400, (await refused.json()).ask.how], [true, "refused"]);
  assert.equal(daemon.requests.length, 0);

  writeFileSync(claudeAgents.list, JSON.stringify([one, lead].map(({ id }) => ({ id: id.slice(0, 8), kind: "background", sessionId: id, pid: process.pid, status: "idle", state: "done" }))));
  t.mock.timers.tick(6_000);
  const { rev } = (await item()).ask, asked = await (await press(lead.path, "ask", rev)).json();
  assert.deepEqual([asked.ask.step, asked.ask.how], ["tell", "open"]);
  assert.equal((await press(lead.path, "ask", rev)).status, 409);
  assert.equal((await post(`${one.path}/asks`, { id: first.id, rev: asked.ask.rev, action: "arrived" })).status, 409);
  assert.equal((await post(`${one.path}/asks`, { id: first.id, rev: asked.ask.rev, action: "ask" })).status, 400);
  assert.equal((await press(one.path, "tell", asked.ask.rev)).status, 200);
  assert.deepEqual([daemon.requests.length, await item()], [2, undefined]);

  const choices = await (await request(`${one.path}/asks`)).json();
  assert.deepEqual([choices.from, choices.asks, choices.projects.filter(({ project }: any) => ["ledger", "Repo"].includes(project.name)).map(({ project, problem }: any) => [project.name, problem])], ["Repo", [], [["ledger", undefined]]]);
  assert.equal((await post("/api/graph/hidden", { project: ledger, hidden: true })).status, 200);
  assert.ok(!(await (await request(`${one.path}/asks`)).json()).projects.some(({ project }: any) => project.name === "ledger"));
  assert.equal((await post(`${one.path}/asks`, { id: first.id, rev: 0, action: "dismiss" }, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("a half that left the graph long ago is still found, whole", async (t) => {
  const { claude, db, graph, linked } = await graphed(t), one = claude(linked, hour), old = claude("/srv/example/ledger", 40 * 24 * hour);
  postStatus(db, one.side, { feature: { name: "Stream it", sessions: [old.side], mergesFirst: old.side } });
  const { features } = await graph(), half = features[0].halves.find(({ key }: any) => key === old.side);
  assert.deepEqual([features[0].first, half.away, half.project, half.session.conversation.id], [old.side, "left", "ledger", old.id]);
});

test("the first screen after an absence is told of it and one screen opens it, also when the mailbox can be read only later", { timeout: 60_000 }, async (t) => {
  const { app, claude, say, db, graph, repo, linked, post, check, restart, request, dir } = await graphed(t);
  const left = claude(linked, hour), lead = claude(repo, hour), events = (stream: Awaited<ReturnType<typeof updateStream>>) => stream.next();
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  const response = await app.request("http://127.0.0.1:3263/api/events", { headers: { "Sec-Fetch-Site": "same-origin" } }), reader = response.body!.getReader();
  const ready = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data:")[1]!);
  assert.equal((await post(`/api/events/${ready.streamId}/follow`, { agent: "claude", id: left.id })).status, 200);
  await reader.cancel();
  await new Promise((done) => setTimeout(done, 50));
  const from = Date.now();
  t.mock.timers.tick(8 * hour);
  say(left.side, lead.side, "hand-back");
  say(lead.side, left.side, "merged");
  t.mock.timers.tick(hour);
  db.exec("BEGIN EXCLUSIVE");
  const back = await updateStream(app, t);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal((await graph()).away, undefined, "a recap without the mailbox would leave out what matters");
  db.exec("ROLLBACK");
  // The first can only join the look that opening the stream began while the mailbox was locked; the second then looks again.
  await check();
  await check();
  const { type, id } = await events(back);
  assert.equal(type, "away");
  const { away } = await graph();
  assert.deepEqual([away.id, away.from, away.to - from], [id, from, 9 * hour]);
  assert.equal(away.left.conversation.id, left.id);
  assert.equal(away.more, undefined);
  assert.deepEqual(away.changed.map(({ kind, conversation, projectName }: any) => [kind, conversation.id, projectName]), [["merged", left.id, "Repo"]]);
  assert.ok(!JSON.stringify(away).includes(dir), "no folder in it");

  assert.equal((await post("/api/graph/away", {})).status, 400);
  assert.equal((await post("/api/graph/away", { id }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.deepEqual(await (await post("/api/graph/away", { id })).json(), { open: true });
  assert.deepEqual(await (await post("/api/graph/away", { id })).json(), { open: false });
  await post("/api/graph/hidden", { project: repo, hidden: true });
  assert.equal((await graph()).away, undefined);
  await post("/api/graph/hidden", { project: repo, hidden: false });
  restart();
  assert.deepEqual((await (await request("/api/graph")).json()).away, away);
});

test("a recap waits a while for an agent that cannot say what runs, names the session last written to, and counts what it does not list", async (t) => {
  const { app, claude, graph, linked, post, check, dir, running } = await graphed(t), one = claude(linked, hour);
  const daemon = await standInDaemon(t, join(dir, "claude"));
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  running(one.id);
  daemon.answer({ ok: true, op: "reply" });
  const visit = async () => { await (await app.request("http://127.0.0.1:3263/api/events", { headers: { "Sec-Fetch-Site": "same-origin" } })).body!.cancel(); await new Promise((done) => setTimeout(done, 50)); };
  await visit();
  assert.equal((await post(`${one.path}/messages`, { text: "Go on.", requestId: randomUUID() })).status, 200);
  t.mock.timers.tick(hour);
  for (let count = 0; count < 13; count++) claude(linked, 60_000);
  writeFileSync(claudeAgents.list, "not a list");
  await updateStream(app, t);
  const recap = async () => { await check(); return (await graph()).away; };
  assert.equal(await recap(), undefined);
  t.mock.timers.tick(11 * 60_000);
  const away = await recap();
  assert.equal(away.left.conversation.id, one.id);
  assert.deepEqual([away.changed.length, away.more], [12, 1]);
});

test("a session the user gave new work after its merge stays by its last message, for each agent, and one that only ends its merge does not", async (t) => {
  const { claude, say, db, graph, repo, linked, dir, post, restart } = await graphed(t), minute = hour / 60;
  const lead = claude(repo, hour), ids = { claude: randomUUID(), codex: randomUUID(), antigravity: randomUUID() }, store = antigravityStore(join(dir, "antigravity"));
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  store.conversation(ids.antigravity, { title: "Agy's", workspace: linked });
  const old = <T extends object>(line: T) => ({ ...line, ...("created_at" in line ? { created_at: new Date(Date.now() - hour).toISOString() } : { timestamp: new Date(Date.now() - hour).toISOString() }) });
  const files = { claude: transcript(dir, "claude", ids.claude, claudeLines.map((line) => ({ ...old(line), cwd: linked }))),
    codex: transcript(dir, "codex", ids.codex, codexLines(ids.codex).map((line) => ({ ...old(line), ...(line.type === "session_meta" ? { payload: { ...line.payload, cwd: linked } } : {}) }))),
    antigravity: store.steps(ids.antigravity, agyLines().map(old)) };
  let step = 10;
  /** Each session gets this prompt now and answers it. */
  const turn = (prompt: string, reply: string) => {
    const timestamp = new Date().toISOString(), created_at = timestamp;
    const lines = { claude: [said(randomUUID(), 1, "user", prompt), said(randomUUID(), 1, "assistant", [{ type: "text", text: reply }])].map((line) => ({ ...line, cwd: linked, timestamp })),
      codex: [{ type: "event_msg", payload: { type: "task_started" } }, codexItem(1, "UserMessage", prompt), codexItem(1, "AgentMessage", reply), { type: "event_msg", payload: { type: "task_complete" } }].map((line) => ({ ...line, timestamp })),
      antigravity: [agyStep(step++, 1, "USER_INPUT", { content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }), agyStep(step++, 1, "PLANNER_RESPONSE", { content: reply })].map((line) => ({ ...line, created_at })) };
    for (const agent of ["claude", "codex", "antigravity"] as const) {
      appendFileSync(files[agent], lines[agent].map((line) => JSON.stringify(line) + "\n").join(""));
      utimesSync(files[agent], Date.now() / 1000, Date.now() / 1000);
    }
  };
  const sides = Object.entries(ids).map(([agent, id]) => `${agent}:${id}` as Address);
  const shown = async () => { const { projects } = await graph(); return sides.map((side) => { const found = projects.flatMap(({ sessions }: any) => sessions).find(({ key }: any) => key === side); return found && [found.state, found.stage, found.lastReply]; }); };
  const each = (...what: unknown[]) => sides.map(() => what);
  const sent = (body: string, kind: any) => envelope(lead.side, body, { messageId: randomUUID(), role: `orchestrator:${repo}`, kind });

  await post("/api/graph/hide-after", { hours: 4 });
  for (const side of sides) say(lead.side, side, "merged");
  t.mock.timers.tick(minute);
  turn(sent("Your change is in. Remove the worktree.", "merged"), "Goodbye.");
  assert.deepEqual(await shown(), each("merged", "merged", "Goodbye."));
  t.mock.timers.tick(5 * hour);
  turn(sent("Which file was it?", "question"), "The first one.");
  assert.deepEqual(await shown(), [undefined, undefined, undefined], "a goodbye and an answer to another session are no new work");

  t.mock.timers.tick(16 * hour);
  turn("Now add the export too.", "The export is there.");
  t.mock.timers.tick(20 * minute);
  assert.deepEqual(await shown(), each("idle", undefined, "The export is there."));
  restart();
  turn(sent("Thanks.", "note"), "You are welcome.");
  db.exec("DELETE FROM session_messages");
  assert.deepEqual(await shown(), each("idle", undefined, "You are welcome."), "also after a restart, and once the mailbox dropped the merge");
  t.mock.timers.tick(4 * hour);
  assert.deepEqual(await shown(), [undefined, undefined, undefined], "from its last message");

  for (const side of sides) say(side, lead.side, "hand-back");
  turn("Say when it is in.", "I will.");
  assert.deepEqual(await shown(), each("waiting", "handed-back", "I will."));
  t.mock.timers.tick(minute);
  for (const side of sides) say(lead.side, side, "merged");
  t.mock.timers.tick(minute);
  turn(sent("In.", "merged"), "Bye.");
  assert.deepEqual(await shown(), each("merged", "merged", "Bye."), "the new work is merged too");

  t.mock.timers.tick(minute);
  const typed = ["<bash-input>ls</bash-input>", "<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>", "[Request interrupted by user]"];
  appendFileSync(files.claude, typed.map((text) => JSON.stringify({ ...said(randomUUID(), 1, "user", text), cwd: linked, timestamp: new Date().toISOString() }) + "\n").join(""));
  utimesSync(files.claude, Date.now() / 1000, Date.now() / 1000);
  assert.equal((await shown())[0]?.[0], "merged", "what the user does in the terminal is no new work");
});

test("what a merged session found and told its orchestrator waits for nothing, and does not hold the project on the graph", async (t) => {
  const { claude, say, db, graph, repo, linked, post } = await graphed(t);
  const lead = claude(repo, hour), one = claude(linked, hour);
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  await post("/api/graph/hide-after", { hours: 4 });
  say(lead.side, one.side, "brief");
  say(one.side, lead.side, "hand-back");
  say(lead.side, one.side, "merged");
  for (let count = 0; count < 3; count++) say(one.side, lead.side, "findings");
  t.mock.timers.tick(hour / 2);
  const { projects, lines, forYou } = await graph();
  assert.deepEqual([projects[0].orchestrator.state, projects[0].sessions[0].state, lines.map(({ newest, due }: any) => [newest.kind, due]), forYou.decisions], ["asleep", "merged", [["findings", undefined]], []]);
  t.mock.timers.tick(4 * hour);
  const later = await graph();
  assert.deepEqual([later.projects, later.quiet.filter(({ restedAt }: any) => restedAt).map(({ name, kind }: any) => [name, kind])], [[], [["Repo", "led"]]]);
});

/** A session whose folder is gone and its project's orchestrator, which runs, with a daemon that takes messages. */
async function cutOff(t: TestContext) {
  const app = await graphed(t), { claude, dir, db, repo, linked, running } = app, one = claude(linked, hour), lead = claude(repo, hour), next = claude(repo, hour);
  const daemon = await standInDaemon(t, join(dir, "claude")), leads = (session: Address) => db.prepare("INSERT OR REPLACE INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, session);
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  daemon.answer({ ok: true, op: "reply" });
  app.say(lead.side, one.side, "brief"); // so its project is known without its worktree
  running(lead.id);
  forgetList();
  const send = async (path: string, body: object = {}) => { const response = await app.post(`${path}/messages`, { text: "Go on.", requestId: randomUUID(), ...body }); return { status: response.status, body: await response.json() }; };
  return { ...app, one, lead, next, daemon, leads, send, remove: () => rmSync(linked, { recursive: true }),
    snapshot: async (path: string) => (await (await app.request(path)).json()).session,
    runs: (id: string) => { running(id); forgetList(); } };
}
const MOVED = "Who can get this message has changed. Nothing was sent. Look at it again, then send.";

test("a message for a session whose folder is gone goes only to the orchestrator that leads its project at the send", async (t) => {
  const { one, lead, next, daemon, leads, send, remove, snapshot, runs, graph } = await cutOff(t), redirected = { meantFor: one.side };
  assert.equal((await snapshot(one.path)).instead, undefined);
  assert.deepEqual(await send(lead.path, redirected), { status: 409, body: { error: MOVED } }, "its folder is there, so it gets its own");
  remove();
  assert.deepEqual((await snapshot(one.path)).instead, { why: "folder-gone" }, "nobody leads the project");
  assert.deepEqual([(await send(one.path)).status, (await send(lead.path, redirected)).status], [409, 409]);
  leads(lead.side);
  assert.deepEqual((await snapshot(one.path)).instead.to, { conversation: { agent: "claude", id: lead.id }, title: "Repo orchestrator", status: "idle" });
  assert.equal((await graph()).projects.flatMap(({ sessions }: any) => sessions).find(({ key }: any) => key === one.side).instead.to.conversation.id, lead.id);
  assert.equal((await send(one.path)).status, 409);
  for (const meantFor of [5, "x", "orchestrator:/srv/one", null]) assert.equal((await send(lead.path, { meantFor })).status, 400);
  assert.equal(daemon.requests.length, 0);
  assert.equal((await send(lead.path, redirected)).status, 200);
  assert.deepEqual(daemon.requests.map(({ short, text }) => [short, text.includes("Go on.")]), [[lead.id.slice(0, 8), true]]);

  // The role moves between the page's reading and the press.
  leads(next.side);
  assert.equal((await send(lead.path, redirected)).status, 409);
  // A worker that still runs in the removed folder gets its own messages.
  runs(one.id);
  assert.equal((await snapshot(one.path)).instead, undefined);
  assert.equal((await send(next.path, redirected)).status, 409);
  assert.equal((await send(one.path, { text: "Your own." })).status, 200);
  // The orchestrator itself has nobody to stand in for it.
  leads(one.side);
  runs(next.id);
  assert.deepEqual((await snapshot(one.path)).instead, { why: "folder-gone" });
  assert.equal(daemon.requests.length, 2);
});

test("while Claude Code's list cannot be read nobody is called cut off, and a redirected message is refused", async (t) => {
  const { one, lead, leads, daemon, send, remove, snapshot } = await cutOff(t), fails = `${claudeAgents.list}.fails`;
  t.after(() => rmSync(fails, { force: true }));
  leads(lead.side);
  remove();
  const fail = () => { writeFileSync(fails, "Synthetic list failure.\n"); forgetList(); };
  fail();
  assert.equal((await snapshot(one.path)).instead, undefined);
  fail();
  assert.equal((await send(lead.path, { meantFor: one.side })).status, 409);
  fail();
  assert.equal((await send(one.path)).status, 502, "as today, by its own way of sending");
  assert.equal(daemon.requests.length, 0);
});

test("an answer for a session that is cut off reaches the orchestrator once, settles its question and its reply, and one in doubt goes nowhere else", async (t) => {
  const { one, lead, next, leads, daemon, db, send, remove, graph, runs } = await cutOff(t);
  leads(lead.side);
  remove();
  const question = askUser(db, one.side, { question: "Which?", choices: [] }), of = async (kind: string) => (await graph()).forYou.decisions.find((one: any) => one.kind === kind), answer = (path: string, decision: string) => send(path, { decision, meantFor: one.side });
  assert.equal((await of("question")).instead.to.conversation.id, lead.id);
  assert.equal((await send(one.path, { decision: question })).status, 409);
  daemon.answer(null);
  assert.equal((await answer(lead.path, question)).body.unconfirmed, true);
  // The role moves; what may have reached the first lead does not go to the second.
  leads(next.side);
  runs(next.id);
  daemon.answer({ ok: true, op: "reply" });
  assert.match((await answer(next.path, question)).body.error, /may have reached another session/);
  assert.equal(daemon.requests.length, 1);
  const other = askUser(db, one.side, { question: "And this?", choices: [] });
  assert.equal((await answer(next.path, other)).status, 200);
  assert.equal((await answer(next.path, other)).status, 409);
  assert.deepEqual(daemon.requests.map(({ short }) => short), [lead, next].map(({ id }) => id.slice(0, 8)));
});

test("a message that may have reached one orchestrator goes to no other after a restart, also one that was under way, and nothing goes without the record", async (t) => {
  const { one, lead, next, leads, daemon, dir, send, remove, runs, restart, request } = await cutOff(t), file = join(dir, "data", "message-tries.json"), redirected = (text: string) => ({ meantFor: one.side, text: `This is for the session “One”:\n\n${text}` });
  const role = ({ side, id }: typeof lead) => { leads(side); runs(id); };
  role(lead);
  remove();
  daemon.answer(null);
  assert.equal((await send(lead.path, redirected("Go on."))).body.unconfirmed, true);
  restart();
  role(next);
  // The app ends once the daemon has the words, and its page never hears.
  daemon.answer(() => { restart(); return { ok: true, op: "reply" }; });
  assert.match((await send(next.path, redirected("Go on."))).body.error, /may have reached another session/);
  assert.deepEqual(await send(next.path, redirected("Stop.")), { status: 200, body: { status: "sent" } });
  role(lead);
  daemon.answer({ ok: true, op: "reply" });
  const refused = await send(lead.path, redirected("Stop."));
  assert.deepEqual([refused.status, /may have reached another session/.test(refused.body.error)], [409, true]);
  assert.equal((await send(lead.path, redirected("Something else."))).status, 200);
  assert.equal(daemon.requests.length, 3);

  mkdirSync(`${file}.tmp`);
  assert.deepEqual(await send(lead.path, { text: "Your own." }), { status: 502, body: { error: "The app could not save its record of this message, so nothing was sent." } });
  rmSync(`${file}.tmp`, { recursive: true });
  writeFileSync(file, "{");
  restart();
  assert.equal((await request("/api/sessions")).status, 200);
  const unread = await send(lead.path, { text: "Your own." });
  assert.deepEqual([unread.status, /could not read its record.*nothing was sent\. Repair or remove message-tries\.json/.test(unread.body.error)], [502, true]);
  assert.equal(daemon.requests.length, 3);
  rmSync(file);
  assert.equal((await send(lead.path, { text: "Your own." })).status, 200);
});

test("an Antigravity session whose folder is gone still gets its messages while this app keeps its process", async (t) => {
  const { dir, linked, post, request } = await graphed(t), kept = randomUUID(), rests = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  for (const id of [kept, rests]) { store.conversation(id, { title: "Third", workspace: linked }); store.steps(id, agyLines(), Date.now() - hour); }
  const send = async (id: string) => (await post(`/api/conversations/antigravity/${id}/messages`, { text: "Go on.", requestId: randomUUID() })).status;
  const instead = async (id: string) => (await (await request(`/api/conversations/antigravity/${id}`)).json()).session.instead;
  assert.equal(await send(kept), 200);
  rmSync(linked, { recursive: true });
  assert.deepEqual([await instead(kept), await instead(rests)], [undefined, { why: "folder-gone" }]);
  assert.deepEqual([await send(kept), await send(rests)], [200, 409]);
});

test("an answer in the message box settles the reply it answers once the orchestrator has it, and no other", async (t) => {
  const { one, lead, leads, daemon, send, remove, snapshot } = await cutOff(t);
  appendFileSync(one.file, `${JSON.stringify({ type: "assistant", uuid: "q1", timestamp: new Date().toISOString(), message: { role: "assistant", id: "q1", stop_reason: "end_turn", content: [{ type: "text", text: "Done. Shall I sort by month too?" }] } })}\n`);
  leads(lead.side);
  remove();
  const { asked, instead } = await snapshot(one.path);
  assert.deepEqual([typeof asked, instead.about], ["string", "Shall I sort by month too?"]);
  for (const body of [{ asked }, { meantFor: one.side, asked: 5 }, { meantFor: one.side, asked: "" }, { meantFor: one.side, asked, decision: `reply:${asked}` }]) assert.equal((await send(lead.path, body)).status, 400);
  daemon.answer(null);
  assert.equal((await send(lead.path, { meantFor: one.side, asked })).body.unconfirmed, true);
  assert.equal((await snapshot(one.path)).asked, asked, "it may not have arrived");
  daemon.answer({ ok: true, op: "reply" });
  assert.equal((await send(lead.path, { meantFor: one.side, text: "Something else." })).status, 200);
  assert.equal((await snapshot(one.path)).asked, asked, "that was no answer");
  assert.equal((await send(lead.path, { meantFor: one.side, asked })).status, 200);
  const after = await snapshot(one.path);
  assert.deepEqual([after.asked, after.instead.about], [undefined, undefined]);
});

test("an answer in the message box whose confirmation was lost is not written again, and its reply's card sends no other to the next orchestrator", async (t) => {
  const { one, lead, next, leads, daemon, send, remove, snapshot, runs, graph } = await cutOff(t);
  appendFileSync(one.file, `${JSON.stringify({ type: "assistant", uuid: "q1", timestamp: new Date().toISOString(), message: { role: "assistant", id: "q1", stop_reason: "end_turn", content: [{ type: "text", text: "Shall I sort by month too?" }] } })}\n`);
  leads(lead.side);
  remove();
  const { asked } = await snapshot(one.path), { id: decision } = (await graph()).forYou.decisions.find(({ kind }: any) => kind === "reply"), lost = { meantFor: one.side, requestId: randomUUID() };
  daemon.answer(null);
  assert.equal((await send(lead.path, { meantFor: one.side, asked, text: "About it:\n\nYes." })).body.unconfirmed, true);
  leads(next.side);
  runs(next.id);
  daemon.answer({ ok: true, op: "reply" });
  assert.match((await send(next.path, { meantFor: one.side, decision, text: "About it:\n\nNo." })).body.error, /may have reached another session/);
  leads(lead.side);
  runs(lead.id);
  assert.equal((await send(lead.path, { ...lost, asked, text: "About it:\n\nIn June." })).status, 200);
  assert.equal((await snapshot(one.path)).asked, undefined);
  assert.equal((await send(lead.path, { ...lost, text: "This is for it:\n\nIn June." })).status, 200);
  assert.equal(daemon.requests.length, 2);
});

test("a session whose turn was cut off says so for each agent that records it, and a project without an orchestrator has a card for that", async (t) => {
  const { say, graph, linked, dir, askAboutQuiet, check, post, request } = await graphed(t), lead: Address = `claude:${randomUUID()}`;
  askAboutQuiet();
  await check();
  t.mock.timers.tick(hour);
  const at = (line: object) => ({ ...line, timestamp: new Date(Date.now() - hour / 2).toISOString() }), written = Date.now() - hour / 2;
  const event = (type: string, fields: object = {}) => ({ type: "event_msg", payload: { type, ...fields } }), says = (text: string) => codexItem(1, "AgentMessage", text);
  const call = { type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: "{}" } };
  const codex = (...lines: object[]) => { const id = randomUUID(); transcript(dir, "codex", id, [{ type: "session_meta", payload: { id, cwd: linked, originator: "codex-tui", source: "cli" } }, event("task_started"), codexItem(1, "UserMessage", "Build it."), ...lines].map(at), written); return `codex:${id}` as Address; };
  const claude = (...lines: object[]) => { const id = randomUUID(); transcript(dir, "claude", id, lines.map((line) => at({ ...line, uuid: randomUUID(), cwd: linked })), written); return `claude:${id}` as Address; };
  const typed = { type: "user", message: { role: "user", content: "Build it." } }, reply = { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "It is built." }] } };
  const step = { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "s1", name: "Bash", input: { command: "ls" } }] } };
  const cases: [string, boolean, Address][] = [
    ["Codex, in a command", true, codex(says("I look first."), call)], ["Codex, before any reply", true, codex()],
    ["Codex, ended", false, codex(says("Done."), event("task_complete", { last_agent_message: "Done." }))], ["Codex, stopped by the user", false, codex(call, event("turn_aborted"))],
    ["Claude Code, in a tool", true, claude(typed, step)], ["Claude Code, before any reply", true, claude(typed)],
    ["Claude Code, ended", false, claude(typed, reply)], ["Claude Code, stopped by the user", false, claude(typed, { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })],
  ];
  const shell = (name: string, text: string) => ({ type: "user", message: { role: "user", content: `<${name}>${text}</${name}>` } });
  cases.push(["Claude Code, ended before a command in its terminal", false, claude(typed, reply, shell("bash-input", "ls"), shell("bash-stdout", "a.txt"))], ["Claude Code, in a tool before such a command", true, claude(typed, step, shell("bash-input", "ls"))]);
  const store = opencodeStore(join(dir, "opencode")), opencode = (n: number, answer: object | undefined) => {
    const id = opencodeId("ses", n);
    store.session(id, { folder: linked, at: written });
    store.prompt(id, n * 10, written, "Build it.");
    if (answer) store.answer(id, n * 10 + 1, written + 1, [{ type: "text", text: "I look first." }], answer);
    return `opencode:${id}` as Address;
  };
  cases.push(["OpenCode, in its answer", true, opencode(1, { finish: undefined, time: { created: written } })], ["OpenCode, before any reply", true, opencode(2, undefined)], ["OpenCode, ended", false, opencode(3, {})]);
  for (const [, , side] of cases) say(lead, side, "brief");
  await check();
  const before = (await graph()).forYou;
  assert.equal(before.count, 0, "what the briefs began is not quiet yet");
  t.mock.timers.tick(hour);
  await check();
  const { projects, forYou } = await graph(), sessions = projects.flatMap(({ sessions }: any) => sessions);
  for (const [name, cut, side] of cases) assert.equal(sessions.find(({ key }: any) => key === side)?.state, cut ? "stopped" : "idle", name);
  const [card] = forYou.decisions;
  assert.deepEqual([forYou.count, card.kind, card.says, card.asked, card.again], [1, "stopped", "7 sessions were cut off", undefined, undefined]);
  assert.deepEqual(card.sessions.map(({ key }: any) => key).sort(), cases.flatMap(([, cut, side]) => cut ? [side] : []).sort());
  assert.equal((await post("/api/for-you/ask-again", { id: card.id })).status, 409, "nobody is there to ask");
  assert.equal((await post("/api/for-you/dismiss", { id: card.id })).status, 200);
  assert.equal((await (await request("/api/graph/waiting")).json()).count, 0);
  t.mock.timers.tick(hour);
  await check();
  assert.equal((await graph()).forYou.count, 0, "they are not brought up again");
});

test("an orchestrator is asked about its quiet sessions once, its wait settles that, and the user gets a card only after two hours", async (t) => {
  const s = await graphed(t), { claude, say, db, graph, repo, linked, dir, running, askAboutQuiet, check, post, restart } = s;
  const daemon = await standInDaemon(t, join(dir, "claude")), lead = claude(repo, 0), one = claude(linked, 0), two = claude(linked, 0);
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  daemon.answer({ ok: true, op: "reply" });
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, lead.side);
  const pass = async (ms: number) => { t.mock.timers.tick(ms); running(lead.id); await check(); }, asked = () => daemon.requests.splice(0).map(({ text }) => text);
  const stateOf = async (side: string) => { const { projects } = await graph(); return projects.flatMap(({ sessions }: any) => sessions).find(({ key }: any) => key === side); };
  for (const { side } of [one, two]) say(lead.side, side, "brief");
  await pass(hour);
  assert.deepEqual(asked(), [], "an app that was not told to ask, as a second copy, asks nothing");
  askAboutQuiet();
  await check();
  t.mock.timers.tick(1000);
  say(lead.side, one.side, "note");
  say(lead.side, two.side, "note");
  await pass(hour / 3);
  assert.deepEqual(asked(), [], "they were just written to");
  await pass(hour / 3);
  const [text, ...more] = asked();
  assert.match(text!, /^These sessions of your project are quiet with work open\./);
  for (const { side } of [one, two]) assert.match(text!, new RegExp(`\n- ${side}, quiet since \\d{4}-`));
  assert.doesNotMatch(text!, /Login fix/);
  const { state, quiet } = await stateOf(one.side);
  assert.deepEqual([more, state, quiet.asked.text, (await graph()).forYou.count], [[], "waiting", text, 0]);
  await pass(hour);
  restart();
  askAboutQuiet();
  await pass(hour / 2);
  assert.deepEqual([asked(), (await graph()).forYou.count], [[], 0]);

  // It tells one to wait, without waking it.
  const id = randomUUID();
  record(db, { id, from: lead.side, to: one.side, kind: "wait", body: "Nothing to do now." });
  db.prepare("UPDATE session_messages SET result = 'failed', reply_due = 0 WHERE id = ?").run(id);
  await pass(hour);
  const { forYou: { count, decisions: [card] } } = await graph();
  assert.deepEqual([count, card.kind, card.sessions.map(({ key }: any) => key), card.again, (await stateOf(one.side)).state, (await stateOf(two.side)).state], [1, "stopped", [two.side], true, "waiting", "stopped"]);
  assert.equal((await post("/api/for-you/ask-again", { id: card.id })).status, 200);
  for (let tries = 0; tries < 200 && !daemon.requests.length; tries++) await new Promise((done) => setTimeout(done, 10));
  const [again] = asked();
  assert.ok(again!.includes(two.side) && !again!.includes(one.side));
  assert.equal((await graph()).forYou.count, 0);
  assert.equal((await post("/api/for-you/ask-again", { id: card.id })).status, 409);
});

test("the user's own prompt ends their orchestrator's wait, also when another project's orchestrator sent a later one", async (t) => {
  const { claude, say, db, repo, linked, graph, askAboutQuiet, check } = await graphed(t), lead = claude(repo, 0), one = claude(linked, 0), other = claude("/srv/example/ledger", 0);
  for (const [project, { side }] of [[repo, lead], ["/srv/example/ledger", other]] as const) db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(project, side);
  askAboutQuiet();
  await check();
  const after = (ms: number, act: () => void) => { t.mock.timers.tick(ms); act(); };
  after(1000, () => say(lead.side, one.side, "brief"));
  after(1000, () => say(lead.side, one.side, "wait"));
  const state = async () => (await graph()).projects.flatMap(({ sessions }: any) => sessions).find(({ key }: any) => key === one.side).state;
  assert.equal(await state(), "waiting");
  after(1000, () => {
    const timestamp = new Date().toISOString();
    appendFileSync(one.file, JSON.stringify({ ...said("u8", 9, "user", "Do this too."), cwd: linked, timestamp }) + "\n" + JSON.stringify({ ...said("a8", 9, "assistant", [{ type: "text", text: "It is done." }]), cwd: linked, timestamp }) + "\n");
    utimesSync(one.file, new Date(), new Date());
  });
  after(1000, () => say(other.side, one.side, "wait"));
  assert.equal(await state(), "idle");
});

test("an orchestrator whose own turn was cut off cannot be asked, so the user gets the card after two hours", async (t) => {
  const { claude, say, db, repo, linked, dir, graph, askAboutQuiet, check, post } = await graphed(t), id = randomUUID(), at = (line: object) => ({ ...line, timestamp: new Date().toISOString() });
  transcript(dir, "codex", id, [{ type: "session_meta", payload: { id, cwd: repo, originator: "codex-tui", source: "cli" } }, { type: "event_msg", payload: { type: "task_started" } }, codexItem(1, "UserMessage", "Lead.")].map(at), Date.now());
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, `codex:${id}`);
  askAboutQuiet();
  await check();
  t.mock.timers.tick(1000);
  const one = claude(linked, 0);
  say(`codex:${id}`, one.side, "brief");
  for (const [hours, count] of [[1, 0], [1, 0], [1, 1], [5, 1]] as const) {
    t.mock.timers.tick(hours * hour);
    await check();
    assert.equal((await graph()).forYou.count, count);
  }
  const [card] = (await graph()).forYou.decisions;
  assert.deepEqual([card.says, card.about, card.asked, card.again], ["“Login fix” is quiet, and the orchestrator could not be asked", [one.side], undefined, true]);
  const pressed = await post("/api/for-you/ask-again", { id: card.id });
  assert.deepEqual([pressed.status, (await pressed.json()).error], [409, "The orchestrator still cannot be asked. Open it to see."]);
  assert.equal((await graph()).forYou.decisions[0].id, card.id, "the same card stays");
  db.prepare("UPDATE orchestrators SET session = NULL").run();
  t.mock.timers.tick(hour);
  await check();
  assert.deepEqual((await graph()).forYou.decisions.map(({ id, says, again }: any) => [id, says, again]), [[card.id, "“Login fix” is quiet", undefined]], "also once the role is free");
});
