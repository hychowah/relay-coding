// OpenCode conversations through the screen's routes, over a synthetic store (tests/fixture.ts `opencodeStore`) and the
// stand-in server (opencode-stand-in.ts); no real OpenCode runs and no real database is opened.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openLog } from "../packages/coding-mailbox/src/message-log.ts";
import { agentNames, isConversationId, type Agent } from "../src/config.ts";
import { createOpencodeConversations } from "../src/opencode/opencode-conversations.ts";
import { OpencodeQueued } from "../src/store.ts";
import { claudeLines, gitTarget, OPENCODE_SECRET, opencodeId, opencodeStore, setup, transcript, updateStream } from "./fixture.ts";

const MINUTE = 60_000, ses = (n: number) => opencodeId("ses", n), url = (n: number) => `/api/conversations/opencode/${ses(n)}`;
const ELSEWHERE = "OpenCode is working on this session in another program. Send to it or stop it there.";

/** A workspace over a git repository, with OpenCode's store beside it. */
async function setUp(t: { after: (fn: () => void) => void }, options = {}) {
  const app = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "opencode"], startApps: ["cards"] }], options), repo = join(app.dir, "repo"), store = opencodeStore(join(app.dir, "opencode"));
  const json = async (path: string) => (await app.request(path)).json();
  const listing = () => json("/api/workspaces/repo?sessions=only");
  const statusOf = async (n: number) => {
    const row = (await listing()).sessions.find((row: any) => row.conversation.id === ses(n)), { session } = await json(url(n));
    assert.equal(row.status, session.status);
    return row.status;
  };
  const say = async (path: string, body: object) => { const response = await app.post(path, body); return [response.status, await response.json()] as [number, any]; };
  const start = (more: object = {}) => say("/api/sessions", { targetId: "repo", agent: "opencode", worktree: repo, permissionMode: "own-rules", text: "First.", ...more });
  /** A session this app started. */
  const started = async (more: object = {}) => { const [code, { id }] = await start(more); assert.equal(code, 200); return `/api/conversations/opencode/${id}`; };
  /** What the server holds, told to the app. */
  const put = async (state: Parameters<typeof app.opencode.put>[0]) => { await app.opencode.put(state); await app.opencode.event(repo, "session.status"); };
  const until = async (path: string, check: (session: any) => unknown) => { for (let tries = 0; tries < 300; tries++) { const page = await json(path); if (check(page.session)) return page; await new Promise((done) => setTimeout(done, 10)); } throw new Error("timed out"); };
  const texts = async (path: string) => (await json(path)).blocks.filter(({ kind }: any) => kind === "user").map(({ text }: any) => text);
  return { ...app, repo, fix: join(app.dir, "repo-fix-x"), store, json, listing, statusOf, say, start, started, put, until, texts };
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
  assert.equal(warning, undefined);
  const { groups } = await json("/api/sessions");
  assert.deepEqual(groups.map(({ project }: any) => project), ["repo", "repo-fix-x", "other"]);
});

