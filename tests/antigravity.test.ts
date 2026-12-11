// Antigravity conversations through the screen's routes, read from a synthetic agy store only (tests/fixture.ts
// `antigravityStore`); no real agy runs.
import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agyLines, agyStep, antigravityStore, at, claudeAgents, claudeLines, gitTarget, setup, transcript, updateStream } from "./fixture.ts";

const ID = { working: "a9100001-0000-4000-8000-000000000001", quiet: "a9100002-0000-4000-8000-000000000002",
  untitled: "a9100003-0000-4000-8000-000000000003", listedOnly: "a9100004-0000-4000-8000-000000000004",
  elsewhere: "a9100005-0000-4000-8000-000000000005", longCommand: "a9100007-0000-4000-8000-000000000007" };
const LONG_AGO = Date.now() - 20 * 60_000;

/** A workspace over a git repository, with agy's store beside it. */
async function setUp(t: { after: (fn: () => void) => void }) {
  const app = await setup(t, (dir) => [gitTarget(dir)]);
  return { ...app, store: antigravityStore(join(app.dir, "antigravity")), repo: join(app.dir, "repo"), fix: join(app.dir, "repo-fix-x") };
}

test("agy's conversations list in their workspace and in all projects, by agy's title, else the first request, and work only while agy says so, for 15 minutes", async (t) => {
  const { request, store, repo, fix } = await setUp(t);
  store.conversation(ID.working, { title: "Agy's\ntitle", workspace: repo, working: true });
  store.steps(ID.working, agyLines());
  // agy still says it works, but nothing was written for 20 minutes: an agy that ended mid-turn.
  store.conversation(ID.quiet, { workspace: fix, working: true, modified: LONG_AGO });
  store.steps(ID.quiet, agyLines("Fix the login check."), LONG_AGO);
  store.conversation(ID.untitled, { workspace: repo, modified: LONG_AGO });
  store.steps(ID.untitled, [agyStep(0, 1, "PLANNER_RESPONSE", { content: "Hello." })], LONG_AGO - 1_000);
  store.conversation(ID.listedOnly, { title: "No transcript here", workspace: repo });
  store.conversation(ID.elsewhere, { title: "Elsewhere", workspace: "/srv/example/other" });
  // agy wrote its row just now, though the transcript is 20 minutes old: it still works.
  store.conversation(ID.longCommand, { title: "Long command", workspace: repo, working: true });
  store.steps(ID.longCommand, agyLines(), LONG_AGO - 500);
  store.steps(ID.elsewhere, agyLines(), LONG_AGO - 2_000);

  const rows = (body: any) => body.sessions.map((row: any) => [row.conversation.agent, row.conversation.id, row.title, row.agentName, row.status, row.active, row.worktree]);
  const workspace = await (await request("/api/workspaces/repo?sessions=only")).json();
  assert.deepEqual(rows(workspace), [
    ["antigravity", ID.working, "Agy's title", "Antigravity", "running", true, "main"],
    ["antigravity", ID.quiet, "Fix the login check.", "Antigravity", "idle", false, "fix-x"],
    ["antigravity", ID.longCommand, "Long command", "Antigravity", "running", true, "main"],
    ["antigravity", ID.untitled, "Antigravity conversation", "Antigravity", "idle", false, "main"],
  ]);
  assert.equal(workspace.warning, undefined);
  assert.deepEqual(workspace.activity, [{ id: "repo", working: [`antigravity:${ID.working}`, `antigravity:${ID.longCommand}`], waiting: [] }]);
  // A listed conversation's row has the position of its latest reply.
  assert.ok(workspace.sessions[0].replyRevision > 0);

  const { groups } = await (await request("/api/sessions")).json();
  assert.deepEqual(groups.map((group: any) => [group.project, group.sessions.map((row: any) => row.conversation.id)]),
    [["repo", [ID.working, ID.longCommand, ID.untitled]], ["repo-fix-x", [ID.quiet]], ["other", [ID.elsewhere]]]);
});

test("a snapshot shows agy's steps as blocks and why it cannot send, and older steps page by the cursor", async (t) => {
  const { request, store, repo } = await setUp(t);
  store.conversation(ID.working, { title: "Agy's title", workspace: repo });
  store.steps(ID.working, agyLines());
  const { session, blocks, before } = await (await request(`/api/conversations/antigravity/${ID.working}`)).json();
  assert.equal(before, null);
  assert.deepEqual(blocks.map(({ at: _, ...block }: any) => block), [
    { kind: "user", id: "0", text: "List the files." },
    { kind: "note", id: "1:thinking", type: "thinking", text: "Look first." },
    { kind: "step", id: "2", title: "Run", detail: "ls", state: "completed", durationMs: 1000, output: "a.ts\nb.ts" },
    { kind: "agent", id: "3", text: "Two **files**." },
  ]);
  const { replyRevision, attachmentLimits: _, ...rest } = session;
  assert.ok(replyRevision > 0);
  assert.deepEqual(rest, { conversation: { agent: "antigravity", id: ID.working }, title: "Agy's title", agent: "antigravity",
    agentName: "Antigravity", folder: repo, branch: "main", worktree: repo, targetId: "repo", startedAt: Date.parse(at(1)), status: "idle",
    cannotSend: "This app reads Antigravity conversations but does not send to them yet.", model: null, effort: null, permissionMode: null,
    choices: { models: [], efforts: [], permissionModes: [] } });

  // 300 steps: the snapshot shows the last 200, and the cursor pages back to the first.
  const steps = Array.from({ length: 150 }, (_, n) => [agyStep(2 * n, n, "USER_INPUT", { content: `<USER_REQUEST>Step ${n}</USER_REQUEST>` }),
    agyStep(2 * n + 1, n, "PLANNER_RESPONSE", { content: `Reply ${n}` })]).flat();
  store.conversation(ID.quiet, { workspace: repo });
  store.steps(ID.quiet, steps);
  const path = `/api/conversations/antigravity/${ID.quiet}`;
  const newest = await (await request(path)).json();
  assert.equal(newest.blocks.length, 200);
  assert.equal(newest.blocks[0].text, "Step 50");
  const older = await (await request(`${path}/history?before=${newest.before}`)).json();
  assert.deepEqual([older.blocks.length, older.blocks[0].text, older.blocks.at(-1).text, older.before], [100, "Step 0", "Reply 49", null]);

  // In agy's list without a transcript here, and not in its list.
  store.conversation(ID.listedOnly, { workspace: repo });
  for (const missing of [ID.listedOnly, ID.untitled]) assert.equal((await request(`/api/conversations/antigravity/${missing}`)).status, 404);
});

