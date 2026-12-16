// Claude Code's PermissionRequest hook and the requests this app holds for the screen, against the stand-in `claude`
// list. The hook's input and answers follow what Claude Code 2.1.340 sent and took in the probes noted in
// docs/development.md; here they reach only the real hook command and this app.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listenForClaudePermissions, type ClaudePermissions } from "../src/claude/claude-permissions.ts";
import { claudeAgents, claudeLines, permissionRequest, runPermissionHook, setup, transcript, updateStream } from "./fixture.ts";

const background = "44444444-4444-4444-8444-444444444444", terminal = "55555555-5555-4555-8555-555555555555";
const worker = (sessionId: string, fields: object = {}) => ({ kind: "background", id: sessionId.slice(0, 8), sessionId, pid: process.pid,
  status: "waiting", state: "blocked", waitingFor: "permission prompt", ...fields });
const list = (...agents: object[]) => writeFileSync(claudeAgents.list, JSON.stringify(agents));

async function until(condition: () => unknown, what: string) {
  for (const end = Date.now() + 5_000; !condition();) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

async function broker(t: { after: (fn: () => unknown) => void }) {
  const folder = mkdtempSync(join(tmpdir(), "coding-permissions-")), socket = join(folder, "data", "hook.sock");
  const permissions = await listenForClaudePermissions(socket, claudeAgents.command);
  t.after(async () => { await permissions.close(); rmSync(folder, { recursive: true }); list(); });
  list(worker(background), worker(terminal, { kind: "interactive" }));
  return { socket, permissions };
}
const held = async (permissions: ClaudePermissions, id = background) => {
  await until(() => permissions.held(id), "a held request");
  return permissions.held(id)!;
};
const answer = (behavior: object) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: behavior } });

test("the hook answers nothing, at once, for a request this app does not hold", async (t) => {
  const { socket, permissions } = await broker(t);
  const silent = { stdout: "", code: 0 };
  assert.deepEqual(await runPermissionHook(undefined, permissionRequest(background)).done, silent);
  assert.deepEqual(await runPermissionHook(join(tmpdir(), "no-such-app.sock"), permissionRequest(background)).done, silent);
  assert.deepEqual(await runPermissionHook(socket, "not json").done, silent);
  assert.deepEqual(await runPermissionHook(socket, permissionRequest(background, { hook_event_name: "PreToolUse" })).done, silent);
  // An interactive session, and one Claude Code does not list, answer in their own prompt.
  assert.deepEqual(await runPermissionHook(socket, permissionRequest(terminal)).done, silent);
  assert.deepEqual(await runPermissionHook(socket, permissionRequest("66666666-6666-4666-8666-666666666666")).done, silent);
  // A question's prompt carries more than yes or no, and an input too long to show whole is not shown cut.
  assert.deepEqual(await runPermissionHook(socket, permissionRequest(background, { tool_name: "AskUserQuestion", tool_input: { questions: [] } })).done, silent);
  assert.deepEqual(await runPermissionHook(socket, permissionRequest(background, { tool_input: { command: "x".repeat(20_000) } })).done, silent);
  assert.equal(permissions.held(background), undefined);
});

