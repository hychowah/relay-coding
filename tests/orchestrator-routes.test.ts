import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLog, openMessages, postStatus, record, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { claimRole, releaseRole } from "../packages/coding-mailbox/src/roles.ts";
import { TEXTS } from "../src/orchestrator.ts";
import { HOLD } from "./agy-stand-in.ts";
import { agyLines, agyStep, agyTyped, antigravityStore, at, claudeAgents, codexItem, codexLines, gitTarget, opencodeId, opencodeStore, said, setup, standInDaemon, transcript } from "./fixture.ts";
import { separate } from "./repositories.ts";

const minute = 60_000;

/** The app over a repository, a synthetic mailbox and the stand-ins, with an orchestrator that sleeps. `gitFolder`: the
    repository's Git data is in that folder of its own, inside it. */
async function led(t: TestContext, gitFolder?: string) {
  const target = (dir: string) => gitFolder ? { id: "repo", name: "Repo", description: "Synthetic repository.", directory: separate(join(dir, "repo")).folder, permissionMode: "acceptEdits" } : gitTarget(dir);
  const app = await setup(t, (dir) => [{ ...target(dir), agents: ["claude", "codex", "antigravity", "opencode"] }]), { dir, request, post } = app, repo = join(dir, "repo"), project = join(repo, gitFolder ?? "");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // past an earlier test's read of Claude Code's list
  const db = openLog(join(dir, "mailbox")), daemon = await standInDaemon(t, join(dir, "claude"));
  t.after(() => { db.close(); writeFileSync(claudeAgents.list, "[]"); });
  daemon.answer({ ok: true, op: "reply" });
  mkdirSync(join(dir, "claude", "daemon"), { recursive: true });
  writeFileSync(join(dir, "claude", "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  claudeAgents.ran();
  /** A session's transcript, with how full its context is. */
  const wrote = (id: string, used = .5, reply = "I lead.") => {
    const [first, last] = [said("u1", 1, "user", "Lead."), said("a1", 2, "assistant", [{ type: "text", text: reply }])].map((line) => ({ ...line, cwd: repo })) as any[];
    Object.assign(last.message, { model: "claude-test", usage: { input_tokens: used * 100_000, output_tokens: 0, context_window: 100_000 } });
    transcript(dir, "claude", id, [first, last], Date.now() - minute);
    return `claude:${id}` as Address;
  };
  const listed = () => JSON.parse(readFileSync(claudeAgents.list, "utf8")) as { sessionId: string; status: string; state: string; pid?: number }[];
  /** Every running session ends its turn. */
  const idle = () => { writeFileSync(claudeAgents.list, JSON.stringify(listed().map((agent) => ({ ...agent, status: "idle", state: "done" })))); t.mock.timers.tick(6_000); };
  const old = wrote(randomUUID()), oldId = old.slice("claude:".length);
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: oldId.slice(0, 8), sessionId: oldId, kind: "background", cwd: repo }])); // asleep: listed without a process
  const read = async () => (await request(`/api/orchestrators?${new URLSearchParams({ project })}`)).json();
  return { ...app, repo, project, db, daemon, old, oldId, wrote, listed, idle, read, /** For a Codex or Antigravity session, whose folder the package reads from the real tools. */
    hold: (session: Address) => db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1) ON CONFLICT (project) DO UPDATE SET session = excluded.session").run(project, session),
    claim: (session: Address, replace = false) => claimRole(db, session, { repository: repo, replace }),
    later: (ms: number) => t.mock.timers.tick(ms),
    act: (action: string, body: object = {}, headers = {}) => post(`/api/orchestrators/${action}`, { project, ...body }, headers),
    /** Hand over, as the screen that read the settings sends it. */
    begin: async (session: string) => post("/api/orchestrators/handover", { project, session, permissionMode: (await read()).choices?.permissionMode }),
    async press(action: string, more: object = {}) { const { takeover: { id, rev }, choices } = await read(); return post("/api/orchestrators/handover", { project, id, rev, action, permissionMode: choices?.permissionMode, ...more }); },
    /** The new sessions started since the last look, by their arguments, and the ones stopped. */
    ran() { const calls = claudeAgents.ran().map(({ args }) => args); return { started: calls.filter((args) => args[0] === "--bg" && !args.includes("--resume")), stopped: calls.filter((args) => args[0] === "stop").map((args) => args[1]) }; } };
}

