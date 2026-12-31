import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { MailboxState } from "../src/mailbox-log.ts";
import { createProjectAsks, type AskPress, type AskStep, type AskView } from "../src/project-asks.ts";
import { ProjectAsks } from "../src/store.ts";

const why = "Its schema must change too.";

/** An asking session of Repo that needs Ledger, whose orchestrator is another, over a saved record. */
function world(t: TestContext, agent = "claude") {
  const dir = mkdtempSync(join(tmpdir(), "project-asks-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const session = `${agent}:${randomUUID()}`, lead = `${agent}:${randomUUID()}`, queue = new Set<string>(), sent: { to: string; requestId: string }[] = [];
  const log: MailboxState = { messages: [], reports: new Map(), questions: [], orchestrators: new Map([["/srv/ledger", lead]]), formerOrchestrators: new Set() };
  const projects = ["/srv/repo", "laptop:/srv/far"].map((path) => ({ path, folder: path }));
  const need = (project = "ledger", because = why) => log.reports.set(session, { at: 5, done: [], next: [], decided: [], reviewing: [], needsProject: { project, why: because } });
  let store: ProjectAsks, asks: ReturnType<typeof createProjectAsks>, readable = true;
  const start = () => { store = new ProjectAsks(dir); asks = createProjectAsks({ store, mailbox: { read: () => readable ? log : { unavailable: "Unreadable." } }, projects: async () => projects, queued: (_, id) => queue.has(id), sameRequest: (side) => side.startsWith("antigravity:") }); };
  start();
  need();
  const of = () => asks.of(session, log, projects, { own: "/srv/repo" }), one = (): AskView => { const [view, ...rest] = of(); assert.equal(rest.length, 0); return view!; };
  return { dir, session, lead, log, need, start, queue, sent, unreadable: () => { readable = false; },
    file: join(dir, "project-asks.json"),
    of, one, possible: () => asks.possible(session, log, projects, { own: "/srv/repo" }),
    covers: (question: { text: string; at: number; choices: string[]; files?: never[] }) => asks.covers(session, question, of()),
    press(step: AskStep, to: string, end: () => any = () => ({ kind: "sent" }), view: AskPress | AskView = one(), instead = false) {
      const { id, rev } = view, own = typeof view.own === "object" ? view.own : undefined;
      return asks.press({ id, rev, session, own }, step, to, async (requestId, delivered) => { sent.push({ to, requestId }); const how = await end(); if (how.kind === "sent") delivered(); else if (how.late) how.late(delivered); return how; }, instead);
    },
    settle: (action: "arrived" | "missed" | "dismiss", { id, rev }: AskView) => asks.settle({ id, rev, session }, action) };
}

test("an ask goes to the orchestrator, then to the asking session, and never comes back", async (t) => {
  const it = world(t);
  assert.deepEqual(it.one().offers, ["ask", "keep", "dismiss"]);
  assert.deepEqual([it.one().project, it.one().holder, it.one().at], ["/srv/ledger", it.lead, 5]);
  assert.ok("sent" in await it.press("ask", it.lead));
  it.start();
  assert.deepEqual([it.one().step, it.one().how, it.one().offers], ["tell", "open", ["tell", "dismiss"]]);
  it.log.reports.clear();
  assert.equal(it.one().step, "tell", "a half-finished ask outlives its status");
  assert.ok("sent" in await it.press("tell", it.session));
  it.need();
  assert.deepEqual([it.of(), it.sent.map(({ to }) => to)], [[], [it.lead, it.session]]);
  it.start();
  assert.deepEqual(it.of(), []);
  it.need("ledger", "In other words.");
  assert.ok(it.one().askedBefore);
});

test("a press counts once, and only for what the user saw", async (t) => {
  const it = world(t), seen = it.one();
  const both = await Promise.all([it.press("ask", it.lead, undefined, seen), it.press("ask", it.lead, undefined, seen)]);
  assert.deepEqual([both.filter((end) => "sent" in end).length, it.sent.length], [1, 1]);
  for (const refused of [await it.press("ask", it.lead, undefined, seen), await it.press("ask", it.lead), await it.press("tell", it.lead)]) assert.ok("refused" in refused);
  assert.equal(it.sent.length, 1);
  const other = world(t);
  assert.ok("refused" in await other.press("ask", other.session), "only the orchestrator is asked");
  const old = other.one();
  other.need("ledger", "Something else.");
  assert.ok("refused" in await other.press("ask", other.lead, undefined, old), "the status says something else now");
  other.unreadable();
  assert.deepEqual(await other.press("ask", other.lead), { refused: "Unreadable. Nothing was sent.", why: "unreadable" });
  assert.equal(other.sent.length, 0);
});

test("a refused message may go again under its own request; one of unknown outcome only after the user said so", async (t) => {
  const it = world(t);
  await it.press("ask", it.lead, () => ({ kind: "refused", reason: "Gone" }));
  assert.deepEqual([it.one().how, it.one().reason, it.one().offers], ["refused", "Gone", ["ask", "keep", "dismiss"]]);
  await it.press("ask", it.lead, () => ({ kind: "unconfirmed", reason: "No answer" }));
  assert.equal(it.sent[0]!.requestId, it.sent[1]!.requestId);
  assert.deepEqual(it.one().offers, ["arrived", "missed"]);
  assert.ok("refused" in await it.press("ask", it.lead));
  await it.settle("missed", it.one());
  assert.equal(it.sent.length, 2, "what the user says sends nothing");
  await assert.rejects(it.press("ask", it.lead, () => { throw new Error("Broken"); }));
  assert.notEqual(it.sent[2]!.requestId, it.sent[1]!.requestId);
  assert.equal(it.one().how, "unconfirmed");
  await it.settle("arrived", it.one());
  assert.deepEqual([it.one().step, it.one().how], ["tell", "open"]);
  await it.press("tell", it.session, () => ({ kind: "refused", reason: "Gone" }));
  assert.deepEqual([it.one().step, it.one().offers], ["tell", ["tell", "dismiss"]]);

  const agy = world(t, "antigravity");
  await agy.press("ask", agy.lead, () => ({ kind: "unconfirmed", reason: "No answer" }));
  await agy.settle("missed", agy.one());
  await agy.press("ask", agy.lead);
  assert.equal(agy.sent[0]!.requestId, agy.sent[1]!.requestId, "agy tells a retry by its request");
});

test("a stop of the app during a send leaves its outcome unknown, and nothing goes when the state cannot be saved or read", async (t) => {
  const it = world(t);
  void it.press("ask", it.lead, () => new Promise(() => {}));
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual([it.one().how, it.one().offers], ["sending", []]);
  it.start();
  assert.deepEqual([it.one().how, it.one().offers], ["unconfirmed", ["arrived", "missed"]]);
  assert.equal(JSON.parse(readFileSync(it.file, "utf8")).length, 1);
  writeFileSync(it.file, "{");
  it.start();
  assert.deepEqual([await it.press("ask", it.lead), it.sent.length], [{ refused: "The saved requests to other projects could not be read. Repair or remove project-asks.json in this app’s data folder. Nothing was sent.", why: "unsaved" }, 1]);
  assert.equal(readFileSync(it.file, "utf8"), "{");
});

test("a message in the queue is on its way until it arrives, however late, or leaves the queue", async (t) => {
  const it = world(t, "antigravity");
  let arrive = () => {};
  await it.press("ask", it.lead, () => ({ kind: "queued", late: (delivered: () => void) => { arrive = delivered; } }));
  assert.equal(it.one().how, "unconfirmed");
  it.queue.add(it.sent[0]!.requestId);
  assert.deepEqual([it.one().how, it.one().offers], ["queued", []]);
  arrive();
  assert.deepEqual([it.one().step, it.one().how], ["tell", "open"]);
  await it.press("tell", it.session);
  arrive();
  assert.deepEqual(it.of(), []);
});

test("a project is found only by its full path or its folder's name", async (t) => {
  const it = world(t), found = (project: string) => { it.need(project); const { problem, project: path, offers } = it.one(); return [problem, path, offers.includes("ask")]; };
  assert.deepEqual(found("/srv/ledger"), [undefined, "/srv/ledger", true]);
  assert.deepEqual(found("/srv/ledger/"), [undefined, "/srv/ledger", true]);
  for (const none of ["Ledger", "srv/ledger", "/srv/ledger/x", "../ledger", "far", "ledger or atlas"]) assert.deepEqual(found(none), ["unknown", undefined, false]);
  assert.deepEqual(found("repo"), ["own", "/srv/repo", false]);
  it.log.orchestrators.set("/opt/ledger", undefined);
  assert.deepEqual(found("ledger"), ["several", undefined, false]);
  assert.deepEqual(found("/opt/ledger"), ["no-orchestrator", "/opt/ledger", false]);
  assert.ok("refused" in await it.press("ask", it.lead));
  await it.press("keep", it.session);
  assert.deepEqual([it.of(), it.sent.length], [[], 1]);
});

test("the user's own words ask a project once at a time, and are never told to stay", async (t) => {
  const it = world(t);
  it.log.reports.clear();
  const own = (project = "/srv/ledger") => ({ id: randomUUID(), session: it.session, rev: 0, own: { project, why: "Please publish it." } });
  assert.ok("refused" in await it.press("ask", it.lead, undefined, own("/srv/nowhere")));
  assert.ok("refused" in await it.press("keep", it.session, undefined, own()));
  await it.press("ask", it.lead, undefined, own());
  assert.deepEqual([it.one().step, it.one().why], ["tell", "Please publish it."]);
  assert.ok("refused" in await it.press("ask", it.lead, undefined, own()));
  it.need();
  assert.equal(it.one().why, "Please publish it.", "the need waits for the ask that is not over");
  await it.settle("dismiss", it.one());
  assert.equal(it.one().why, why);
});

test("the user's own words never go twice to a project whose orchestrator has them, and the message box says so first", async (t) => {
  const it = world(t), own = (why = "Please publish it.") => ({ id: randomUUID(), session: it.session, rev: 0, own: { project: "/srv/ledger", why } });
  const possible = () => it.possible().find(({ project }) => project === "/srv/ledger")!;
  it.log.reports.clear();
  // Two tabs hold the form open, each with its own id.
  const [first, second] = [own(), own()];
  assert.equal(possible().askedBefore, undefined);
  await it.press("ask", it.lead, () => ({ kind: "refused", reason: "Gone" }), first);
  await it.settle("dismiss", it.one());
  assert.equal(possible().askedBefore, undefined, "that one never went");
  await it.press("ask", it.lead, undefined, own());
  await it.press("tell", it.session);
  const refused = await it.press("ask", it.lead, undefined, second);
  assert.ok("refused" in refused && refused.askedBefore && /Nothing was sent.*other words/.test(refused.refused));
  assert.equal(possible().askedBefore, refused.askedBefore);
  assert.deepEqual(it.sent.map(({ to }) => to), [it.lead, it.lead, it.session]);
  // The orchestrator also has one that the user dismissed before the session was told.
  await it.press("ask", it.lead, undefined, own("And its index."));
  await it.settle("dismiss", it.one());
  it.start();
  assert.ok("refused" in await it.press("ask", it.lead, undefined, own("And its index.")));
  assert.ok("sent" in await it.press("ask", it.lead, undefined, own("And its keys.")));
});

test("only a question that is word for word the need counts as the same", async (t) => {
  const it = world(t), same = { text: "Its schema\nmust change too.", at: 5, choices: [] };
  assert.equal(it.covers(same), true);
  for (const other of [{ ...same, text: `${why} Should I drop the old one?` }, { ...same, choices: ["Yes"] }, { ...same, files: [] }]) assert.equal(it.covers(other), false);
  await it.press("keep", it.session);
  assert.equal(it.covers(same), true);
  assert.equal(it.covers({ ...same, at: Date.now() + 1_000 }), false);
  const dismissed = world(t);
  await dismissed.settle("dismiss", dismissed.one());
  assert.equal(dismissed.covers(same), false, "nothing answered it");
  const unknown = world(t);
  unknown.need("nowhere");
  assert.equal(unknown.covers(same), false);
});

test("a message that went stays with the session it went to when the role moves, and the next names the new holder", async (t) => {
  const it = world(t), next = `claude:${randomUUID()}`;
  await it.press("ask", it.lead, () => ({ kind: "unconfirmed", reason: "No answer" }));
  it.log.orchestrators.set("/srv/ledger", next);
  assert.equal(it.one().holder, it.lead, "the chat to look in");
  await it.settle("arrived", it.one());
  assert.deepEqual([it.one().step, it.one().holder], ["tell", next]);
});

test("a late word about one message never counts for another, nor for the same to another session", async (t) => {
  const it = world(t, "antigravity"), next = `antigravity:${randomUUID()}`, late: (() => void)[] = [];
  const lost = () => ({ kind: "unconfirmed", reason: "No answer", late: (delivered: () => void) => late.push(delivered) }), refused = () => ({ kind: "refused", reason: "Gone" });
  await it.press("keep", it.session, lost);
  await it.settle("missed", it.one());
  await it.press("ask", it.lead, refused);
  late[0]!();
  assert.deepEqual([it.one().step, it.one().how], ["ask", "refused"]);
  await it.press("ask", it.lead, lost);
  await it.settle("missed", it.one());
  it.log.orchestrators.set("/srv/ledger", next);
  await it.press("ask", next, refused);
  late[1]!();
  assert.deepEqual([it.one().step, it.one().how], ["ask", "refused"]);
  assert.equal(new Set(it.sent.map(({ requestId }) => requestId)).size, 3);
});

test("a message that went counts although saving it failed", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async (t) => {
  const it = world(t), seen = it.one();
  await it.press("ask", it.lead, () => { chmodSync(it.dir, 0o500); return { kind: "sent" }; });
  chmodSync(it.dir, 0o700);
  assert.equal(it.one().step, "tell");
  assert.ok("refused" in await it.press("ask", it.lead, undefined, seen));
  it.start();
  assert.equal(it.one().how, "unconfirmed", "after a restart nobody can say");
  assert.equal(it.sent.length, 1);
});

test("a project whose Git data is in a folder of its own is named by its working folder, and an earlier ask of it still counts", (t) => {
  const w = world(t), git = "/srv/atlas/.git-local", projects = [{ path: "/srv/repo", folder: "/srv/repo" }, { path: git, folder: "/srv/atlas" }];
  const asks = createProjectAsks({ store: new ProjectAsks(w.dir), mailbox: { read: () => w.log }, projects: async () => projects, queued: () => false, sameRequest: () => false });
  w.log.orchestrators.set(git, w.lead);
  const asked = (project: string) => { w.need(project); return asks.of(w.session, w.log, projects)[0]!; };
  w.log.orchestrators.set("/srv/atlas", undefined); // from before its Git data moved
  for (const name of ["atlas", "/srv/atlas", "/srv/atlas/", git, ".git-local"]) assert.deepEqual([asked(name).project, asked(name).holder, asked(name).problem], [git, w.lead, undefined], name);
  assert.equal(asks.of(w.session, w.log, projects, { own: git })[0]!.problem, "own");
  assert.deepEqual(asks.possible(w.session, w.log, projects, { own: "/srv/repo" }).map(({ project, named }) => [project, named]), [[git, "atlas"], ["/srv/ledger", "ledger"]]);
});

test("the asking session's message goes to another only where the caller found that one gets it, and the ask keeps who did", async (t) => {
  const it = world(t), other = `claude:${randomUUID()}`, lost = () => ({ kind: "unconfirmed", reason: "No answer" });
  assert.ok("refused" in await it.press("keep", other));
  await it.press("ask", it.lead);
  await it.press("tell", other, lost, it.one(), true);
  assert.deepEqual([it.one().how, it.one().toldTo, it.one().offers], ["unconfirmed", other, ["arrived", "missed"]]);
  it.start();
  assert.equal(it.one().toldTo, other);
  await it.settle("missed", it.one());
  await it.press("tell", it.session);
  assert.deepEqual([it.of(), it.sent.map(({ to }) => to)], [[], [it.lead, other, it.session]]);
  assert.equal(new Set(it.sent.map(({ requestId }) => requestId)).size, 3);
});
