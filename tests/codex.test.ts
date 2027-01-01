// Codex conversations through the shared app-server, against a stand-in daemon only (tests/codex-stand-in.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCodex, fromRecord, PERMISSION_MODES, sharedRuntime, type Codex, type PermissionMode } from "../src/codex/codex.ts";
import { createCodexConversations } from "../src/codex/codex-conversations.ts";
import type { RecordedPolicy } from "../src/codex/codex-transcript.ts";
import { createFollow } from "../src/conversation-follow.ts";
import { fromPatch } from "../src/diff.ts";
import { RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import { CodexTitles, DismissedFollowUps, DismissedQuestions } from "../src/store.ts";
import { standInCodex, StandInError } from "./codex-stand-in.ts";
import { codexLines, gitTarget, recentConversation, setup, transcript, noQuestions } from "./fixture.ts";

const ID = "019f0000-0000-7000-8000-000000000001";
const policy = (mode: PermissionMode) => async () => PERMISSION_MODES[mode].policy;
// The policy of a conversation Codex already has loaded is never asked for.
const unasked = async (): Promise<never> => { throw new Error("the load policy was asked for"); };

async function setUp(t: { after: (fn: () => unknown) => void }, loaded: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const daemon = await standInCodex(t, dir);
  daemon.answers["thread/loaded/list"] = () => ({ data: loaded, nextCursor: null });
  daemon.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "idle" } } });
  daemon.answers["turn/start"] = () => ({ turn: { id: "turn-1" } });
  const codex = createCodex(daemon.command, sharedRuntime(daemon.command, join(dir, "attachments")));
  t.after(() => codex.close());
  return { dir, daemon, codex, sent: (method: string) => daemon.calls.filter((call) => call.method === method).map((call) => call.params) };
}

test("the models come from a private app-server, every page, without the hidden ones", async (t) => {
  const { daemon, codex } = await setUp(t);
  daemon.setModels([
    { model: "gpt-a", displayName: "GPT A", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], isDefault: false },
    { model: "gpt-hidden", hidden: true },
    { model: "gpt-b", displayName: "", supportedReasoningEfforts: [], isDefault: true },
  ]);
  assert.deepEqual(await codex.models(), [
    { id: "gpt-a", label: "GPT A", efforts: ["low", "high"], default: false },
    { id: "gpt-b", label: "gpt-b", efforts: [], default: true },
  ]);
  assert.equal(daemon.clients(), 0);
});

