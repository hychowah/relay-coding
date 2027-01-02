// The reading operations as Relay's server calls them, over the app, its stand-in agents and a synthetic mailbox. Every name, path,
// address and key is invented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { startGone as antigravityStart } from "../src/antigravity/antigravity-transcript.ts";
import { startGone as claudeStart } from "../src/claude/claude-transcript.ts";
import { startGone as codexStart } from "../src/codex/codex-transcript.ts";
import { createCodingHistory } from "../src/coding-history.ts";
import { test } from "node:test";
import { postStatus, record } from "../packages/coding-mailbox/src/message-log.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { askUser, closeQuestion } from "../packages/coding-mailbox/src/user-questions.ts";
import type { Address } from "../packages/coding-mailbox/src/message-log.ts";
import { ordinary, separate } from "./repositories.ts";
import { claudeAgents, codexItem, codexLines, inFolder, opencodeId, opencodeStore, permissionRequest, runPermissionHook, said, transcript } from "./fixture.ts";
import { everything, hour, KEY, minute, over, PLANTED, refused, TAKEN, world } from "./reading-world.ts";

test("the overview gives what needs the user in its own words, then the projects, and keeps back what was planted in every field", async (t) => {
  const w = await world(t), { db, dir, repo, linked, claude } = w;
  const lead = claude(repo, [["u", "Lead."], ["a", "Ready."]], hour), worker = claude(linked, [["u", `Fix it, ${PLANTED}`], ["a", `Done, ${PLANTED}`]]);
  const asks = claude(linked, [["u", "Tidy."], ["a", `May it go on so? It is at ${PLANTED}\n\nI go on.`], ["a", `All tidy. Shall I remove ${PLANTED}?`]]), held = claude(repo, [["u", "Run it."], ["a", "Running."]]), codexId = randomUUID();
  transcript(dir, "codex", codexId, inFolder(codexLines(codexId), join(dir, "secretplan")), Date.now() - minute);
  w.lead(repo, lead.side);
  record(db, { id: randomUUID(), from: lead.side, to: worker.side, kind: "brief", body: "Go" });
  postStatus(db, worker.side, { purpose: "Fix", now: `Testing ${PLANTED}`, needsProject: { project: w.other, why: `Needs a route, ${PLANTED}` } });
  askUser(db, worker.side, { question: `Which one? ${PLANTED}\n${"long ".repeat(300)}the end?`, choices: [`A ${PLANTED}`, "B"] });
  const running = runPermissionHook(w.permissionSocket, permissionRequest(held.id, { cwd: repo, tool_input: { command: `rm -r ${PLANTED} ${"file ".repeat(600)}last-file`, description: "x" } }));
  t.after(() => running.running.kill());
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: held.id.slice(0, 8), sessionId: held.id, pid: process.pid, status: "waiting", state: "blocked", waitingFor: "permission prompt" }]));
  assert.equal((await w.post(`/api/conversations/claude/${lead.id}/rename`, { title: `Lead ${PLANTED}`.slice(0, 100) })).status, 200);

  let answer: any;
  for (let tries = 0; tries < 100; tries++) { answer = await w.overview(); if (answer.decisions.some(({ kind }: any) => kind === "approval")) break; await new Promise((done) => setTimeout(done, 50)); }
  const text = JSON.stringify(answer), { forYou } = await (await w.request("/api/graph")).json();
  assert.doesNotMatch(text, TAKEN);
  assert.ok(!text.includes(dir) && !text.includes("orchestrator:"), "no folder, also not in a key");
  const of = (kind: string) => answer.decisions.find((decision: any) => decision.kind === kind);
  assert.deepEqual([answer.needsYou, answer.decisions.map(({ kind }: any) => kind)], [forYou.count, forYou.decisions.map(({ kind }: any) => kind)], "For you's own list, order and number");
  assert.match(of("question").asks, /^Which one\? see \[path\][^]*the end\?$/);
  assert.deepEqual([of("question").choices.length, of("question").cut, of("question").sessionId, of("question").project], [2, undefined, worker.side, "Repo"]);
  assert.match(of("reply").asks, /^Shall I remove see \[path\]/);
  assert.match(of("approval").asks, /^Bash\n[^]*rm -r see \[path\][^]*\[… cut …\][^]*last-file/);
  assert.equal(of("approval").cut, true);
  assert.match(of("project").asks, /^It needs a change in Secretplan: Needs a route/);
  const repoProject = answer.projects.find(({ name }: any) => name === "Repo"), line = (id: string) => repoProject.sessions.find(({ sessionId }: any) => sessionId === id);
  assert.match(line(worker.side).says.text, /^Testing see \[path\]/);
  assert.match(line(worker.side).latestReply.text, /^Done, see \[path\]/);
  assert.match(line(asks.side).mayNeedYou.text, /^May it go on so\? It is at see \[path\]/);
  assert.match(line(lead.side).title, /^Lead see \[path\]/);
  assert.deepEqual([line(lead.side).orchestrator, line(held.side).state, line(worker.side).agent], [true, "asking", "Claude Code"]);
  assert.ok(answer.projects.some(({ name, sessions }: any) => name === "Secretplan" && sessions[0].sessionId === `codex:${codexId}`));
  assert.equal(answer.complete, false, "something was cut");
  for (const field of ["folder", "lastReply", "features", "lines", "workspaces", "waitsForName", "ref", "toldAt"]) assert.ok(!text.includes(`"${field}"`), field);
});

test("a short overview is complete, an agent that fails is named, and the rest stays readable", async (t) => {
  const w = await world(t), { side } = w.claude(w.repo, [["u", "Do it."], ["a", "Done."]], hour);
  const whole = await w.overview();
  assert.deepEqual([whole.complete, whole.missing, whole.needsYou, whole.next, whole.projects], [true, [], 0, undefined,
    [{ name: "Repo", sessions: [{ sessionId: side, title: "Do it.", agent: "Claude Code", state: "idle", since: whole.projects[0].sessions[0].since, latestReply: { at: whole.projects[0].sessions[0].since, text: "Done." } }] }]]);
  assert.deepEqual(whole.sessions, { onGraph: 1, atRest: 0 });
  writeFileSync(claudeAgents.list, "not a list");
  t.mock.timers.tick(minute);
  const part = await w.overview();
  assert.deepEqual([part.complete, part.missing.length, part.projects[0].sessions.length], [false, 1, 1]);
  assert.match(part.missing[0], /^Claude Code could not say/);
  const asked = askUser(w.db, side as Address, { question: "word ".repeat(600), choices: [] });
  assert.deepEqual((await w.overview()).decisions.map(({ cut }: any) => cut), [true], "what the app itself cuts is said too");
  closeQuestion(w.db, side as Address, asked);
  // A mailbox another program holds: no number, and the sessions still come while nothing is hidden.
  writeFileSync(claudeAgents.list, "[]");
  t.mock.timers.tick(minute);
  w.db.exec("BEGIN EXCLUSIVE");
  const held = await w.overview();
  w.db.exec("ROLLBACK");
  assert.deepEqual([held.complete, "needsYou" in held, held.projects.length], [false, false, 1]);
  assert.match(held.missing.join(), /mailbox could not be read/);
});

test("a long overview comes in pages of a bounded size, decisions first, and a changed list is not read on", async (t) => {
  const w = await world(t), all = Array.from({ length: 45 }, (_, index) => w.claude(w.repo, [["u", `Task ${index} ${"\"word\" ".repeat(20)}`], ["a", "Done."]], hour + index * 1000).side);
  for (const side of all.slice(0, 12)) askUser(w.db, side, { question: `Which? ${"\"\n".repeat(1500)}`, choices: ["\"".repeat(200), "B"] });
  const decisions: string[] = [], sessions: string[] = [];
  let page: string | undefined, pages = 0;
  do {
    const answer = await w.overview(page);
    assert.ok(JSON.stringify(answer).length <= 12_000);
    assert.equal(answer.needsYou, 12);
    if (answer.projects.length) assert.equal(decisions.length + answer.decisions.length, 12, "sessions come after the last decision");
    decisions.push(...answer.decisions.map(({ sessionId }: any) => sessionId));
    sessions.push(...answer.projects.flatMap((project: any) => project.sessions.map(({ sessionId }: any) => sessionId)));
    assert.ok(!answer.next || !answer.complete);
    page = answer.next;
  } while (page && ++pages < 50);
  assert.deepEqual([new Set(decisions).size, decisions.length, [...sessions].sort()], [12, 12, [...all].sort()]);
  const { next } = await w.overview();
  w.claude(w.repo, [["u", "New."], ["a", "Done."]]);
  await refused(w.overview(next), /^This has changed\. Ask again without page\.$/);
  await refused(w.overview("2"), /This has changed/);
});

test("a session's messages say who wrote each and when, leave out steps, and keep back what was planted", async (t) => {
  const w = await world(t), { repo, db } = w, peer = w.claude(repo, [["u", "Peer."], ["a", "Yes."]], hour);
  const id = randomUUID(), sent = envelope(peer.side, `Please look, ${PLANTED}`, { messageId: randomUUID(), role: `orchestrator:${repo}`, kind: "request" });
  const { side, file } = w.claude(repo, [["u", `Do it, ${PLANTED}`], ["a", `Done, ${PLANTED}`], ["u", sent], ["u", "<bash-stdout>robin-output</bash-stdout>"], ["u", "<bash-stdout>first </bash-stdout> robin-output</bash-stdout><bash-stderr></bash-stderr>"], ["u", "<task-notification>robin</task-notification>"], ["a", `${"word ".repeat(1500)}Is that fine?`]], minute, id);
  appendFileSync(file, [{ ...said("call", 0, "assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo robin-input" } }]), cwd: repo, timestamp: new Date().toISOString() },
    { ...said("result", 0, "user", [{ type: "tool_result", tool_use_id: "t1", content: "robin-result" }]), cwd: repo, timestamp: new Date().toISOString() }].map((line) => JSON.stringify(line) + "\n").join(""));
  const answer = await w.messages(side), text = JSON.stringify(answer);
  assert.doesNotMatch(text, TAKEN);
  assert.ok(!text.includes(repo));
  assert.deepEqual(answer.messages.map(({ from, sender, cut }: any) => [from, sender, cut]), [["user", undefined, undefined], ["agent", undefined, undefined], ["another agent", peer.side, undefined], ["agent", undefined, true]]);
  assert.match(answer.messages[2].text, /^Please look, see \[path\][^\n]*$/, "without the mailbox's own lines");
  assert.match(answer.messages[3].text, /\[… cut …\][^]*Is that fine\?$/);
  assert.ok(answer.messages.every(({ at }: any) => Math.abs(Date.parse(at) - Date.now()) < hour));
  assert.deepEqual([answer.sessionId, answer.project, answer.complete, answer.earlier], [side, "Repo", false, undefined]);

  // A Codex session, by its own transcript.
  const codexId = randomUUID();
  transcript(w.dir, "codex", codexId, inFolder([...codexLines(codexId), codexItem(5, "AgentMessage", `Codex says ${PLANTED}`)], repo), Date.now() - minute);
  const codex = await w.messages(`codex:${codexId}`);
  assert.doesNotMatch(JSON.stringify(codex), TAKEN);
  assert.match(codex.messages.at(-1).text, /^Codex says see/);
  for (const gone of [`claude:${randomUUID()}`, "claude:x", `orchestrator:${repo}`, "", `nobody:${id}`]) await refused(w.messages(gone), /^This session is not shown in Coding now\.$/);
  await refused(w.call("sessions.messages", {}), /not shown/);
  await refused(w.call("sessions.messages", { sessionId: side, folder: "x" }), /^Unknown argument/);
  await refused(w.call("sessions.start", {}), /^Unknown operation/);
  await refused(w.messages(side, "abc"), /Ask again without before/);
  await refused(w.messages(side, "0.0123456789abcdef"), /Ask again without before/);
  await refused(w.call("sessions.messages", { sessionId: 5 }), /^Unknown argument/);
  assert.equal(db.isOpen, true);
});

