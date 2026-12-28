import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { mailboxSessions } from "./mailbox-sessions.ts";

test("one session at a time is a repository's orchestrator, and its messages and handover reach whoever holds the role", async t => {
  const { root, daemon, repository, session } = await mailboxSessions(t);
  const app = repository("app"), role = "orchestrator:app";
  const [first, second, worker] = [await session(app.folder), await session(app.worktree), await session(app.worktree)];
  const open = async (who: typeof first) => (await who.call("read_open_messages")).messages.map((message: { body: string }) => message.body);
  const send = (who: typeof first, to: string, kind: string, body: string, inReplyTo?: string) => who.call("send_to_session", { provider: "claude", sessionId: to, kind, body, inReplyTo });

  // No orchestrator yet: a full path finds the project, from any of its worktrees, and the message waits.
  const waiting = await send(worker, `orchestrator:${app.worktree}`, "note", "Before anyone");
  assert.deepEqual([waiting.status, waiting.recipient], ["waiting", `orchestrator:${app.folder}`]);
  assert.equal(daemon.requests.length, 0);

  // Two claims at once: one holds the role, and the other learns who.
  const claims = await Promise.all([first, second].map(who => who.client.callTool({ name: "claim_orchestrator", arguments: { repository: app.folder } })));
  assert.deepEqual(claims.map(claim => !!claim.isError).sort(), [false, true]);
  const [holder, next] = claims[0].isError ? [second, first] : [first, second];
  await next.refused("claim_orchestrator", { repository: app.folder }, new RegExp(`${holder.address} is the orchestrator of ${app.folder}`));
  assert.deepEqual(await holder.call("claim_orchestrator", { repository: app.worktree }), { project: app.folder });
  assert.deepEqual(await open(holder), ["Before anyone"]);
  assert.deepEqual(await open(holder), []);

  // The role's address reaches the holder. A reply that names a message settles that one only.
  const [one] = [await send(worker, role, "request", "One"), await send(worker, role, "request", "Two")];
  assert.equal(one.recipient, holder.id);
  await send(holder, worker.id, "answer", "Agreed", one.messageId.toUpperCase());
  assert.deepEqual(await open(holder), ["Two"]);
  daemon.requests.splice(0);
  const brief = await send(holder, worker.id, "brief", "Build it");
  assert.ok(daemon.requests.splice(0)[0].text.includes(`send_to_session with sessionId orchestrator:${app.folder} and inReplyTo ${brief.messageId}.`));
  assert.deepEqual(await open(worker), ["Build it"]);

  // A release: what comes now waits, and the next holder reads the handover first, every time.
  await worker.refused("release_orchestrator", { handover: "Mine?" }, /not an orchestrator/);
  await holder.call("release_orchestrator", { handover: "Merge the export first." });
  // The reply address in the brief is the role, so a reply after the release reaches the next orchestrator.
  assert.equal((await send(worker, `orchestrator:${app.folder}`, "hand-back", "Built", brief.messageId)).status, "waiting");
  assert.deepEqual(await open(worker), []);
  assert.deepEqual(await open(holder), []);
  assert.deepEqual(await next.call("claim_orchestrator", { repository: app.folder }), { project: app.folder });
  for (let read = 0; read < 2; read++) assert.deepEqual(await open(next), ["Merge the export first.", "Two", "Built"]);

  // The new orchestrator settles what went to the one before it. Merged ends the change for both sides.
  await send(next, worker.id, "findings", "Fix a name");
  assert.deepEqual([await open(next), await open(worker)], [["Merge the export first.", "Two"], ["Fix a name"]]);
  await send(next, worker.id, "merged", "In main");
  assert.deepEqual(await open(worker), []);

  // Replacing a session that holds the role, as the user asked: it left no handover.
  assert.deepEqual(await holder.call("claim_orchestrator", { repository: app.folder, replace: true }), { project: app.folder, replaced: next.address });
  assert.deepEqual(await open(holder), ["Two"]);
  assert.deepEqual(await open(next), []);

  // A folder name that two projects share, or none has, needs the full path.
  const other = repository(join("elsewhere", "app"));
  await (await session(other.folder)).call("claim_orchestrator", { repository: other.folder });
  await worker.refused("send_to_session", { sessionId: role, body: "Which?" }, /More than one project is named app/);
  await worker.refused("send_to_session", { sessionId: "orchestrator:nothing", body: "Who?" }, /delivery_failed.*No project named nothing/);
  await worker.refused("send_to_session", { sessionId: `orchestrator:${join(root, "mail")}`, body: "Who?" }, /delivery_failed.*no repository/);
});