test("a start creates the conversation in the chosen mode and sends the first message, and says what is known when it fails", async (t) => {
  const { daemon, codex, sent } = await setUp(t);
  daemon.answers["thread/start"] = () => ({ thread: { id: ID } });
  assert.deepEqual(await codex.start("/work", "Hello", { model: "gpt-a", effort: "high", permissionMode: "autoReview" }), { kind: "started", conversationId: ID });
  assert.deepEqual(sent("thread/start"), [{ cwd: "/work", model: "gpt-a", approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" }]);
  assert.deepEqual(sent("turn/start"), [{ threadId: ID, input: [{ type: "text", text: "Hello", text_elements: [] }], effort: "high" }]);

  daemon.answers["turn/start"] = () => { throw new StandInError("bad input"); };
  assert.deepEqual(await codex.start("/work", "Hello", { permissionMode: "yolo" }), { kind: "refused", reason: "bad input" });
  assert.deepEqual(sent("thread/start")[1], { cwd: "/work", approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" });
  daemon.answers["turn/start"] = () => { throw "close"; };
  assert.equal((await codex.start("/work", "Hello", { permissionMode: "default" })).kind, "unknown");
  daemon.answers["thread/start"] = () => { throw new StandInError("no such folder"); };
  assert.deepEqual(await codex.start("/work", "Hello", { permissionMode: "default" }), { kind: "refused", reason: "no such folder" });
});

test("a local + Start samples once after confirmation, with lower priority than a Codex or screen name", async (t) => {
  const { request, post, dir, restart, codex } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["codex"] }]);
  const { titlePrompt } = await (await request("/api/choices/codex")).json();
  const start = () => post("/api/sessions", { targetId: "repo", agent: "codex", worktree: join(dir, "repo"), text: "Add a test.", titlePrompt });
  let id = ID;
  codex.answers["thread/start"] = () => ({ thread: { id } });
  codex.answers["turn/start"] = () => {
    // This event can also precede the reply to turn/start.
    codex.notify("item/completed", { threadId: id, turnId: "first", item: { type: "userMessage" } });
    return { turn: { id: "first" } };
  };
  const title = "Test video playback";
  codex.answers["thread/sample"] = () => ({ text: title, sourceTurnId: "first" });
  const titles = async () => [(await recentConversation(request, id)).title,
    (await (await request(`/api/conversations/codex/${id}`)).json()).session.title];
  assert.equal((await start()).status, 200);
  transcript(dir, "codex", id, codexLines(id));
  const saved = join(dir, "data", "codex-titles.json");
  await waitFor(() => existsSync(saved));
  restart();
  assert.deepEqual(await titles(), [title, title]);
  writeFileSync(join(dir, "codex", "session_index.jsonl"), JSON.stringify({ id, thread_name: "Native" }));
  assert.deepEqual(await titles(), ["Native", "Native"]);
  assert.deepEqual(codex.calls.filter((call) => call.method === "thread/sample").map((call) => call.params),
    [{ threadId: id, expectedTurnId: "first", prompt: titlePrompt, allowInProgressTurn: true, disableMcp: true, effort: "low" }]);

  id = randomUUID();
  let finish!: (reply: object) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  codex.answers["thread/sample"] = () => pending;
  assert.equal((await start()).status, 200);
  transcript(dir, "codex", id, codexLines(id));
  assert.deepEqual(await titles(), ["Add a test.", "Add a test."]);
  assert.equal((await post(`/api/conversations/codex/${id}/rename`, { title: "Mine" })).status, 200);
  finish({ text: title, sourceTurnId: "first" });
  await waitFor(() => readFileSync(saved, "utf8").includes(id));
  assert.deepEqual(await titles(), ["Mine", "Mine"]);
  assert.equal(codex.calls.filter((call) => call.method === "turn/start").length, 2);
});

test("missing or invalid title samples never retry the first turn or change its outcome", async (t) => {
  const { daemon, codex, sent } = await setUp(t);
  const titles: string[] = [];
  const start = () => codex.start("/work", "One", { permissionMode: "default", onTitle: (_, title) => titles.push(title) });
  let id = "";
  daemon.answers["thread/start"] = () => ({ thread: { id: id = randomUUID() } });
  const item = () => daemon.notify("item/completed", { threadId: id, turnId: "turn-1", item: { type: "userMessage" } });
  for (const reply of [null, { sourceTurnId: "other", text: "Wrong" }, { sourceTurnId: "turn-1", text: "Two\nlines" },
    { sourceTurnId: "turn-1", text: "a".repeat(81) }, { sourceTurnId: "turn-1", text: null }]) {
    daemon.answers["thread/sample"] = () => { if (!reply) throw new StandInError("Unsupported"); return reply; };
    assert.equal((await start()).kind, "started");
    const before = sent("thread/sample").length;
    item();
    item();
    await waitFor(() => sent("thread/sample").length > before);
  }
  daemon.answers["turn/start"] = () => { item(); return { turn: { id: "different" } }; };
  assert.equal((await start()).kind, "started");
  daemon.answers["turn/start"] = () => { item(); return {}; };
  assert.equal((await start()).kind, "started");
  daemon.answers["turn/start"] = () => { item(); throw new StandInError("No"); };
  assert.equal((await start()).kind, "refused");
  assert.deepEqual(titles, []);
  assert.equal(sent("thread/sample").length, 5);
  assert.equal(sent("turn/start").length, 8);
});

test("a send loads a conversation no Codex program has in the given mode, joins it once, and delivers the files by path", async (t) => {
  const { codex, sent } = await setUp(t);
  await codex.send(ID, { text: "One", files: [], requestId: "r1" }, policy("read-only"));
  await codex.send(ID, { text: "Two", files: [{ filename: "a.png", mimeType: "image/png", content: "aGk=", size: 2 }], requestId: "r2" }, policy("read-only"));
  assert.deepEqual(sent("thread/resume"), [{ threadId: ID, excludeTurns: true, approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" }]);
  const [first, second] = sent("turn/start");
  assert.deepEqual(first, { threadId: ID, clientUserMessageId: "r1", input: [{ type: "text", text: "One", text_elements: [] }] });
  const path = second.input[1].path;
  assert.deepEqual(second.input, [{ type: "text", text: `Attached file "a.png" at ${JSON.stringify(path)}\n\nTwo`, text_elements: [] }, { type: "localImage", path }]);
  assert.equal(readFileSync(path, "utf8"), "hi");
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a send to a loaded conversation joins it with its own settings, and one held by a Codex outside the daemon is named", async (t) => {
  const { daemon, codex, sent } = await setUp(t, [ID]);
  await codex.send(ID, { text: "One", files: [], requestId: "r1" }, unasked);
  assert.deepEqual(sent("thread/resume"), [{ threadId: ID, excludeTurns: true }]);
  const other = "019f0000-0000-7000-8000-000000000002";
  daemon.answers["thread/resume"] = () => { throw new StandInError(`thread ${other} already has an active writer`); };
  await assert.rejects(codex.send(other, { text: "One", files: [], requestId: "r2" }, policy("default")), /open in another Codex program/);
  assert.equal(sent("turn/start").length, 1);
});

test("an approval Codex asks is held by its call until the user answers it, another client does, or the connection closes", async (t) => {
  const { daemon, codex } = await setUp(t);
  await codex.send(ID, { text: "Go", files: [], requestId: "r1" }, policy("default"));
  const changes: number[] = [];
  const stop = codex.watch(ID, () => changes.push(1));
  daemon.notify("thread/status/changed", { threadId: ID, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  const native = daemon.ask("item/commandExecution/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-1", startedAtMs: 5, command: "rm -r build", reason: "clean" });
  daemon.ask("item/tool/requestUserInput", { threadId: ID, turnId: "turn-1", itemId: "call-2", questions: [], isBlocking: true });
  await waitFor(() => codex.live(ID)?.requests.size === 1);
  const live = codex.live(ID)!;
  assert.equal(live.status, "waiting");
  const request = live.requests.get("call-1")!;
  // Held as the command it runs, which the approval card shows whole.
  assert.deepEqual(request, { requestId: request.requestId, state: "pending", at: 5, asks: { command: "rm -r build" }, card: { asks: "rm -r build" } });
  assert.equal(codex.answer("019f0000-0000-7000-8000-000000000002", request.requestId, "approve"), "gone");
  assert.equal(codex.answer(ID, request.requestId, "deny"), "done");
  await waitFor(() => daemon.responses.length === 1);
  assert.deepEqual(daemon.responses, [{ id: native, result: { decision: "decline" } }]);
  assert.equal(codex.answer(ID, request.requestId, "approve"), "gone");

  const elsewhere = daemon.ask("item/fileChange/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-3", startedAtMs: 6 });
  await waitFor(() => codex.live(ID)?.requests.size === 1);
  daemon.notify("serverRequest/resolved", { threadId: ID, requestId: elsewhere });
  await waitFor(() => codex.live(ID)?.requests.size === 0);
  daemon.ask("item/fileChange/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-4", startedAtMs: 7 });
  await waitFor(() => codex.live(ID)?.requests.size === 1);
  daemon.dropClients();
  await waitFor(() => codex.live(ID) === undefined);
  assert.equal(daemon.responses.length, 1, "only the user's answer was sent");
  assert.ok(changes.length >= 5);
  stop();
});

test("the conversation's status follows Codex's, and its turn's start while it works", async (t) => {
  const { daemon, codex } = await setUp(t);
  assert.equal(codex.live(ID), undefined);
  await codex.send(ID, { text: "Go", files: [], requestId: "r1" }, policy("default"));
  assert.deepEqual(codex.live(ID), { status: "idle", requests: new Map() });
  daemon.notify("turn/started", { threadId: ID, turn: { id: "turn-1", startedAt: 1_700_000_000 } });
  daemon.notify("thread/status/changed", { threadId: ID, status: { type: "active", activeFlags: [] } });
  await waitFor(() => codex.live(ID)?.status === "running");
  assert.equal(codex.live(ID)!.turnStartedAt, 1_700_000_000_000);
  daemon.notify("thread/status/changed", { threadId: ID, status: { type: "active", activeFlags: ["waitingOnUserInput"] } });
  await waitFor(() => codex.live(ID)?.asking === true);
  assert.equal(codex.live(ID)!.status, "waiting");
});

test("a stop interrupts the turn in progress of a loaded conversation, and says one Codex's shared server does not have runs elsewhere", async (t) => {
  const loaded: string[] = [];
  const { daemon, codex, sent } = await setUp(t, loaded);
  daemon.answers["thread/turns/list"] = () => ({ data: [{ id: "turn-9", status: "inProgress" }] });
  daemon.answers["turn/interrupt"] = () => ({});
  await assert.rejects(codex.stop(ID), { message: /open in another Codex program/ });
  assert.deepEqual(sent("turn/interrupt"), []);
  loaded.push(ID);
  await codex.stop(ID);
  assert.deepEqual(sent("thread/turns/list"), [{ threadId: ID, limit: 1, sortDirection: "desc" }]);
  assert.deepEqual(sent("turn/interrupt"), [{ threadId: ID, turnId: "turn-9" }]);
});

test("a settings change sends Codex the chosen model, effort or mode", async (t) => {
  const { daemon, codex, sent } = await setUp(t, [ID]);
  daemon.answers["thread/settings/update"] = () => ({});
  await codex.setSettings(ID, { effort: "low" }, unasked);
  await codex.setSettings(ID, { permissionMode: "read-only" }, unasked);
  assert.deepEqual(sent("thread/settings/update"), [{ threadId: ID, effort: "low" },
    { threadId: ID, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" }]);
});

test("a send is unconfirmed only when Codex took no answer to the message itself; any earlier failure sent nothing", async (t) => {
  const { daemon, codex, sent } = await setUp(t);
  daemon.answers["thread/resume"] = () => { throw "close"; };
  await assert.rejects(codex.send(ID, { text: "One", files: [], requestId: "r1" }, policy("default")), (error) => error instanceof RpcUnavailable);
  daemon.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "idle" } } });
  await assert.rejects(codex.send(ID, { text: "One", files: [], requestId: "r2" }, async () => { throw new RpcUnavailable("cannot load"); }), { message: "cannot load" });
  assert.equal(sent("turn/start").length, 0);
  daemon.answers["turn/start"] = () => { throw "close"; };
  await assert.rejects(codex.send(ID, { text: "One", files: [], requestId: "r3" }, policy("default")), (error) => error instanceof RpcUnconfirmed);
  assert.equal(sent("turn/start").length, 1);
});

test("a recorded policy loads as recorded, or no looser, or is refused, and is named a mode only when it states exactly that mode", () => {
  for (const [approval, sandbox] of [["on-request", "read-only"], ["untrusted", "read-only"], ["untrusted", "workspace-write"], ["never", "workspace-write"]] as const)
    assert.deepEqual(fromRecord({ approval, sandbox: { policy: sandbox, options: {} }, reviewer: "user" }), { load: { approvalPolicy: approval, sandbox, approvalsReviewer: "user" }, named: null });
  for (const mode of Object.keys(PERMISSION_MODES) as PermissionMode[]) {
    const { approvalPolicy, sandbox, approvalsReviewer } = PERMISSION_MODES[mode].policy;
    assert.equal(fromRecord({ approval: approvalPolicy, sandbox: { policy: sandbox, options: { network_access: false, writable_roots: [] } }, reviewer: approvalsReviewer }).named, mode);
  }
  assert.deepEqual(fromRecord({ approval: "never", sandbox: { profile: "disabled", readsAll: true }, reviewer: undefined }),
    { load: PERMISSION_MODES.yolo.policy, named: "yolo" });
  // A managed profile that reads everything and may write the project loads read-only, and is not called Read Only.
  assert.deepEqual(fromRecord({ approval: "never", sandbox: { profile: "managed", readsAll: true }, reviewer: "user" }),
    { load: PERMISSION_MODES["read-only"].policy, named: null });
  // Network access or writable roots come from Codex's configuration on load, so such a policy is named no mode.
  assert.deepEqual(fromRecord({ approval: "on-request", sandbox: { policy: "workspace-write", options: { network_access: true, writable_roots: ["/x"] } }, reviewer: "user" }),
    { load: PERMISSION_MODES.default.policy, named: null });
  const records: RecordedPolicy[] = [{ approval: "on-failure", sandbox: { policy: "workspace-write", options: {} }, reviewer: "user" },
    { approval: { granular: {} }, sandbox: { policy: "read-only", options: {} }, reviewer: "user" },
    { approval: "on-request", sandbox: null, reviewer: "user" }, { approval: "never", sandbox: { policy: "external-sandbox", options: {} }, reviewer: "user" },
    { approval: "never", sandbox: { policy: "read-only", options: { readable_roots: ["/x"] } }, reviewer: "user" },
    { approval: "never", sandbox: { profile: "managed", readsAll: false }, reviewer: "user" }, { approval: "never", sandbox: { policy: "read-only", options: {} }, reviewer: "someone" }];
  for (const recorded of records) {
    const answer = fromRecord(recorded);
    assert.ok("refused" in answer && /Choose a permission mode for it first$/.test(answer.refused) && answer.named === null);
  }
});

test("a request is held as everything it asks: a file change with its item's changes, a command that asks for more as all of it", async (t) => {
  const { daemon, codex } = await setUp(t);
  await codex.send(ID, { text: "Go", files: [], requestId: "r1" }, policy("default"));
  const change = (diff: string) => ({ path: "/work/a.ts", kind: { type: "update", move_path: null }, diff });
  daemon.notify("item/started", { threadId: ID, turnId: "turn-1", item: { type: "fileChange", id: "call-1", changes: [change("@@ -1 +1 @@\n-a\n+b\n")], status: "inProgress" } });
  daemon.ask("item/fileChange/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-1", startedAtMs: 5, reason: null });
  await waitFor(() => codex.live(ID)?.requests.size === 1);
  const first = codex.live(ID)!.requests.get("call-1")!;
  const update = (line: string) => ({ diffs: fromPatch(`@@ -1 +1 @@\n-a\n+${line}\n`).map((diff) => ({ ...diff, file: "/work/a.ts" })) });
  assert.deepEqual([first.asks, first.card], [update("b"), update("b")]);
  // Changes Codex names later replace what was shown, under a new id: an answer to the old card is refused.
  daemon.notify("item/fileChange/patchUpdated", { threadId: ID, turnId: "turn-1", itemId: "call-1", changes: [change("@@ -1 +1 @@\n-a\n+c\n")] });
  await waitFor(() => codex.live(ID)?.requests.get("call-1")?.requestId !== first.requestId);
  assert.equal(codex.answer(ID, first.requestId, "approve"), "gone");
  assert.deepEqual(codex.live(ID)!.requests.get("call-1")!.asks, update("c"));

  // A moved file, or a writable root, is more than the patch shows.
  daemon.notify("item/started", { threadId: ID, turnId: "turn-1", item: { type: "fileChange", id: "call-2", status: "inProgress",
    changes: [{ path: "/work/b.ts", kind: { type: "update", move_path: "/work/c.ts" }, diff: "" }] } });
  daemon.ask("item/fileChange/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-2", startedAtMs: 6 });
  daemon.ask("item/commandExecution/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-3", startedAtMs: 7, kind: "command", command: "curl example.org",
    cwd: "/work", networkApprovalContext: { host: "example.org", protocol: "https" }, proposedExecpolicyAmendment: ["curl"], availableDecisions: ["accept"] });
  // A file change this connection heard nothing of is held without changes, which the screen cannot approve.
  daemon.ask("item/fileChange/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-5", startedAtMs: 8, grantRoot: "/" });
  await waitFor(() => codex.live(ID)?.requests.size === 4);
  const unheard = codex.live(ID)!.requests.get("call-5")!;
  assert.deepEqual([unheard.asks, unheard.card], [{ unknown: "The changes it asks to make cannot be shown here in full." }, { unreadable: "The changes it asks to make cannot be shown here in full." }]);
  // Approving it is refused here and it stays held; denying it answers Codex.
  assert.deepEqual(codex.answer(ID, unheard.requestId, "approve"), { unreadable: "The changes it asks to make cannot be shown here in full." });
  assert.equal(codex.live(ID)!.requests.get("call-5")!.requestId, unheard.requestId);
  const moved = codex.live(ID)!.requests.get("call-2")!, network = codex.live(ID)!.requests.get("call-3")!;
  assert.deepEqual(moved.asks, { input: { changes: [{ path: "/work/b.ts", kind: { type: "update", move_path: "/work/c.ts" }, diff: "" }] } });
  assert.deepEqual(network.asks, { input: { kind: "command", command: "curl example.org", cwd: "/work", networkApprovalContext: { host: "example.org", protocol: "https" } } });
});