test("a session opens with its history, and what cannot be done with it is refused before OpenCode is asked", async (t) => {
  const { store, repo, json, request, post, seen, say, start, opencode } = await setUp(t), at = Date.now() - 60 * MINUTE;
  store.session(ses(1), { title: "Notes", folder: repo, at, model: { id: "example-model", providerID: "example", variant: "high" } });
  for (let n = 1; n <= 250; n++) store.prompt(ses(1), n, at + n, `m${n}`);
  const { session, blocks, before } = await json(url(1));
  assert.deepEqual([session.title, session.agentName, session.status, session.cannotSend, session.instead, session.model, session.effort, session.permissionMode, session.worktree, session.attachmentLimits],
    ["Notes", "OpenCode", "idle", undefined, undefined, "example/example-model", "high", "own-rules", repo, undefined]);
  assert.deepEqual([blocks.length, blocks[0].text, blocks.at(-1).text], [200, "m51", "m250"]);
  const older = await json(`${url(1)}/history?before=${before}`);
  assert.deepEqual([older.blocks.length, older.blocks.at(-1).text, older.before], [50, "m50", null]);
  // Its id counts by case.
  for (const id of [ses(1).toLowerCase(), ses(9), randomUUID()]) assert.equal((await request(`/api/conversations/opencode/${id}`)).status, 404);
  const file = [{ filename: "a.txt", mimeType: "text/plain", content: "YQ==" }], requestId = randomUUID();
  for (const body of [{ files: file }, { answerTo: "x" }, { resume: true }, { clearStaleClaim: true }, { text: " " }]) assert.equal((await say(`${url(1)}/messages`, { text: "Hi.", requestId, ...body }))[0], 400, JSON.stringify(body));
  assert.match((await say(`${url(1)}/messages`, { text: "Hi.", requestId, files: file }))[1].error, /takes? no files/);
  for (const body of [{}, { model: "x" }, { effort: "high" }, { permissionMode: "yolo" }, { model: null }, { effort: null, permissionMode: "plan" }]) assert.equal((await say(`${url(1)}/settings`, body))[0], 400, JSON.stringify(body));
  assert.equal((await say(`${url(9)}/settings`, { permissionMode: "plan" }))[0], 404);
  for (const body of [{ files: file }, { permissionMode: undefined }, { permissionMode: "yolo" }, { model: "x" }, { effort: "high" }, { name: "Mine" }]) assert.equal((await start(body))[0], 400, JSON.stringify(body));
  // Another app never starts it in a mode that acts without asking.
  for (const permissionMode of ["own-rules", "plan"]) assert.match((await start({ caller: "cards", permissionMode }))[1].error, /skips approvals/);
  // Nothing ran here, so nothing waits and nothing stops.
  assert.deepEqual([(await say(`${url(1)}/approvals/per_1`, { decision: "approve" }))[0], (await say(`${url(1)}/questions/que_1`, { text: "x" }))[0], (await say(`${url(1)}/stop`, {}))[0]], [409, 409, 502]);
  assert.deepEqual(opencode.runs(), []);
  // What only this app keeps works.
  assert.equal((await post(`${url(1)}/pin`, { pinned: true })).status, 200);
  assert.equal((await post(`${url(1)}/rename`, { title: "Mine" })).status, 200);
  assert.equal((await json(url(1))).session.title, "Mine");
  assert.ok(seen.every((answer) => !answer.includes(OPENCODE_SECRET)));
});

test("a choice on the screen waits for the next message, and a start takes a model from the list", async (t) => {
  const { json, say, started, start, opencode, until, put } = await setUp(t), path = await started();
  await until(path, ({ status }: any) => status === "idle");
  const offer = { providers: [{ id: "example", name: "Example", models: { "default-model": { variants: { low: {}, high: {} } }, "team/other": { variants: { high: {} } } } }] };
  const set = (body: object) => say(`${path}/settings`, body), of = async () => { const { model, effort, permissionMode, choices, settingsWaiting = false } = (await json(path)).session; return [model, effort, permissionMode, choices.efforts, settingsWaiting]; };
  assert.deepEqual(await of(), ["example/default-model", null, "own-rules", [], false]);
  assert.match((await set({ model: "example/team/other" }))[1].error, /Load the models again/);
  await opencode.put({ providers: offer, agent: [{ name: "build", permission: [] }] });
  await say("/api/choices/opencode/models", {});
  assert.equal((await set({ effort: "max" }))[0], 400);
  assert.equal((await set({ effort: "high" }))[0], 200);
  // A new model keeps the effort it has.
  assert.equal((await set({ model: "example/team/other" }))[0], 200);
  assert.deepEqual(await of(), ["example/team/other", "high", "own-rules", ["high"], true]);
  assert.equal((await set({ effort: null }))[0], 200);
  assert.equal((await set({ permissionMode: "plan" }))[0], 200);
  const { settingsNote, settingsWarning } = (await json(path)).session;
  assert.match(settingsNote, /goes out with your next message here/);
  assert.equal(settingsWarning, undefined);
  await say(`${path}/messages`, { text: "Second.", requestId: randomUUID() });
  assert.deepEqual(await of(), ["example/team/other", null, "plan", ["high"], false]);
  const { body } = opencode.requests().findLast(({ path }) => path.endsWith("/prompt_async"))!;
  assert.deepEqual([body.agent, body.model, body.variant], ["plan", { providerID: "example", modelID: "team/other" }, "default"]);
  // One that OpenCode kept in Ask first is said without the menu.
  await set({ permissionMode: "ask-first" });
  await say(`${path}/messages`, { text: "Third.", requestId: randomUUID() });
  await opencode.put({ keepsRules: true });
  await set({ permissionMode: "own-rules" });
  await say(`${path}/messages`, { text: "Fourth.", requestId: randomUUID() });
  for (let tries = 0; !(await json(path)).session.settingsWarning; tries++) { assert.ok(tries < 100); await new Promise((done) => setTimeout(done, 20)); }
  assert.match((await json(path)).session.settingsNote, /did not leave Ask first/);
  // Not while it works.
  await put({ status: { [path.split("/").at(-1)!]: { type: "busy" } } });
  await until(path, ({ settingsUnavailable }: any) => settingsUnavailable === "Wait until OpenCode ends its turn.");
  assert.deepEqual(await set({ permissionMode: "own-rules" }), [409, { error: "The setting was not changed: Wait until OpenCode ends its turn." }]);
  // +
  for (const body of [{ effort: "high" }, { model: "example/gone" }, { model: "example/team/other", effort: "low" }]) assert.equal((await start(body))[0], 400, JSON.stringify(body));
  const other = await started({ model: "example/team/other", effort: "high" }), { session } = await json(other);
  assert.deepEqual([session.model, session.effort, (await json("/api/choices/opencode")).last], ["example/team/other", "high", { model: "example/team/other", effort: "high" }]);
});

