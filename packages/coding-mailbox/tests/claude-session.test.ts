import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claudeAgents, standInDaemon } from "../../../tests/claude-stand-in.ts";

// The mailbox's Claude path through the app's own delivery operation (src/claude/claude-delivery.ts), against the
// repository's stand-in `claude` command and daemon socket. The mailbox runs as Claude Code runs an MCP server: with
// the sender's session markers in its environment.
test("a Claude mailbox message reaches a running worker, resumes a stopped one, restarts one on an earlier build, and runs no command as the sender's session", { timeout: 60_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-claude-")));
  const config = join(root, "claude"), folder = join(root, "work");
  mkdirSync(join(config, "daemon"), { recursive: true });
  mkdirSync(folder);
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  const ok = { ok: true, op: "reply" };
  // Each `claude` command the mailbox runs: its arguments and the Claude, Codex, agy and OpenCode variables it was given.
  const seen = join(root, "commands.log"), claude = join(root, "claude-command");
  writeFileSync(claude, `#!/bin/sh\nPATH="$PATH:/usr/bin:/bin"\necho "$* | $(env | cut -d= -f1 | grep -E '^(CLAUDE|CODEX_THREAD_ID|ANTIGRAVITY|OPENCODE|AGENT$)' | sort | tr '\\n' ' ') | $0" >> '${seen}'\nexec '${claudeAgents.command}' "$@"\n`);
  chmodSync(claude, 0o755);
  const commands = () => existsSync(seen) ? readFileSync(seen, "utf8").split("\n").filter(Boolean) : [];

  const sender = randomUUID(), original = randomUUID();
  const conversation = () => {
    const id = randomUUID();
    mkdirSync(join(config, "projects", "-work"), { recursive: true });
    writeFileSync(join(config, "projects", "-work", `${id}.jsonl`), JSON.stringify({ type: "user", uuid: "u1", sessionId: id, cwd: folder,
      timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Fix the login check." } }) + "\n");
    return id;
  };
  const worker = (id: string, fields: object = {}) => ({ id: id.slice(0, 8), sessionId: id, kind: "background", pid: process.pid, status: "idle", state: "done", ...fields });
  const listed = (...workers: object[]) => writeFileSync(claudeAgents.list, JSON.stringify(workers));
  t.after(() => listed());

  // A client launched with a minimal PATH can find Node but Claude is only in the user's install folder.
  const bin = join(root, "bin"), userBin = join(root, ".local", "bin");
  mkdirSync(bin);
  mkdirSync(userBin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(claude, join(userBin, "claude"));
  const environment = { CLAUDE_CODE_SESSION_ID: sender, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CONFIG_DIR: config, HOME: root, PATH: bin };
  const client = new Client({ name: "claude-test", version: "1" });
  t.after(async () => { await client.close(); rmSync(root, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url)), join(root, "db"), "claude", "codex"],
    cwd: root, stderr: "pipe",
    env: { ...environment, AGENT: "1", OPENCODE: "1", OPENCODE_PID: "1", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "synthetic", OPENCODE_CONSOLE_TOKEN: "synthetic" },
  }));
  async function send(id: string, resume?: boolean, body = "Ready", kind?: string) {
    const result = await client.callTool({ name: "send_to_session", arguments: {
      sessionId: id, provider: "claude", inReplyTo: original, body, resume, kind,
    } });
    assert.ok(Array.isArray(result.content) && result.content[0].type === "text");
    return { error: !!result.isError, text: result.content[0].text };
  }
  const fullBody = "x".repeat(31_999) + "🧪";
  const header = `Sent by Claude session ${sender}\n\n${fullBody}\n\nReply to ${original} · Message ID `;
  claudeAgents.ran();

  // A running worker in a turn: the message waits behind it, through the daemon's socket only.
  const running = conversation();
  listed(worker(running, { status: "busy", state: "working" }));
  daemon.answer(ok);
  const oversized = await send(running, true, fullBody + "x");
  assert.equal(oversized.error, true);
  assert.match(oversized.text, /32000/);
  assert.equal(daemon.requests.length, 0);
  const accepted = await send(running, true, fullBody);
  assert.equal(accepted.error, false, accepted.text);
  const receipt = JSON.parse(accepted.text);
  assert.deepEqual(receipt, { status: "accepted", senderProvider: "claude", sender,
    recipientProvider: "claude", recipient: running, delivery: "queued", messageId: receipt.messageId });
  const [request] = daemon.requests.splice(0);
  assert.equal(request.short, running.slice(0, 8));
  assert.ok(request.text.startsWith(header) && request.text.includes(receipt.messageId), request.text);
  assert.equal(request.nextTurn, true);
  assert.deepEqual(claudeAgents.ran(), []);

  // Saved reply instructions can invoke the helper through the old workspace symlink.
  const legacy = join(root, "coding-mailbox");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), legacy, "dir");
  listed(worker(running));
  // The helper's explicit CLAUDE_PATH still takes priority over the local install.
  const beforeHelper = commands().length;
  // The stand-in daemon answers in this process, so the helper runs without blocking it.
  const cliReply = JSON.parse(await new Promise<string>((done, failed) => {
    const child = execFile(process.execPath, [join(legacy, "src", "session-message.ts"), "--from", "claude", `claude:${running}`, original],
      { cwd: root, encoding: "utf8", env: { ...process.env, ...environment, CLAUDE_PATH: claude, CODING_MAILBOX_DIR: join(root, "db") } }, (error, stdout, stderr) => error ? failed(new Error(stderr)) : done(stdout));
    child.stdin!.end(fullBody);
  }));
  assert.equal(commands()[beforeHelper].split(" | ")[2], claude);
  assert.equal(cliReply.status, "accepted");
  assert.equal(cliReply.recipient, running);
  assert.equal(cliReply.delivery, "sent");
  assert.deepEqual(daemon.requests.splice(0).map(request => request.text), [header + cliReply.messageId]);

  // A parked job: live-only delivery starts nothing; the default resumes it without the message, then delivers once.
  const stopped = conversation();
  listed({ id: stopped.slice(0, 8), sessionId: stopped, kind: "background" });
  const liveOnly = await send(stopped, false);
  assert.equal(liveOnly.error, true);
  assert.ok(liveOnly.text.includes(`delivery_failed for ${stopped}`), liveOnly.text);
  assert.match(liveOnly.text, /Live-only delivery/);
  // A wait is a fact in the log, so that one is no error.
  const recorded = JSON.parse((await send(stopped, false, "Nothing to do now", "wait")).text);
  assert.deepEqual([recorded.status, recorded.recipient], ["recorded", stopped]);
  assert.match(recorded.reason, /^Recorded, not delivered: .*Live-only delivery/);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.equal(daemon.requests.length, 0);
  const reopened = await send(stopped);
  assert.equal(reopened.error, false, reopened.text);
  assert.equal(JSON.parse(reopened.text).recipient, stopped);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: folder, args: ["--bg", "--resume", stopped] }]);
  assert.deepEqual(daemon.requests.splice(0).map(({ short }) => short), [stopped.slice(0, 8)]);

  // The page assistant's session, by its saved job's settings, takes no message: nothing resumes it.
  const assistant = conversation(), job = join(config, "jobs", assistant.slice(0, 8));
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, "state.json"), JSON.stringify({ sessionId: assistant, template: "bg",
    respawnFlags: ["--settings", JSON.stringify({ disableAllHooks: true, permissions: { deny: ["*"] } }), "--strict-mcp-config"] }));
  const refused = await send(assistant);
  assert.match(refused.text, new RegExp(`delivery_failed for ${assistant}.*page assistant`));
  assert.deepEqual([claudeAgents.ran(), daemon.requests.length], [[], 0]);

  // An idle worker left on an earlier Claude Code build: stopped and resumed once, and the message goes to the new one.
  const skewed = conversation();
  listed(worker(skewed));
  daemon.answer({ ok: false, code: "ESKEW" }, ok);
  const restarted = await send(skewed, false);
  assert.equal(restarted.error, false, restarted.text);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: root, args: ["stop", skewed.slice(0, 8)] }, { cwd: folder, args: ["--bg", "--resume", skewed] }]);
  assert.equal(daemon.requests.splice(0).length, 2);

  // A lost acknowledgement may have delivered; a conversation with no transcript here was never reached.
  daemon.answer(null);
  for (const [id, status] of [[running, "delivery_unknown"], [randomUUID(), "delivery_failed"]]) {
    const failure = await send(id);
    assert.equal(failure.error, true);
    assert.ok(failure.text.includes(`${status} for ${id}`), failure.text);
    assert.match(failure.text, status === "delivery_failed" ? /No saved Claude conversation/ : /did not confirm/);
  }

  // Every `claude` command ran without the sender's session markers, with the user's own Claude settings.
  const ran = commands();
  assert.ok(ran.some(line => line.startsWith("agents --json")) && ran.some(line => line.startsWith("--bg --resume")), ran.join("\n"));
  for (const line of ran) {
    const names = line.split(" | ")[1].trim().split(" ");
    assert.ok(names.includes("CLAUDE_CONFIG_DIR"), line);
    for (const marker of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "AGENT", "OPENCODE", "OPENCODE_PID", "OPENCODE_SERVER_USERNAME", "OPENCODE_SERVER_PASSWORD", "OPENCODE_CONSOLE_TOKEN"]) assert.ok(!names.includes(marker), line);
  }
});
