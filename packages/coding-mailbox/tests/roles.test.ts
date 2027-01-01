import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { repositories, separate } from "../../../tests/repositories.ts";
import { projectOf } from "../src/roles.ts";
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

test("a project keeps the path git lists, and its main worktree is the working folder where that is certain", async t => {
  const { root } = await mailboxSessions(t);
  for (const { name, from, project, folder } of repositories(root)) {
    const found = await projectOf(from);
    assert.deepEqual([found.project, found.main, found.worktrees[0], project === folder || !found.worktrees.includes(project)], [project, folder, folder, true], name);
  }
});

for (const [how, worktree] of [["with", undefined], ["without", false]] as const) test(`a role stored under a separate Git folder ${how} core.worktree is the project's one role, also beside older mailbox processes`, async t => {
  const { root, db, daemon, rows, repository, session } = await mailboxSessions(t);
  const { folder, linked, gitFolder } = separate(join(root, "atlas"), worktree), main = `orchestrator:${folder}`;
  // What a mailbox process from before this rule writes: it takes the first path git lists for the project.
  const old = {
    claim: (who: string) => db.prepare(`INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)
      ON CONFLICT (project) DO UPDATE SET handover = CASE WHEN session IS NULL THEN handover END, session = excluded.session, changed_at = 1`).run(gitFolder, who),
    holder: () => rows("SELECT project, session FROM orchestrators"),
  };
  const [lead, next, worker] = [await session(folder), await session(folder), await session(linked)];
  const send = (who: typeof lead, to: string, kind: string, body: string) => who.call("send_to_session", { sessionId: to, kind, body });
  const open = async (who: typeof lead) => (await who.call("read_open_messages")).messages.map((message: { body: string }) => message.body);

  // The present orchestrator keeps its role, and nobody takes it under the other name.
  old.claim(lead.address);
  for (const who of [next, worker]) for (const from of [folder, gitFolder, linked]) await who.refused("claim_orchestrator", { repository: from }, new RegExp(`${lead.address} is the orchestrator of ${root}/atlas`));
  assert.deepEqual(await lead.call("claim_orchestrator", { repository: folder }), { project: folder });
  for (const [index, address] of [main, `orchestrator:${gitFolder}`, `orchestrator:${linked}`, "orchestrator:.git-local"].entries())
    assert.equal((await send(worker, address, "question", `By address ${index}`)).recipient, lead.id, address);
  assert.equal((await send(next, "orchestrator:atlas", "question", "By name")).recipient, lead.id);
  assert.deepEqual(await open(lead), ["By address 0", "By address 1", "By address 2", "By address 3", "By name"]);

  // Its address is the working folder, wherever that can be told from the stored role.
  daemon.requests.splice(0);
  const told = how === "with" ? main : `orchestrator:${gitFolder}`;
  const { messageId } = await lead.call("send_to_session", { provider: "claude", sessionId: worker.id, kind: "brief", body: "Build it" });
  assert.ok(daemon.requests.splice(0)[0].text.includes(`send_to_session with sessionId ${told} and inReplyTo ${messageId}.`));

  // It starts sessions in the working folder and a linked worktree, and nowhere else. An untrusted folder shows that it got that far.
  for (const place of [folder, linked]) {
    writeFileSync(join(place, "untrusted"), place);
    await lead.refused("start_session", { name: "Fix", folder: place, brief: "Go" }, /Nothing was started: .*trust/i);
  }
  // Without core.worktree the Git folder cannot say where its working folder is, so there it stays what git lists.
  for (const place of [...how === "with" ? [gitFolder] : [], repository("other").folder]) await lead.refused("start_session", { name: "Fix", folder: place, brief: "Go" }, /is not the folder of a worktree of /);

  // What waits under either name reaches the next holder, and an older process then finds that holder under its own name.
  assert.equal((await lead.call("release_orchestrator", { handover: "Notes" })).project, how === "with" ? folder : gitFolder);
  assert.deepEqual(await send(worker, main, "hand-back", "Built").then(({ status, recipient }) => [status, recipient]), ["waiting", main]);
  assert.deepEqual(await next.call("claim_orchestrator", { repository: folder }), { project: folder });
  assert.deepEqual(await open(next), ["Notes", "By address 0", "By address 1", "By address 2", "By address 3", "By name", "Built"]);
  assert.deepEqual(old.holder(), [{ project: gitFolder, session: next.address }]);

  // An older process replaces it: still one row, and the one replaced holds nothing.
  old.claim(worker.address);
  await next.refused("release_orchestrator", { handover: "Mine?" }, /not an orchestrator/);
  assert.deepEqual(await next.call("claim_orchestrator", { repository: folder, replace: true }), { project: folder, replaced: worker.address });
  assert.deepEqual(old.holder(), [{ project: gitFolder, session: next.address }]);
});

