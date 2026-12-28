import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Independent MCP clients stand in for the two providers. Each starts only the mailbox.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "coding-mailbox-"));
  const directory = join(root, "mail");
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    rmSync(root, { recursive: true, force: true });
  });
  async function connect(self: string, peer: string) {
    const client = new Client({ name: self, version: "test" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url)), directory, self, peer],
      cwd: root, stderr: "pipe",
    }));
    return client;
  }
  return { connect, directory };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.ok(Array.isArray(result.content) && result.content[0].type === "text");
  return JSON.parse(result.content[0].text);
}

test("two stdio clients exchange notes across a reconnect with private, persistent storage", async t => {
  const { directory, connect } = fixture(t);
  const [claude, codex] = await Promise.all([connect("builder", "reviewer"), connect("reviewer", "builder")]);
  assert.deepEqual((await claude.listTools()).tools.map(tool => tool.name).sort(), ["post_message", "read_inbox"]);
  const args = { thread: "review", key: "request", body: "Review the change.\nCommit abc123 🧪" };
  const { id } = await call(claude, "post_message", args);
  assert.deepEqual((await call(claude, "read_inbox", { thread: "review" })).messages, []);
  const reopened = await connect("builder", "reviewer");
  // Simultaneous retries from two processes must both confirm the same receipt.
  for (const receipt of await Promise.all([claude, reopened].map(client => call(client, "post_message", args)))) {
    assert.equal(receipt.id, id);
  }
  await claude.close();
  const inbox = await call(codex, "read_inbox", { thread: "review" });
  assert.deepEqual(inbox, { thread: "review", messages: [{ id, sender: "builder", body: args.body }], nextAfter: id, hasMore: false });
  await call(codex, "post_message", { thread: "review", key: "findings", body: "Reviewed." });
  assert.equal((await call(reopened, "read_inbox", { thread: "review" })).messages[0].body, "Reviewed.");
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(directory, "mailbox.sqlite")).mode & 0o777, 0o600);
});

test("inbox cursor is repeatable and scoped to the configured pair and requested thread", async t => {
  const { connect } = fixture(t);
  const [a, b, c] = await Promise.all([connect("a", "b"), connect("b", "a"), connect("c", "b")]);
  const thread = "release";
  for (let i = 1; i <= 6; i++) await call(a, "post_message", { thread, key: String(i), body: String(i) });
  await call(a, "post_message", { thread: "other", key: "1", body: "Other task" });
  await call(c, "post_message", { thread, key: "1", body: "Other sender" });
  const first = await call(b, "read_inbox", { thread });
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.messages.map((m: { body: string }) => m.body), ["1", "2", "3", "4", "5"]);
  const second = await call(b, "read_inbox", { thread, after: first.nextAfter });
  assert.equal(second.hasMore, false);
  assert.deepEqual(second.messages.map((m: { body: string }) => m.body), ["6"]);
  assert.deepEqual(await call(b, "read_inbox", { thread, after: second.nextAfter }),
    { thread, nextAfter: second.nextAfter, hasMore: false, messages: [] });
  assert.deepEqual(await call(b, "read_inbox", { thread }), first);
});

test("invalid or conflicting posts preserve the original message and a shared directory is refused", async t => {
  const { connect, directory } = fixture(t);
  const [a, b] = await Promise.all([connect("a", "b"), connect("b", "a")]);
  const args = { thread: "task", key: "1", body: "Original" };
  await call(a, "post_message", args);
  for (const change of [{ body: "Different" }, { key: "2", body: "x".repeat(4001) }, { key: "2", body: " " }, { sender: "b" }]) {
    assert.equal((await a.callTool({ name: "post_message", arguments: { ...args, ...change } })).isError, true);
  }
  assert.deepEqual((await call(b, "read_inbox", { thread: "task" })).messages, [{ id: 1, sender: "a", body: "Original" }]);
  chmodSync(directory, 0o755);
  await assert.rejects(connect("a", "b"), /closed/i);
});