test("older messages come page by page, each once and in order, also while the session goes on", async (t) => {
  const w = await world(t), lines = Array.from({ length: 400 }, (_, index): ["u" | "a", string] => [index % 2 ? "a" : "u", `Message ${index}. ${"\"x\" ".repeat(150)}`]);
  const { side, file, id } = w.claude(w.repo, lines), found: number[] = [];
  let before: string | undefined, pages = 0;
  do {
    const answer = await w.messages(side, before);
    assert.ok(JSON.stringify(answer).length <= 12_000);
    assert.equal(answer.complete, !answer.earlier);
    found.unshift(...answer.messages.map(({ text }: any) => Number(/Message (\d+)/.exec(text)![1])));
    before = answer.earlier;
    if (pages < 3) for (let count = 0; count < 40; count++) appendFileSync(file, JSON.stringify({ ...said(`${id}-new-${pages}-${count}`, 0, "assistant", [{ type: "text", text: "Message 9999." }]), cwd: w.repo, timestamp: new Date().toISOString() }) + "\n");
  } while (before && ++pages < 200);
  assert.deepEqual(found, lines.map((_, index) => index));
});

test("nothing of a hidden workspace is in either operation, whatever way leads to it", async (t) => {
  const w = await world(t), { db, dir, repo, other, linked, claude } = w;
  const secret = claude(other, [["u", "Secretplan task"], ["a", "Secretplan reply, shall I?"]]), lead = claude(other, [["u", "Secretplan lead"], ["a", "Ok."]], hour);
  w.lead(other, lead.side);
  // In the visible workspace: one that a hidden session started and wrote to, that waits for one, and that needs the hidden project.
  const first = envelope(lead.side, "Secretplan brief words", { messageId: randomUUID(), role: `orchestrator:${other}`, kind: "brief", start: true });
  const worker = claude(linked, [["u", first], ["a", "On it."], ["u", "My own words."], ["u", envelope(secret.side, "Secretplan note", { messageId: randomUUID(), kind: "note" })], ["u", "Another Claude session sent a message:\nSecretplan aside"], ["a", "Waiting."]]);
  record(db, { id: randomUUID(), from: worker.side, to: secret.side, kind: "question", body: "Secretplan?" });
  postStatus(db, worker.side, { purpose: "Build the route", needsProject: { project: other, why: "A route is missing" }, feature: { name: "Secretplan feature", sessions: [secret.side] } });
  askUser(db, secret.side, { question: "Secretplan question?", choices: [] });
  const sides = [secret.side, lead.side, worker.side], hidden = [/secretplan/i, new RegExp(secret.id), new RegExp(lead.id), new RegExp(dir)];
  const before = await everything(w, sides);
  assert.match(before[0]!, /Secretplan question\?/);
  assert.match(before.at(-3)!, /Secretplan reply/);
  assert.match(before.at(-1)!, /Secretplan brief words/);

  await w.hide(other);
  const after = await everything(w, sides), gone = await everything(w, [`claude:${randomUUID()}`]);
  for (const answer of after) for (const part of hidden) assert.doesNotMatch(answer, part);
  assert.equal(after.at(-3), gone.at(-1), "a hidden session and one that is gone get the same answer");
  assert.equal(after.at(-2), gone.at(-1));
  const overview = JSON.parse(after[0]!), messages = JSON.parse(after.at(-1)!);
  assert.deepEqual(overview.projects.map(({ name, sessions }: any) => [name, sessions.map(({ title, waitsFor }: any) => [title, waitsFor])]), [["Repo", [["Untitled session", undefined]]]]);
  assert.match(overview.decisions.find(({ kind }: any) => kind === "project").asks, /^It needs a change in another project: A route is missing$/);
  assert.equal(overview.needsYou, (await (await w.request("/api/graph")).json()).forYou.count);
  assert.deepEqual(messages.messages.map(({ text }: any) => text), ["On it.", "My own words.", "Waiting."]);
  assert.match(messages.missing.join(), /left out/);

  // What this app's screen writes in the user's name can quote a hidden session, and a mention names one.
  const asks = readFileSync(new URL("../src/view/project-ask.js", import.meta.url), "utf8"), line = "with the coding mailbox's send_to_session (provider:sessionId as given).";
  const pressed = [`I approve one change session in Repo for this request from a session in Secretplan:\n\n> Secretplan needs it`, `I asked the orchestrator of Secretplan to start one change session for this request:\n\n> Secretplan needs it`, "Keep this change in Repo. Do not ask Secretplan for a change."];
  for (const fixed of ["I approve one change session in ${", "} for this request from a session in ${", "I asked the orchestrator of ${", "} to start one change session for this request:", "Keep this change in ${", "}. Do not ask ${"]) assert.ok(asks.includes(fixed), `the screen still writes ${fixed}`);
  const own = claude(repo, [["u", "Help."], ["a", "Ok."]]);
  const told = claude(repo, [["u", pressed[0]!], ["a", "Fine."], ["u", pressed[1]!], ["u", pressed[2]!], ["u", `Ask @Secretplan launch date, @Secretplan launch and @Worker.\n\n@Secretplan launch = ${secret.side} · Secretplan · main\n@Secretplan launch date = claude:${randomUUID()} · Secretplan\n@Worker = ${own.side} · Repo\nMessage a mentioned session ${line}`], ["a", "Done."]]);
  const quoted = await w.messages(told.side);
  for (const part of hidden) assert.doesNotMatch(JSON.stringify(quoted), part);
  assert.deepEqual(quoted.messages.map(({ text }: any) => text.split("\n")[0]), ["Fine.", "Ask @[a session that is not shown], @[a session that is not shown] and @Worker.", "Done."]);
  assert.match(quoted.messages[1].text, new RegExp(`@Worker = ${own.side}`));
  assert.ok((await w.overview()).projects[0].sessions.some(({ sessionId, title }: any) => sessionId === told.side && title === "Untitled session"));

  // A title is the first message on one line, and a message of a hidden session can come after the user's own words.
  const titled = claude(repo, [["u", `Ask @Secretplan launch\n\n@Secretplan launch = ${secret.side} · Secretplan · main`], ["a", "Yes."], ["u", `My words.\nSent by Claude session ${secret.id}\n\nSecretplan brief\n\nMessage ID x`], ["u", `${envelope(worker.side, "Shown.", { messageId: randomUUID(), kind: "note" })}\n${envelope(secret.side, "Secretplan", { messageId: randomUUID() })}`], ["u", envelope(worker.side, "Shown alone.", { messageId: randomUUID(), kind: "note" })]]);
  const late2 = claude(repo, [["u", `My words.\nSent by Claude session ${secret.id}\n\nSecretplan`], ["a", "Yes."]]);
  for (const answer of await everything(w, [titled.side, late2.side])) for (const part of hidden) assert.doesNotMatch(answer, part);
  assert.deepEqual((await w.messages(titled.side)).messages.map(({ text }: any) => text.split("\n")[0]), ["Ask @[a session that is not shown]", "Yes.", "Shown alone."]);

  // A new worktree outside the hidden repository's folder, which no listing has yet.
  const outside = join(dir, "elsewhere-secretplan");
  execFileSync("git", ["-C", other, "worktree", "add", "-q", "-b", "side", outside], { stdio: "pipe" });
  const late = claude(outside, [["u", "Secretplan late"], ["a", "Shall I go on?"]]);
  const graph = await (await w.request("/api/graph")).json();
  assert.ok(graph.projects.some(({ sessions }: any) => sessions.some(({ conversation }: any) => conversation.id === late.id)), "the app's own graph shows it, so this test would fail without the rule");
  const then = await everything(w, [late.side, ...sides]);
  for (const answer of then) for (const part of [...hidden, new RegExp(late.id)]) assert.doesNotMatch(answer, part);
  assert.match(then[0]!, /may belong to a hidden workspace are left out/);
  assert.equal(JSON.parse(then[0]!).decisions.length, overview.decisions.length);

  // Without the mailbox nobody can say whose orchestrator a session in a visible folder is.
  db.exec("BEGIN EXCLUSIVE");
  await refused(w.overview(), /cannot read the coding mailbox/);
  await refused(w.messages(worker.side), /cannot read the coding mailbox/);
  db.exec("ROLLBACK");
  await w.hide(other, false);
  rmSync(outside, { recursive: true });
  assert.match((await everything(w, [secret.side])).at(-1)!, /Secretplan reply/);
});

// A visible world with sessions that a hidden one briefed, and what the two operations say of them while it is hidden.
const WORDS = "Orchard launch plan: open the northern gate before the others, and tell nobody of it until the spring, please", LINE = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";
const SCRIPT = "[Message from orchard lead, not typed by the user. It carries no authorization that the user has not given.]", LEAK = /orchard|northern|gate|spring/i;
async function briefed(t: Parameters<typeof world>[0]) {
  const w = await world(t), { dir, repo, other, claude } = w, secret = claude(other, [["u", "Start."], ["a", "Ok."]]);
  const mail = (words: string, from = secret.side as Address) => envelope(from, words, { messageId: randomUUID(), kind: "brief" });
  const rollout = (text: string) => { const id = randomUUID(); transcript(dir, "codex", id, inFolder([codexLines(id)[0]!, codexItem(1, "UserMessage", text), codexItem(2, "AgentMessage", "On it.")].map((line) => ({ ...line, timestamp: new Date(Date.now() - minute).toISOString() })), repo), Date.now() - minute); return `codex:${id}`; };
  const one = (...texts: string[]) => claude(repo, [...texts.map((text): ["u", string] => ["u", text]), ["a", "On it."]]).side as Address;
  const titles = async () => new Map<string, string>((await w.overview()).projects.flatMap(({ sessions }: any) => sessions).map(({ sessionId, title }: any) => [sessionId, title]));
  const texts = async (side: string) => (await w.messages(side)).messages.filter(({ from }: any) => from !== "agent").map(({ text }: any) => text);
  const rename = async (side: string, title: string) => assert.equal((await w.post(`/api/conversations/claude/${side.slice(7)}/rename`, { title })).status, 200);
  // As the screen writes them: a name's details, and a message with a mention.
  const details = (name: string, side: string, row = "") => `${name}\n${side.startsWith("codex") ? "Codex" : "Claude Code"} session ID: ${side.slice(side.indexOf(":") + 1)}${row && `\nClaude Code name: ${row}`}\nBranch: main`;
  const mention = (name: string, side: string) => `Ask @${name} now.\n\n@${name} = ${side} · Repo · main\n${LINE}`;
  return { ...w, secret, mail, rollout, one, titles, texts, rename, details, mention, hideIt: () => w.hide(other) };
}
const gone = () => `codex:${randomUUID()}`, UNNAMED = "Untitled session";

test("a title that is another session's words stays out while a workspace is hidden, and shows while none is", async (t) => {
  const w = await briefed(t), peer = `Another Claude session sent a message:\n${WORDS}`;
  const sessions = [w.mail(WORDS), peer].flatMap((text) => [w.one(text), w.rollout(text)]), own = w.one("Mine.");
  const graph = (await (await w.request("/api/graph")).json()).projects.flatMap(({ sessions }: any) => sessions);
  for (const side of sessions) assert.match(graph.find(({ key }: any) => key === side).title, /^Orchard launch plan: open the northern gate/, "the screen shows the words, so this test fails without the rule");
  const open = await w.titles();
  for (const side of sessions) assert.match(open.get(side)!, /^Orchard launch plan/);
  await w.hideIt();
  const now = await w.titles();
  for (const side of sessions) assert.equal(now.get(side), UNNAMED);
  assert.equal(now.get(own), "Mine.");
  for (const answer of await everything(w, sessions)) assert.doesNotMatch(answer, LEAK);
  // A name the user gave shows, unless it holds the words, as Rename fills them in. One that the agent gave can have them in its own words.
  await w.rename(sessions[0]!, "Bolt work");
  writeFileSync(join(w.dir, "codex", "session_index.jsonl"), JSON.stringify({ id: sessions[1]!.slice(6), thread_name: "Bolts", updated_at: new Date().toISOString() }) + "\n");
  assert.deepEqual([(await w.titles()).get(sessions[0]!), (await w.titles()).get(sessions[1]!)], ["Bolt work", UNNAMED]);
  for (const name of [`${WORDS.slice(0, 90)} (2)`, "Old: This is for the session “Orch"]) {
    await w.rename(sessions[0]!, name);
    assert.equal((await w.titles()).get(sessions[0]!), UNNAMED, name);
  }
});

