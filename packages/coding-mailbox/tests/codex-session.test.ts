import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sendToSession } from "../src/session-message.ts";
import { standInCodex, StandInError } from "../../../tests/codex-stand-in.ts";

// The mailbox's Codex path through the app's own Codex modules (src/codex/codex-delivery.ts), against the
// repository's stand-in for Codex's shared app-server.
test("a Codex mailbox message goes only to a private socket, joins a loaded conversation as it is, and loads a stopped one only in its recorded policy", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-codex-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codex = await standInCodex(t, root);
  const saved = { CODEX_HOME: process.env.CODEX_HOME, CODING_MAILBOX_CODEX_SOCKET: process.env.CODING_MAILBOX_CODEX_SOCKET };
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value; });
  process.env.CODEX_HOME = join(root, "codex");
  process.env.CODING_MAILBOX_CODEX_SOCKET = codex.socketPath;

  const loaded = new Set<string>();
  codex.answers["thread/loaded/list"] = () => ({ data: [...loaded], nextCursor: null });
  codex.answers["thread/resume"] = (params) => { loaded.add(params.threadId); return { thread: { id: params.threadId, status: { type: "idle" } } }; };
  codex.answers["turn/start"] = (params) => {
    if (!loaded.has(params.threadId)) throw new StandInError(`thread not found: ${params.threadId}`);
    return { turn: { id: "turn-1" } };
  };
  // A rollout as Codex stores it, with the policy its latest turn ran in.
  const rollout = (id: string, settings?: object) => {
    const folder = join(root, "codex", "sessions", "2026", "01", "01");
    mkdirSync(folder, { recursive: true });
    const lines = [{ timestamp: "2026-01-01T00:00:01.000Z", type: "session_meta", payload: { id, cwd: root, timestamp: "2026-01-01T00:00:01.000Z", source: "cli" } },
      ...(settings ? [{ timestamp: "2026-01-01T00:00:02.000Z", type: "turn_context", payload: { cwd: root, model: "gpt-5-codex", ...settings } }] : [])];
    writeFileSync(join(folder, `rollout-2026-01-01T00-00-00-${id}.jsonl`), lines.map((line) => JSON.stringify(line) + "\n").join(""));
    return id;
  };
  const sender = randomUUID(), mail = join(root, "mail");
  const send = (id: string, resume?: boolean) => sendToSession(`claude:${sender}`, { provider: "codex", sessionId: id, body: "Review the change.", resume }, mail);
  const methods = () => codex.calls.splice(0).map(({ method }) => method);

  // A loaded conversation takes the message as it is: no load, so it keeps its own settings.
  const running = randomUUID();
  loaded.add(running);
  const receipt = await send(running);
  assert.equal(receipt.status, "accepted");
  assert.equal("turnId" in receipt && receipt.turnId, "turn-1");
  const turns = codex.calls.filter(({ method }) => method === "turn/start");
  assert.deepEqual(turns.map(({ params }) => [params.threadId, params.clientUserMessageId]), [[running, receipt.messageId]]);
  assert.ok(turns[0].params.input[0].text.startsWith(`Sent by Claude session ${sender}\n\nReview the change.\n\n`));
  assert.deepEqual(methods(), ["initialize", "initialized", "thread/loaded/list", "turn/start"]);

  // A stopped conversation loads in the policy its rollout last recorded, then takes the message once.
  const stopped = rollout(randomUUID(), { approval_policy: "never", sandbox_policy: { type: "read-only" } });
  await assert.rejects(send(stopped, false), new RegExp(`delivery_failed for ${stopped}.*live-only`));
  assert.deepEqual(methods(), ["initialize", "initialized", "thread/loaded/list"]);
  assert.equal((await send(stopped)).status, "accepted");
  const [load] = codex.calls.filter(({ method }) => method === "thread/resume");
  assert.deepEqual(load.params, { threadId: stopped, excludeTurns: true, approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" });
  assert.deepEqual(methods(), ["initialize", "initialized", "thread/loaded/list", "thread/resume", "turn/start"]);

  // Where the screen would load it in another policy, or have the user choose a mode first, nothing is sent.
  for (const [id, reason] of [
    [rollout(randomUUID(), { approval_policy: "on-request", permission_profile: { type: "managed", file_system: { type: "restricted", entries: [] } } }), /cannot tell which sandbox/],
    [rollout(randomUUID()), /recorded no permission policy/],
    [randomUUID(), /No saved Codex conversation/],
  ] as const) {
    await assert.rejects(send(id), new RegExp(`delivery_failed for ${id}.*${reason.source}`));
    assert.deepEqual(methods(), ["initialize", "initialized", "thread/loaded/list"]);
  }

  // No answer to the message itself: Codex may have it.
  codex.answers["turn/start"] = () => { throw "close"; };
  await assert.rejects(send(running), new RegExp(`delivery_unknown for ${running}`));
  assert.deepEqual(methods(), ["initialize", "initialized", "thread/loaded/list", "turn/start"]);

  // A socket others may reach, or in a folder others may write, is never connected to.
  for (const [path, mode] of [[codex.socketPath, 0o666], [join(root, "codex-daemon"), 0o770]] as const) {
    chmodSync(path, mode);
    await assert.rejects(send(running), /delivery_failed.*not private to this user/);
    assert.deepEqual(methods(), []);
    chmodSync(path, path === codex.socketPath ? 0o600 : 0o700);
  }
});