test("the models load on the user's press only, and stay after a restart", async (t) => {
  const { json, say, request, opencode, restart } = await setUp(t), press = () => say("/api/choices/opencode/models", {});
  assert.deepEqual([(await json("/api/choices/opencode")).models, opencode.starts().length], [[], 0]);
  assert.deepEqual(await press(), [502, { error: "OpenCode's models could not be listed: OpenCode answered in a form this app does not know." }]);
  // The next press starts the server again, which is at rest, so what the user connected since is there.
  opencode.behave({ providers: { providers: [{ id: "example", name: "Example", key: "k", models: { small: { name: "Small", variants: { high: {} } } } }] } });
  const [code, { models, modelsAt }] = await press();
  assert.deepEqual([code, models], [200, [{ id: "example/small", label: "Small", provider: "Example", efforts: ["high"] }]]);
  restart();
  const kept = await json("/api/choices/opencode");
  assert.deepEqual([kept.models, kept.modelsAt], [models, modelsAt]);
  assert.equal((await request("/api/choices/opencode/models", { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: "{}" })).status, 403);
});

test("the user asks another project for a session, and then tells the session, each once", async (t) => {
  const { store, repo, dir, say, texts, request, put } = await setUp(t), at = Date.now() - 60 * MINUTE, ledger = join(dir, "ledger"), db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  mkdirSync(ledger);
  store.session(ses(1), { title: "Notes", folder: repo, at });
  store.session(ses(2), { title: "Ledger lead", folder: ledger, at });
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(ledger, `opencode:${ses(2)}`);
  assert.deepEqual((await (await request(`${url(1)}/asks`)).json()).projects.filter(({ project }: any) => project.name === "ledger").map(({ problem }: any) => problem), [undefined]);
  const press = (n: number, text: string, projectAsk: object) => say(`${url(n)}/messages`, { text, requestId: randomUUID(), projectAsk: { session: `opencode:${ses(1)}`, ...projectAsk } }), id = randomUUID();
  const [code, { ask }] = await press(2, "Will you change the schema?", { id, rev: 0, step: "ask", own: { project: ledger, why: "Its schema must change." } });
  assert.deepEqual([code, ask.step, ask.how, await texts(url(2))], [200, "tell", "open", ["Will you change the schema?"]]);
  await put({ status: {} });
  const [told, answer] = await press(1, "The ledger was asked.", { id, rev: ask.rev, step: "tell" });
  assert.deepEqual([told, answer.ask.how, await texts(url(1)), await texts(url(2))], [200, "done", ["The ledger was asked."], ["Will you change the schema?"]]);
  assert.equal((await press(1, "The ledger was asked.", { id, rev: ask.rev, step: "tell" }))[0], 409);
});