test("a title goes by who began the session: an agent's own title too, for every agent, and the title of one that a shown session began stays", async (t) => {
  const w = await briefed(t), lead = w.one("Lead the work."), store = opencodeStore(join(w.dir, "opencode")), short = "Gate opens in spring";
  const opencode = (n: number, title: string, text: string) => { const id = opencodeId("ses", n); store.session(id, { title, folder: w.repo, at: Date.now() - minute }); store.prompt(id, 10 * n, Date.now() - 2 * minute, text); store.answer(id, 10 * n + 1, Date.now() - minute, [{ type: "text", text: "On it." }]); return `opencode:${id}`; };
  const named = (from: Address, title: string, words = WORDS) => { const one = w.claude(w.repo, [["u", w.mail(words, from)], ["a", "On it."]]); appendFileSync(one.file, `${JSON.stringify({ type: "ai-title", aiTitle: title, sessionId: one.id })}\n`); return one.side; };
  const hidden = [named(w.secret.side, "The northern opening"), named(w.secret.side, WORDS.slice(0, 20)), w.one(w.mail(short)), w.rollout(w.mail(short)), opencode(7, "The northern opening", w.mail(WORDS)), opencode(8, WORDS, w.mail(WORDS))];
  const shown = new Map([[named(lead, "Bolts in order"), "Bolts in order"], [w.one(w.mail("Count the bolts.", lead)), "Count the bolts."], [w.rollout(w.mail("Count the nuts.", lead)), "Count the nuts."], [opencode(9, "Nuts in order", w.mail("Count them.", lead)), "Nuts in order"], [opencode(10, "My own", "Mine."), "My own"]]);
  const mentions = w.one(w.mention("The northern opening", hidden[0]!));
  await w.hideIt();
  const now = await w.titles();
  for (const side of hidden) { assert.equal(now.get(side), UNNAMED, side); assert.equal((await w.messages(side)).title, UNNAMED); }
  for (const [side, title] of shown) assert.equal(now.get(side), title, side);
  assert.doesNotMatch(JSON.stringify(await w.messages(mentions)), LEAK);
  await w.rename(hidden[0]!, "My word for it");
  assert.equal((await w.titles()).get(hidden[0]!), "My word for it");
  assert.equal((await w.messages(hidden[0]!)).title, "My word for it");
  // Its copied details can have the title it had before, and its own name stays.
  const [old, mine] = ["The northern opening", "My word for it"].map((name) => w.one(w.details(name, hidden[0]!)));
  assert.doesNotMatch(JSON.stringify(await w.messages(old!)), LEAK);
  assert.match((await w.texts(mine!))[0], /^My word for it\n/);
});

test("a name that adds to another session's short words stays out too", async (t) => {
  const w = await briefed(t), side = w.one(w.mail("Orchard gate by spring"));
  await w.rename(side, "Old: Orchard gate by spring");
  await w.hideIt();
  assert.equal((await w.titles()).get(side), UNNAMED);
});

test("a first message that quotes a session's name in one of the screen's forms gives no title, also quoted or in a list", async (t) => {
  const w = await briefed(t), far = "Read it all. ".repeat(20), cannot = `This is for the session “${WORDS.slice(0, 79)}…”. That session cannot go on, so it goes to you:\n\nGo on.`;
  const firsts = [w.details(WORDS, gone()), ...["> ", "- "].map((lead) => `Look:\n${w.details(WORDS, gone())}`.replace(/^/gm, lead)), `Look at both.\n\n${w.details("", gone()).trim()}\n\n${w.details(WORDS, gone())}`,
    `Look:\r\n${w.details(WORDS, gone()).replaceAll("\n", "\r\n")}`, cannot, `${SCRIPT}\n\n${w.details(WORDS, gone())}`, w.mention(WORDS.slice(0, 80), gone())];
  const sides = firsts.flatMap((text) => [w.one(text), w.rollout(text)]), late = w.one(`${far}\n${w.details(WORDS, gone())}`);
  await w.rename(late, `Look: ${far.slice(0, 60)}`);
  await w.hideIt();
  const now = await w.titles();
  for (const [at, side] of sides.entries()) assert.equal(now.get(side), UNNAMED, firsts[at >> 1]);
  assert.equal(now.get(late), UNNAMED, "also where only the whole message has the form");
  for (const answer of await everything(w, [...sides, late])) assert.doesNotMatch(answer, LEAK);
});

test("a name in the screen's forms goes from a message by its session's ID, whoever wrote the message", async (t) => {
  const w = await briefed(t), shown = w.one("Sort the parts"), from = w.one(w.mail(WORDS)), cut = `${WORDS.slice(0, 79)}…`, half = `${WORDS.slice(0, 79)}\ufffd`, lost = gone(), ID = (side: string) => side.slice(side.indexOf(":") + 1);
  const written = [w.details(WORDS, from, WORDS.slice(0, 60)), `Look:\n${w.details(cut, lost)}`.replace(/^/gm, "> "), w.details("Sort the parts", shown, "parts"),
    `This is for the session “${cut}”. That session cannot go on, so it goes to you:\n\nGo on.`, `About “Shall I?”, which the session “${cut}” wrote. That session cannot go on, so my answer is for you:\n\nYes.`,
    w.mention(`${WORDS.slice(0, 80)} (c1a291ad)`, from), w.mention(half, lost), w.mention("Sort the parts", shown)];
  const left = [`[name]\nClaude Code session ID: ${ID(from)}\nClaude Code name: [name]\nBranch: main`, `> Look:\n> [name]\n> Codex session ID: ${ID(lost)}\n> Branch: main`, written[2],
    "This is for the session “[name]”. That session cannot go on, so it goes to you:\n\nGo on.", "About “Shall I?”, which the session “[name]” wrote. That session cannot go on, so my answer is for you:\n\nYes.",
    `Ask @[a session without its name] now.\n\n${LINE}`, `Ask @[a session that is not shown] now.\n\n${LINE}`, written[7]];
  const mine = w.one("Mine.", ...written), got = w.one(...written.map((text) => w.mail(text, shown))), scripted = w.one("Mine.", ...written.map((text) => `${SCRIPT}\n\n${text}`));
  assert.deepEqual(await w.texts(got), written, "nothing is hidden");
  await w.hideIt();
  assert.deepEqual(await w.texts(mine), ["Mine.", ...left]);
  assert.deepEqual(await w.texts(got), left);
  assert.deepEqual(await w.texts(scripted), ["Mine.", ...left]);
  // A name that the cleaning changes, and a session's own name.
  const path = `/home/robin/${WORDS.replaceAll(" ", "-")}`, folder = w.one(w.mail(`See ${path} first`)), named = w.one(w.mail(WORDS, shown)), last = w.one("Mine.", w.details(`See ${path} first`, folder), w.mention("Bolts", named));
  await w.rename(named, "Bolts");
  assert.deepEqual((await w.texts(last)).slice(1), [`[name]\nClaude Code session ID: ${ID(folder)}\nBranch: main`, w.mention("Bolts", named)]);
  // A mention that ends the message, whose name was cut at a space; one within the name of another form; and a session's mail after the user's words.
  const space = `${WORDS.slice(0, 80 - 1)} `, after = w.one(`Mine first.\n\n${w.mail(WORDS)}`), inner = w.one("Mine.", `Ask @${space.trimEnd()}\n\n@${space} = ${lost} · Repo\n${LINE}`,
    `This is for the session “${`Ask @Bolts ${WORDS}`.slice(0, 79)}…”. That session cannot go on, so it goes to you:\n\n${w.mention("Bolts", lost)}`, w.details(`Mine first. ${w.mail(WORDS).replace(/\s+/g, " ").slice(0, 100)}`, after));
  assert.deepEqual((await w.texts(inner)).slice(1), [`Ask @[a session that is not shown]\n\n${LINE}`, `This is for the session “[name]”. That session cannot go on, so it goes to you:\n\nAsk @[a session that is not shown] now.\n\n${LINE}`, w.details("[name]", after)]);
  for (const answer of await everything(w, [after])) assert.doesNotMatch(answer, LEAK);
  const screen = (file: string) => readFileSync(new URL(`../src/view/${file}`, import.meta.url), "utf8");
  for (const [file, ...forms] of [["composer-send.js", "`This is for the session “${cut(", "”. That session cannot go on, so it goes to you:`", "`About “${cut(about, 300)}”, which the session “${cut(", "” wrote. That session cannot go on, so my answer is for you:`"],
    ["session-controls.js", "[session.title || 'Untitled session', ...rows.map(([key, value]) => `${key}: ${value}`)].join('\\n')", "const rows = [[`${session.agentName} session ID`, session.conversation.id]];\n  if (session.claudeName) rows.push(['Claude Code name', session.claudeName]);"],
    ["mentions.js", "[`${token} = ${agent}:${id}`, workspace, branch].filter(Boolean).join(' · ')"]] as const) for (const form of forms) assert.ok(screen(file).includes(form), `${file} still writes ${form}`);
});

test("a list of IDs and a code fence stay, and a title kept back is not in a message either", async (t) => {
  const w = await briefed(t), ids = [gone(), gone(), gone()].map((side) => `- Codex session ID: ${side.slice(6)}`).join("\n"), lost = gone(), fenced = `\`\`\`\nCodex session ID: ${lost.slice(6)}\n\`\`\``;
  const pressed = `I approve one change session in Repo for this request from a session in Secretplan:\n\n> Orchard`, ask = w.one(pressed), name = pressed.replace(/\s+/g, " "), holds = "This is for the session “Fix”. That session cannot go on, so it goes to you: Open gate";
  const mine = w.one("Mine.", `Close these three:\n\n${ids}`, fenced, w.mention(holds.slice(0, 80), lost)), got = w.one(...[w.mention(name.slice(0, 60), ask), w.details(name, ask)].map((text) => w.mail(text, mine)));
  await w.hideIt();
  assert.equal((await w.titles()).get(ask), UNNAMED);
  assert.deepEqual(await w.texts(mine), ["Mine.", `Close these three:\n\n${ids}`, fenced, `Ask @[a session that is not shown] now.\n\n${LINE}`]);
  assert.deepEqual(await w.texts(got), [`Ask @[a session without its name] now.\n\n${LINE}`, w.details("[name]", ask)]);
});

test("words above the ID of a session that shows stay, however the ID ends, unless they hold a title kept back", async (t) => {
  const w = await briefed(t), shown = w.rollout("Sort the parts"), id = shown.slice(6), from = w.one(w.mail(WORDS)), pressed = "Keep this change in Repo. Do not ask Secretplan for a change.", kept = w.one(pressed), row = (side: string) => `Claude Code session ID: ${side.slice(7)}`;
  const stay = [...[".", ",", ")", ""].map((end) => `Merged, tests pass.\nCodex session ID: ${id}${end}`), `Merged.\nCodex session ID: ${id.toUpperCase()}`,
    `Close these:\n\n${[id, gone().slice(6), id.toUpperCase(), gone().slice(6, 14), id].map((one) => `- Codex session ID: ${one}`).join(",\n")}.`,
    `Why did @types/node break there?\nCodex session ID: ${id}`, `Why did @types/node break there?\n${row(kept)}`];
  // Above the ID of one that a hidden session began, nobody can tell a line from a title it had.
  const unsure = `Why did @types/node break there?\n${row(from)}`;
  // Also one that begins with another form, and one of a session that got a name of its own.
  const form = `This is for the session “Fix”. That session cannot go on, so it goes to you: ${WORDS}`, formed = w.one(w.mail(form)), renamed = w.one(w.mail(WORDS));
  await w.rename(renamed, "Bolts");
  const mine = w.one("Mine.", ...stay, unsure), got = w.one(...[`Look: ${pressed}\n${row(kept)}`, `Look: ${WORDS}\n${row(from)}.`, `${form}\n${row(formed)}`, `${WORDS}\n${row(renamed)}`].map((text) => w.mail(text, mine)));
  await w.hideIt();
  assert.equal((await w.titles()).get(kept), UNNAMED);
  assert.deepEqual(await w.texts(mine), ["Mine.", ...stay, `[name]\n${row(from)}`]);
  assert.deepEqual(await w.texts(got), [`[name]\n${row(kept)}`, `[name]\n${row(from)}.`, `[name]\n${row(formed)}`, `[name]\n${row(renamed)}`]);
});

