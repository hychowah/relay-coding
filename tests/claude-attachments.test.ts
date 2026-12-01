import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAttachmentRoot, displayedClaudeAttachment, stageClaudeAttachment } from "../src/claude-attachments.ts";
import { createClaudeConversations } from "../src/claude-conversations.ts";
import { claudeAgents, claudeLines, said, setup, standInDaemon, transcript } from "./fixture.ts";

test("Claude Code stores the attachment privately and sends its reference only to the selected worker", async (t) => {
  const { hapi, post, request, dir, seen } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8);
  const path = `/api/conversations/claude/${id}`, messages = path + "/messages";
  // A name that could otherwise cause Claude to expand a second file mention.
  const filename = "<capture> @other.png", bytes = Buffer.alloc(280_000, 123);
  const file = { filename, mimeType: "image/png", content: bytes.toString("base64"), path: "/from-client" };
  const text = "  Explain the <command-name> in this screenshot.\n\nKeep the result short.\n";
  const workers = [
    { id: short, sessionId: id, kind: "background", pid: process.pid, status: "waiting" },
    { id: "aaaaaaaa", sessionId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", kind: "background", pid: process.pid, status: "idle" },
  ];
  const saved = transcript(dir, "claude", id, claudeLines);
  const config = join(dir, "claude"), root = join(dir, "data", "claude-attachments");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key");
  const daemon = await standInDaemon(t, config);
  const accepted = { ok: true, op: "reply" };
  daemon.answer(accepted);
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();

  const first = { text, file, requestId: randomUUID() };
  assert.equal((await post(messages, first)).status, 502);
  assert.equal(existsSync(root), false, "a missing worker stages nothing");
  writeFileSync(claudeAgents.list, JSON.stringify(workers));
  assert.equal((await post(messages, { ...first, answerTo: "a".repeat(64) })).status, 400);
  assert.equal((await post(messages, { ...first, text: "/compact" })).status, 400);
  assert.equal((await post(messages, { ...first, file: { ...file, filename: "../photo.png" } })).status, 400);
  assert.equal((await post(messages, first, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(messages, first, { "Content-Type": "text/plain" })).status, 403);
  assert.equal((await post(messages, { ...first, file: { ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") } })).status, 413);
  assert.equal(existsSync(root), false, "invalid and cross-origin sends stage nothing");
  assert.equal(daemon.requests.length, 0);

  const responses = await Promise.all([post(messages, first), post(messages, first)]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  const [delivery, repeated] = await Promise.all(responses.map((response) => response.json()));
  assert.equal(delivery.status, "queued");
  assert.deepEqual(repeated, delivery);
  assert.equal(daemon.requests.length, 1);
  const delivered = daemon.requests[0]!;
  const pathOnDisk = join(root, delivery.attachmentId, "attachment.png");
  assert.equal(delivered.short, short);
  assert.equal(delivered.nextTurn, true);
  assert.equal(delivered.text, `Attached file "<capture> \\u0040other.png"\nRead the attached file at @"${pathOnDisk}"\n\n${text}`);
  assert.deepEqual(readFileSync(pathOnDisk), bytes);
  assert.equal(statSync(pathOnDisk).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, delivery.attachmentId)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(root), [delivery.attachmentId]);

  const fileOnly = { file, requestId: randomUUID() };
  daemon.answer({ ok: false, code: "ENOJOB" });
  assert.equal((await post(messages, fileOnly)).status, 502);
  assert.deepEqual(readdirSync(root), [delivery.attachmentId], "a definite refusal releases its staged file");
  daemon.answer({ ok: false, code: "ESKEW" });
  const skewed = await post(messages, { file, requestId: randomUUID() });
  assert.equal(skewed.status, 502);
  assert.match((await skewed.json()).error, /earlier Claude Code build/);
  assert.deepEqual(readdirSync(root), [delivery.attachmentId], "a worker on an earlier build releases the staged file");
  daemon.answer(null);
  const uncertain = await post(messages, fileOnly);
  assert.equal(uncertain.status, 502);
  assert.match((await uncertain.json()).error, /did not confirm/);
  const fileOnlyText = daemon.requests.at(-1)!.text;
  assert.equal(fileOnlyText.split("\n").length, 2);
  assert.equal(readdirSync(root).length, 2, "an uncertain send keeps its staged file");
  assert.equal((await post(messages, fileOnly)).status, 502);
  assert.equal(daemon.requests.length, 4, "an uncertain retry does not deliver or stage again");
  assert.equal(readdirSync(root).length, 2);

  appendFileSync(saved, [delivered.text, fileOnlyText].map((prompt, index) =>
    JSON.stringify(said(randomUUID(), 40 + index, "user", prompt))).join("\n") + "\n");
  const snapshot = await (await request(path)).json();
  assert.equal(snapshot.session.maxAttachmentBytes, 8 * 1024 * 1024);
  assert.deepEqual(snapshot.blocks.slice(-2).map((block: any) => [block.text, block.filenames]), [[text, [filename]], ["", [filename]]]);
  assert.equal(snapshot.blocks.at(-2).attachmentId, delivery.attachmentId);

  // Move the same attachment records behind the native history cursor.
  const newer = Array.from({ length: 200 }, (_, i) => said(randomUUID(), 42 + i, "user", `Later message ${i + 1}`));
  appendFileSync(saved, newer.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const latest = await (await request(path)).json();
  assert.match(latest.before, /^\d+:\d+$/);
  assert.equal(latest.blocks[0].text, "Later message 1");
  const older = await (await request(`${path}/history?before=${latest.before}`)).json();
  assert.equal(older.before, null);
  assert.deepEqual(older.blocks.slice(-2), snapshot.blocks.slice(-2));
  assert.ok(seen.every((body) => !body.includes(pathOnDisk) && !body.includes(file.content) && !body.includes("synthetic-control-key")));
  assert.deepEqual(hapi.calls.filter(({ path }) => /\/open|\/upload|\/messages/.test(path)), []);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("a screenshot without a filename extension can use a Read reference when the path contains a quote", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-attachments-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const root = claudeAttachmentRoot(join(dir, 'data "with quotes"'));
  const caption = "Review this.";
  const file = { filename: "image", mimeType: "image/png", content: "YQ==", size: 1 };
  const staged = await stageClaudeAttachment(root, file, caption);
  const path = join(root, staged.id, "attachment.png");
  assert.equal(staged.text, `Attached file "image"\nRead the attached file at ${JSON.stringify(path)}\n\n${caption}`);
  assert.equal(readFileSync(path, "utf8"), "a");
  assert.deepEqual(displayedClaudeAttachment(root, staged.text), { text: caption, attachment: { id: staged.id, filename: "image" } });
});

test("pending attachment sends stay deduplicated while other requests fill the send history", async (t) => {
  const { client, dir } = await setup(t);
  t.mock.method(console, "info", () => {});
  const { send } = createClaudeConversations(claudeAgents.command, client, claudeAttachmentRoot(join(dir, "data")));
  const id = randomUUID(), requestId = randomUUID();
  const file = { filename: "image.png", mimeType: "image/png", content: "YQ==", size: 1 };
  const pending = send(id, requestId, { text: "", file });
  const others = Array.from({ length: 64 }, () => send(id, randomUUID(), { text: "Follow up." }));
  const retry = send(id, requestId, { text: "", file });
  await Promise.allSettled([pending, retry, ...others]);
  assert.equal(retry, pending);
});