test("Start orchestrator starts one session with the project's own choices, and the + form keeps its own", async (t) => {
  const { act, ran, read, repo, listed, wrote, claim, check, request, restart, dir } = await led(t);
  const first = await read();
  assert.deepEqual([first.role.kind, first.auto, first.choices, first.workspace.worktrees], ["never", false, { agent: "claude", permissionMode: "acceptEdits", message: TEXTS.message }, []]);
  const choices = { agent: "claude", model: "opus", effort: "high", permissionMode: "auto", message: "/lead this repository" };
  assert.deepEqual(first.workspace.agents, ["claude", "codex", "antigravity", "opencode"]);
  for (const wrong of [{ agent: "other" }, { agent: "opencode", permissionMode: "auto" }, { agent: "opencode", permissionMode: "ask-first" }, { message: " " }, { permissionMode: "read-only" }, { model: 5 }, { trustDirectory: "x" }, { agent: "antigravity", permissionMode: "default" }, { project: "/srv/example/notes" }, { project: 5 }])
    assert.equal((await act("start", { ...choices, ...wrong })).status, 400, JSON.stringify(wrong));
  assert.equal((await act("start", choices, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.deepEqual(ran().started, []);

  writeFileSync(join(repo, "untrusted"), repo);
  const untrusted = await act("start", choices);
  assert.deepEqual([untrusted.status, (await untrusted.json()).trustDirectory, (await read()).takeover], [502, repo, undefined]);
  ran();
  const answer = await act("start", { ...choices, trustDirectory: repo }), { agent, id } = await answer.json();
  assert.deepEqual([answer.status, agent], [200, "claude"]);
  assert.deepEqual(ran().started, [["--bg", "--permission-mode", "auto", "--model", "opus", "--effort", "high", `/lead this repository\n\n${TEXTS.claim}`]]);
  assert.equal((await act("start", choices)).status, 409, "one is on its way");
  assert.deepEqual((await (await request("/api/choices/claude")).json()).last, {});
  assert.ok(listed().some(({ sessionId }) => sessionId === id));

  await claim(wrote(id));
  await check();
  restart();
  const { role, takeover, choices: kept } = await read();
  assert.deepEqual([role.by, takeover, kept], [`claude:${id}`, undefined, choices]);
  assert.equal((await act("start", choices)).status, 409);
  assert.ok(!readFileSync(join(dir, "data", "orchestrators.json"), "utf8").includes("takeover"));
});

test("a handover wakes a sleeping orchestrator, and the new one gets its text and what came meanwhile", async (t) => {
  const { begin, act, ran, read, claim, db, old, oldId, daemon, check, idle, wrote, listed, restart } = await led(t);
  await claim(old);
  await act("settings", { agent: "claude", permissionMode: "plan", message: "Lead." });
  for (const session of [`claude:${randomUUID()}`, "orchestrator:/x", 5]) assert.notEqual((await act("handover", { session })).status, 200);
  assert.equal((await begin(old)).status, 200);
  assert.deepEqual([daemon.requests.map(({ text }) => text), (await read()).takeover.step], [[TEXTS.request], "asked"]);
  assert.ok(listed().find(({ sessionId }) => sessionId === oldId)!.pid, "it was woken");
  releaseRole(db, old, "Merge one before two.");
  // From a worker, while nobody has the role.
  record(db, { id: randomUUID(), from: `claude:${randomUUID()}`, role: (await read()).workspace.folder, kind: "hand-back", body: "Done." }, "waiting");
  restart();
  await check();
  const { started, stopped } = ran(), { takeover } = await read();
  assert.deepEqual([started, stopped, takeover.step], [[["--bg", "--permission-mode", "plan", `Lead.\n\n${TEXTS.claim}`]], [], "claiming"]);
  const successor = wrote(takeover.session.slice("claude:".length));
  await claim(successor);
  assert.deepEqual(openMessages(db, successor).messages.map(({ body, handover }) => [body, !!handover]), [["Merge one before two.", true], ["Done.", false]]);
  // Its turn stands at a prompt: it is not cut off.
  writeFileSync(claudeAgents.list, JSON.stringify(listed().map((agent) => ({ ...agent, status: agent.sessionId === oldId ? "waiting" : "idle" }))));
  await check();
  assert.deepEqual([ran().stopped, (await read()).takeover.step], [[], "stopping"]);
  idle();
  await check();
  assert.deepEqual(ran(), { started: [], stopped: [oldId.slice(0, 8)] });
  const { role, previous, takeover: left } = await read();
  assert.deepEqual([role.by, previous, left], [successor, old, undefined]);
});

test("a handover waits for the review its status names, unless that change moved on", async (t) => {
  const { begin, read, claim, db, old, daemon, check, repo, press } = await led(t);
  await claim(old);
  const worker = `claude:${randomUUID()}` as Address;
  record(db, { id: randomUUID(), from: worker, role: repo, to: old, kind: "hand-back", body: "Done." });
  postStatus(db, old, { reviewing: [worker] });
  await begin(old);
  assert.deepEqual([daemon.requests.length, (await read()).takeover.reviewing, (await read()).takeover.offers], [0, true, ["ask-now", "cancel"]]);
  assert.equal((await press("stop")).status, 409);
  assert.equal((await press("explode")).status, 400);
  // Merged since, though its status still names it.
  record(db, { id: randomUUID(), from: old, to: worker, kind: "merged", body: "In." });
  await check();
  assert.deepEqual([daemon.requests.length, (await read()).takeover.step], [1, "asked"]);
});

test("automatic hands over a full orchestrator, and does nothing while Claude Code cannot say what runs", async (t) => {
  const { act, read, claim, wrote, old, oldId, daemon, check, later, ran, press, db, repo, post, request } = await led(t);
  // Hidden from the graph all the while, which changes only what is drawn.
  assert.equal((await post("/api/graph/hidden", { project: repo, hidden: true })).status, 200);
  const hidden = async () => { const { projects, workspaces } = await (await request("/api/graph")).json(), { waiting } = workspaces.find(({ project }: any) => project === repo); return [projects.length, waiting]; };
  wrote(oldId, .85);
  await claim(old);
  await check();
  assert.equal((await read()).takeover, undefined, "off until the user turns it on");
  assert.equal((await act("settings", { auto: "yes" })).status, 400);
  assert.equal((await act("settings", { auto: true })).status, 200);
  writeFileSync(`${claudeAgents.list}.fails`, "no");
  await check();
  assert.deepEqual([daemon.requests.length, (await read()).takeover], [0, undefined]);
  later(minute);
  await check();
  assert.deepEqual([daemon.requests.length, (await read()).takeover.by], [1, "auto"]);
  await act("settings", { auto: false });
  releaseRole(db, old, "Go on.");
  await check();
  assert.deepEqual([ran().started, (await read()).takeover.paused], [[], "off"]);
  assert.deepEqual(await hidden(), [0, 1], "its handover needs the user, and the list says so");
  assert.equal((await press("continue")).status, 200);
  assert.equal(ran().started.length, 1);
});

test("Start fresh replaces an orchestrator that does not answer", async (t) => {
  const { begin, read, claim, wrote, old, oldId, check, later, ran, press, idle } = await led(t);
  await claim(old);
  await begin(old);
  later(10 * minute);
  ran();
  assert.equal((await press("fresh")).status, 200);
  const [args] = ran().started, { takeover } = await read();
  assert.equal(args!.at(-1), `${TEXTS.message}\n\n${TEXTS.replace}`);
  await claim(wrote(takeover.session.slice("claude:".length)), true);
  idle();
  await check();
  assert.deepEqual([ran().stopped, (await read()).takeover], [[oldId.slice(0, 8)], undefined]);
});

test("an unclear start is never repeated, also after a restart", async (t) => {
  const { begin, read, claim, db, old, check, ran, restart, later } = await led(t);
  await claim(old);
  await begin(old);
  releaseRole(db, old, "Go on.");
  ran();
  // Claude Code names a new session that its list never shows.
  let done = false;
  const moved = check().then(() => { done = true; });
  while (!done) { writeFileSync(claudeAgents.list, "[]"); later(1_000); await new Promise((next) => setTimeout(next, 20)); }
  await moved;
  const { takeover } = await read();
  assert.deepEqual([ran().started.length, takeover.step, takeover.session, takeover.offers], [1, "claiming", undefined, ["give-back", "leave"]]);
  assert.match(takeover.problem, /its list does not show it/);
  restart();
  later(6 * minute);
  await check();
  await check();
  assert.deepEqual([ran().started, (await read()).takeover.step], [[], "claiming"]);
});

test("a Codex orchestrator hands over to a Codex session, and nothing of it is stopped at rest", async (t) => {
  const { begin, act, read, codex, hold, db, dir, repo, check } = await led(t), id = "019f0000-0000-7000-8000-00000000abcd", old = `codex:${id}` as Address;
  transcript(dir, "codex", id, codexLines(id).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: repo } } : line)
    .concat({ timestamp: at(4), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }));
  hold(old);
  assert.equal((await act("settings", { agent: "codex", message: "Lead." })).status, 200);
  assert.equal((await read()).choices.permissionMode, "default", "saved as the mode it means now");
  assert.equal((await begin(old)).status, 200);
  const turns = () => codex.calls.filter(({ method }) => method === "turn/start").map(({ params }) => [params.threadId, params.input[0].text]);
  assert.deepEqual([(await read()).takeover.problem, turns()], [undefined, [[id, TEXTS.request]]]);
  releaseRole(db, old, "Go on.");
  await check();
  const { takeover } = await read(), successor = takeover.session as Address;
  assert.deepEqual(turns()[1], [successor.slice("codex:".length), `Lead.\n\n${TEXTS.claim}`]);
  assert.ok(codex.calls.find(({ method }) => method === "thread/start")!.params.approvalPolicy);
  hold(successor);
  // Its turn stands at an approval: that is no rest.
  codex.answers["thread/loaded/list"] = () => ({ data: [id], nextCursor: null });
  codex.notify("thread/status/changed", { threadId: id, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  await new Promise((next) => setTimeout(next, 50));
  await check();
  assert.equal((await read()).takeover.step, "stopping");
  codex.notify("thread/status/changed", { threadId: id, status: { type: "idle" } });
  await new Promise((next) => setTimeout(next, 50));
  await check();
  const { previous, takeover: left } = await read();
  assert.deepEqual([previous, left, codex.calls.filter(({ method }) => method === "turn/interrupt")], [old, undefined, []]);
});

test("a turn that was left open long ago still counts, so nothing is sent into it", async (t) => {
  const { begin, read, codex, agy, hold, dir, repo, check, press } = await led(t), long = Date.now() - 40 * minute;
  const codexId = "019f0000-0000-7000-8000-00000000abcd", agyId = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  const lines = codexLines(codexId).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: repo } } : line);
  const ended = { timestamp: at(4), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } };
  store.steps(agyId, agyLines(), long);
  for (const { old, write, sent } of [
    { old: `codex:${codexId}`, write: (open: boolean) => { transcript(dir, "codex", codexId, open ? lines : [...lines, ended], long); }, sent: () => codex.calls.filter(({ method }) => method === "turn/start").length },
    { old: `antigravity:${agyId}`, write: (open: boolean) => store.conversation(agyId, { workspace: repo, working: open, modified: long }), sent: () => agy.sent("session/prompt").length }]) {
    write(true);
    hold(old as Address);
    assert.equal((await begin(old)).status, 200);
    await check();
    const { step, oldBusy } = (await read()).takeover;
    assert.deepEqual([step, oldBusy, sent()], ["waiting", "working", 0], old);
    write(false);
    await check();
    assert.deepEqual([(await read()).takeover.step, sent()], ["asked", 1], old);
    // The next agent's round begins without it.
    hold(`claude:${randomUUID()}`);
    await check();
    await press("leave");
  }
});