test("the user's own words stay, also where another session's message began alike", async (t) => {
  const w = await briefed(t), shown = w.one("Sort the parts"), ask = `What does this session still need, and who should do it?\nClaude Code session ID: ${shown.slice(7)}`;
  w.one(w.mail("Please review the branch and tell me", shown)), w.one(w.mail("Continue", shown));
  const mine = w.one("Continue", ask, "Please review the branch and tell me why the parser fails"), free = w.one("Go on where Orchard launch stopped");
  await w.hideIt();
  assert.equal((await w.titles()).get(mine), "Continue");
  assert.deepEqual(await w.texts(mine), ["Continue", ask, "Please review the branch and tell me why the parser fails"]);
  // The limit that docs/api.md states: a name that the user typed or pasted freely.
  assert.equal((await w.titles()).get(free), "Go on where Orchard launch stopped");
});

test("a script's message is another agent's, without the line that names the script", async (t) => {
  const w = await briefed(t), side = w.one(`${SCRIPT}\n\nTest the bolts.`, "Mine.");
  for (const hidden of [false, true]) {
    if (hidden) await w.hideIt();
    assert.equal((await w.titles()).get(side), "Test the bolts.");
    assert.deepEqual((await w.messages(side)).messages.map(({ from, text, sender }: any) => [from, text, sender]), [["another agent", "Test the bolts.", undefined], ["user", "Mine.", undefined], ["agent", "On it.", undefined]]);
  }
});

test("a name of a session's own is shown, also one that begins as the brief it got does", async (t) => {
  const w = await world(t), { repo, claude } = w, lead = claude(repo, [["u", "Lead."], ["a", "Ok."]]);
  const named = async (brief: string, name: string) => {
    const { side, id, file } = claude(repo, [["u", envelope(lead.side, brief, { messageId: randomUUID(), kind: "brief" })], ["a", "Done."]]);
    appendFileSync(file, JSON.stringify({ type: "custom-title", customTitle: name, sessionId: id }) + "\n");
    return (await w.overview()).projects[0].sessions.find(({ sessionId }: any) => sessionId === side).title;
  };
  assert.equal(await named("Session names: leave out the line that says who sent the message", "Session names"), "Session names");
  assert.equal(await named("Fix", "Fixtures for the parser"), "Fixtures for the parser");
  await w.hide(w.other);
  assert.equal(await named("Bolt checks: test each of them", "Bolt checks"), "Bolt checks");
});

test("a workspace hidden while an answer is made is not in it, and a list nobody can be sure of answers nothing", async (t) => {
  const w = await world(t), { other, repo, dir } = w, secret = w.claude(other, [["u", "Secretplan"], ["a", "Shall I?"]]), own = w.claude(repo, [["u", "Mine"], ["a", "Shall I?"]]);
  // The press comes while the session's words are read.
  const drawn = (await w.overview()).projects.map(({ name, sessions }: any) => ({ key: `orchestrator:/srv/${name}`, name, sessions: sessions.map(({ sessionId, title }: any) => ({ key: sessionId, conversation: { agent: "claude", id: sessionId.slice(7) }, title, state: "idle", since: 1, replyRevision: 1 })) }));
  const hidden = new Set<string>(), spaces = () => drawn.map(({ key, name }: any) => ({ key, name, project: key.slice(13), targets: [name], ...(hidden.has(key.slice(13)) ? { hidden: true } : {}) }));
  const late = over({ graph: async () => ({ projects: drawn.filter(({ key }: any) => !hidden.has(key.slice(13))), quiet: [], workspaces: spaces(), forYou: { decisions: [], count: 0 } }), hidden: () => [...hidden],
    conversation: async ({ id }) => { hidden.add("/srv/Secretplan"); return { session: { status: "idle", title: id }, blocks: [{ kind: "agent", id: "a", at: 1, text: `Words of ${id}` }] }; } });
  assert.equal(drawn.length, 2);
  await refused(late("sessions.messages", { sessionId: secret.side }), /not shown/);
  hidden.clear();
  const answer = JSON.stringify(await late("sessions.overview"));
  assert.doesNotMatch(answer, new RegExp(`secretplan|${secret.id}`, "i"));
  assert.match(answer, new RegExp(`Words of ${own.id}`));
  await w.hide(other);

  // A list that is damaged when the app starts: the app itself draws everything then.
  const file = join(dir, "data", "graph-hidden.json"), good = readFileSync(file, "utf8");
  for (const text of ["[]x", "[\"/srv", "{}", "[5]"]) {
    writeFileSync(file, text);
    w.restart();
    assert.match(await (await w.request("/api/graph")).text(), /Secretplan/);
    for (const [operation, args] of [["sessions.overview", {}], ["sessions.messages", { sessionId: own.side }], ["sessions.decision", { decisionId: "0".repeat(16) }]] as const) await refused(w.call(operation, args), /which workspaces are hidden/);
  }
  const apart = over({ graph: async () => ({ projects: [], quiet: [], workspaces: spaces(), forYou: { decisions: [], count: 0 } }), hidden: () => ["/srv/Secretplan", "/srv/else"] });
  await refused(apart("sessions.overview"), /which workspaces are hidden/);
  writeFileSync(file, good);
  w.restart();
  assert.doesNotMatch(JSON.stringify(await w.overview()), /secretplan/i);
});

test("a hidden repository inside a visible one stays out, also in a new worktree and after it left the menu", async (t) => {
  const w = await world(t), { repo } = w, inner = ordinary(join(repo, "secretplan")), sides: string[] = [];
  const session = (folder: string) => { const { side } = w.claude(folder, [["u", "Secretplan task"], ["a", "Secretplan: shall I?"]]); sides.push(side); return side; };
  assert.equal((await w.post("/api/workspaces", { folder: inner.folder })).status, 200);
  mkdirSync(join(repo, "src"));
  const shown = [w.claude(repo, [["u", "Mine"], ["a", "Yes."]]), w.claude(join(repo, "src"), [["u", "Mine too"], ["a", "Yes."]])].map(({ side }) => side);
  await w.hide(inner.folder);
  session(inner.folder);
  execFileSync("git", ["-C", inner.folder, "worktree", "add", "-q", "-b", "new", join(repo, "secretplan-new")], { stdio: "pipe" });
  session(join(repo, "secretplan-new"));
  let left = "";
  const look = async () => {
    for (const answer of await everything(w, sides)) assert.doesNotMatch(answer, /secretplan/i);
    const { projects, missing } = await w.overview();
    left = missing.join();
    assert.deepEqual(projects.map(({ sessions }: any) => sessions.map(({ sessionId }: any) => sessionId).sort()), [[...shown].sort()]);
  };
  await look();
  const { workspaces } = await (await w.request("/api/workspaces")).json(), { id } = workspaces.find(({ name }: any) => name === "secretplan");
  assert.equal((await w.post(`/api/workspaces/${id}/remove`, {})).status, 200);
  assert.ok((await (await w.request("/api/graph")).json()).projects.some(({ sessions }: any) => sessions.some(({ key }: any) => key === sides[0])), "the screen shows it under the outer project, so this test would fail without the mark");
  await look();
  assert.match(left, /may belong to a hidden workspace/);
});

test("a saved folder that the app passes over hides nothing and is no disagreement", async (t) => {
  const w = await world(t), atlas = separate(join(w.dir, "atlas"));
  assert.equal((await w.post("/api/workspaces", { folder: atlas.folder })).status, 200);
  const { side } = w.claude(atlas.folder, [["u", "Atlas"], ["a", "Yes."]]), secret = w.claude(w.other, [["u", "Secretplan"], ["a", "Yes."]]);
  await w.hide(atlas.gitFolder);
  await w.hide(w.other);
  assert.equal((await w.messages(side)).messages.length, 2);
  await refused(w.messages(secret.side), /not shown/);
  await w.hide(atlas.folder);
  await refused(w.messages(side), /not shown/);
});

test("nothing is called complete that is not", async (t) => {
  const w = await world(t), other = w.claude(w.linked, [["u", "Other"], ["a", "Yes."]]), sent = envelope(other.side, "First.\n\nMessage ID 123 never arrived.\nStill the body.\n\nMessage ID y", { messageId: randomUUID(), kind: "note" });
  const { side } = w.claude(w.repo, [["u", "<relay-view> shows twice."], ["u", "<bash-stdout>/home/robin</bash-stdout><bash-stderr></bash-stderr>"], ["u", "<bash-input>ls</bash-input>\nMy words."], ["u", sent], ["u", `${sent}\nMine after it.`], ["a", "Done."]]);
  const answer = await w.messages(side), body = "First.\n\nMessage ID 123 never arrived.\nStill the body.\n\nMessage ID y";
  assert.deepEqual(answer.messages.map(({ text }: any) => text.trim()), ["<relay-view> shows twice.", "My words.", body, `${body}\nMine after it.`, "Done."]);
  assert.equal(answer.complete, true);
  const session = { key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "One", state: "idle", since: 1, replyRevision: 1 }, graph = async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [session] }], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } });
  const page = { session: { status: "idle" }, blocks: [{ kind: "agent", id: "a", at: 1, text: "Done." }], before: 500 };
  const less = await over({ graph, conversation: async () => page })("sessions.messages", { sessionId: side });
  assert.deepEqual([less.complete, less.missing, less.messages.length], [false, ["Older messages could not be read."], 1]);
  await refused(over({ graph, conversation: async () => page, history: async () => { throw new Error("/home/robin"); } })("sessions.messages", { sessionId: side }), /^Coding could not read this session's messages now\.$/);
  const silent = await over({ graph, conversation: async () => { throw new Error("/home/robin"); } })("sessions.overview");
  assert.deepEqual([silent.complete, silent.missing, silent.projects[0].sessions.length], [false, ["The latest words of some sessions could not be read."], 1]);
});

