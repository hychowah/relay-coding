import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

test("Claude routing through MCP preserves peer identity and Relay delivery outcomes", async t => {
  const root = mkdtempSync(join(tmpdir(), "mailbox-claude-"));
  const claude = join(root, "src", "claude");
  mkdirSync(claude, { recursive: true });
  const sender = randomUUID();
  const recipient = randomUUID();
  const original = randomUUID();
  const uncertain = randomUUID();
  const stopped = randomUUID();
  // A local Relay stand-in lets the test exercise lost acknowledgements without a real account.
  writeFileSync(join(claude, "claude.ts"), `
    export class UnconfirmedSend extends Error {}
    export async function resume(cli, id, folder) {
      if (id !== ${JSON.stringify(stopped)} || folder !== ${JSON.stringify(root)}) throw new Error("unexpected resume");
      return {pid: 123};
    }
    export async function send(cli, id, receipt, {text, confirmed}) {
      if (id === ${JSON.stringify(uncertain)}) throw new UnconfirmedSend("lost acknowledgement");
      if (id !== ${JSON.stringify(recipient)} && !(id === ${JSON.stringify(stopped)} && confirmed?.pid === 123)) throw new Error("No running worker was found. Use Resume and send to start it again. Your draft is still here");
      if (!text.startsWith(${JSON.stringify(`Sent by Claude session ${sender}\n\nReady\n\nReply to ${original} · Message ID `)})) {
        throw new Error("unexpected sender or body");
      }
      Object.assign(receipt, {resultingSessionId: id, outcome: "queued"});
    }
  `);
  writeFileSync(join(claude, "claude-transcript.ts"), `
    export const places = id => id === ${JSON.stringify(stopped)} ? ["saved.jsonl"] : [];
    export const describe = () => ({ folder: ${JSON.stringify(root)} });
  `);
  writeFileSync(join(root, "src", "transcripts.ts"), "export const present = places => places;");
  const client = new Client({ name: "claude-test", version: "1" });
  t.after(async () => { await client.close(); rmSync(root, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url)), join(root, "db"), "claude", "codex"],
    cwd: root, env: { CLAUDE_CODE_SESSION_ID: sender, CODING_MAILBOX_RELAY_DIR: root }, stderr: "pipe",
  }));
  async function send(id: string, resume?: boolean) {
    const result = await client.callTool({ name: "send_to_session", arguments: {
      sessionId: id, provider: "claude", inReplyTo: original, body: "Ready", resume,
    } });
    assert.ok(Array.isArray(result.content) && result.content[0].type === "text");
    return { error: !!result.isError, text: result.content[0].text };
  }
  const accepted = await send(recipient);
  assert.equal(accepted.error, false, accepted.text);
  const receipt = JSON.parse(accepted.text);
  assert.deepEqual(receipt, { status: "accepted", senderProvider: "claude", sender,
    recipientProvider: "claude", recipient, delivery: "queued", messageId: receipt.messageId });
  assert.match(receipt.messageId, /^[\da-f-]{36}$/);
  // Saved reply instructions can invoke the helper through the old workspace symlink.
  const legacy = join(root, "coding-mailbox");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), legacy, "dir");
  const cliReply = execFileSync(process.execPath, [
    join(legacy, "src", "session-message.ts"), "--from", "claude", `claude:${recipient}`, original,
  ], {
    cwd: root, input: "Ready", encoding: "utf8",
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: sender, CODING_MAILBOX_RELAY_DIR: root },
  });
  const legacyReceipt = JSON.parse(cliReply);
  assert.equal(legacyReceipt.status, "accepted");
  assert.equal(legacyReceipt.recipient, recipient);
  const liveOnly = await send(stopped, false);
  assert.equal(liveOnly.error, true);
  assert.match(liveOnly.text, /Live-only delivery/);
  const reopened = await send(stopped);
  assert.equal(reopened.error, false, reopened.text);
  assert.equal(JSON.parse(reopened.text).recipient, stopped);
  for (const [id, status] of [[uncertain, "delivery_unknown"], [randomUUID(), "delivery_failed"]]) {
    const failure = await send(id);
    assert.equal(failure.error, true);
    assert.ok(failure.text.includes(`${status} for ${id}`), failure.text);
    if (status === "delivery_failed") assert.match(failure.text, /No saved Claude conversation/);
    else assert.match(failure.text, /lost acknowledgement/);
  }
});
