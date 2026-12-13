import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

test("independent live Codex sessions receive a review and correlated reply", {
  skip: process.env.CODEX_MAILBOX_LIVE !== "1", timeout: 60_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "mb-"));
  const path = join(root, "codex.sock");
  const server = fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url));
  const config = `
model_provider = "test"
model = "test"
[model_providers.test]
name = "Test"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[mcp_servers.coding_mailbox]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([server, join(root, "mail"), "codex", "claude"])}
env = { CODING_MAILBOX_CODEX_SOCKET = ${JSON.stringify(path)}, CODEX_HOME = ${JSON.stringify(root)} }
[projects.${JSON.stringify(root)}]
trust_level = "trusted"
`;
  writeFileSync(join(root, "config.toml"), config);
  const daemon = spawn("codex", ["app-server", "--listen", `unix://${path}`], {
    cwd: root, env: { ...process.env, CODEX_HOME: root }, stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  daemon.stderr.on("data", chunk => { log = (log + chunk).slice(-3000); });
  const closed = once(daemon, "close");
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    daemon.kill("SIGKILL");
    await closed;
    rmSync(root, { force: true, recursive: true });
  });
  for (let attempt = 0; !existsSync(path); attempt++) {
    assert.ok(attempt < 100 && daemon.exitCode === null, log);
    await delay(50);
  }
  // The mailbox connects only to a socket closed to others, as the app does.
  chmodSync(path, 0o600);

  async function startClient() {
    const socket = new WebSocket("ws://localhost", { createConnection: () => connect(path) });
    clients.push(socket);
    await once(socket, "open");
    let id = 0;
    const inbox: string[] = [];
    socket.on("message", data => {
      const { method, params } = JSON.parse(data.toString());
      if (method === "item/started" && params.item.type === "userMessage") {
        inbox.push(params.item.content[0].text);
      }
    });
    async function rpc(method: string, params: object) {
      const requestId = ++id;
      return new Promise<any>((resolve, reject) => {
        function response(raw: WebSocket.RawData) {
          const message = JSON.parse(raw.toString());
          if (message.id !== requestId) return;
          socket.off("message", response);
          if (message.error) reject(new Error(JSON.stringify(message.error)));
          else resolve(message.result);
        }
        socket.on("message", response);
        socket.send(JSON.stringify({ method, params, id: requestId }));
      });
    }
    await rpc("initialize", { clientInfo: { name: "acceptance-test", version: "1" }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized" }));
    const { thread } = await rpc("thread/start", { cwd: root });
    const send = (args: object) => rpc("mcpServer/tool/call", {
      threadId: thread.id, server: "coding_mailbox", tool: "send_to_session", arguments: args,
    });
    async function receive() {
      for (let attempt = 0; !inbox.length; attempt++) {
        assert.ok(attempt < 150, `Missing user message on ${thread.id}. ${log}`);
        await delay(50);
      }
      return inbox.shift()!;
    }
    return { id: thread.id, send, receive, rpc };
  }
  const a = await startClient();
  const b = await startClient();
  assert.notEqual(a.id, b.id);
  const body = "Review the empty-state rendering. 🧪\nKeep the \"No results\" copy.";
  const result = await a.send({ sessionId: b.id, body });
  assert.ok(!result.isError, JSON.stringify(result));
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.sender, a.id);
  assert.equal(receipt.recipient, b.id);
  const received = await b.receive();
  assert.ok(received.startsWith(`Sent by Codex session ${a.id}\n\n${body}\n\nMessage ID ${receipt.messageId}\n`));
  assert.ok(received.includes(`sessionId ${a.id} and inReplyTo ${receipt.messageId}`));
  const reply = "Reviewed. The empty state is visible.";
  const response = await b.send({ sessionId: a.id, inReplyTo: receipt.messageId, body: reply });
  assert.ok(!response.isError, JSON.stringify(response));
  const ack = await a.receive();
  const replyReceipt = JSON.parse(response.content[0].text);
  assert.equal(ack, `Sent by Codex session ${b.id}\n\n${reply}\n\nReply to ${receipt.messageId} · Message ID ${replyReceipt.messageId}`);
  await b.rpc("thread/archive", { threadId: b.id });
  for (let attempt = 0; ; attempt++) {
    const loaded = await a.rpc("thread/loaded/list", {});
    if (!loaded.data.includes(b.id)) break;
    assert.ok(attempt < 120, "Archived worker remained loaded");
    await delay(100);
  }
  const offline = await a.send({ sessionId: b.id, body, resume: false });
  assert.equal(offline.isError, true);
  assert.ok(offline.content[0].text.includes(`delivery_failed for ${b.id}`), offline.content[0].text);
  await a.rpc("thread/unarchive", { threadId: b.id });
  const resumed = await a.send({ sessionId: b.id, body: "Follow-up after reopening." });
  assert.ok(!resumed.isError, JSON.stringify(resumed));
  const resumedReceipt = JSON.parse(resumed.content[0].text);
  assert.equal(resumedReceipt.recipient, b.id);
  const history = await a.rpc("thread/turns/list", { threadId: b.id, itemsView: "full" });
  assert.ok(history.data.some((turn: { id: string }) => turn.id === receipt.turnId));
  const missing = randomUUID();
  const rejected = await a.send({ sessionId: missing, body });
  assert.equal(rejected.isError, true);
  assert.ok(rejected.content[0].text.includes(`delivery_failed for ${missing}`), rejected.content[0].text);
});