test("a held request shows its tool, whole input and rules, and each answer reaches Claude Code as its decision", async (t) => {
  const { socket, permissions } = await broker(t);
  let changes = 0;
  const stop = permissions.watch(background, () => { changes++; });
  t.after(stop);

  const approved = runPermissionHook(socket, permissionRequest(background));
  const request = await held(permissions);
  assert.deepEqual({ ...request, requestId: undefined }, { requestId: undefined, tool: "Bash",
    input: JSON.stringify({ command: "touch /srv/example/notes/b.txt", description: "Create b.txt" }, null, 2),
    always: ["Allow access to /srv/example/notes for this session", "Switch to acceptEdits mode for this session"] });
  assert.equal(permissions.answer(background, "77777777-7777-4777-8777-777777777777", "approve"), "gone");
  assert.equal(permissions.answer(background, request.requestId, "approve"), "answered");
  assert.deepEqual(await approved.done, { stdout: answer({ behavior: "allow" }), code: 0 });
  assert.equal(permissions.held(background), undefined);
  assert.equal(permissions.answer(background, request.requestId, "approve"), "gone");
  assert.equal(changes, 2);

  const denied = runPermissionHook(socket, permissionRequest(background));
  permissions.answer(background, (await held(permissions)).requestId, "deny");
  assert.deepEqual(await denied.done, { stdout: answer({ behavior: "deny", message: "The user denied this request." }), code: 0 });

  // Always allow sends Claude Code's own suggestions back unchanged.
  const always = runPermissionHook(socket, permissionRequest(background));
  permissions.answer(background, (await held(permissions)).requestId, "always");
  assert.deepEqual(await always.done, { stdout: answer({ behavior: "allow", updatedPermissions: permissionRequest(background).permission_suggestions }), code: 0 });
});

test("Always allow is offered only when every suggested rule can be described", async (t) => {
  const { socket, permissions } = await broker(t);
  const hook = runPermissionHook(socket, permissionRequest(background, { permission_suggestions: [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" },
    { type: "somethingNew", destination: "session" }] }));
  const request = await held(permissions);
  assert.equal(request.always, undefined);
  assert.equal(permissions.answer(background, request.requestId, "always"), "no-rule");
  permissions.answer(background, request.requestId, "approve");
  assert.equal((await hook.done).stdout, answer({ behavior: "allow" }));

  const rules = runPermissionHook(socket, permissionRequest(background, { permission_suggestions: [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }, { toolName: "EnterWorktree" }], behavior: "allow", destination: "localSettings" }] }));
  assert.deepEqual((await held(permissions)).always, ["Allow Bash(npm test), EnterWorktree in this project's local settings"]);
  permissions.answer(background, permissions.held(background)!.requestId, "deny");
  await rules.done;
});

test("a held request is released with no answer when it ends, is superseded or is answered in Claude Code's own prompt", async (t) => {
  const { socket, permissions } = await broker(t);
  // A newer request of the same session replaces the one shown.
  const first = runPermissionHook(socket, permissionRequest(background));
  const shown = await held(permissions);
  const second = runPermissionHook(socket, permissionRequest(background, { tool_name: "Write", tool_input: { file_path: "/srv/example/notes/c.txt" } }));
  assert.deepEqual(await first.done, { stdout: "", code: 0 });
  await until(() => permissions.held(background)?.requestId !== shown.requestId, "the newer request");
  assert.equal(permissions.held(background)!.tool, "Write");

  // Claude Code ends the hook, as when it stops the session.
  second.running.kill();
  await second.done;
  await until(() => !permissions.held(background), "the ended request to go");

  // Answered in the terminal: Claude Code's list no longer shows the session at a permission prompt.
  const third = runPermissionHook(socket, permissionRequest(background));
  await held(permissions);
  list(worker(background, { status: "busy", state: "working", waitingFor: undefined }));
  assert.deepEqual(await third.done, { stdout: "", code: 0 });
  assert.equal(permissions.held(background), undefined);
});

test("a request stays held while Claude Code 2.1.348's list names the tool it waits to approve", { timeout: 20_000 }, async (t) => {
  const { socket, permissions } = await broker(t);
  list(worker(background, { waitingFor: "approve Bash: touch /srv/example/notes/b.txt" }));
  const hook = runPermissionHook(socket, permissionRequest(background));
  const request = await held(permissions);
  // Past two checks of Claude Code's list.
  await new Promise((done) => setTimeout(done, 5_000));
  assert.equal(permissions.held(background)?.requestId, request.requestId);
  permissions.answer(background, request.requestId, "approve");
  assert.deepEqual(await hook.done, { stdout: answer({ behavior: "allow" }), code: 0 });
});