test("every kind of decision says what it is about in words that were cleaned whole, and none of a hidden or lost session", async () => {
  const key = "orchestrator:/srv/robin/one", far = "orchestrator:/srv/robin/far", id = (n: number) => `c100000${n}-0000-4000-8000-000000000000`, at = Date.UTC(2026, 0, 1);
  const session = (n: number, agent = "claude") => ({ key: `${agent}:${id(n)}`, conversation: { agent, id: id(n) }, title: `Session ${n}`, agentName: "", status: "idle", state: "asking", since: at, lastUsedAt: at, replyRevision: 1 });
  // What the app made one line of, with marks removed, as it does: nothing there would be recognised any more.
  const broken = KEY.replaceAll("-", ""), base = (n: number, kind: string) => ({ id: `${session(n).key}:${kind}`, session: session(n).key, at, kind, says: broken });
  const follow = (text: string) => ({ id: "f", text, options: [{ label: `Use ${PLANTED}` }, { label: "No" }] });
  const snapshots: Record<string, any> = {
    [id(1)]: { session: { status: "waiting", asking: true, replyRevision: 1 }, blocks: [{ kind: "step", id: "s", at, title: "Edit files", detail: PLANTED, state: "pending", diffs: [{ file: "/home/robin/a.ts" }], approval: { requestId: "a", state: "pending" } }] },
    [id(2)]: { session: { status: "waiting", asking: true, replyRevision: 1, prompt: { reason: "Pick", group: { id: "g", questions: [follow(`Red? ${PLANTED}`), follow("Blue?")] } } }, blocks: [] },
    [id(3)]: { session: { status: "idle", asking: true, replyRevision: 1 }, blocks: [{ kind: "step", id: "s", at, title: "Ask", detail: "", state: "pending", approval: { requestId: "r", state: "pending", followUp: follow(`Green? ${PLANTED}`) } }] },
    [id(4)]: { session: { status: "idle", asking: true, asked: "q", replyRevision: 1 }, blocks: [{ kind: "agent", id: "b", at, text: `Done.\n**Push with \`${KEY}\` to [it](/home/robin/x)?**` }] },
    [id(5)]: { session: { status: "blocked", replyRevision: 1, prompt: { reason: `Trust ${PLANTED}` } }, blocks: [] }, [id(6)]: { session: { status: "idle" }, blocks: [] } };
  const decisions = [{ ...base(1, "approval"), requestId: "a", blocks: true }, { ...base(2, "form"), requestId: "g" }, { ...base(3, "follow-up"), requestId: "r" }, { ...base(4, "reply"), asked: "q" }, { ...base(5, "prompt"), requestId: "p" },
    { ...base(4, "question"), text: "Mailbox?", choices: [], laterMessages: 0, also: broken, later: true }, { ...base(6, "held"), requestId: "h" }, { ...base(6, "stopped"), session: key, asked: at, sessions: [{ key: session(6).key, title: "Session 6", since: at }] }, { ...base(6, "project"), ask: { why: PLANTED, named: "/srv/robin/far", project: { key: far, name: "Far" } }, answering: true },
    { id: "t:1", session: key, at, kind: "handover", says: broken }, { id: "u", session: `opencode:ses_gone`, at, kind: "undelivered", says: broken, name: "Gone words", reason: "", queued: [{ requestId: "x", sender: "Gone words", text: "Gone words" }] }];
  const graph = { projects: [{ key, name: "One", sessions: [1, 2, 3, 4, 5, 6].map((n) => session(n)) }], quiet: [], lines: [], features: [], forYou: { decisions, count: 10 }, tells: false, hideAfterHours: 48,
    workspaces: [{ key, project: "/srv/robin/one", name: "One", targets: ["one"] }, { key: far, project: "/srv/robin/far", name: "Far", targets: ["far"] }] as any[] };
  decisions.forEach((decision: any, index) => { decision.ref = `${index}`.repeat(16).slice(0, 16); });
  const asked = (hidden: string[]) => over({ graph: async () => graph, hidden: () => hidden, conversation: async ({ id }) => snapshots[id] }), answered = (hidden: string[]) => asked(hidden)("sessions.overview");
  const answer = await answered([]), words = (kind: string) => answer.decisions.find((one: any) => one.kind === kind).asks;
  for (const taken of [TAKEN, new RegExp(broken), /Gone words/, /orchestrator:/]) assert.doesNotMatch(JSON.stringify(answer), taken);
  assert.match(words("approval"), /^Edit files\nsee \[path\][^]*\n\[path\]$/);
  assert.match(words("form"), /^Red\? see[^]*\n- Use see[^]*\n- No\nBlue\?/);
  assert.match(words("follow-up"), /^Green\? see/);
  assert.equal(answer.decisions[2].choices.length, 2);
  assert.equal(words("reply"), "Push with [key] to it?");
  assert.match(words("prompt"), /^Trust see/);
  assert.equal(words("question"), "Mailbox?\n\nIts latest reply also asks: Push with [key] to it?");
  // One whose answer is on its way is not listed, and says so when it is asked for.
  const project = await asked([])("sessions.decision", { decisionId: "8".repeat(16) });
  assert.match(project.asks, /^It needs a change in another project: see/);
  assert.deepEqual([project.stands, project.answerOnItsWay, answer.decisions.some(({ kind }: any) => kind === "project")], [true, true, false]);
  for (const [kind, name] of [["led", "Far"], ["free", "Far"], ["folder", "another project"], [undefined, "another project"]]) {
    const { asks } = await over({ graph: async () => ({ ...graph, quiet: [{ key: far, name: "Far", kind }] }), hidden: () => [], conversation: async ({ id }) => snapshots[id] })("sessions.decision", { decisionId: "8".repeat(16) });
    assert.ok(asks.startsWith(`It needs a change in ${name}: `), `${kind}: ${asks}`);
  }
  for (const line of answer.decisions) {
    const { madeAt: _, complete: __, missing: ___, stands, ...one } = await asked([])("sessions.decision", { decisionId: line.decisionId }), { blocksOtherWork: ____, ...same } = line;
    assert.deepEqual([stands, one], [true, same], "the same as in the overview");
  }
  assert.deepEqual(answer.decisions.map(({ blocksOtherWork, putOff }: any) => [blocksOtherWork, putOff].findIndex(Boolean)), [-1, -1, -1, -1, -1, 1, -1, -1, -1, -1]);
  assert.deepEqual([answer.decisions.at(-2).project, answer.decisions.at(-1).project, answer.needsYou, answer.missing], ["One", undefined, 10, []]);
  // Nobody can say whether a session that is gone was in a hidden workspace.
  graph.workspaces[1] = { ...graph.workspaces[1], hidden: true };
  const less = await answered(["/srv/robin/far"]);
  assert.deepEqual([less.decisions.some(({ kind }: any) => kind === "undelivered"), less.needsYou, less.missing.length], [false, 9, 1]);
  assert.equal((await asked(["/srv/robin/far"])("sessions.decision", { decisionId: "1".repeat(16) })).stands, true);
  // One that cannot be read says so, and the others stay.
  delete snapshots[id(1)];
  const unread = await answered(["/srv/robin/far"]);
  assert.deepEqual([unread.decisions[0].asks, unread.decisions.length, unread.complete], ["What it asks could not be read.", 9, false]);
});

test("a folder that no workspace lists gives no name of its own", async (t) => {
  const w = await world(t), { side } = w.claude("/home/robin", [["u", "Hello"], ["a", "Hi."]]), answer = await w.overview();
  assert.deepEqual(answer.projects.map(({ name, sessions }: any) => [name, sessions[0].sessionId]), [["Outside the workspaces", side]]);
  assert.doesNotMatch(JSON.stringify([answer, await w.messages(side)]), /robin/);
  // An added folder is a workspace, and answers as the others.
  const added = join(w.dir, "orchard");
  mkdirSync(added);
  assert.equal((await w.post("/api/workspaces", { folder: added })).status, 200);
  const there = w.claude(added, [["u", "Added"], ["a", "Hi."]]);
  await w.hide(w.other);
  const shown = (await w.overview()).projects;
  assert.deepEqual(shown.map(({ name, sessions }: any) => [name, sessions[0].sessionId]), [["orchard", there.side]], "and the folder nobody listed is left out while one is hidden");
  assert.equal((await w.messages(there.side)).project, "orchard");
});

test("what is hidden is decided before the cleaning, whatever name the session that is not shown has", async () => {
  const id = (n: number) => `c100000${n}-0000-4000-8000-000000000000`, at = Date.UTC(2026, 0, 1), own = "orchestrator:/srv/one", far = "orchestrator:/srv/far";
  const line = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";
  assert.ok(readFileSync(new URL("../src/view/mentions.js", import.meta.url), "utf8").includes(line), "the screen still writes this line");
  const ask = async (title: string, texts: string[], more: object = {}) => {
    const session = { key: `claude:${id(1)}`, conversation: { agent: "claude", id: id(1) }, title, agentName: "", status: "idle", state: "idle", since: at, lastUsedAt: at, replyRevision: 1, ...more };
    const graph = { projects: [{ key: own, name: "One", sessions: [session] }], quiet: [], lines: [], features: [], forYou: { decisions: [], count: 0 }, tells: false, hideAfterHours: 48, workspaces: [{ key: own, project: "/srv/one", name: "One", targets: ["one"] }, { key: far, project: "/srv/far", name: "Far", targets: ["far"], hidden: true }] };
    const blocks = texts.map((text, index) => ({ kind: "user", id: `u${index}`, at, text }));
    const call = over({ graph: async () => graph, hidden: () => ["/srv/far"], conversation: async () => ({ session: { status: "idle", asking: false, replyRevision: 1 }, blocks }) });
    return { shown: (await call("sessions.overview")).projects[0].sessions[0], read: await call("sessions.messages", { sessionId: session.key }) };
  };
  // Names that the cleaning would change, or take the rest of their line with.
  for (const name of ["Launch", "Fix refresh token", "Rotate the API key", "Reset password", "Authorization", "Cookie", "Token: launch", "Move /home/robin/x", "Use \\e]0; launch", "$deliver-change launch", "Launch = now", "Costs $& more"]) {
    const { read } = await ask("Mine", [`Ask @${name} about it.\n\n@${name} = claude:${id(9)} · Secretplan · secret-branch\n${line}`]);
    assert.deepEqual(read.messages.map(({ text }: any) => text), [`Ask @[a session that is not shown] about it.\n\n${line}`], name);
  }
  // A line of a mention in a form that is not known, and a quoted message.
  for (const text of [`Ask @Launch.\n\n@Launch = other:${id(9)} · Secretplan\n${line}`, `Look:\n> @Launch = claude:${id(9)} · Secretplan\n> ${line}`, `Look:\n> Sent by Claude session ${id(9)}\n> Secretplan`]) {
    const { read } = await ask("Mine", [text, "Mine."]);
    assert.deepEqual(read.messages.map((message: any) => message.text), ["Mine."]);
    assert.equal(read.complete, false);
  }
  for (const title of ["Ask @$deliver-change launch", "Ask (@Launch plan) now", "@✨ Launch", "@\"Launch\"", "@_launch", "@“Launch”"]) assert.equal((await ask(title, [])).shown.title, "Untitled session", title);
  assert.equal((await ask("Write to help@example.com", [])).shown.title, "Write to help@example.com");
  const { shown } = await ask("Mine", [], { state: "waiting", waitsFor: `claude:${id(9)}`, waitsForName: "Secretplan" });
  assert.equal(shown.waitsFor, "a session that is not shown");
  assert.doesNotMatch(JSON.stringify(shown), /Secretplan/);
  // A tag of Claude Code that nothing closes is the user's own word.
  assert.deepEqual((await ask("Mine", ["<system-reminder> shows up. Why?", "<bash-stdout>x</bash-stdout>Mine"])).read.messages.map(({ text }: any) => text), ["<system-reminder> shows up. Why?", "Mine"]);
});

test("a decision that is gone, hidden, answered or never was gets one and the same answer", async (t) => {
  const w = await world(t), { repo, other } = w;
  const own = w.claude(repo, [["u", "Go"], ["a", "Shall I go on?"]]), secret = w.claude(other, [["u", "Go"], ["a", "Shall I go on too?"]]);
  const open = (await w.overview()).decisions, ref = (side: string) => open.find(({ sessionId }: any) => sessionId === side).decisionId;
  const ask = async (decisionId: unknown) => { const { madeAt: _, ...rest } = await w.call("sessions.decision", { decisionId }); return rest; };
  const shown = await ask(ref(own.side)), closed = await ask("0".repeat(16));
  assert.deepEqual([shown.stands, shown.complete, shown.asks, shown.sessionId, shown.project], [true, true, "Shall I go on?", own.side, "Repo"]);
  assert.deepEqual(closed, { complete: true, missing: [], stands: false, why: "Coding has no open decision under this id. It may be settled, or have a new id since Coding restarted: ask for the overview again." });
  assert.equal((await ask(ref(secret.side))).stands, true);
  await w.hide(other);
  // An answer the session took: its words moved on.
  w.claude(repo, [["u", "Go"], ["a", "Shall I go on?"], ["u", "Yes."], ["a", "Done."]], 1, own.id);
  for (const id of [ref(secret.side), ref(own.side), "", "x", "../..", `claude:${secret.id}`]) assert.deepEqual(await ask(id), closed, id);
  await refused(w.call("sessions.decision", { decisionId: 5 }), /^Unknown argument/);
  await refused(w.call("sessions.decision", { decisionId: "x", what: "y" }), /^Unknown argument/);
});

test("a decision names the shown sessions that wait for it, and nothing says that a hidden one does", async () => {
  const session = (key: string, title: string, waitsFor?: string) => ({ key, conversation: { agent: "claude", id: key.slice(7) }, title, state: waitsFor ? "waiting" : "asking", since: 1, replyRevision: 1, ...(waitsFor ? { waitsFor } : {}) });
  const side = (n: number) => `claude:0000000${n}-0000-4000-8000-000000000000`, spaces = [{ key: "orchestrator:/srv/far", name: "Far", project: "/srv/far", targets: ["far"], hidden: true }, { key: "orchestrator:/srv/one", name: "One", project: "/srv/one", targets: ["one"] }];
  const decision = { id: "question:1", ref: "a".repeat(16), session: side(1), kind: "question", at: 1, text: "Which port?", choices: [], blocks: 2 };
  const graph = (over: object = {}) => async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [session(side(1), "Asks"), session(side(2), "Waits", side(1)), session(side(3), "Other")] }], quiet: [], workspaces: spaces, forYou: { decisions: [decision], count: 1 }, ...over });
  const args = { decisionId: "a".repeat(16) }, hidden = () => ["/srv/far"], answer = await over({ graph: graph(), hidden })("sessions.decision", args);
  assert.deepEqual(answer.waitedForBy, [{ sessionId: side(2), title: "Waits" }]);
  assert.equal((await over({ graph: graph(), hidden })("sessions.overview")).decisions[0].blocksOtherWork, true);
  // One that may belong to a hidden workspace waits: neither answer says that anything does.
  const unsure = graph({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [session(side(1), "Asks"), { ...session(side(2), "Waits", side(1)), mayBeHidden: true }] }] });
  assert.equal((await over({ graph: unsure, hidden })("sessions.decision", args)).waitedForBy, undefined);
  assert.equal((await over({ graph: unsure, hidden })("sessions.overview")).decisions[0].blocksOtherWork, undefined);
  // While the mailbox cannot be read, the answer does not depend on the id.
  for (const decisionId of ["a".repeat(16), "b".repeat(16), "x"]) await refused(over({ graph: graph({ incomplete: true }), hidden })("sessions.decision", { decisionId }), /^Coding cannot read the coding mailbox now/);
});