test("the user starts a session in a mode, sends to it, and a second press sends nothing more", async (t) => {
  const { json, say, started, texts, call, draft, action } = await setUp(t);
  const { models, efforts, permissionMode, permissionModes, attachmentLimits } = await json("/api/choices/opencode");
  assert.deepEqual([models, efforts, permissionMode, attachmentLimits, permissionModes.map(({ id, skipsApprovals }: any) => [id, !!skipsApprovals])], [[], [], "own-rules", undefined, [["own-rules", true], ["plan", true], ["ask-first", false]]]);
  assert.match(permissionModes[2].note, /can empty a file.*password/);
  const plan = await started({ permissionMode: "plan" }), message = { text: "Second.", requestId: randomUUID() };
  assert.equal((await json(plan)).session.permissionMode, "plan");
  assert.deepEqual(await say(`${plan}/messages`, message), [200, {}]);
  assert.equal((await say(`${plan}/messages`, message))[0], 200);
  assert.deepEqual(await texts(plan), ["First.", "Second."]);
  // A draft of Relay's agent, on the user's Start.
  assert.ok(call);
  const { draftId } = await draft({ targetId: "repo", agent: "opencode", request: "From a draft." }), { draft: begun } = await (await action(draftId, "start", { text: "From a draft." })).json();
  assert.deepEqual([begun.status, begun.conversation.agent, await texts(`/api/conversations/opencode/${begun.conversation.id}`)], ["started", "opencode", ["From a draft."]]);
});

test("a refused message says OpenCode's reason, and the same press again sends it", async (t) => {
  const { say, started, texts, opencode, store, json } = await setUp(t), id = await started(), message = { text: "Hello.", requestId: randomUUID() };
  // The answer to this app's first message never ended.
  const [{ id: first }] = store.read("SELECT id FROM message WHERE session_id = ?", id.split("/").at(-1)!) as [{ id: string }];
  store.message(id.split("/").at(-1)!, 9, Date.now() + 1, { role: "assistant", parentID: first, time: { created: Date.now() } }, [{ type: "text", text: "Working" }]);
  await opencode.put({ prompt: { fails: "No provider is connected" } });
  const [code, body] = await say(`${id}/messages`, message);
  assert.deepEqual([code, body.uncertain, /No provider is connected/.test(body.error)], [502, undefined, true]);
  // That turn is still this app's and not another program's.
  const { session } = await json(id);
  assert.deepEqual([session.status, session.cannotSend], ["idle", undefined]);
  await opencode.put({ prompt: { after: 10 } });
  assert.deepEqual(await say(`${id}/messages`, message), [200, {}]);
  assert.deepEqual(await texts(id), ["First.", "Hello."]);
});

test("the same press again finds a message that came late, also while another program works by then", async (t) => {
  const { say, started, texts, opencode, store } = await setUp(t, { opencodeWaits: { confirm: 200 } }), path = await started(), id = path.split("/").at(-1)!, message = { text: "Hello.", requestId: randomUUID() };
  await opencode.put({ prompt: { after: 500 } });
  const [code, body] = await say(`${path}/messages`, message);
  assert.deepEqual([code, body.unconfirmed, /did not confirm the message/.test(body.error)], [502, true, true]);
  // Not there yet, and a terminal goes on in it: this message's state is still not known.
  store.message(id, 8, Date.now() + 10_000, { role: "user" }, [{ type: "text", text: "From a terminal." }]);
  assert.equal((await say(`${path}/messages`, message))[1].unconfirmed, true);
  for (let tries = 0; tries < 200 && !(await texts(path)).includes("Hello."); tries++) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(await say(`${path}/messages`, message), [200, {}]);
  assert.equal((await texts(path)).filter((text: string) => text === "Hello.").length, 1);
});