test("a handover waits for the answer to a sleeping orchestrator's question, and Ask now skips it", async (t) => {
  const { begin, read, codex, agy, daemon, hold, wrote, oldId, dir, repo, check, press } = await led(t), asked = Date.now() - 40 * minute, question = "Shall I merge the first?";
  const codexId = "019f0000-0000-7000-8000-00000000abce", agyId = randomUUID(), store = antigravityStore(join(dir, "antigravity"));
  wrote(oldId, .5, question);
  transcript(dir, "codex", codexId, [...codexLines(codexId).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: repo } } : line),
    codexItem(4, "AgentMessage", question), { timestamp: at(5), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }], asked);
  store.conversation(agyId, { workspace: repo, modified: asked });
  store.steps(agyId, [agyStep(0, 0, "USER_INPUT", { content: "<USER_REQUEST>\nLead.\n</USER_REQUEST>" }), agyStep(1, 1, "PLANNER_RESPONSE", { content: question })], asked);
  for (const { old, sent } of [{ old: `claude:${oldId}`, sent: () => daemon.requests.length },
    { old: `codex:${codexId}`, sent: () => codex.calls.filter(({ method }) => method === "turn/start").length },
    { old: `antigravity:${agyId}`, sent: () => agy.sent("session/prompt").length }]) {
    hold(old as Address);
    assert.equal((await begin(old)).status, 200);
    await check();
    const { step, oldBusy, offers } = (await read()).takeover;
    assert.deepEqual([step, oldBusy, offers, sent()], ["waiting", "asking", ["ask-now", "cancel"], 0], old);
    assert.equal((await press("ask-now")).status, 200);
    assert.deepEqual([(await read()).takeover.step, sent()], ["asked", 1], old);
    // The next agent's round begins without it.
    hold(`claude:${randomUUID()}`);
    await check();
    await press("leave");
  }
});

