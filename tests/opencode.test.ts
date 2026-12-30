// OpenCode conversations through the screen's routes, read from a synthetic store only (tests/fixture.ts
// `opencodeStore`); no real OpenCode runs and no real database is opened.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { agentNames, isConversationId, type Agent } from "../src/config.ts";
import { createOpencodeConversations } from "../src/opencode/opencode-conversations.ts";
import { claudeLines, gitTarget, OPENCODE_SECRET, opencodeId, opencodeStore, setup, transcript, updateStream } from "./fixture.ts";

const MINUTE = 60_000, ses = (n: number) => opencodeId("ses", n), url = (n: number) => `/api/conversations/opencode/${ses(n)}`;
const READ_ONLY = "This app only shows OpenCode sessions for now. Continue it in OpenCode.";

/** A workspace over a git repository, with OpenCode's store beside it. */
async function setUp(t: { after: (fn: () => void) => void }) {
  const app = await setup(t, (dir) => [gitTarget(dir)]), repo = join(app.dir, "repo"), store = opencodeStore(join(app.dir, "opencode"));
  const json = async (path: string) => (await app.request(path)).json();
  const listing = () => json("/api/workspaces/repo?sessions=only");
  const statusOf = async (n: number) => {
    const row = (await listing()).sessions.find((row: any) => row.conversation.id === ses(n)), { session } = await json(url(n));
    assert.equal(row.status, session.status);
    return row.status;
  };
  return { ...app, repo, fix: join(app.dir, "repo-fix-x"), store, json, listing, statusOf };
}

test("each agent's conversation ids have one form, by case, and no other file has a pattern for them", () => {
  const uuid = randomUUID();
  for (const agent of Object.keys(agentNames) as Agent[]) {
    assert.equal(isConversationId(agent, uuid), agent !== "opencode", agent);
    assert.equal(isConversationId(agent, ses(1)), agent === "opencode", agent);
    for (const other of [uuid.toUpperCase(), ses(1).toUpperCase(), `${uuid}\n`, `${ses(1)}\n`, `${ses(1)}x`, ses(1).slice(0, -1), "../x", "", 7, undefined]) assert.equal(isConversationId(agent, other), false);
  }
  const root = new URL("../src/", import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /\.(ts|js)$/.test(file) && file !== "config.ts");
  assert.deepEqual(files.filter((file) => /a-f\]\{8\}-|\[0-9a-f-\]\{36\}|\bses_\[/.test(readFileSync(new URL(file, root), "utf8"))), []);
});

test("OpenCode's sessions list in their workspace beside the others, without subagents' and archived ones", async (t) => {
  const { store, repo, fix, listing, json, dir } = await setUp(t), now = Date.now();
  transcript(dir, "claude", randomUUID(), claudeLines.map((line) => ({ ...line, cwd: repo })), now - 90 * MINUTE);
  store.session(ses(1), { title: "OpenCode's\ntitle", folder: repo, at: now - 30 * MINUTE });
  store.answer(ses(1), 1, now - 30 * MINUTE, [{ type: "text", text: "Done." }]);
  store.session(ses(2), { folder: `${fix}/`, at: now - 40 * MINUTE });
  store.session(ses(3), { title: "Subagent", folder: repo, parent: ses(1) });
  store.session(ses(4), { title: "Archived", folder: repo, archived: now });
  store.session(ses(5), { title: "Elsewhere", folder: "/srv/example/other", at: now - 50 * MINUTE });
  store.session("not-an-id", { title: "Broken", folder: repo });
  const { sessions, warning } = await listing();
  assert.deepEqual(sessions.map((row: any) => [row.conversation.agent, row.title, row.agentName, row.status, row.worktree]), [
    ["opencode", "OpenCode's title", "OpenCode", "idle", "main"], ["opencode", "OpenCode conversation", "OpenCode", "idle", "fix-x"], ["claude", sessions[2].title, "Claude Code", sessions[2].status, "main"]]);
  assert.equal(sessions[0].replyRevision, now - 30 * MINUTE);
  assert.deepEqual(sessions.map((row: any) => row.instead?.why), ["read-only", "read-only", undefined]);
  assert.equal(warning, undefined);
  const { groups } = await json("/api/sessions");
  assert.deepEqual(groups.map(({ project }: any) => project), ["repo", "repo-fix-x", "other"]);
});