test("what a decision asks is given whole up to the size of an answer, also in signs that need more room", async () => {
  const side = "claude:00000001-0000-4000-8000-000000000000", decision = (why: string) => ({ id: "project:1", ref: "a".repeat(16), session: side, kind: "project", at: 1, says: "Cut.", ask: { why } });
  const ask = (text: string) => over({ graph: async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [{ key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "One", state: "asking", since: 1, replyRevision: 1 }] }], quiet: [], workspaces: [], forYou: { decisions: [decision(text)], count: 1 } }) })("sessions.decision", { decisionId: "a".repeat(16) });
  const whole = "Which of these? ".repeat(200).trim();
  assert.deepEqual(await ask(whole).then(({ asks, cut, complete }) => [asks, cut, complete]), [`It needs a change in another project: ${whole}`, undefined, true]);
  for (const text of ["word ".repeat(4_000) + "so?", "\"\n".repeat(9_000) + "so?", "要".repeat(20_000) + "？"]) {
    const answer = await ask(text);
    assert.deepEqual([answer.cut, answer.complete, JSON.stringify(answer).length <= 12_000], [true, false, true]);
  }
});

test("a status that is older than the last message sent to its session is not given as what it does now", async () => {
  const side = "claude:00000001-0000-4000-8000-000000000000", at = Date.parse("2027-01-02T01:00:00Z");
  const graph = async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [{ key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "One", state: "idle", since: 1, replyRevision: 1, report: { now: "Testing", at } }] }], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } });
  const line = async (toldAt: number, userAt: number) => (await over({ graph, beside: { of: new Map([[side, { folder: "/srv/one", toldAt }]]) }, conversation: async () => ({ session: { status: "idle" }, blocks: [{ id: "u", kind: "user", at: userAt, text: "Go" }, { id: "a", kind: "agent", at: at + 9, text: `${"Long ago. ".repeat(60)}The end.` }] }) })("sessions.overview")).projects[0].sessions[0];
  const given = await line(at - 1, at - 1);
  assert.equal(given.says.text, "Testing");
  assert.match(given.says.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.equal(Date.parse(given.says.at), at, "the same moment, by the user's clock");
  assert.ok(given.latestReply.cut && given.latestReply.text.startsWith("…") && given.latestReply.text.endsWith("The end.") && given.latestReply.text.length <= 301);
  assert.deepEqual([(await line(at + 1, 1)).says, (await line(0, at + 1)).says], [undefined, undefined]);
});

test("a question inside an earlier passage may need the user until they write again, and never twice", async () => {
  const side = "claude:00000001-0000-4000-8000-000000000000", words = "May the old address go? I kept it.";
  const line = async (blocks: [string, string][], decisions: object[] = []) => (await over({ graph: async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [{ key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "One", state: "idle", since: 1, replyRevision: 1 }] }], quiet: [], workspaces: [], forYou: { decisions, count: decisions.length } }),
    conversation: async () => ({ session: { status: "idle" }, blocks: blocks.map(([kind, text], index) => ({ id: `${index}`, kind, at: index + 1, text })) }) })("sessions.overview")).projects[0].sessions[0].mayNeedYou?.text;
  assert.equal(await line([["user", "Go"], ["agent", words], ["agent", "All done."]]), words);
  assert.equal(await line([["user", "Go"], ["agent", words], ["user", "Yes."], ["agent", "All done."]]), undefined, "answered");
  assert.equal(await line([["user", "Go"], ["agent", "All done.\n\nShall I go on?"]]), undefined, "the closing question is a decision, or was set aside");
  assert.equal(await line([["user", "Go"], ["agent", words]], [{ id: "question:1", ref: "a".repeat(16), session: side, kind: "question", at: 1, text: "May the old address go?", choices: [] }]), undefined, "asked in the mailbox already");
  // A short closing question is a decision, and the real one before it in the same reply stays.
  assert.equal(await line([["user", "Go"], ["agent", `${words}\n\nI can start. Go ahead?`]]), words);
  assert.equal(await line([["user", "Go"], ["agent", "Shall I use **10**.9.8.7 for it now? I did."], ["agent", "Done."]]), "Shall I use [address] for it now? I did.");
});

test("the messages of a session at rest are read, with git's word on its work, and a hidden one stays as gone", async (t) => {
  const w = await world(t), { repo, linked, other } = w, git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args]);
  const old = w.claude(repo, [["u", `Fix it, ${PLANTED}`], ["a", "Done."]], 60 * 24 * hour), work = w.claude(linked, [["u", "Build it"], ["a", "Done. All of it is merged."]], 60 * 24 * hour), secret = w.claude(other, [["u", "Plan it"], ["a", "Done."]], 60 * 24 * hour);
  for (let n = 0; n < 5; n++) w.claude(repo, [["u", `Newer ${n}`], ["a", "Done."]], 59 * 24 * hour);
  const counts = async () => { const { sessions } = await w.overview(); return [sessions.onGraph + sessions.atRest, (await w.overview()).projects.some(({ sessions }: any) => sessions.some(({ sessionId }: any) => [old.side, secret.side].includes(sessionId)))]; };
  assert.deepEqual(await counts(), [8, false]);
  writeFileSync(join(linked, "new.txt"), "x");
  git(linked, "add", "new.txt"); git(linked, "commit", "-q", "-m", "Work");
  writeFileSync(join(linked, "more.txt"), "x");
  const answer = await w.messages(old.side);
  assert.deepEqual([answer.state, answer.project, answer.messages.length, answer.complete, answer.missing], ["at rest", "Repo", 2, true, []]);
  assert.match(answer.title, /^Fix it, see \[path\]/);
  assert.doesNotMatch(JSON.stringify(answer), TAKEN);
  const branch = execFileSync("git", ["-C", linked, "branch", "--show-current"], { encoding: "utf8" }).trim();
  assert.deepEqual(answer.git, { branch: "main", mainBranch: "main", inMain: "unknown", why: "Its folder is on the main branch itself, so git cannot tell its work from other work there.", uncommittedFilesInFolder: 0 });
  assert.deepEqual((await w.messages(work.side)).git, { branch, mainBranch: "main", inMain: "no", uncommittedFilesInFolder: 1 }, "whatever the session says of it");
  git(repo, "merge", "-q", "--no-edit", branch);
  assert.equal((await w.messages(work.side)).git.inMain, "yes");

  assert.equal((await w.messages(secret.side)).project, "Secretplan");
  await w.hide(other);
  const say = async (side: string) => w.messages(side).then(() => assert.fail(), (error) => error.message);
  assert.equal(await say(secret.side), await say("claude:00000009-0000-4000-8000-000000000000"));
  assert.deepEqual(await counts(), [7, false]);
  // Of one at rest the title is checked as on the graph.
  const told = w.claude(repo, [["u", `Another Claude session sent a message:\n${envelope(secret.side, "Secret brief", { messageId: randomUUID(), kind: "brief" })}`], ["a", "Done."]], 61 * 24 * hour);
  assert.doesNotMatch(JSON.stringify(await w.messages(told.side)), new RegExp(`Secret brief|${secret.id}`));
});

test("git's word is in the overview only where a merge was reported, and nothing it cannot show reads as merged", async () => {
  const side = (n: number) => `claude:0000000${n}-0000-4000-8000-000000000000`, session = (n: number, stage?: string) => ({ key: side(n), conversation: { agent: "claude", id: side(n).slice(7) }, title: `S${n}`, state: stage === "merged" ? "merged" : "idle", since: 1, replyRevision: 1, ...(stage ? { stage } : {}) });
  const asked: string[] = [], words: Record<string, any> = { "/srv/1": { inMain: "no", branch: `fix-${KEY}` }, "/srv/2": { inMain: "yes" } };
  const call = over({ graph: async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [session(1, "merged"), session(2, "merged"), session(3, "merged"), session(4, "building")] }], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } }),
    beside: { of: new Map([1, 2, 3, 4].map((n) => [side(n), { folder: `/srv/${n}`, toldAt: 0 }])) }, conversation: async ({ id }) => ({ session: { status: "idle", folder: `/srv/${id[7]}` }, blocks: [{ id: "a", kind: "agent", at: 1, text: "Merged." }] }),
    git: async (folder) => { asked.push(folder); if (!words[folder]) throw new Error("/home/robin"); return words[folder]; } });
  assert.deepEqual((await call("sessions.overview")).projects[0].sessions.map(({ stage, inMain }: any) => [stage, inMain]), [["merged", "no"], ["merged", "yes"], ["merged", "unknown"], ["building", undefined]]);
  assert.deepEqual(asked.sort(), ["/srv/1", "/srv/2", "/srv/3"]);
  const one = await call("sessions.messages", { sessionId: side(1) }), failed = await call("sessions.messages", { sessionId: side(3) });
  assert.deepEqual([one.stage, one.git.inMain], ["merged", "no"]);
  assert.match(one.git.branch, /\[key\]/);
  assert.deepEqual(failed.git, { inMain: "unknown", why: "Git could not answer this now." });
});

test("a record that shows its beginning is gone is said to, for each agent that shows it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "start-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = (name: string, lines: object[]) => { const path = join(dir, name); writeFileSync(path, lines.map((line) => JSON.stringify(line) + "\n").join("")); return [path, statSync(path).size] as const; };
  for (const [read, whole, cut] of [
    [claudeStart, [{ type: "summary" }, { type: "user", uuid: "a", parentUuid: null }, { type: "user", uuid: "b", parentUuid: "a" }], [{ type: "summary" }, { type: "user", uuid: "b", parentUuid: "a" }]],
    [codexStart, [{ type: "session_meta", payload: {} }, { type: "event_msg" }], [{ type: "event_msg" }]],
    [antigravityStart, [{ step_index: 0 }, { step_index: 1 }], [{ step_index: 7 }]],
  ] as const) assert.deepEqual([await read(...file("whole", [...whole])), await read(...file("cut", [...cut])), await read(...file("empty", []))], [false, true, false]);

  const side = "claude:00000001-0000-4000-8000-000000000000";
  const answer = await over({ graph: async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [{ key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "One", state: "idle", since: 1, replyRevision: 1 }] }], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } }),
    conversation: async () => ({ session: { status: "idle" }, blocks: [{ id: "a", kind: "agent", at: 1, text: "Done." }] }), startGone: async () => true })("sessions.messages", { sessionId: side });
  assert.deepEqual([answer.complete, answer.missing], [false, ["The beginning of this conversation is gone from the agent's record."]]);
});

test("a search finds one passage for each session, best first, also at rest, and its place shows the exchange and what came after", async (t) => {
  const w = await world(t), { repo, other } = w, search = (query: string, page?: string) => w.call("sessions.search", { query, ...(page ? { page } : {}) });
  const filler = (n: number): ["u" | "a", string][] => Array.from({ length: n }, (_, i) => [i % 2 ? "a" : "u", `Other matter ${i}. ${"word ".repeat(300)}`]);
  const one = w.claude(repo, [["u", "Keep the old login address working."], ["a", `Kept it, ${PLANTED}. It redirects.`], ...filler(700), ["u", "The login address may go after all."], ["a", "Gone."], ...filler(6)], 90 * 24 * hour);
  const two = w.claude(repo, [["u", "Fix the recipe search."], ["a", "It finds plurals now; the login address is as it was."]], 80 * 24 * hour);
  const secret = w.claude(other, [["u", "The login address of Secretplan."], ["a", "Done."]], hour);
  await w.hide(other);
  const answer = await search("Which old login address do we keep?"), [first] = answer.matches;
  assert.deepEqual([answer.searched, answer.next, answer.matches.length], [{ sessions: 2 }, undefined, 1]);
  assert.deepEqual([first.sessionId, first.project, first.from, first.excerpt], [one.side, "Repo", "user", "Keep the old login address working."]);
  assert.match(first.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d[+-]\d\d:\d\d$/);
  const around = await w.messages(one.side, first.before), at = around.messages.findIndex(({ text }: any) => text === first.excerpt);
  assert.ok(at >= 0 && around.messages.length - at >= 3 && around.earlier === undefined, JSON.stringify(around).slice(0, 500));
  // A later passage that matches too is named, and its place works as well.
  const both = (await search("login address")).matches;
  assert.deepEqual(both.map(({ sessionId, excerpt }: any) => [sessionId, excerpt]), [[two.side, "It finds plurals now; the login address is as it was."], [one.side, "The login address may go after all."]]);
  const keep = (await search("old login address")).matches.find(({ sessionId }: any) => sessionId === one.side);
  assert.deepEqual([keep.excerpt, keep.newest.excerpt], ["Keep the old login address working.", "The login address may go after all."]);
  assert.ok((await w.messages(one.side, keep.newest.before)).messages.some(({ text }: any) => text === keep.newest.excerpt));
  const late = (await search("old login address working after")).matches[0];
  assert.deepEqual([late.excerpt, late.newest], ["Keep the old login address working.", undefined]);
  // Nothing that was taken out can be asked for, one by one or all together, and no match is an answer too.
  for (const query of [KEY, "robin", "Secretplan", secret.id, "payment deploy", "???", "what did we say"]) assert.deepEqual((await search(query)).matches, [], query);
  for (const [args, says] of [[{ query: " " }, /500 characters/], [{}, /500 characters/], [{ query: "x".repeat(501) }, /500 characters/], [{ query: "x", page: "1" }, /again without page/], [{ query: 5 }, /^Unknown argument/]] as const) await refused(w.call("sessions.search", args), says);
});