test("a handover goes on once the question is marked as not waiting, and waits for one only Claude Code named, also after the process exits", async (t) => {
  const { begin, claim, read, check, press, post, daemon, old, oldId, wrote, listed, later, request } = await led(t);
  await claim(old);
  wrote(oldId, .5, "Tell me which branch goes first.");
  writeFileSync(claudeAgents.list, JSON.stringify(listed().map((agent) => ({ ...agent, pid: process.pid, status: "idle", state: "blocked" }))));
  later(6_000);
  assert.equal((await begin(old)).status, 200);
  await check();
  assert.equal((await read()).takeover.oldBusy, "asking");
  writeFileSync(claudeAgents.list, "[]");
  later(6_000);
  await check();
  assert.deepEqual([(await read()).takeover.oldBusy, daemon.requests.length], ["asking", 0]);
  const { asked } = (await (await request(`/api/conversations/claude/${oldId}`)).json()).session;
  // The panel still offers Ask now until its next reading, and pressing it then counts.
  const { takeover: { id, rev } } = await read();
  assert.equal((await post(`/api/conversations/claude/${oldId}/not-waiting`, { asked })).status, 200);
  await press("ask-now", { id, rev });
  assert.deepEqual([(await read()).takeover.step, daemon.requests.length], ["asked", 1]);
});

