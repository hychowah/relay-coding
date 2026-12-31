// Messages to an OpenCode session, over a stand-in for the app's end of the socket. What the app does with one is tested in
// the app (tests/opencode-queue.test.ts). Every mailbox here is a temporary one.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listenForDeliveries, type MailboxMessage } from "../../../src/opencode/opencode-delivery.ts";
import { MAILBOX_TOOLS } from "../../../src/opencode/opencode-modes.ts";
import { opencodeId } from "../../../tests/fixture.ts";
import { addressOf } from "../src/message-log.ts";
import { mailboxSessions } from "./mailbox-sessions.ts";

const id = opencodeId("ses", 0xab), other = `ses_${"0".repeat(12)}${"abcdefghijklmn"}`;

test("a message to an OpenCode session goes to the app under the id as written, and its text names no shell helper", async t => {
  const { root, mail, rows, session } = await mailboxSessions(t), a = await session(root);
  const send = { provider: "opencode", sessionId: id };
  await a.refused("send_to_session", { ...send, body: "Too early" }, /delivery_failed.*app does not run/);
  const seen: [string, MailboxMessage][] = [];
  let answer: () => Promise<"sent" | "queued"> = async () => "queued";
  const app = await listenForDeliveries(mail, async (to, message) => { seen.push([to, message]); return answer(); });
  t.after(() => app.close());

  const sent = await a.call("send_to_session", { ...send, body: "Please check this.", kind: "request" });
  assert.deepEqual([sent.status, sent.delivery, sent.recipient, sent.recipientProvider], ["accepted", "queued", id, "opencode"]);
  const [to, { messageId, from, text, resume }] = seen[0]!;
  assert.deepEqual([to, messageId, from, resume], [id, sent.messageId, a.address, true]);
  assert.match(text, new RegExp(`^Sent by Claude session ${a.id}\n\nPlease check this\.\n\nMessage ID ${messageId} · Kind request\n`));
  assert.match(text, /send_to_session/);
  assert.doesNotMatch(text, /helper|session-message|\bNode\b/i);
  assert.deepEqual(rows("SELECT recipient, result FROM session_messages WHERE id = ?", messageId), [{ recipient: `opencode:${id}`, result: "accepted" }]);

  // The app's refusal is the sender's, with the id as it is.
  answer = async () => { throw new Error("20 messages already wait for this session"); };
  assert.match(await a.refused("send_to_session", { ...send, body: "One more" }, /delivery_failed/), new RegExp(id));
  // An OpenCode id under another provider reaches nobody.
  await a.refused("send_to_session", { sessionId: id, body: "Wrong provider" }, /set provider to opencode/);
  await a.refused("send_to_session", { provider: "claude", sessionId: "ses_1", body: "No id" }, /OpenCode session ID/);
  assert.equal(seen.length, 2);
});

test("an address keeps an OpenCode id as written, and no other form counts", () => {
  assert.deepEqual([addressOf("opencode", id), addressOf("claude", "0A000000-0000-4000-8000-00000000000F")], [`opencode:${id}`, "claude:0a000000-0000-4000-8000-00000000000f"]);
  assert.notEqual(addressOf("opencode", other), addressOf("opencode", other.replace("a", "A")));
  for (const [provider, wrong] of [["opencode", id.slice(1)], ["opencode", "0a000000-0000-4000-8000-00000000000f"], ["codex", id]] as const) assert.throws(() => addressOf(provider, wrong));
});

test("inside OpenCode the shell helper sends nothing, whatever the terminal it was started from left in the environment", async t => {
  const { root, daemon, rows, session, environment } = await mailboxSessions(t), [a, b] = [await session(root), await session(root)];
  const helper = (more: object, ...args: string[]) => new Promise<{ failed: boolean; said: string }>(done => {
    const child = execFile(process.execPath, [fileURLToPath(new URL("../src/session-message.ts", import.meta.url)), ...args, `claude:${b.id}`],
      { cwd: root, env: { ...process.env, ...environment, CLAUDE_CODE_SESSION_ID: a.id, ...more } }, (error, stdout, stderr) => done({ failed: !!error, said: stdout + stderr }));
    child.stdin!.end("Hello");
  });
  for (const marker of [{ OPENCODE: "1" }, { OPENCODE_PID: "1" }]) for (const args of [[], ["--from", "claude"]]) {
    const { failed, said } = await helper(marker, ...args);
    assert.ok(failed, said);
    assert.match(said, /Use the send_to_session tool/);
  }
  assert.deepEqual([daemon.requests.length, rows("SELECT id FROM session_messages")], [0, []]);
});

test("the app lets every tool of the mailbox run in Ask first, but the one that starts a session", async t => {
  const { root, session } = await mailboxSessions(t), { tools } = await (await session(root)).client.listTools();
  assert.deepEqual(tools.map(({ name }) => `coding-mailbox_${name}`).filter(name => !MAILBOX_TOOLS.includes(name)), ["coding-mailbox_start_session"]);
  assert.equal(tools.length, MAILBOX_TOOLS.length + 1);
});