test("a session opens with its history, says why it takes no message, and every action on it is refused", async (t) => {
  const { store, repo, json, request, post, seen } = await setUp(t), at = Date.now() - 60 * MINUTE;
  store.session(ses(1), { title: "Notes", folder: repo, at, model: { id: "example-model", providerID: "example", variant: "high" } });
  for (let n = 1; n <= 250; n++) store.prompt(ses(1), n, at + n, `m${n}`);
  const { session, blocks, before } = await json(url(1));
  assert.deepEqual([session.title, session.agentName, session.status, session.cannotSend, session.model, session.effort, session.worktree], ["Notes", "OpenCode", "idle", READ_ONLY, "example-model", "high", repo]);
  assert.deepEqual(session.instead, { why: "read-only" });
  assert.deepEqual((await json("/api/graph")).projects.flatMap(({ sessions }: any) => sessions).map((one: any) => one.instead), [{ why: "read-only" }]);
  assert.deepEqual([blocks.length, blocks[0].text, blocks.at(-1).text], [200, "m51", "m250"]);
  const older = await json(`${url(1)}/history?before=${before}`);
  assert.deepEqual([older.blocks.length, older.blocks.at(-1).text, older.before], [50, "m50", null]);
  // Its id counts by case.
  for (const id of [ses(1).toLowerCase(), ses(9), randomUUID()]) assert.equal((await request(`/api/conversations/opencode/${id}`)).status, 404);
  for (const [action, body] of [["messages", { text: "Hi.", requestId: randomUUID() }], ["stop", {}], ["settings", { model: "x" }], [`approvals/${randomUUID()}`, { decision: "approve" }], [`questions/${randomUUID()}`, { text: "x" }], ["withdraw", { requestId: randomUUID() }]] as const)
    assert.equal((await post(`${url(1)}/${action}`, body)).status, 400, action);
  assert.equal((await post("/api/sessions", { targetId: "repo", agent: "opencode", worktree: "main", text: "Go." })).status, 400);
  // What only this app keeps works.
  assert.equal((await post(`${url(1)}/pin`, { pinned: true })).status, 200);
  assert.equal((await post(`${url(1)}/rename`, { title: "Mine" })).status, 200);
  assert.equal((await json(url(1))).session.title, "Mine");
  assert.ok(seen.every((answer) => !answer.includes(OPENCODE_SECRET)));
});

test("a session works while its turn is open and it or a subagent wrote lately, and a turn nothing follows ends soon", async (t) => {
  const { store, repo, statusOf } = await setUp(t), now = Date.now(), open = (at: number) => ({ role: "assistant", time: { created: at } });
  const write = (n: number, at: number) => { store.session(ses(n), { folder: repo, at }); store.message(ses(n), n, at, open(at), [{ type: "text", text: "Working" }]); };
  write(1, now - 5 * MINUTE);
  write(2, now - 20 * MINUTE); // OpenCode died
  write(3, now - 20 * MINUTE); // its subagent goes on
  store.session(ses(4), { folder: repo, parent: ses(3), at: now - 20 * MINUTE });
  store.message(ses(4), 4, now - 2 * MINUTE, open(now), []);
  // The user denied an approval: the turn ends as if another step should follow.
  const denied = (n: number, at: number) => { store.session(ses(n), { folder: repo, at }); store.answer(ses(n), n, at, [{ type: "text", text: "I will run it." }], { finish: "tool-calls" }); };
  denied(5, now - 5_000);
  denied(6, now - 2 * MINUTE);
  assert.deepEqual([await statusOf(1), await statusOf(2), await statusOf(3), await statusOf(5), await statusOf(6)], ["running", "idle", "running", "running", "idle"]);
});