test("a role claimed after the Git data moved out of the folder gets its replies, whatever an earlier role left under that folder", async t => {
  const { root, db, daemon, repository, session } = await mailboxSessions(t);
  const { folder, gitFolder } = separate(join(root, "atlas")), role = `orchestrator:${gitFolder}`;
  const [lead, worker, stale] = [await session(folder), await session(folder), await session(repository("other").folder)];
  await lead.call("claim_orchestrator", { repository: folder });
  for (const holder of [null, stale.address]) {
    db.prepare("INSERT OR REPLACE INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(folder, holder);
    daemon.requests.splice(0);
    await lead.call("send_to_session", { provider: "claude", sessionId: worker.id, kind: "brief", body: "Build it" });
    // An older mailbox process takes a stored path as it is, so the address is the one that means this role to it too.
    assert.ok(daemon.requests.splice(0)[0].text.includes(`send_to_session with sessionId ${role} and`));
    for (const address of [role, `orchestrator:${folder}`, "orchestrator:atlas"])
      assert.equal((await worker.call("send_to_session", { sessionId: address, kind: "note", body: "Built" })).recipient, lead.id, address);
  }
  // A holder that may not claim another role hears of this one by its working folder.
  db.exec("UPDATE orchestrators SET session = NULL");
  db.prepare("UPDATE orchestrators SET session = ? WHERE project = ?").run(stale.address, gitFolder);
  await stale.refused("claim_orchestrator", { repository: join(root, "other") }, /is the orchestrator of [^ ]*\/atlas\. Release/);
});

test("an orchestrator closes a settled request or question without a word to its sender, and nothing else", async t => {
  const { daemon, rows, repository, session } = await mailboxSessions(t);
  const { folder } = repository("app"), role = `orchestrator:${folder}`, elsewhere = repository("other").folder;
  const [before, lead, other, worker] = [await session(folder), await session(folder), await session(elsewhere), await session(folder)];
  const send = async (who: typeof lead, to: string, kind: string, body: string, inReplyTo?: string): Promise<string> =>
    (await who.call("send_to_session", { provider: "claude", sessionId: to, kind, body, inReplyTo })).messageId;
  const open = async (who: typeof lead) => (await who.call("read_open_messages")).messages.map((message: { body: string }) => message.body);
  const closures = () => rows("SELECT id, session FROM closed_messages ORDER BY closed_at, rowid");

  // To the role before this session held it, to the session before it claimed, and while nobody held the role.
  await before.call("claim_orchestrator", { repository: folder });
  await other.call("claim_orchestrator", { repository: elsewhere });
  const asked = await send(worker, role, "request", "To the role"), direct = await send(worker, lead.id, "question", "To the session");
  await lead.refused("close_message", { messageId: direct }, /Only an orchestrator can close/);
  await before.call("release_orchestrator", { handover: "Notes" });
  const waited = await send(worker, role, "question", "Waited");
  await lead.call("claim_orchestrator", { repository: folder });
  await lead.refused("close_message", { messageId: waited }, /read_open_messages first/);
  assert.deepEqual(await open(lead), ["Notes", "To the role", "To the session", "Waited"]);

  // A word that leaves it open does not hide that it was closed this way.
  await send(lead, worker.id, "wait", "Later", asked);
  daemon.requests.splice(0);
  const messages = rows("SELECT id FROM session_messages").length;
  for (const messageId of [asked.toUpperCase(), asked, direct, waited]) assert.deepEqual(await lead.call("close_message", { messageId }), { messageId: messageId.toLowerCase(), closed: true });
  assert.deepEqual(await open(lead), ["Notes"]);
  assert.deepEqual(closures(), [asked, direct, waited].map(id => ({ id, session: lead.address })));
  assert.deepEqual([daemon.requests.length, rows("SELECT id FROM session_messages").length], [0, messages], "nothing is sent");

  // Who may not, and what not.
  const question = await send(worker, role, "question", "Still open"), theirs = await send(worker, `orchestrator:${elsewhere}`, "question", "Theirs"), toWorker = await send(lead, worker.id, "question", "To the worker");
  for (const who of [worker, before]) await who.refused("close_message", { messageId: question }, /Only an orchestrator can close/);
  await other.refused("close_message", { messageId: question }, /to another session or orchestrator/);
  for (const messageId of [theirs, toWorker]) await lead.refused("close_message", { messageId }, /to another session or orchestrator/);
  await lead.refused("close_message", { messageId: randomUUID() }, /no message with this ID/);
  const [{ id: handover }] = rows("SELECT handover AS id FROM orchestrators WHERE project = ?", folder);
  await lead.refused("close_message", { messageId: handover }, /this is a note/);
  for (const kind of ["hand-back", "brief", "findings"]) await lead.refused("close_message", { messageId: await send(worker, role, kind, kind) }, /closes with its next step/);
  assert.deepEqual(await open(lead), ["Notes", "Still open", "hand-back", "brief"]);

  // One that was answered counts as answered.
  await send(lead, worker.id, "answer", "Yes", question);
  await lead.call("close_message", { messageId: question });
  assert.equal(closures().length, 3);
});