test("a request that waits in an Antigravity session's queue is not taken for sent", async (t) => {
  const { begin, read, agy, hold, dir, repo, press, later } = await led(t), id = randomUUID(), old = `antigravity:${id}` as Address, store = antigravityStore(join(dir, "antigravity"));
  store.conversation(id, { workspace: repo });
  store.steps(id, agyLines());
  hold(old);
  // agy has the first request and keeps its turn open, so a second one waits behind it.
  agy.answers["session/prompt"] = ({ sessionId, prompt }) => { agyTyped(join(dir, "antigravity"), sessionId, prompt[0].text); return HOLD; };
  await begin(old);
  assert.deepEqual([(await read()).takeover.problem, (await read()).takeover.offers], [undefined, ["cancel"]]);
  later(10 * minute);
  assert.equal((await press("retry")).status, 200);
  const { takeover } = await read();
  assert.equal(takeover.step, "asked");
  assert.match(takeover.problem, /queue/);
});

const CLAIM_TOOL = "coding-mailbox_claim_orchestrator";
/** `led`, with an OpenCode session at rest that holds the role and this app's OpenCode server, whose tools are `tools`. */
async function ledByOpencode(t: TestContext, tools: string[] = [CLAIM_TOOL]) {
  const app = await led(t), { opencode, dir, repo, hold, act } = app, store = opencodeStore(join(dir, "opencode")), id = opencodeId("ses", 1), old = `opencode:${id}` as Address;
  store.session(id, { title: "Lead", folder: repo, at: Date.now() - minute });
  store.prompt(id, 1, Date.now() - minute, "Lead.");
  store.answer(id, 2, Date.now() - minute, [{ type: "text", text: "I lead." }]);
  hold(old);
  opencode.behave({ tools, agent: [{ name: "build", permission: [] }] });
  assert.equal((await act("settings", { agent: "opencode", permissionMode: "ask-first", message: "Lead." })).status, 200);
  const sent = () => opencode.requests().filter(({ path }) => path.endsWith("/prompt_async")).map(({ path, body }) => [path.split("/")[2], body.parts[0].text]);
  const made = () => opencode.requests().filter(({ method, path }) => method === "POST" && path === "/session").length;
  return { ...app, store, old, id, sent, made, starts: () => opencode.starts().filter(({ args }) => args[0] === "serve").length };
}

test("an OpenCode orchestrator hands over to an OpenCode session, which goes on to one of Claude Code, and nothing is stopped at rest", async (t) => {
  const { begin, act, read, hold, db, id, old, sent, check, opencode, ran, store, wrote, claim } = await ledByOpencode(t);
  assert.equal((await begin(old)).status, 200);
  assert.deepEqual([(await read()).takeover.problem, sent()], [undefined, [[id, TEXTS.request]]]);
  await check();
  assert.equal((await read()).takeover.step, "asked", "the role is still its own");
  releaseRole(db, old, "Go on.");
  await check();
  const { takeover } = await read(), successor = takeover.session as Address, newId = successor.slice("opencode:".length);
  assert.deepEqual([takeover.step, sent()[1]], ["claiming", [newId, `Lead.\n\n${TEXTS.claim}`]]);
  hold(successor);
  // A turn of the old one is not cut off.
  store.prompt(id, 900, Date.now(), "One more thing.");
  await opencode.put({ status: { [id]: { type: "busy" } } });
  await opencode.event((await read()).workspace.folder, "session.status");
  await new Promise((next) => setTimeout(next, 100));
  await check();
  assert.deepEqual([(await read()).takeover.step, (await read()).takeover.oldBusy], ["stopping", "working"]);
  store.answer(id, 901, Date.now(), [{ type: "text", text: "Done." }]);
  await opencode.put({ status: {} });
  await opencode.event((await read()).workspace.folder, "session.status");
  await new Promise((next) => setTimeout(next, 100));
  await check();
  assert.deepEqual([(await read()).previous, (await read()).takeover], [old, undefined]);
  assert.deepEqual(opencode.requests().filter(({ path }) => path.endsWith("/abort")), []);

  assert.equal((await act("settings", { agent: "claude", permissionMode: "auto", message: "Lead." })).status, 200);
  store.answer(newId, 950, Date.now(), [{ type: "text", text: "I lead." }]);
  assert.equal((await begin(successor)).status, 200);
  assert.deepEqual([(await read()).takeover.problem, sent()[2]], [undefined, [newId, TEXTS.request]]);
  releaseRole(db, successor, "Go on again.");
  await check();
  assert.equal(ran().started.length, 1);
  await claim(wrote((await read()).takeover.session.slice("claude:".length)));
  await check();
  assert.equal((await read()).previous, successor);
});