test("for an action, an open turn runs however quiet it is, and a session at rest may need the user", async (t) => {
  const { dir, store, repo } = await setUp(t), at = Date.now() - 20 * MINUTE;
  // Every question counts here; which ones do is reply-questions.ts's own rule.
  const { read, now } = createOpencodeConversations(join(dir, "opencode"), { mayAsk: () => true, of: (_agent, { reply }) => reply.endsAsking ? { asking: true } : {} });
  for (const n of [1, 2, 3]) store.session(ses(n), { folder: repo, at });
  store.message(ses(1), 1, at, { role: "assistant", time: { created: at } }, [{ type: "text", text: "Working" }]);
  store.answer(ses(2), 2, at, [{ type: "text", text: "Shall I go on?" }]);
  store.answer(ses(3), 3, at, [{ type: "text", text: "Done." }], { finish: "tool-calls" });
  assert.equal((await read(ses(1)))!.listed.activity.status, "idle");
  // An answer counts from when it ended, not from when its step began.
  store.answer(ses(2), 2, at, [{ type: "text", text: "Shall I go on?" }], {}, at + 5 * MINUTE);
  const { replyRevision, lastEntryAt } = (await read(ses(2)))!.listed;
  assert.deepEqual([replyRevision, lastEntryAt], [at, at + 5 * MINUTE]);
  // So does one with a prompt that waited behind it, and one that never ended counts to its last part.
  store.prompt(ses(2), 9, at + MINUTE, "And this.");
  const behind = (await read(ses(2)))!.listed;
  assert.deepEqual([behind.lastEntryAt, behind.lastWriteAt], [at + 5 * MINUTE, at + 5 * MINUTE]);
  store.session(ses(5), { folder: repo, at });
  store.message(ses(5), 5, at, { role: "assistant", time: { created: at } }, [{ type: "text", text: "Working" }]);
  store.write((database) => database.prepare("UPDATE part SET time_updated = ? WHERE session_id = ?").run(at + 3 * MINUTE, ses(5)));
  assert.equal((await read(ses(5)))!.listed.lastEntryAt, at + 3 * MINUTE);
  store.write((database) => database.prepare("DELETE FROM message WHERE id = ?").run(opencodeId("msg", 9)));
  assert.deepEqual([await now(ses(1)), await now(ses(2)), await now(ses(3)), await now(ses(4))], [{ folder: repo, runs: "turn", needsUser: false },
    { folder: repo, runs: "nothing", needsUser: true }, { folder: repo, runs: "nothing", needsUser: false }, undefined]);
});

test("a last reply that asks shows as a question, and Finish holds until the next message", async (t) => {
  const { store, repo, listing, json, post } = await setUp(t), at = Date.now() - 60 * MINUTE;
  store.session(ses(1), { folder: repo, at });
  store.prompt(ses(1), 1, at, "Go.");
  store.answer(ses(1), 2, at + 1, [{ type: "text", text: "Shall I go on?" }]);
  const [row] = (await listing()).sessions;
  assert.deepEqual([row.asking, row.asked], [true, `reply:${at + 1}`]);
  assert.equal((await json(url(1))).session.asking, true);
  assert.equal((await post(`${url(1)}/finish`, { finished: true, lastUsedAt: row.lastUsedAt })).status, 200);
  let list = await listing();
  assert.deepEqual([list.sessions.length, list.finished.map((row: any) => row.conversation.id)], [0, [ses(1)]]);
  // Compacting adds messages the screen does not show.
  store.message(ses(1), 3, at + 2, { role: "user" }, [{ type: "compaction", auto: false }]);
  store.answer(ses(1), 4, at + 3, [{ type: "text", text: "A summary." }], { summary: true });
  assert.equal((await listing()).sessions.length, 0);
  store.prompt(ses(1), 5, at + 4, "Yes.");
  store.answer(ses(1), 6, at + 5, [{ type: "text", text: "Done." }]);
  list = await listing();
  assert.deepEqual([list.sessions.length, list.sessions[0].asking], [1, undefined]);
});

test("an open session hears of its own changes and not of another session's", async (t) => {
  const { app, store, repo } = await setUp(t), at = Date.now() - 60 * MINUTE;
  for (const n of [1, 2]) store.session(ses(n), { folder: repo, at });
  const { next, follow } = await updateStream(app, t);
  assert.equal((await follow({ agent: "opencode", id: ses(1) })).status, 200);
  const changed = async () => { for (;;) { const event = await next(); if (event.type === "conversation-changed") return event; } };
  await changed();
  let heard = false;
  const waiting = changed().then(() => { heard = true; });
  store.prompt(ses(2), 1, at, "Other.");
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(heard, false);
  store.prompt(ses(1), 2, at, "Mine.");
  await waiting;
});

test("a store that is locked or not supported says so and leaves the other agents' sessions listed", async (t) => {
  const { store, repo, dir, listing, request } = await setUp(t), claude = randomUUID();
  transcript(dir, "claude", claude, claudeLines.map((line) => ({ ...line, cwd: repo })));
  store.session(ses(1), { folder: repo });
  const other = new DatabaseSync(join(dir, "opencode", "opencode.db"));
  other.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE session SET title = 'x'; COMMIT;");
  const says = async (warning: RegExp) => {
    const body = await listing(), opened = await request(url(1));
    assert.match(body.warning, warning);
    assert.deepEqual(body.sessions.map((row: any) => row.conversation.id), [claude]);
    assert.equal(opened.status, 502);
    assert.match((await opened.json()).error, warning);
  };
  await says(/^OpenCode's sessions could not be read just now\.$/);
  other.close();
  assert.equal((await listing()).sessions.length, 2);
  store.write((database) => database.exec("CREATE TABLE session_v2 (id TEXT)"));
  await says(/^This OpenCode version is not supported\./);
});
