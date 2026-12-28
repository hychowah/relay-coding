import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgents } from "../../../tests/claude-stand-in.ts";
import { mailboxSessions } from "./mailbox-sessions.ts";

test("an orchestrator starts one listed session per request, in auto mode, in its own repository's trusted worktrees", async t => {
  const { root, db, rows, repository, session } = await mailboxSessions(t);
  const app = repository("app"), other = repository("other");
  const lead = await session(app.folder);
  const start = { name: "Export button", folder: app.worktree, brief: "Add the button.", request: randomUUID() as string };
  await lead.refused("start_session", start, /Only a project's orchestrator/);
  await lead.call("claim_orchestrator", { repository: app.folder });
  for (const folder of [other.worktree, root, join(root, "none")]) await lead.refused("start_session", { ...start, folder }, /not the folder of a worktree/);
  for (const change of [{ name: "--model" }, { mode: "bypassPermissions" }]) await lead.refused("start_session", { ...start, ...change }, /start_session/);
  assert.deepEqual(claudeAgents.ran(), []);

  // A folder Claude Code does not trust is refused, and nothing is trusted here. The request is free for another try.
  writeFileSync(join(app.worktree, "untrusted"), "");
  await lead.refused("start_session", start, /Nothing was started: Workspace not trusted/);
  assert.equal(rows("SELECT result FROM session_messages WHERE is_start = 1")[0].result, "failed");
  rmSync(join(app.worktree, "untrusted"));
  claudeAgents.ran();

  // A mailbox that cannot record the start starts nothing. One that cannot record a refusal says what that means.
  const failing = async (event: string, reason: RegExp) => {
    db.exec(`CREATE TRIGGER failing BEFORE ${event} ON session_messages BEGIN SELECT RAISE(ABORT, 'mailbox failure'); END`);
    await lead.refused("start_session", { ...start, request: randomUUID() }, reason);
    db.exec("DROP TRIGGER failing");
  };
  await failing("INSERT", /Nothing was started, because the mailbox could not record it: mailbox failure/);
  assert.deepEqual(claudeAgents.ran(), []);
  writeFileSync(join(app.worktree, "untrusted"), "");
  await failing("UPDATE", /Nothing was started: Workspace not trusted.*mailbox failure.*leave out request/);
  rmSync(join(app.worktree, "untrusted"));
  claudeAgents.ran();

  // Asked by two calls at once: one session. A session listed late still counts.
  writeFileSync(join(app.worktree, "listed-late"), "");
  const again = await session(app.folder, { id: lead.id });
  const answers = await Promise.all([lead, again].map(who => who.call("start_session", start)));
  const started = await lead.call("start_session", start);
  assert.ok(answers.some(answer => answer.status === "started" && !answer.alreadyStarted && answer.session === started.session), JSON.stringify(answers));
  assert.ok(answers.every(answer => answer.startId === started.startId));
  assert.deepEqual([started.status, started.alreadyStarted], ["started", true]);
  const calls = claudeAgents.ran();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, app.worktree);
  assert.deepEqual(calls[0].args.slice(0, -1), ["--bg", "--permission-mode", "auto", "--name", "Export button"]);
  const text = calls[0].args.at(-1)!;
  assert.ok(text.startsWith(`Sent by Claude session ${lead.id}\n\nAdd the button.\n\n`), text);
  assert.ok(text.includes(`Start ID ${started.startId}.`) && text.includes(`sessionId orchestrator:${app.folder} and inReplyTo ${started.startId}`), text);

  // The brief is logged as a message to the new session.
  assert.deepEqual(rows("SELECT sender, sender_role, recipient, kind, reply_to, body, result FROM session_messages WHERE id = ?", started.startId),
    [{ sender: lead.address, sender_role: app.folder, recipient: started.session, kind: "brief", reply_to: start.request, body: "Add the button.", result: "accepted" }]);

  // Its start ID is good for that session only: not for the orchestrator, whose ID a subagent carries, nor another one.
  const status = { startId: started.startId, purpose: "Add the button" };
  for (const who of [lead, await session(app.folder)]) await who.refused("post_status", status, /^(?=.*Stop)(?=.*not the one that was started)/);
  assert.deepEqual(rows("SELECT session FROM session_statuses"), []);
  const worker = await session(app.worktree, { id: started.session.slice("claude:".length) });
  await worker.call("post_status", status);
  assert.deepEqual(rows("SELECT session, status FROM session_statuses"), [{ session: started.session, status: JSON.stringify({ purpose: "Add the button" }) }]);
});

test("a start Claude Code never lists is unknown and is not repeated, unless the session reports itself", { timeout: 30_000 }, async t => {
  const { row, repository, session, hidden } = await mailboxSessions(t);
  const app = repository("app");
  const lead = await session(app.folder);
  await lead.call("claim_orchestrator", { repository: app.folder });
  writeFileSync(hidden, "");
  const start = (name: string) => ({ name, folder: app.worktree, brief: name, request: randomUUID() });
  const [silent, reporting] = [start("Silent"), start("Reporting")];
  const answers = Promise.all([lead.call("start_session", silent), lead.call("start_session", reporting)]);
  // Another mailbox, which cannot be read when its start ends: still unknown, never "nothing was started".
  const lost = await mailboxSessions(t), place = lost.repository("app");
  writeFileSync(lost.hidden, "");
  const unread = await lost.session(place.folder);
  await unread.call("claim_orchestrator", { repository: place.folder });
  const unreadable = unread.call("start_session", { ...start("Unread"), folder: place.worktree });
  await lost.row("SELECT id FROM session_messages WHERE body = 'Unread'");
  lost.db.exec("ALTER TABLE session_messages RENAME TO away");

  // This one reports with its start ID before the start has ended.
  const { id: startId } = await row("SELECT id FROM session_messages WHERE body = 'Reporting'");
  await lead.refused("post_status", { startId, now: "Mine" }, /Stop/);
  const early = await session(app.worktree);
  await early.call("post_status", { startId, now: "Reading" });

  const [unknown, reported] = await answers;
  const unseen = await unreadable;
  assert.equal(unseen.status, "unknown");
  assert.match(unseen.notLogged, /no such table/);
  assert.equal(unknown.status, "unknown");
  assert.match(unknown.reason, /list does not show it.*before you start another one/);
  assert.deepEqual(reported, { status: "started", startId, session: early.address });
  assert.equal((await row("SELECT result FROM session_messages WHERE id = ?", startId)).result, "accepted");
  claudeAgents.ran();
  const repeated = await lead.call("start_session", silent);
  assert.deepEqual([repeated.status, repeated.alreadyStarted, repeated.startId], ["unknown", true, unknown.startId]);
  assert.deepEqual(claudeAgents.ran(), []);

  // It turns up later after all, and from then on it is the session of that request.
  const late = await session(app.worktree);
  await late.call("post_status", { startId: unknown.startId, now: "Reading" });
  assert.equal((await lead.call("start_session", silent)).session, late.address);
});