test("a turn that OpenCode shortened on its way is still this app's, and a terminal's stays the terminal's", async (t) => {
  const { store, repo, json, started } = await setUp(t), path = await started(), now = Date.now();
  store.session(ses(1), { folder: repo, at: now });
  store.prompt(ses(1), 20, now, "From a terminal.");
  for (const [id, n] of [[path.split("/").at(-1)!, 30], [ses(1), 40]] as const) {
    store.message(id, n, now + 5_000, { role: "user" }, [{ type: "compaction", auto: true }]);
    store.answer(id, n + 1, now + 5_001, [{ type: "text", text: "A summary." }], { summary: true, parentID: opencodeId("msg", n) });
    store.message(id, n + 2, now + 5_002, { role: "user" }, [{ type: "text", text: "Continue.", synthetic: true, metadata: { compaction_continue: true } }]);
    store.message(id, n + 3, now + 5_003, { role: "assistant", parentID: opencodeId("msg", n + 2), time: { created: now } }, [{ type: "text", text: "Working" }]);
  }
  assert.deepEqual([(await json(path)).session.cannotSend, (await json(url(1))).session.cannotSend], [undefined, ELSEWHERE]);
});

test("a question and an approval show on the page, take the user's answer, and Stop ends the turn", async (t) => {
  const { say, started, put, until, listing, opencode } = await setUp(t), path = await started(), id = path.split("/").at(-1)!, busy = { [id]: { type: "busy" } };
  assert.equal((await until(path, ({ status }) => status === "idle")).session.turnStartedAt, undefined);
  await put({ status: busy, permission: [{ id: "per_1", sessionID: id, permission: "bash", patterns: ["npm test"], metadata: {}, always: [] }] });
  const { blocks } = await until(path, ({ status }) => status === "waiting"), { approval } = blocks.find((block: any) => block.approval);
  assert.deepEqual([approval.requestId, approval.state, (await listing()).sessions[0].status], ["per_1", "pending", "waiting"]);
  assert.equal((await say(`${path}/messages`, { text: "More.", requestId: randomUUID() }))[0], 502);
  assert.deepEqual(await say(`${path}/approvals/per_1`, { decision: "deny" }), [200, { ok: true }]);
  assert.equal((await say(`${path}/approvals/per_1`, { decision: "deny" }))[0], 409);
  // One that OpenCode took without saying so is not said to have failed.
  await put({ permission: [{ id: "per_2", sessionID: id, permission: "bash", patterns: ["ls"], metadata: {}, always: [] }], mute: "/permission/per_2/reply" });
  await until(path, ({ status }) => status === "waiting");
  assert.match((await say(`${path}/approvals/per_2`, { decision: "deny" }))[1].error, /did not confirm it .*Look at the conversation/);
  await put({ permission: [] });
  await until(path, ({ status }) => status === "running");
  await put({ question: [{ id: "que_1", sessionID: id, questions: [{ question: "Which colour?", header: "Colour", options: [{ label: "Red", description: "" }] }] }] });
  const page = await until(path, ({ asking }) => asking), asked = page.blocks.find((block: any) => block.approval?.followUp).approval;
  assert.equal(page.session.status, "waiting");
  assert.deepEqual(await say(`${path}/questions/${asked.requestId}`, { text: "Red" }), [200, { ok: true }]);
  await until(path, ({ status }) => status === "running");
  assert.deepEqual(await say(`${path}/stop`, {}), [200, { ok: true }]);
  await until(path, ({ status }) => status === "idle");
  assert.equal(opencode.requests().filter(({ path }) => path.endsWith("/abort")).length, 1);
});