test("only the first model listing is waited for; a list ten minutes old is answered while a new one is read", async (t) => {
  const { daemon, codex } = await setUp(t);
  const model = (name: string) => ({ model: name, displayName: name, supportedReasoningEfforts: [], isDefault: false });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  daemon.setModels([model("gpt-a")]);
  assert.deepEqual((await codex.models()).map((listed) => listed.id), ["gpt-a"]);
  daemon.setModels([model("gpt-b")]);
  assert.deepEqual((await codex.models()).map((listed) => listed.id), ["gpt-a"], "kept for ten minutes");
  t.mock.timers.tick(10 * 60_000 + 1);
  assert.deepEqual((await codex.models()).map((listed) => listed.id), ["gpt-a"], "the old list answers while a new one is read");
  await waitFor(() => daemon.commands().filter((command) => command === "app-server").length === 2);
  for (let tries = 0; tries < 300 && (await codex.models())[0].id !== "gpt-b"; tries++) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual((await codex.models()).map((listed) => listed.id), ["gpt-b"]);
});

test("a followed Codex conversation's watches start in order, report its changes and stop when another is followed", async (t) => {
  const { dir, codex: daemon } = await setup(t);
  const a = randomUUID(), b = randomUUID();
  const named = new Map([[transcript(dir, "codex", a, codexLines(a)), "codex a"], [transcript(dir, "codex", b, codexLines(b)), "codex b"]]);
  // Each watch notes its start, and its stop takes it away. A rollout watch's change is a write of its file.
  const started: string[] = [], watching = new Set<string>(), writes: (() => void)[] = [];
  const watchFile = fs.watch;
  const watched = t.mock.method(fs, "watch", ((path: string, listener: (event: string, file: string) => void) => {
    const name = named.get(path);
    if (!name) return (watchFile as Function)(path, listener);
    started.push(name);
    watching.add(name);
    writes.push(() => listener("change", path));
    return { on() { return this; }, close() { watching.delete(name); } };
  }) as unknown as typeof fs.watch);
  // The app imports watch by name, so the built-in module's exports are synced both ways.
  syncBuiltinESMExports();
  t.after(() => { watched.mock.restore(); syncBuiltinESMExports(); });
  // This app's connection, its watch of a conversation's status and approvals noted as it starts.
  const client = createCodex(daemon.command, sharedRuntime(daemon.command, join(dir, "data", "codex-attachments")));
  t.after(() => client.close());
  const connection: Codex = { ...client, watch: (id, onChange) => {
    const name = `live codex ${id === a ? "a" : "b"}`, stop = client.watch(id, onChange);
    started.push(name);
    watching.add(name);
    return () => { watching.delete(name); stop(); };
  } };
  await client.send(a, { text: "Go on.", files: [], requestId: randomUUID() }, policy("default"));
  const conversations = createCodexConversations(connection, new DismissedFollowUps(join(dir, "data")), new DismissedQuestions(join(dir, "data")), noQuestions,
    async () => undefined, (_id, folder) => folder, new CodexTitles(join(dir, "data")), join(dir, "data", "assistant"));
  let changed = 0;
  const following = createFollow(({ id }: { agent: string; id: string }, onChange) => conversations.watch(id, onChange), () => { changed++; });
  await following.follow({ agent: "codex", id: a });
  // Codex's status and approvals on this connection are watched before the rollout, whose watch reports once as it starts.
  assert.deepEqual(started, ["live codex a", "codex a"]);
  assert.deepEqual([...watching], ["live codex a", "codex a"]);
  assert.equal(changed, 1);
  changed = 0;
  daemon.notify("thread/status/changed", { threadId: a, status: { type: "active", activeFlags: [] } });
  for (const write of writes) write();
  await waitFor(() => changed === 2);
  // Following another conversation stops these watches and starts its own.
  await following.follow({ agent: "codex", id: b });
  assert.deepEqual(started.slice(2), ["live codex b", "codex b"]);
  assert.deepEqual([...watching], ["live codex b", "codex b"]);
  await following.follow();
  assert.deepEqual([...watching], []);
});

async function waitFor(check: () => boolean) {
  for (let tries = 0; !check(); tries++) {
    if (tries > 300) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
