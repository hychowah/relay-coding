// Codex conversations through the shared app-server, against a stand-in daemon only (tests/codex-stand-in.ts).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCodex } from "../src/codex.ts";
import { standInCodex, StandInError } from "./codex-stand-in.ts";

const ID = "019f0000-0000-7000-8000-000000000001";

async function setUp(t: { after: (fn: () => unknown) => void }, loaded: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const daemon = await standInCodex(t, dir);
  daemon.answers["thread/loaded/list"] = () => ({ data: loaded, nextCursor: null });
  daemon.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "idle" } } });
  daemon.answers["turn/start"] = () => ({ turn: { id: "turn-1" } });
  const codex = createCodex(daemon.command, join(dir, "attachments"));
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
  assert.deepEqual(await codex.start("/work", "Hello", { model: "gpt-a", effort: "high", permissionMode: "autoReview" }), { kind: "started", sessionId: ID });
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

test("a send loads a conversation no Codex program has in the given mode, joins it once, and delivers the files by path", async (t) => {
  const { daemon, codex, sent } = await setUp(t);
  await codex.send(ID, { text: "One", files: [], requestId: "r1" }, "read-only");
  await codex.send(ID, { text: "Two", files: [{ filename: "a.png", mimeType: "image/png", content: "aGk=", size: 2 }], requestId: "r2" }, "read-only");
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
  await codex.send(ID, { text: "One", files: [], requestId: "r1" }, "yolo");
  assert.deepEqual(sent("thread/resume"), [{ threadId: ID, excludeTurns: true }]);
  const other = "019f0000-0000-7000-8000-000000000002";
  daemon.answers["thread/resume"] = () => { throw new StandInError(`thread ${other} already has an active writer`); };
  await assert.rejects(codex.send(other, { text: "One", files: [], requestId: "r2" }, "default"), /open in another Codex program/);
  assert.equal(sent("turn/start").length, 1);
});

test("an approval Codex asks is held by its call until the user answers it, another client does, or the connection closes", async (t) => {
  const { daemon, codex } = await setUp(t);
  await codex.send(ID, { text: "Go", files: [], requestId: "r1" }, "default");
  const changes: number[] = [];
  const stop = codex.watch(ID, () => changes.push(1));
  daemon.notify("thread/status/changed", { threadId: ID, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  const native = daemon.ask("item/commandExecution/requestApproval", { threadId: ID, turnId: "turn-1", itemId: "call-1", startedAtMs: 5, command: "rm -r build", reason: "clean" });
  daemon.ask("item/tool/requestUserInput", { threadId: ID, turnId: "turn-1", itemId: "call-2", questions: [], isBlocking: true });
  await waitFor(() => codex.live(ID)?.requests.size === 1);
  const live = codex.live(ID)!;
  assert.equal(live.status, "waiting");
  const request = live.requests.get("call-1")!;
  assert.deepEqual(request, { requestId: request.requestId, state: "pending", tool: "exec_command", input: { cmd: "rm -r build", justification: "clean" }, at: 5 });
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
  await codex.send(ID, { text: "Go", files: [], requestId: "r1" }, "default");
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
  await codex.setSettings(ID, { effort: "low" }, "default");
  await codex.setSettings(ID, { permissionMode: "read-only" }, "default");
  assert.deepEqual(sent("thread/settings/update"), [{ threadId: ID, effort: "low" },
    { threadId: ID, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" }]);
});

async function waitFor(check: () => boolean) {
  for (let tries = 0; !check(); tries++) {
    if (tries > 300) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