test("while another program works in a session it takes no message, also when the page was older, and this app's own turn is not another's", async (t) => {
  const { store, repo, json, say, started, texts, opencode } = await setUp(t), now = Date.now(), message = () => ({ text: "Hello.", requestId: randomUUID() });
  store.session(ses(1), { folder: repo, at: now - 60 * MINUTE });
  store.answer(ses(1), 1, now - 60 * MINUTE, [{ type: "text", text: "Done." }]);
  assert.equal((await json(url(1))).session.cannotSend, undefined);
  // A terminal goes on with it after the page was read.
  store.prompt(ses(1), 2, now, "Go on.");
  store.message(ses(1), 3, now, { role: "assistant", parentID: opencodeId("msg", 2), time: { created: now } }, [{ type: "text", text: "Working" }]);
  const [code, { error }] = await say(`${url(1)}/messages`, message());
  assert.deepEqual([code, error.includes(ELSEWHERE)], [502, true]);
  assert.deepEqual([(await json(url(1))).session.cannotSend, (await json(url(1))).session.status, opencode.runs()], [ELSEWHERE, "running", []]);
  // An answer to this app's own message that never ended, as after its server died: nothing works in it.
  const path = await started(), id = path.split("/").at(-1)!;
  const [{ id: prompt }] = store.read("SELECT id FROM message WHERE session_id = ?", id) as [{ id: string }];
  store.message(id, 9, Date.now() + 1, { role: "assistant", parentID: prompt, time: { created: now } }, [{ type: "text", text: "Working" }]);
  const { session } = await json(path);
  assert.deepEqual([session.status, session.cannotSend], ["idle", undefined]);
  assert.equal((await say(`${path}/messages`, message()))[0], 200);
  assert.deepEqual(await texts(path), ["First.", "Hello."]);
});

test("an answer given in For you says why OpenCode cannot take it, and the decision stays", async (t) => {
  const { store, repo, json, say, opencode, texts } = await setUp(t), at = Date.now() - 10 * MINUTE;
  store.session(ses(1), { folder: repo, at });
  store.answer(ses(1), 1, at, [{ type: "text", text: "Shall I go on?" }]);
  const decision = `opencode:${ses(1)}:reply:${at}`, decisions = async () => (await json("/api/graph")).forYou.decisions.map(({ id }: any) => id);
  assert.deepEqual(await decisions(), [decision]);
  opencode.behave({ version: "2.0.0" });
  const answer = { text: "Yes.", decision, requestId: randomUUID() }, [code, body] = await say(`${url(1)}/messages`, answer);
  assert.deepEqual([code, /OpenCode 2\.0\.0 is not supported/.test(body.error), await decisions()], [502, true, [decision]]);
  opencode.behave({});
  assert.equal((await say(`${url(1)}/messages`, answer))[0], 200);
  assert.deepEqual([await texts(url(1)), await decisions()], [["Yes."], []]);
});