test("a missing agy store lists the other agents' conversations without a warning; one it cannot read says so, also on an open page", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo");
  const claudeId = "a9100006-0000-4000-8000-000000000006";
  transcript(dir, "claude", claudeId, claudeLines.map((line) => ({ ...line, cwd: repo })));
  const listing = async () => (await request("/api/workspaces/repo?sessions=only")).json();
  const missing = await listing();
  assert.deepEqual([missing.sessions.map((row: any) => row.conversation.id), missing.warning], [[claudeId], undefined]);

  antigravityStore(join(dir, "antigravity"));
  writeFileSync(join(dir, "antigravity", "conversation_summaries.db"), "not a database, but long enough to be read as one by SQLite here");
  const response = await request("/api/workspaces/repo?sessions=only");
  assert.equal(response.status, 200);
  const unreadable = await response.json();
  assert.deepEqual([unreadable.sessions.map((row: any) => row.conversation.id), unreadable.warning],
    [[claudeId], "Antigravity's conversation list could not be read."]);
  assert.equal((await (await request("/api/sessions")).json()).warning, "Antigravity's conversation list could not be read.");
  // An open page says the list could not be read, not that the conversation is gone.
  const path = `/api/conversations/antigravity/${ID.working}`;
  for (const read of [path, `${path}/history?before=100`]) {
    const answer = await request(read);
    assert.deepEqual([read, answer.status, await answer.json()], [read, 502, { error: "Antigravity's conversation list could not be read." }]);
  }
  assert.deepEqual(claudeAgents.ran(), []);
});

test("a followed agy conversation changes when its transcript grows and when agy writes its list", { timeout: 15_000 }, async (t) => {
  const { app, store, repo } = await setUp(t);
  store.conversation(ID.working, { workspace: repo, working: true });
  const file = store.steps(ID.working, agyLines());
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "antigravity", id: ID.working })).status, 200);
  const changed = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), changed); // a watch's start
  // Waits for the next change, after the watches' own starts.
  const quietThen = async (change: () => void) => {
    for (let next = updates.next(); ;) {
      const event = await Promise.race([next, new Promise((done) => setTimeout(done, 300, "quiet"))]);
      if (event === "quiet") { change(); return next; }
      next = updates.next();
    }
  };
  assert.deepEqual(await quietThen(() => appendFileSync(file, JSON.stringify(agyStep(4, 5, "PLANNER_RESPONSE", { content: "Done." })) + "\n")), changed);
  // agy marks the turn's end only in its list.
  assert.deepEqual(await quietThen(() => store.conversation(ID.working, { workspace: repo, working: false })), changed);
  // A file deleted and written anew, as SQLite does with the database's log, is watched again.
  const log = join(repo, "..", "antigravity", "conversation_summaries.db-wal");
  assert.deepEqual(await quietThen(() => writeFileSync(log, "")), changed); // watched, or found by the watch's next look
  await quietThen(() => { rmSync(log); writeFileSync(log, ""); });
  assert.deepEqual(await quietThen(() => appendFileSync(log, "x")), changed);
});

test("every action on an agy conversation is refused; pin, rename and Not waiting are this app's own", async (t) => {
  const { post, store, repo } = await setUp(t);
  store.conversation(ID.working, { workspace: repo });
  store.steps(ID.working, agyLines());
  const path = `/api/conversations/antigravity/${ID.working}`;
  const refused = { error: "This app does not act on Antigravity conversations yet." };
  for (const [action, body] of [["messages", { text: "Go on.", requestId: "r1" }], ["stop", {}], ["settings", { model: "x" }],
    ["approvals/a9100009-0000-4000-8000-000000000009", { decision: "approve" }], ["questions/q1", { text: "Yes" }], ["resume", {}],
    ["keep-running", { enabled: true }], ["a-later-action", {}]] as const) {
    const response = await post(`${path}/${action}`, body);
    assert.deepEqual([action, response.status, await response.json()], [action, 400, refused]);
  }
  for (const [action, body] of [["pin", { pinned: true }], ["rename", { title: "Mine" }], ["not-waiting", { asked: "x" }]] as const)
    assert.equal((await post(`${path}/${action}`, body)).status, 200, action);
});