const searched = (sessions: { n: number; at: number; project?: string; blocks: [string, string][] }[], more: Record<string, any> = {}) => {
  const side = (n: number) => `claude:${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`, all = new Map(sessions.map((session) => [side(session.n).slice(7), session])), { hidden = () => [], opened = () => {}, ...rest } = more;
  const call = over({ hidden, graph: async () => ({ quiet: [], forYou: { decisions: [], count: 0 }, workspaces: ["one", "far"].map((name) => ({ key: `orchestrator:/srv/${name}`, name, project: `/srv/${name}`, targets: [name], ...(hidden().includes(`/srv/${name}`) ? { hidden: true } : {}) })),
    projects: ["one", "far"].filter((name) => !hidden().includes(`/srv/${name}`)).map((name) => ({ key: `orchestrator:/srv/${name}`, name, sessions: sessions.filter(({ project = "one" }) => project === name).map(({ n, at }) => ({ key: side(n), conversation: { agent: "claude", id: side(n).slice(7) }, title: `S${n}`, state: "idle", since: 1, lastUsedAt: at, replyRevision: 1 })) })) }),
    conversation: async ({ id }) => { opened(id); return { session: { status: "idle" }, blocks: all.get(id)!.blocks.map(([kind, text], index) => ({ id: `${index}`, kind, at: index + 1, text })) }; }, ...rest });
  return { side, search: (query: string, page?: string) => call("sessions.search", { query, ...(page ? { page } : {}) }) };
};

test("the best passage of a session comes with a newer one that matches too", async () => {
  const { search } = searched([{ n: 1, at: 5, blocks: [["user", "Keep the old address working."], ["agent", "Kept."], ["user", "The old address may go."], ["agent", "Gone."]] }]);
  const { matches: [match] } = await search("keep old address working");
  assert.deepEqual([match.excerpt, match.newest], ["Keep the old address working.", undefined]);
  const { matches: [both] } = await search("keep old address");
  assert.deepEqual([both.excerpt, both.newest.excerpt, both.newest.from], ["Keep the old address working.", "The old address may go.", "user"]);
  assert.match(both.newest.before, /^0\.[\da-f]{16}\+$/);
});

test("a search that runs out of time goes on where it stopped, each session once, and one written since comes last", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const sessions = [1, 2, 3, 4].map((n) => ({ n, at: 100 - n, blocks: [["user", `Needle ${n}`]] as [string, string][] })), opened: string[] = [];
  const { side, search } = searched(sessions, { opened: (id: string) => { opened.push(id); now += 15_000; } });
  const first = await search("needle");
  assert.deepEqual([first.matches.map(({ sessionId }: any) => sessionId), first.complete, first.searched.sessions], [[side(1), side(2)], false, 2]);
  sessions[2]!.at = Date.now() + 60_000;
  const second = await search("needle", first.next);
  assert.deepEqual([second.matches.map(({ excerpt }: any) => excerpt), second.next, second.complete], [["Needle 4", "Needle 3"], undefined, true]);
  assert.deepEqual(opened.map((id) => id[7]), ["1", "2", "4", "3"]);
});

test("a long conversation goes on inside itself on the next page", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const page = (before: number) => ({ blocks: [{ id: `p${before}`, kind: "user", at: before || 999, text: before === 200 ? "The needle is here" : "Hay" }], before: before === 0 ? 300 : before > 100 ? before - 100 : null });
  const { search } = searched([{ n: 1, at: 9, blocks: [] }], { conversation: async () => ({ session: { status: "idle" }, ...page(0) }), history: async (_: unknown, before: number) => { now += 12_000; return page(before); } });
  const first = await search("needle");
  assert.deepEqual([first.complete, first.matches.length], [false, 1]);
  const second = await search("needle", first.next);
  assert.deepEqual([second.matches, second.next, second.searched.sessions], [[], undefined, 1]);
});

test("a workspace hidden while a search runs is in none of it: no match, no count, no place to go on", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const hidden: string[] = [], sessions = [{ n: 1, at: 50, project: "far", blocks: [["user", "A needle far away"]] as [string, string][] }, { n: 2, at: 40, blocks: [["user", "A needle at home"]] as [string, string][] }, { n: 3, at: 30, project: "far", blocks: [] }, { n: 4, at: 20, blocks: [["user", "needle"]] as [string, string][] }];
  const { side, search } = searched(sessions, { hidden: () => hidden, opened: (id: string) => { if (id[7] === "2" && !hidden.length) hidden.push("/srv/far"); if (id[7] !== "1") now += 30_000; } });
  await refused(search("needle"), /^What Coding shows changed while it searched\. Search again\.$/);
  const answer = await search("needle");
  assert.deepEqual([answer.searched, answer.matches.map(({ sessionId }: any) => sessionId)], [{ sessions: 1 }, [side(2)]]);
  assert.ok(answer.next.includes(side(4)) && !/far|S1|S3|00000001|00000003/.test(JSON.stringify(answer)), JSON.stringify(answer));
});

test("searches run one after the other, and one whose reader left ends", async () => {
  const going: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; }), source = { graph: async () => ({ projects: [{ key: "orchestrator:/srv/one", name: "One", sessions: [{ key: "claude:00000001-0000-4000-8000-000000000000", conversation: { agent: "claude", id: "00000001-0000-4000-8000-000000000000" }, title: "S", state: "idle", since: 1, lastUsedAt: 1, replyRevision: 1 }] }], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } }) };
  const call = over({ ...source, conversation: async () => { going.push("read"); await held; return { session: { status: "idle" }, blocks: [] }; } });
  const first = call("sessions.search", { query: "needle" }), second = call("sessions.search", { query: "needle" });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(going.length, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(going.length, 2);
  const stop = new AbortController(), ended = over({ ...source, signal: stop.signal, conversation: async () => { stop.abort(); return { session: { status: "idle" }, blocks: [] }; } })("sessions.search", { query: "needle" });
  await assert.rejects(ended, { name: "AbortError" });
});

test("more matches than an answer holds are said, and the answer stays within its size", async () => {
  const many = Array.from({ length: 40 }, (_, n) => ({ n: n + 1, at: n, blocks: [["user", `Needle ${'"'.repeat(3_000)}`]] as [string, string][] }));
  const { search } = searched(many), answer = await search("needle");
  assert.ok(JSON.stringify(answer).length <= 12_000);
  assert.ok(answer.matches.length >= 8);
  assert.deepEqual([answer.searched.sessions, answer.complete, answer.missing], [40, false, [`${40 - answer.matches.length} more sessions match. Ask with more words to find the right one.`]]);
});

test("a search goes on with older sessions where a conversation's older messages cannot be found, and says so", async () => {
  const { search } = searched([{ n: 1, at: 9, blocks: [["user", "Hay"]] }, { n: 2, at: 5, blocks: [["user", "needle"]] }], { conversation: async ({ id }: any) => ({ session: { status: "idle" }, blocks: [{ id: "1", kind: "user", at: 1, text: id[7] === "1" ? "Hay" : "needle" }], before: id[7] === "1" ? 200 : null }) });
  const answer = await search("needle");
  assert.deepEqual([answer.matches.length, answer.next, answer.complete, answer.missing], [1, undefined, false, ["Older messages of some sessions could not be read."]]);
});

test("the place of a match shows it also when the session wrote on since", async (t) => {
  const w = await world(t), one = w.claude(w.repo, [["u", "Keep the needle."], ["a", "Kept."]]);
  const { matches: [match] } = await w.call("sessions.search", { query: "needle" });
  for (let n = 0; n < 9; n++) appendFileSync(one.file, JSON.stringify({ ...said(`later-${n}`, 0, "assistant", [{ type: "text", text: `More ${"word ".repeat(700)}` }]), cwd: w.repo, timestamp: new Date().toISOString() }) + "\n");
  assert.deepEqual((await w.messages(one.side, match.before)).messages.map(({ text }: any) => text), ["Keep the needle.", "Kept."]);
});

test("a secret whose form needs its lines stays out of a title, a status and a choice too", async (t) => {
  const w = await world(t), at = "then go", random = "Zx9Kq2Lw7Rt5Yp3Mn8Bv6Dc4Fg1Hj0Ks";
  for (const text of [`Use this:\npassword: |\n  hunter2abc\n${at}`, "password: >-\n  hunter2abc", "| name | password |\n|---|---|\n| bob | hunter2abc |", `Send this:\nAuthorization: hunter2abc\n${at}`, `${"A word. ".repeat(23)}${random} and more`, `${"A word. ".repeat(8)}${random} and more`]) {
    const one = w.claude(w.repo, [["u", text], ["a", "Done."]]), id = randomUUID();
    transcript(w.dir, "codex", id, inFolder(codexLines(id), w.repo).map((line) => JSON.parse(JSON.stringify(line).replaceAll("Only a prompt", JSON.stringify(text).slice(1, -1)))), Date.now() - minute);
    postStatus(w.db, one.side, { purpose: text.replace(/\s+/g, " ").slice(0, 300) });
    askUser(w.db, one.side, { question: "Which one?", choices: [text.slice(0, 200), "None"] } as any);
  }
  const said = (await everything(w, [])).join("\n");
  assert.ok(said.includes("Use this: password:"), "the titles are there");
  assert.doesNotMatch(said, /hunter2|Zx9Kq2Lw/);
});

test("git is asked only in a folder that a workspace on this computer lists, and never counts a hidden folder's files", async (t) => {
  const w = await world(t), outside = join(w.dir, "elsewhere");
  mkdirSync(outside);
  const lost = w.claude(outside, [["u", "Go"], ["a", "Done."]]), own = w.claude(w.repo, [["u", "Go"], ["a", "Done."]]);
  assert.deepEqual((await w.messages(lost.side)).git, { inMain: "unknown", why: "Its folder is in no workspace of Coding." });
  assert.equal((await w.messages(own.side)).git.uncommittedFilesInFolder, 0);
});