test("without the mailbox's plugin nothing is asked or started, and it is looked for once for each press", async (t) => {
  const { begin, act, read, old, press, sent, made, check, restart, opencode, hold, db, project, starts, later } = await ledByOpencode(t, []);
  const looks = () => opencode.requests().filter(({ path }) => path === "/experimental/tool/ids").length;
  assert.equal((await begin(old)).status, 200);
  const { takeover } = await read();
  assert.deepEqual([takeover.step, takeover.offers, takeover.needsUser, sent(), made()], ["waiting", ["retry", "cancel"], true, [], 0]);
  assert.match(takeover.problem, /does not have the coding mailbox’s plugin.*README\.md.*\.$/);
  const [first, ran] = [looks(), starts()];
  for (let n = 0; n < 3; n++) { later(20 * minute); await check(); }
  restart();
  await check();
  assert.deepEqual([looks(), starts(), (await read()).takeover.step, (await read()).role.by], [first, ran, "waiting", old]);

  // Not known is not missing.
  await opencode.put({ mute: "/experimental/tool/ids" });
  assert.equal((await press("retry")).status, 200);
  assert.match((await read()).takeover.problem, /could not see whether/);
  assert.deepEqual([sent(), made()], [[], 0]);
  await opencode.put({ tools: [CLAIM_TOOL] });
  await press("retry");
  assert.deepEqual([(await read()).takeover.step, sent().length], ["asked", 1]);

  // It goes while the old one writes its handover: the start is refused, and the old one can have the role back.
  await opencode.put({ tools: [] });
  releaseRole(db, old, "Go on.");
  await check();
  assert.deepEqual([(await read()).takeover.step, (await read()).takeover.offers, made()], ["ready", ["retry", "give-back"], 0]);
  hold(old);
  await check();
  await press("dismiss");

  // A first start: nothing is made and nothing stays.
  db.prepare("UPDATE orchestrators SET session = NULL WHERE project = ?").run(project);
  const refused = await act("start", { agent: "opencode", permissionMode: "ask-first", message: "Lead." });
  assert.deepEqual([refused.status, /plugin/.test((await refused.json()).error), made(), (await read()).takeover], [502, true, 0, undefined]);
  await opencode.put({ tools: [CLAIM_TOOL] });
  const started = await act("start", { agent: "opencode", permissionMode: "ask-first", message: "Lead." });
  assert.deepEqual([started.status, (await started.json()).agent, made(), sent().at(-1)![1]], [200, "opencode", 1, `Lead.\n\n${TEXTS.claim}`]);
});

test("automatic asks the user before an OpenCode session starts in its own rules or Plan, and looks for the plugin once", async (t) => {
  const { act, read, claim, wrote, check, sent, made, starts, opencode, later, press, daemon } = await ledByOpencode(t, []), full = wrote(randomUUID(), .9);
  await claim(full, true);
  for (const permissionMode of ["own-rules", "plan"]) {
    await act("settings", { agent: "opencode", permissionMode, message: "Lead." });
    await act("settings", { auto: true });
    await check();
    assert.deepEqual([(await read()).takeover.paused, (await read()).takeover.offers, starts()], ["mode", ["continue", "cancel"], 0], permissionMode);
    await press("cancel");
  }
  await act("settings", { agent: "opencode", permissionMode: "ask-first", message: "Lead." });
  await act("settings", { auto: true });
  await check();
  assert.match((await read()).takeover.problem, /plugin/);
  const looks = () => opencode.requests().filter(({ path }) => path === "/experimental/tool/ids").length, first = looks();
  later(20 * minute);
  await check();
  assert.deepEqual([looks(), first > 0, (await read()).takeover.needsUser, sent(), made(), daemon.requests.length], [first, true, true, [], 0, 0]);
});