test("subagents asking side by side are held in the order they came, and each thread's newer request replaces its older", { timeout: 20_000 }, async (t) => {
  const { socket, permissions } = await broker(t);
  const subagent = (agent: string, command: string) =>
    runPermissionHook(socket, permissionRequest(background, { agent_id: agent, agent_type: "general-purpose", tool_input: { command } }));
  const first = subagent("a1", "touch s1.txt");
  const shown = await held(permissions);
  const second = subagent("b2", "touch s2.txt");
  // A request answered in Claude Code's own prompt leaves its hook running; the same subagent's next request replaces it.
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(permissions.held(background)!.requestId, shown.requestId);
  const again = subagent("a1", "touch s3.txt");
  assert.deepEqual(await first.done, { stdout: "", code: 0 });
  await until(() => JSON.parse(permissions.held(background)!.input).command === "touch s2.txt", "the second subagent's request to come first");

  permissions.answer(background, permissions.held(background)!.requestId, "approve");
  assert.equal((await second.done).stdout, answer({ behavior: "allow" }));
  assert.equal(JSON.parse(permissions.held(background)!.input).command, "touch s3.txt");
  permissions.answer(background, permissions.held(background)!.requestId, "deny");
  await again.done;
  assert.equal(permissions.held(background), undefined);

  // A request whose list read ends after a newer one's, of the same thread, closes and leaves the newer held.
  const slow = claudeAgents.list + ".slow";
  writeFileSync(slow, "800");
  const stale = subagent("a1", "touch old.txt");
  await until(() => !existsSync(slow), "the older request's list read to start");
  const newer = subagent("a1", "touch new.txt");
  assert.deepEqual(await stale.done, { stdout: "", code: 0 });
  assert.equal(JSON.parse(permissions.held(background)!.input).command, "touch new.txt");
  permissions.answer(background, permissions.held(background)!.requestId, "deny");
  await newer.done;
});

test("the screen shows a held request and answers it through the approvals route", async (t) => {
  const { app, request, post, dir, permissionSocket } = await setup(t);
  transcript(dir, "claude", background, claudeLines);
  list(worker(background));
  t.after(() => list());
  const path = `/api/conversations/claude/${background}`;
  const snapshot = async () => (await (await request(path, { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).session;
  assert.equal((await snapshot()).permissionRequest, undefined);
  // The update stream following the conversation tells the screen when a request comes and goes.
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "claude", id: background })).status, 200);
  const changed = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), changed); // the transcript watch's start

  const hook = runPermissionHook(permissionSocket, permissionRequest(background));
  assert.deepEqual(await updates.next(), changed);
  let shown = (await snapshot()).permissionRequest;
  for (let tries = 0; !shown && tries < 250; tries++) {
    await new Promise((done) => setTimeout(done, 20));
    shown = (await snapshot()).permissionRequest;
  }
  assert.equal(shown?.tool, "Bash");
  assert.equal((await post(`${path}/approvals/${shown.requestId}`, { decision: "maybe" })).status, 400);
  assert.equal((await post(`${path}/approvals/not-a-request`, { decision: "approve" })).status, 400);
  assert.equal((await post(`${path}/approvals/${shown.requestId}`, { decision: "approve" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(`${path}/approvals/${shown.requestId}`, { decision: "always" })).status, 200);
  assert.equal((await hook.done).stdout, answer({ behavior: "allow", updatedPermissions: permissionRequest(background).permission_suggestions }));
  assert.deepEqual(await updates.next(), changed);
  const again = await post(`${path}/approvals/${shown.requestId}`, { decision: "approve" });
  assert.deepEqual([again.status, (await again.json()).error], [409, "This approval is no longer waiting."]);
  assert.equal((await snapshot()).permissionRequest, undefined);
  // A Codex conversation's approval takes only approve or deny.
  assert.equal((await post(`/api/conversations/codex/${background}/approvals/${shown.requestId}`, { decision: "always" })).status, 400);
});