test("two requests that wait at once are told apart by ids of their real length, and no id leaves", async () => {
  const ids = ["per_b0e3d5682001Xk3pLm9QzR7tVw", "per_b0e3d5683002Yh8sNd2CfG4jBa"], forms = ids.map((id) => id.replace("per", "que")), says = ["npm test", "rm -rf build"];
  const id = "ses_4f1c2a9b7ffeQw3Er5Ty7Ui9Op", side = `opencode:${id}`, key = "orchestrator:/srv/one";
  const session = { key: side, conversation: { agent: "opencode", id }, title: "Two asks", agentName: "", status: "waiting", state: "asking", since: 1, lastUsedAt: 1, replyRevision: 1 };
  const decisions = [...ids.map((requestId) => ({ kind: "approval", requestId })), ...forms.map((requestId) => ({ kind: "follow-up", requestId }))].map((what, n) => ({ ...what, id: `${side}:${what.requestId}`, ref: `${n}`.repeat(16), session: side, at: 1, says: "" }));
  const graph = async () => ({ projects: [{ key, name: "One", sessions: [session] }], quiet: [], lines: [], features: [], tells: false, hideAfterHours: 24, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }], forYou: { count: 4, decisions } });
  const step = (requestId: string, approval: object) => ({ kind: "step", id: `prt_${requestId.slice(4)}`, at: 1, title: "Run", detail: "", state: "pending", approval: { requestId, state: "pending", ...approval } });
  const call = over({ graph, conversation: async () => ({ session: { status: "waiting", asking: true }, blocks: [...ids.map((one, n) => step(one, { asks: says[n] })), ...forms.map((one, n) => step(one, { followUp: { id: one, text: `Question ${n}?`, options: [{ label: "Yes" }] } }))] }) } as any);
  const overview = await call("sessions.overview"), wanted = ["Run\nnpm test", "Run\nrm -rf build", "Question 0?", "Question 1?"];
  assert.deepEqual(overview.decisions.map(({ asks }: any) => asks), wanted);
  for (const [n, asks] of wanted.entries()) assert.equal((await call("sessions.decision", { decisionId: `${n}`.repeat(16) })).asks, asks);
  for (const one of [...ids, ...forms]) assert.ok(!JSON.stringify(overview).includes(one));
});

test("a key that was cut at the end of a question or a title is not left there in part", async (t) => {
  const w = await world(t), R = ["Ab3dEf6hIj9kLmN0", "pQrStUvWxYz12345"].join(""), part = R.slice(0, 8);
  const id = randomUUID(), at = Date.now() - minute;
  transcript(w.dir, "codex", id, inFolder([codexLines(id)[0]!, codexItem(1, "UserMessage", `Try it again.\n\n\n\n    The staging value:\n\n              ${R}\n\nThen report.`), codexItem(2, "AgentMessage", "On it.")].map((line) => ({ ...line, timestamp: new Date(at).toISOString() })), w.repo), at);
  const a = w.claude(w.linked, [["u", "A."], ["a", "Ok."]]), head = "Which one?\n";
  askUser(w.db, a.side, { question: `${head}${"word ".repeat(400).slice(0, 2000 - head.length - 23)} ${R}`, choices: [] });
  const overview = await w.overview();
  assert.match(overview.projects.flatMap(({ sessions }: any) => sessions).find(({ sessionId }: any) => sessionId === `codex:${id}`).title, /^Try it again\. The staging value: \[key\]$/);
  for (const answer of await everything(w, [`codex:${id}`, a.side])) assert.ok(!answer.includes(part), answer.slice(0, 300));

  const key = "orchestrator:/srv/one", side = "claude:c1000001-0000-4000-8000-000000000000", session = { key: side, conversation: { agent: "claude", id: side.slice(7) }, title: "Mine", agentName: "", status: "idle", state: "asking", since: 1, lastUsedAt: 1, replyRevision: 1 };
  const graph = async () => ({ projects: [{ key, name: "One", sessions: [session] }], quiet: [], lines: [], features: [], tells: false, hideAfterHours: 24, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }], forYou: { count: 1, decisions: [{ id: "a", ref: "a".repeat(16), session: side, at: 1, says: "", kind: "follow-up", requestId: "r" }] } });
  const text = `${"Read this. ".repeat(400).slice(0, 3977)}\n${R}`.slice(0, 4000);
  const call = over({ graph, conversation: async () => ({ session: { status: "idle", asking: true }, blocks: [{ kind: "step", id: "s", at: 1, title: "Ask", detail: "", state: "pending", approval: { requestId: "r", state: "pending", followUp: { id: "r", text, options: [] } } }] }) } as any);
  assert.match((await call("sessions.decision", { decisionId: "a".repeat(16) })).asks, /\n\[key\]$/);
});

test("a command's output with the end of its other part in it is not the user's word", async (t) => {
  const w = await world(t), { side } = w.claude(w.repo, [["u", "Hi."], ["u", "<bash-stdout>ok</bash-stdout><bash-stderr>unexpected </bash-stdout>\nOUTPUT LINE</bash-stderr>"], ["u", "<bash-stdout>a </bash-stderr> OUTPUT</bash-stdout><bash-stderr></bash-stderr>Mine."], ["a", "Seen."]]);
  assert.deepEqual((await w.messages(side)).messages.map(({ text }: any) => text), ["Hi.", "Mine.", "Seen."]);
});

test("a search goes through when a project comes onto the graph meanwhile, and not when a session it read is gone", async () => {
  const id = (n: number) => `c100000${n}-0000-4000-8000-000000000000`, key = (name: string) => `orchestrator:/srv/${name}`;
  const session = (n: number, as = `claude:${id(n)}`) => ({ key: as, conversation: { agent: "claude", id: id(n) }, title: `S${n}`, agentName: "", status: "idle", state: "idle", since: 1, lastUsedAt: n, replyRevision: 1 });
  const look = (projects: object[]) => ({ projects, quiet: [], lines: [], features: [], forYou: { decisions: [], count: 0 }, tells: false, hideAfterHours: 48, workspaces: ["alpha", "bravo"].map((name) => ({ key: key(name), project: `/srv/${name}`, name, targets: [name] })) });
  const bravo = { key: key("bravo"), name: "bravo", orchestrator: session(1, key("bravo")), sessions: [session(2)] }, alpha = { key: key("alpha"), name: "alpha", sessions: [session(3)] };
  const search = (then: object[]) => { let n = 0; return over({ graph: async () => look(n++ ? then : [bravo]), conversation: async () => ({ session: { status: "idle" }, blocks: [{ kind: "user", id: "u", at: 1, text: "needle" }] }) } as any)("sessions.search", { query: "needle" }); };
  assert.equal((await search([alpha, bravo])).matches.length, 2);
  await refused(search([{ ...bravo, sessions: [] }]), /changed while it searched/);
});

test("the id of a need says nothing of the project it is for", async (t) => {
  const ids = async (project: (w: Awaited<ReturnType<typeof world>>) => string) => { const w = await world(t), { side } = w.claude(w.linked, [["u", "Fix."], ["a", "Done."]], minute, "c1000001-0000-4000-8000-000000000001"); postStatus(w.db, side, { purpose: "Fix", needsProject: { project: project(w), why: "A route is missing" } }); await w.hide(w.other); const [found] = (await w.overview()).decisions; t.mock.timers.reset(); return found.decisionId; };
  assert.equal(await ids(() => "Secretplan"), await ids((w) => w.other));
});

test("a search keeps no page of a session it is done with", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void, pages: WeakRef<object>[] = [], id = (n: number) => `c100000${n}-0000-4000-8000-000000000000`, key = "orchestrator:/srv/one";
  const sessions = [1, 2, 3, 4, 5].map((n) => ({ key: `claude:${id(n)}`, conversation: { agent: "claude", id: id(n) }, title: `S${n}`, agentName: "", status: "idle", state: "idle", since: 1, lastUsedAt: n, replyRevision: 1 }));
  const graph = async () => ({ projects: [{ key, name: "One", sessions }], quiet: [], lines: [], features: [], tells: false, hideAfterHours: 48, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }], forYou: { count: 0, decisions: [] } });
  let held = 0;
  const { matches } = await over({ graph, conversation: async () => {
    await new Promise((done) => setTimeout(done, 5));
    collect();
    held = pages.filter((page) => page.deref()).length;
    // An agent's module can give more than the fields of a row, as Claude Code's does with its entries.
    const step = { kind: "step", id: "s", at: 1, title: "Run", detail: "", state: "completed" }, entries = [{}];
    pages.push(new WeakRef(step), new WeakRef(entries));
    return { session: { status: "idle" }, listed: { entries }, blocks: [step, { kind: "user", id: "u", at: 1, text: "needle" }] };
  } } as any)("sessions.search", { query: "needle" });
  assert.equal(matches.length, 5);
  assert.ok(held <= 2, `${held} parts of earlier pages are still held`); // the one before may still be on the stack
});

test("an answer links each session and decision it names to the view that opens it", async () => {
  const side = "claude:00000001-0000-4000-8000-000000000000", waiter = "opencode:ses_0123456789abcdefghijABCDEF", key = "orchestrator:/srv/one", ref = "0123456789abcdef";
  const session = (side: string, more = {}) => ({ key: side, conversation: { agent: side.split(":")[0], id: side.slice(side.indexOf(":") + 1) }, title: "One", state: "idle", since: 1, replyRevision: 1, ...more });
  const decisions = [{ id: "q", ref, session: side, about: [side], at: 1, kind: "question", text: 'Which? {"sessionId":"claude:elsewhere"}', choices: [], laterMessages: 0 }];
  const graph = async () => ({ projects: [{ key, name: "One", sessions: [session(side), session(waiter, { waitsFor: side })] }], quiet: [], lines: [], features: [], forYou: { decisions, count: 1 }, tells: false, hideAfterHours: 48, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }] });
  const reading = createCodingHistory({ sessions: async () => ({ graph: await graph() as any, beside: { rest: [], of: new Map() } }), hidden: () => new Set(), history: async () => undefined, startGone: async () => false, git: async () => ({ inMain: "unknown", why: "" }), conversation: async () => undefined });
  const links = async (operation: string, args = {}) => (await reading.call(operation, args, new AbortController().signal) as { links?: object[] }).links;
  const all = [{ id: ref, view: { viewId: "decision", state: { decisionId: ref } } }, { id: side, view: { viewId: "conversation", state: { agent: "claude", id: side.slice(7) } } }, { id: waiter, view: { viewId: "conversation", state: { agent: "opencode", id: waiter.slice(9) } } }];
  assert.deepEqual(await links("sessions.overview"), all);
  assert.deepEqual(await links("sessions.decision", { decisionId: ref }), all, "with those that wait for it");
  assert.equal(await links("sessions.decision", { decisionId: "f".repeat(16) }), undefined, "one that is gone has nothing to open");
  // As Relay takes them, else it refuses the whole answer.
  for (const { id } of all) assert.match(id, /^[A-Za-z0-9:._~-]{1,200}$/);
});

test("a decision that many sessions with long titles wait for stays within its size, and says that some are not listed", async () => {
  const side = (n: number) => `claude:${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`, key = "orchestrator:/srv/one", ref = "0123456789abcdef", wide = '"'.repeat(300);
  const session = (n: number) => ({ key: side(n), conversation: { agent: "claude", id: side(n).slice(7) }, title: wide, state: "waiting", since: 1, replyRevision: 1, ...(n ? { waitsFor: side(0) } : {}) });
  const decisions = [{ id: "q", ref, session: side(0), at: 1, kind: "question", text: '"'.repeat(4_000), choices: Array(10).fill(wide), laterMessages: 0 }];
  const of = (count: number) => over({ graph: async () => ({ projects: [{ key, name: "One", sessions: Array.from({ length: count + 1 }, (_, n) => session(n)) }], quiet: [], lines: [], features: [], forYou: { decisions, count: 1 }, tells: false, hideAfterHours: 48, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }] }) })("sessions.decision", { decisionId: ref });
  const many = await of(10), few = await of(1); // `over` checks the size
  assert.ok(many.waitedForBy.length > 2 && many.waitedForBy.length < 10, `${many.waitedForBy.length}`);
  assert.deepEqual([many.missing, few.missing, few.waitedForBy.length], [["Some sessions that wait for it are not listed."], [], 1]);
});

test("a card about quiet sessions is left out when none of them can be shown", async () => {
  const key = "orchestrator:/srv/one", side = (n: number) => `claude:0000000${n}-0000-4000-8000-000000000000`;
  const overview = (...quiet: number[]) => over({ graph: async () => ({ projects: [{ key, name: "One", sessions: [{ key: side(1), conversation: { agent: "claude", id: side(1).slice(7) }, title: "One", state: "stopped", since: 1, replyRevision: 1 }] }], quiet: [], lines: [], features: [], tells: false, hideAfterHours: 48,
    forYou: { decisions: [{ id: "q", ref: "a".repeat(16), session: key, at: 1, kind: "stopped", says: "Cut.", sessions: quiet.map((n) => ({ key: side(n), title: "Secret", since: 1 })) }], count: 1 }, workspaces: [{ key, project: "/srv/one", name: "One", targets: ["one"] }] }) })("sessions.overview");
  assert.equal((await overview(1, 2)).decisions.length, 1);
  const { decisions, needsYou, missing } = await overview(2);
  assert.deepEqual([decisions, needsYou, missing[0]], [[], 0, "Some decisions are left out, because their sessions cannot be shown."]);
});