test("choices the agent does not have are refused when they are saved", async (t) => {
  const { act, read } = await led(t), agy = { agent: "antigravity", permissionMode: "default", message: "Lead." };
  for (const wrong of [{ effort: "high" }, { model: "no-such-model" }]) assert.equal((await act("settings", { ...agy, ...wrong })).status, 400, JSON.stringify(wrong));
  assert.equal((await act("settings", agy)).status, 200);
  assert.equal((await read()).choices.agent, "antigravity");
  for (const [agent, wrongs, right] of [["claude", [{ effort: "zzz" }], { model: "any-name", effort: "high" }],
    ["codex", [{ model: "no-such" }, { model: "gpt-5-mini", effort: "high" }, { effort: "zzz" }], { model: "gpt-5-codex", effort: "high" }]] as const) {
    for (const wrong of wrongs) for (const action of ["settings", "start"])
      assert.equal((await act(action, { agent, message: "Lead.", ...wrong })).status, 400, `${agent} ${action} ${JSON.stringify(wrong)}`);
    assert.equal((await act("settings", { agent, message: "Lead.", ...right })).status, 200);
  }
});

test("a handover of a project no workspace lists any more asks nothing, and can still be ended and turned off", async (t) => {
  const { act, read, claim, old, daemon, check, press, wrote, oldId, later, post, dir } = await led(t);
  await claim(old);
  wrote(oldId, .9);
  await act("settings", { auto: true });
  // The workspace's folder goes from the menu.
  const { workspace } = await read();
  assert.equal((await post(`/api/workspaces/${workspace.id}/remove`, {})).status, 200);
  later(minute);
  await check();
  const { takeover } = await read();
  assert.deepEqual([takeover.step, takeover.problem, daemon.requests.length], ["waiting", "No workspace here lists this project.", 0]);
  assert.equal((await act("start", { agent: "claude", message: "Lead." })).status, 400);
  assert.equal((await press("cancel")).status, 200);
  assert.equal((await act("settings", { auto: false })).status, 200);
  assert.deepEqual([(await read()).takeover, (await read()).auto], [undefined, false]);
  assert.equal((await act("settings", { auto: false, project: join(dir, "elsewhere") })).status, 400);
});

test("a stop the app makes by itself leaves a turn that began since its last look", async (t) => {
  const { begin, read, claim, db, old, oldId, check, idle, ran, wrote, listed } = await led(t);
  await claim(old);
  await begin(old);
  releaseRole(db, old, "Go on.");
  await check();
  await claim(wrote((await read()).takeover.session.slice("claude:".length)));
  idle();
  ran();
  // The list shows it idle to the look and working to the stop.
  const now = listed(), busy = now.map((agent) => ({ ...agent, ...(agent.sessionId === oldId ? { status: "busy" } : {}) }));
  writeFileSync(claudeAgents.list, JSON.stringify(now));
  writeFileSync(`${claudeAgents.list}.next`, JSON.stringify(busy));
  await check();
  assert.deepEqual([ran().stopped, (await read()).takeover.step], [[], "stopping"]);
  idle();
  await check();
  assert.deepEqual([ran().stopped, (await read()).takeover], [[oldId.slice(0, 8)], undefined]);
});