test("a session at rest whose folder was removed gets no message", async (t) => {
  const { store, dir, json } = await setUp(t), at = Date.now() - 10 * MINUTE;
  store.session(ses(1), { folder: join(dir, "gone"), at });
  store.answer(ses(1), 1, at, [{ type: "text", text: "Shall I go on?" }]);
  assert.deepEqual((await json(url(1))).session.instead, { why: "folder-gone" });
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
  const { read, now } = createOpencodeConversations(join(dir, "opencode"), { live: () => undefined, sent: () => false, finding: () => false, next: () => undefined, beforeRecord: () => {} } as any, { kept: () => undefined }, { mayAsk: () => true, of: (_agent, { reply }) => reply.endsAsking ? { asking: true } : {} }, new OpencodeQueued(join(dir, "data")));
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

test("a message of another session waits in sight, and one that stops asks the user in the graph, with who sent it", async (t) => {
  const { dir, repo, json, say, started, put, until, listing, texts, request, take } = await setUp(t), path = await started(), id = path.split("/").at(-1)!, messageId = randomUUID(), sender = randomUUID();
  transcript(dir, "claude", sender, claudeLines.map((line) => ({ ...line, cwd: repo })));
  const mail = { messageId, from: `claude:${sender}`, text: "Please check this.", resume: true };
  await put({ status: { [id]: { type: "busy" } } });
  await until(path, ({ status }) => status === "running");
  assert.equal(await take(id, mail), "queued");
  const { messageQueue, held } = (await json(path)).session;
  assert.deepEqual([messageQueue, held], [{ queued: [{ requestId: messageId, from: mail.from, text: mail.text,
    sender: { by: "session", agent: "claude", name: "Login fix", agentName: "Claude Code", conversation: { agent: "claude", id: sender } } }], canHold: true }, undefined]);
  // Stopping the session keeps the next message from starting it again.
  assert.deepEqual(await say(`${path}/stop`, {}), [200, { ok: true }]);
  await put({ status: {} });
  const stopped = (await until(path, ({ held, status }) => held && status === "idle")).session;
  assert.match(stopped.messageQueue.error, /until you choose Go on/);
  const row = (await listing()).sessions.find(({ conversation }: any) => conversation.id === id);
  assert.deepEqual([row.held, (await json("/api/sessions")).activity.flatMap(({ waiting }: any) => waiting).includes(`opencode:${id}`)], [true, true]);
  const [decision] = (await json("/api/graph")).forYou.decisions.filter(({ session }: any) => session === `opencode:${id}`);
  assert.equal(decision.kind, "held");
  assert.match(decision.says, /^A message waits for you to let it go on, from (“.+”|a Claude Code session)$/);
  assert.doesNotMatch(JSON.stringify(decision), /Please check this/);
  // The user's own message goes first, and then theirs on their word.
  assert.equal((await say(`${path}/messages`, { text: "Mine.", requestId: randomUUID() }))[0], 200);
  assert.deepEqual(await texts(path), ["First.", "Mine."]);
  assert.deepEqual(await say(`${path}/queue`, { hold: false }), [200, { ok: true }]);
  await until(path, ({ messageQueue }) => !messageQueue);
  assert.deepEqual(await texts(path), ["First.", "Mine.", mail.text]);
  assert.equal((await json("/api/graph")).forYou.decisions.filter(({ kind }: any) => kind === "held").length, 0);
  // Taken out, it never goes.
  await put({ status: { [id]: { type: "busy" } } });
  await until(path, ({ status }) => status === "running");
  const second = { ...mail, messageId: randomUUID(), text: "Not this." };
  await take(id, second);
  assert.deepEqual([await say(`${path}/queue`, { hold: true }), (await json(path)).session.held], [[200, { ok: true }], true]);
  assert.deepEqual([(await say(`${path}/withdraw`, { requestId: second.messageId }))[0], (await say(`${path}/withdraw`, { requestId: second.messageId }))[0]], [200, 409]);
  for (const [to, body] of [[path, {}], [`/api/conversations/claude/${sender}`, { hold: true }]] as const) assert.equal((await say(`${to}/queue`, body))[0], 400);
  assert.equal((await request(`${path}/queue`, { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: "{}" })).status, 403);
});

test("another session's message waits for a terminal's turn without starting a server, and a session that is archived or a subagent's gets none", async (t) => {
  const { repo, store, opencode, json, until, texts, take } = await setUp(t), at = Date.now(), mail = (text: string) => ({ messageId: randomUUID(), from: `claude:${randomUUID()}`, text, resume: true });
  store.session(ses(1), { folder: repo, at });
  store.message(ses(1), 1, at, { role: "assistant", time: { created: at } }, [{ type: "text", text: "Working" }]);
  assert.deepEqual([await take(ses(1), mail("After it.")), opencode.starts().length], ["queued", 0]);
  store.session(ses(2), { folder: repo, at, archived: at });
  store.session(ses(3), { folder: repo, at, parent: ses(1) });
  for (const n of [2, 3, 4]) await assert.rejects(take(ses(n), mail("Not here.")), /no longer in OpenCode/);
  assert.equal(opencode.starts().length, 0);
  // The turn ends in the terminal, and the message then starts this app's server.
  store.answer(ses(1), 1, at, [{ type: "text", text: "Done." }]);
  for (let tries = 0; tries < 60 && (await json(url(1))).session.messageQueue; tries++) await new Promise((done) => setTimeout(done, 250));
  assert.deepEqual([await texts(url(1)), opencode.starts().length > 0], [["After it."], true]);
});

test("messages that wait for a session that was archived or deleted ask the user, with the sender and the reason, and can only be removed", async (t) => {
  const { dir, repo, store, json, say, take, listing } = await setUp(t), at = Date.now(), sender = randomUUID();
  transcript(dir, "claude", sender, claudeLines.map((line) => ({ ...line, cwd: repo })));
  const mail = (text: string) => ({ messageId: randomUUID(), from: `claude:${sender}`, text, resume: true }), first = mail("Look at the map."), second = mail("And the list.");
  store.session(ses(1), { title: "Trail notes", folder: repo, at });
  store.message(ses(1), 1, at, { role: "assistant", time: { created: at } }, [{ type: "text", text: "Working" }]);
  for (const one of [first, second]) assert.equal(await take(ses(1), one), "queued");
  assert.deepEqual(await say(`${url(1)}/queue`, { hold: true }), [200, { ok: true }]);
  const cards = async () => (await json("/api/graph")).forYou.decisions.filter(({ session }: any) => session === `opencode:${ses(1)}`);
  assert.deepEqual((await cards()).map(({ kind }: any) => kind), ["held"]);

  store.session(ses(1), { title: "Trail notes", folder: repo, at, archived: at });
  const [card, ...others] = await cards();
  assert.deepEqual([card.kind, card.says, others], ["undelivered", "2 messages cannot reach “Trail notes”, which is archived in OpenCode", []]);
  assert.match(card.reason, /^The session is archived, so it takes no messages\. /);
  assert.deepEqual(card.queued.map(({ requestId, text }: any) => [requestId, text]), [first, second].map(({ messageId, text }) => [messageId, text]));
  for (const { sender: who } of card.queued) assert.deepEqual([who.by, who.name, who.conversation.id], ["session", "Login fix", sender]);
  assert.equal((await json("/api/graph")).forYou.count, 1);
  // Off the list it would keep the texts out of sight.
  assert.equal((await say("/api/for-you/dismiss", { id: card.id }))[0], 409);
  // Let go on, they stop at the first one. Without that one the other is on the same card at once, and no try was made.
  assert.equal((await say(`${url(1)}/queue`, { hold: false }))[0], 200);
  for (let tries = 0; tries < 100 && (await cards())[0]?.at === card.at; tries++) await new Promise((done) => setTimeout(done, 20));
  const { at: since } = (await cards())[0];
  assert.notEqual(since, card.at);
  assert.equal((await say(`${url(1)}/withdraw`, { requestId: first.messageId }))[0], 200);
  const [left] = await cards();
  assert.deepEqual([left.id, left.at, left.says, left.queued.length], [card.id, since, "A message cannot reach “Trail notes”, which is archived in OpenCode", 1]);

  // Back in OpenCode's list, the messages wait there again.
  store.session(ses(1), { title: "Trail notes", folder: repo, at });
  assert.deepEqual([(await cards()).map(({ kind }: any) => kind), (await listing()).sessions.some(({ held }: any) => held)], [["held"], true]);
  assert.match((await json(url(1))).session.messageQueue.error, /^This session was archived or deleted while they waited/);
  store.write((database) => database.prepare("DELETE FROM session WHERE id = ?").run(ses(1)));
  const [gone] = await cards();
  assert.deepEqual([gone.kind, gone.says], ["undelivered", "A message cannot reach an OpenCode session, which is no longer in OpenCode"]);
  assert.equal((await say(`${url(1)}/withdraw`, { requestId: second.messageId }))[0], 200);
  assert.deepEqual(await cards(), []);
});

test("another session's message waits while OpenCode waits for the user's approval", async (t) => {
  const { started, put, until, texts, take, say } = await setUp(t), path = await started(), id = path.split("/").at(-1)!;
  await put({ status: { [id]: { type: "busy" } }, permission: [{ id: "per_1", sessionID: id, permission: "webfetch", patterns: ["https://example.org"], metadata: {}, always: [] }] });
  const { session } = await until(path, ({ status }) => status === "waiting");
  assert.equal(await take(id, { messageId: randomUUID(), from: `claude:${randomUUID()}`, text: "After it.", resume: true }), "queued");
  assert.equal(session.held, undefined);
  assert.deepEqual(await texts(path), ["First."]);
  await put({ status: {}, permission: [] });
  await until(path, ({ messageQueue }) => !messageQueue);
  assert.deepEqual(await texts(path), ["First.", "After it."]);
});