test("a long list of open messages comes in pages, with the handover on the first only", async t => {
  const { repository, session } = await mailboxSessions(t);
  const { folder } = repository("app");
  const [before, worker] = [await session(folder), await session(folder)];
  await before.call("claim_orchestrator", { repository: folder });
  await before.call("release_orchestrator", { handover: "Notes" });
  for (const letter of ["a", "b", "c"]) await worker.call("send_to_session", { sessionId: `orchestrator:${folder}`, kind: "hand-back", body: letter.repeat(30_000) });
  await before.call("claim_orchestrator", { repository: folder });
  const seen: string[] = [];
  for (let after: number | undefined, more = true; more;) {
    const page = await before.call("read_open_messages", { after });
    seen.push(page.messages.map((message: { body: string }) => message.body[0]).join(""));
    ({ nextAfter: after, hasMore: more } = page);
  }
  assert.deepEqual(seen, ["Na", "b", "c"]);

  // 0 is the first page too, and a page always moves on: a long handover does not hold back the first message.
  await before.call("release_orchestrator", { handover: "L".repeat(30_000) });
  await before.call("claim_orchestrator", { repository: folder });
  const first = await before.call("read_open_messages", { after: 0 });
  assert.deepEqual([first.messages.map((message: { body: string }) => message.body[0]).join(""), first.hasMore], ["La", true]);
});

test("work stays open until its next step, a delivery under way is not shown, and a claim takes over what its session had open", async t => {
  const { db, repository, session } = await mailboxSessions(t);
  const { folder } = repository("app"), role = `orchestrator:${folder}`;
  const [lead, next, worker] = [await session(folder), await session(folder), await session(folder)];
  const send = (who: typeof lead, to: string, kind: string, body: string, inReplyTo?: string) => who.call("send_to_session", { provider: "claude", sessionId: to, kind, body, inReplyTo });
  const open = async (who: typeof lead) => (await who.call("read_open_messages")).messages.map((message: { body: string; unconfirmed?: boolean }) => message.body + (message.unconfirmed ? "?" : ""));

  // Before it claims the role, by session UUID: a brief it sent and a hand-back it got.
  await send(lead, worker.id, "brief", "Build it");
  const built = await send(worker, lead.id, "hand-back", "Built");
  await send(lead, worker.id, "findings", "Fix a name");
  const fixed = await send(worker, lead.id, "hand-back", "Fixed", built.messageId);
  for (const kind of ["answer", "wait"]) await send(lead, worker.id, kind, "Got it, will review", fixed.messageId);
  assert.deepEqual(await open(lead), ["Fixed"]);
  await send(lead, worker.id, "brief", "One more");

  const result = (value: string, age: number) => db.prepare("UPDATE session_messages SET result = ?, sent_at = ? WHERE id = ?").run(value, Date.now() - age, fixed.messageId);
  result("sending", 1000);
  assert.deepEqual(await open(lead), []);
  result("sending", 61_000);
  assert.deepEqual(await open(lead), ["Fixed?"]);
  result("unknown", 1000);
  assert.deepEqual(await open(lead), ["Fixed?"]);

  // A claim for another repository than the session's changes nothing: its open messages stay its own.
  await lead.refused("claim_orchestrator", { repository: repository("wrong").folder }, /Nothing was claimed.*\/app, not in .*\/wrong/);
  assert.deepEqual(await open(lead), ["Fixed?"]);

  // The next holder finds both, and the worker's answer to the role closes the brief.
  await lead.call("claim_orchestrator", { repository: folder });
  await lead.call("release_orchestrator", { handover: "Notes" });
  await next.call("claim_orchestrator", { repository: folder });
  assert.deepEqual(await open(next), ["Notes", "Fixed?"]);
  assert.deepEqual(await open(worker), ["One more"]);
  await send(worker, role, "hand-back", "Done");
  assert.deepEqual(await open(worker), []);
});