test("an orchestrator that is just waking, listed without a process for a moment, counts as running", async (t) => {
  const { begin, read, claim, db, old, oldId, check, ran, wrote, listed, repo, request, idle } = await led(t);
  await claim(old);
  await begin(old);
  releaseRole(db, old, "Go on.");
  await check();
  await claim(wrote((await read()).takeover.session.slice("claude:".length)));
  idle();
  ran();
  const waking = (status: string) => {
    const others = listed().filter(({ sessionId }) => sessionId !== oldId), entry = { id: oldId.slice(0, 8), sessionId: oldId, kind: "background", cwd: repo };
    writeFileSync(claudeAgents.list, JSON.stringify([...others, entry]));
    writeFileSync(`${claudeAgents.list}.next`, JSON.stringify([...others, { ...entry, pid: process.pid, status }]));
  };
  waking("busy");
  await check();
  assert.deepEqual([ran().stopped, (await read()).takeover?.step], [[], "stopping"], "it works on, so its handover is not over");
  waking("idle");
  assert.equal((await request(`/api/conversations/claude/${oldId}/stop`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 200);
  assert.deepEqual(ran().stopped, [oldId.slice(0, 8)], "a pressed Stop stops it");
});

test("a saved permission mode the agent does not have counts as one that skips approvals, and starts nothing", async (t) => {
  const { begin, read, claim, old, daemon, dir, repo, restart } = await led(t);
  await claim(old);
  writeFileSync(join(dir, "data", "orchestrators.json"), JSON.stringify({ [repo]: { choices: { agent: "claude", permissionMode: "gone", message: "Lead." } } }));
  restart();
  assert.equal((await read()).skipsApprovals, true);
  assert.equal((await begin(old)).status, 200);
  const { step, problem } = (await read()).takeover;
  assert.deepEqual([step, problem, daemon.requests.length], ["waiting", "The saved permission mode is not one of Claude Code's.", 0]);
});

test("a repository whose Git data is in a folder of its own works in its working folder, with the role and records of that folder's path", async (t) => {
  const { request, post, act, begin, read, hold, wrote, claim, check, restart, db, old, repo, project, dir } = await led(t, ".git-local");
  assert.equal((await request("/api/orchestrators")).status, 400, "no project named");
  // As they stand from before: the role, the saved choices and the hidden choice all by the Git folder's path.
  hold(old);
  const choices = { agent: "claude", permissionMode: "plan", message: "Lead." };
  writeFileSync(join(dir, "data", "orchestrators.json"), JSON.stringify({ [project]: { choices } }));
  writeFileSync(join(dir, "data", "graph-hidden.json"), JSON.stringify([project]));
  const inGitFolder = randomUUID(), elsewhere = randomUUID();
  transcript(dir, "codex", elsewhere, codexLines(elsewhere).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: "/srv/example/elsewhere" } } : line), Date.now() - 2 * minute);
  transcript(dir, "codex", inGitFolder, codexLines(inGitFolder).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: project } } : line), Date.now() - 2 * minute);
  restart();

  // The + form, the changes, the files and a start take the working folder, and none of them the Git folder.
  const space = await (await request("/api/workspaces/repo")).json(), change = `${repo}-change`;
  assert.deepEqual(space.worktrees.map(({ folder, gitName }: any) => [folder, gitName]), [[repo, undefined], [change, undefined]]);
  assert.deepEqual(space.sessions.filter(({ conversation }: any) => conversation.id === inGitFolder).map(({ worktree, worktreeFolder }: any) => [worktree, worktreeFolder]), [["main", repo]]);
  writeFileSync(join(repo, "new.txt"), "New.\n");
  const files = async (worktree: string) => (await request(`/api/workspaces/repo/worktrees/changes?${new URLSearchParams({ worktree })}`));
  assert.ok((await (await files(repo)).json()).changes.some(({ file }: any) => file === "new.txt"));
  const browse = async (worktree: string) => (await request(`/api/workspaces/repo/browser/text?${new URLSearchParams({ worktree, path: "new.txt" })}`));
  assert.equal((await (await browse(repo)).json()).text, "New.\n");
  assert.deepEqual([(await files(project)).status, (await browse(project)).status, (await post("/api/sessions", { targetId: "repo", agent: "claude", worktree: project, text: "Go." })).status], [400, 400, 400]);
  assert.equal((await post("/api/sessions", { targetId: "repo", agent: "claude", worktree: repo, text: "Go." })).status, 200);
  assert.deepEqual(claudeAgents.ran().filter(({ args }) => args[0] === "--bg").map(({ cwd }) => cwd), [repo]);

  // On the graph it shows again, under its own name, and hiding it goes by its folder.
  const graph = async () => { const { projects, workspaces } = await (await request("/api/graph")).json(); return [projects.filter(({ key }: any) => key === `orchestrator:${project}`).map(({ name, orchestrator }: any) => [name, orchestrator?.conversation.id]), workspaces.filter(({ project }: any) => project.startsWith(repo)).map(({ project, name, hidden }: any) => [project, name, !!hidden])]; };
  const askable = async () => (await (await request(`/api/conversations/codex/${elsewhere}/asks`)).json()).projects.map(({ project }: any) => project.name).filter((name: string) => name === "Repo");
  assert.deepEqual([await graph(), await askable()], [[[["Repo", old.slice(7)]], [[repo, "Repo", false]]], ["Repo"]]);
  assert.equal((await post("/api/graph/hidden", { project: repo, hidden: true })).status, 200);
  assert.deepEqual([await graph(), await askable()], [[[], [[repo, "Repo", true]]], []]);

  // A handover starts the new session in the working folder, and its claim there ends it.
  const { role, choices: kept, workspace } = await read();
  assert.deepEqual([role.by, kept, workspace.folder], [old, choices, repo]);
  assert.equal((await act("start", choices)).status, 409, "it has an orchestrator");
  assert.equal((await begin(old)).status, 200);
  releaseRole(db, old, "Go on.");
  await check();
  assert.deepEqual(claudeAgents.ran().filter(({ args }) => args[0] === "--bg" && !args.includes("--resume")).map(({ cwd }) => cwd), [repo]);
  const { takeover } = await read(), successor = wrote(takeover.session.slice("claude:".length));
  assert.deepEqual(await claim(successor), { project: repo });
  await check();
  assert.deepEqual([(await read()).role.by, (await read()).takeover], [successor, undefined]);
});
