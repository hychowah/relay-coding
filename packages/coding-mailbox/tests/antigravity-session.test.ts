import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sendToSession } from "../src/session-message.ts";

test("independent agy workers accept exact-ID input, return plain text, and distinguish loss after submission", { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "agy-mail-"));
  const directory = join(root, "mail");
  const executable = join(root, "agy.mjs");
  writeFileSync(executable, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import assert from 'node:assert/strict';
assert.ok(process.env.PATH.split(delimiter).includes(join(homedir(), '.local', 'bin')));
const argument = process.argv.indexOf("--conversation");
const id = argument === -1 ? process.env.TEST_AGY_ID : process.argv[argument + 1];
const emit = event => console.log(JSON.stringify(event));
emit({event: "init", conversation_id: id});
for await (const line of createInterface({input: process.stdin})) {
  const text = JSON.parse(line).message.content;
  if (text.includes("lose connection")) process.exit(1);
  if (argument !== -1) setTimeout(() => process.exit(0), 1000);
  emit({event: "step_update", step_update: {conversation_id:id, step_type:"user_input", state:"DONE"}});
  const response = text.includes("split this reply") ? "x".repeat(31_999) + "🧪tail"
    : text.startsWith("Sent by") ? "Observed " + text : "ready";
  emit({event:"result", result:{conversation_id:id, status:"SUCCESS", response}});
}
`, { mode: 0o700 });
  symlinkSync(executable, join(root, "agy"));
  const workers: { child: ReturnType<typeof spawn>; closed: Promise<unknown> }[] = [];
  t.after(async () => {
    for (const worker of workers) if (worker.child.exitCode === null) worker.child.kill();
    await Promise.all(workers.map(worker => worker.closed));
    rmSync(root, { recursive: true, force: true });
  });
  async function start(agyPath?: string) {
    const id = randomUUID();
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/antigravity-worker.ts", import.meta.url)), "Begin"], {
      cwd: root, env: { ...process.env, PATH: root, AGY_PATH: agyPath, TEST_AGY_ID: id, CODING_MAILBOX_DIR: directory },
      stdio: ["ignore", "pipe", "pipe"],
    });
    workers.push({ child, closed: once(child, "close") });
    let output = "";
    let errors = "";
    child.stderr.on("data", data => { errors += data; });
    child.stdout.setEncoding("utf8").on("data", data => { output += data; });
    async function saw(text: string) {
      for (let i = 0; !output.includes(text); i++) {
        assert.ok(i < 250 && child.exitCode === null, `Worker never produced ${text}: ${errors}`);
        await delay(20);
      }
    }
    await saw(`Antigravity worker ${id}`);
    return { id, saw };
  }
  const a = await start(executable);
  const b = await start();
  const send = (id: string, body: string, resume?: boolean) => sendToSession(`antigravity:${a.id}`, { provider: "antigravity", sessionId: id, body, resume }, directory);
  const client = new Client({ name: "native-agy", version: "test" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url)), directory, "antigravity", "codex"],
    env: { HOME: root, AGY_PATH: executable }, stderr: "pipe",
  }));
  const args = { provider: "antigravity", sessionId: b.id, body: "Review from A" + "x".repeat(5000) };
  const unidentified = await client.callTool({ name: "send_to_session", arguments: args });
  assert.equal(unidentified.isError, true);
  const tools = await client.listTools();
  const sendTool = tools.tools.find(tool => tool.name === "send_to_session");
  assert.match(sendTool?.description ?? "", /antigravity.*resume/i);
  const schema = sendTool?.inputSchema;
  assert.ok(schema && !JSON.stringify(schema).includes("\\uD800"));
  // agy's validator cannot compile every JS pattern: no tool may show one with a Unicode escape or property.
  for (const tool of tools.tools) assert.doesNotMatch(JSON.stringify(tool.inputSchema), /\\\\[upP]/, tool.name);
  assert.ok(!("pattern" in (schema.properties!.sessionId as object)));
  const result = await client.callTool({ name: "send_to_session", arguments: args, _meta: {
    "antigravity.google/conversation_id": a.id, "antigravity.google/root_conversation_id": randomUUID(),
  } });
  assert.ok(!result.isError && Array.isArray(result.content) && result.content[0].type === "text");
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.sender, a.id);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.recipient, b.id);
  await a.saw(`Sent by Antigravity session ${b.id}`);
  await a.saw(`Reply to ${receipt.messageId}`);
  await a.saw(args.body);
  // The worker's own send, the recipient's reply, is logged like any other.
  const log = new DatabaseSync(join(directory, "mailbox.sqlite"), { readOnly: true, timeout: 5000 });
  t.after(() => log.close());
  const reply = () => log.prepare("SELECT sender, recipient, kind, result FROM session_messages WHERE reply_to = ?").get(receipt.messageId);
  for (let i = 0; i < 250 && reply()?.result !== "accepted"; i++) await delay(20);
  assert.deepEqual({ ...reply() }, { sender: `antigravity:${b.id}`, recipient: `antigravity:${a.id}`, kind: "answer", result: "accepted" });
  // The answer to an orchestrator goes to its role: here the sender releases it right after its message, and the answer
  // waits for the next one. The queued session address stays as an older worker reads it.
  const project = realpathSync(mkdtempSync(join(root, "project-")));
  execFileSync("git", ["-C", project, "init", "--quiet"]);
  const mail = new DatabaseSync(join(directory, "mailbox.sqlite"), { timeout: 5000 });
  t.after(() => mail.close());
  mail.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 0)").run(project, `antigravity:${a.id}`);
  mail.exec("CREATE TABLE queued (body TEXT); CREATE TRIGGER release AFTER INSERT ON agy_input BEGIN INSERT INTO queued VALUES (new.body); UPDATE orchestrators SET session = NULL; END");
  const led = await sendToSession(`antigravity:${a.id}`, { provider: "antigravity", sessionId: b.id, kind: "brief", body: "From the orchestrator" }, directory);
  const queued = JSON.parse(String(mail.prepare("SELECT body FROM queued").get()!.body));
  assert.deepEqual([queued.replyTo, queued.replyRole], [{ provider: "antigravity", sessionId: a.id }, `orchestrator:${project}`]);
  const returned = () => mail.prepare("SELECT sender, recipient, recipient_role, kind, result FROM session_messages WHERE reply_to = ?").get(led.messageId);
  for (let i = 0; i < 250 && !returned(); i++) await delay(20);
  assert.deepEqual({ ...returned() }, { sender: `antigravity:${b.id}`, recipient: null, recipient_role: project, kind: "hand-back", result: "waiting" });
  // It is the finished work on that brief, which closes it. Other answers above stay plain ones.
  assert.equal(mail.prepare("SELECT reply_due FROM session_messages WHERE id = ?").get(led.messageId)!.reply_due, 0);
  mail.exec("DROP TRIGGER release; DROP TABLE queued");
  const long = await send(b.id, "split this reply");
  await a.saw(`${"x".repeat(31_999)}🧪\n\nReply to ${long.messageId}`);
  await a.saw(`Sent by Antigravity session ${b.id}\n\ntail\n\nReply to ${long.messageId}`);
  await assert.rejects(send(b.id, "lose connection"), new RegExp(`delivery_unknown for ${b.id}`));
  await assert.rejects(send(b.id, "no recipient", false), new RegExp(`delivery_failed for ${b.id}`));
  const store = join(root, ".gemini", "antigravity-cli");
  mkdirSync(store, { recursive: true });
  const db = new DatabaseSync(join(store, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id, parent_conversation_id, workspace_uris, status, not_fully_idle)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, NULL, ?, 'CASCADE_RUN_STATUS_IDLE', 0)")
    .run(b.id, JSON.stringify([pathToFileURL(root).href]));
  db.close();
  const resumed = await client.callTool({ name: "send_to_session", arguments: { ...args, body: "Review after restart" },
    _meta: { "antigravity.google/conversation_id": a.id } });
  assert.ok(!resumed.isError && Array.isArray(resumed.content) && resumed.content[0].type === "text", JSON.stringify(resumed));
  await a.saw(`Reply to ${JSON.parse(resumed.content[0].text).messageId}`);
  await a.saw("Review after restart");
});
