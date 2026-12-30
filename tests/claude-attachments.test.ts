import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ATTACHMENT_RETENTION, attachmentRoot, pruneAttachments } from "../src/attachments.ts";
import { displayedClaudeAttachments, stageClaudeAttachments } from "../src/claude/claude-attachments.ts";
import { createClaudeConversations } from "../src/claude/claude-conversations.ts";
import { claudeAgents, claudeLines, said, setup, standInDaemon, transcript, noQuestions, inFolder } from "./fixture.ts";

test("Claude Code stores the attachment privately and sends its reference only to the selected worker", async (t) => {
  const { post, request, dir, seen } = await setup(t);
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
  const saved = transcript(dir, "claude", id, inFolder(claudeLines, dir));
  const config = join(dir, "claude"), root = join(dir, "data", "claude-attachments");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key");
  const daemon = await standInDaemon(t, config);
  const accepted = { ok: true, op: "reply" };
  daemon.answer(accepted);
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();

  const first = { text, files: [file], requestId: randomUUID() };
  assert.equal((await post(messages, first)).status, 502);
  assert.equal(existsSync(root), false, "a missing worker stages nothing");
  writeFileSync(claudeAgents.list, JSON.stringify(workers));
  assert.equal((await post(messages, { ...first, answerTo: "a".repeat(64) })).status, 400);
  assert.equal((await post(messages, { ...first, text: "/compact" })).status, 400);
  assert.equal((await post(messages, { ...first, files: [{ ...file, filename: "../photo.png" }] })).status, 400);
  assert.equal((await post(messages, first, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(messages, first, { "Content-Type": "text/plain" })).status, 403);
  assert.equal((await post(messages, { ...first, files: [{ ...file, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") }] })).status, 413);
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

  const fileOnly = { files: [file], requestId: randomUUID() };
  daemon.answer({ ok: false, code: "ENOJOB" });
  assert.equal((await post(messages, fileOnly)).status, 502);
  assert.deepEqual(readdirSync(root), [delivery.attachmentId], "a definite refusal releases its staged file");
  daemon.answer({ ok: false, code: "ESKEW" });
  const skewed = await post(messages, { files: [file], requestId: randomUUID() });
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
  assert.equal(snapshot.session.attachmentLimits.files, 10);
  assert.deepEqual(snapshot.blocks.slice(-2).map((block: any) => [block.text, block.filenames]), [[text, [filename]], ["", [filename]]]);
  assert.equal(snapshot.blocks.at(-2).attachmentId, delivery.attachmentId);

  // Move the same attachment records behind the native history cursor.
  const newer = Array.from({ length: 200 }, (_, i) => said(randomUUID(), 42 + i, "user", `Later message ${i + 1}`));
  appendFileSync(saved, newer.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const latest = await (await request(path)).json();
  assert.match(latest.before, /^\d+$/);
  assert.equal(latest.blocks[0].text, "Later message 1");
  const older = await (await request(`${path}/history?before=${latest.before}`)).json();
  assert.equal(older.before, null);
  assert.deepEqual(older.blocks.slice(-2), snapshot.blocks.slice(-2));
  assert.ok(seen.every((body) => !body.includes(pathOnDisk) && !body.includes(file.content) && !body.includes("synthetic-control-key")));
  assert.deepEqual(claudeAgents.ran(), []);
});

test("a screenshot without a filename extension can use a Read reference when the path contains a quote", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-attachments-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const root = attachmentRoot(join(dir, 'data "with quotes"'), "claude");
  const caption = "Review this.";
  const file = { filename: "image", mimeType: "image/png", content: "YQ==", size: 1 };
  const staged = await stageClaudeAttachments(root, [file], caption);
  const path = join(root, staged.id, "attachment.png");
  assert.equal(staged.text, `Attached file "image"\nRead the attached file at ${JSON.stringify(path)}\n\n${caption}`);
  assert.equal(readFileSync(path, "utf8"), "a");
  assert.deepEqual(displayedClaudeAttachments(root, staged.text), { text: caption, attachment: { id: staged.id, filenames: ["image"] } });
});

test("one message's files share a folder and read back in order; a one-file message keeps the released format", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coding-attachments-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const root = attachmentRoot(dir, "claude");
  // Written by the release before several files, and still in users' transcripts.
  const released = `Attached file "shot.png"\nRead the attached file at @"${root}/file-AbC123/attachment.png"\n\nWhat is this?`;
  assert.deepEqual(displayedClaudeAttachments(root, released), { text: "What is this?", attachment: { id: "file-AbC123", filenames: ["shot.png"] } });

  const files = ["a.png", "b", "c.txt"].map((filename) => ({ filename, mimeType: "image/png", content: Buffer.from(filename).toString("base64"), size: 1 }));
  const staged = await stageClaudeAttachments(root, files, "Compare them.");
  assert.deepEqual(readdirSync(staged.directory).sort(), ["attachment-2.png", "attachment-3.txt", "attachment.png"]);
  assert.equal(readFileSync(join(staged.directory, "attachment-3.txt"), "utf8"), "c.txt");
  assert.deepEqual(displayedClaudeAttachments(root, staged.text), { text: "Compare them.", attachment: { id: staged.id, filenames: ["a.png", "b", "c.txt"] } });
  assert.deepEqual(displayedClaudeAttachments(root, staged.text.split("\n\n")[0]!)?.attachment.filenames, ["a.png", "b", "c.txt"]);

  // References into different folders, out of order or outside the root are ordinary text.
  const pair = (name: string, path: string) => `Attached file "${name}"\nRead the attached file at @"${path}"`;
  for (const text of [
    [pair("a", `${root}/file-AbC123/attachment.png`), pair("b", `${root}/file-XyZ789/attachment-2.png`)].join("\n"),
    [pair("a", `${root}/file-AbC123/attachment-2.png`), pair("b", `${root}/file-AbC123/attachment.png`)].join("\n"),
    pair("a", `${dir}/elsewhere/file-AbC123/attachment.png`),
    `${pair("a", `${root}/file-AbC123/attachment.png`)}\nAttached file "b"`,
  ]) assert.equal(displayedClaudeAttachments(root, text), undefined, text);
});

test("pending attachment sends stay deduplicated while other requests fill the send history", async (t) => {
  const { dir } = await setup(t);
  t.mock.method(console, "info", () => {});
  const { send } = createClaudeConversations(claudeAgents.command, attachmentRoot(join(dir, "data"), "claude"), noQuestions, { get: () => undefined, set: () => {} }, { held: () => undefined, watch: () => () => {} }, join(dir, "data", "assistant"));
  const id = randomUUID(), requestId = randomUUID();
  const file = { filename: "image.png", mimeType: "image/png", content: "YQ==", size: 1 };
  const pending = send(id, requestId, { text: "", files: [file] });
  const others = Array.from({ length: 64 }, () => send(id, randomUUID(), { text: "Follow up.", files: [] }));
  const retry = send(id, requestId, { text: "", files: [file] });
  await Promise.allSettled([pending, retry, ...others]);
  assert.equal(retry, pending);
});

test("pruning removes only this app's staged folders older than the retention period", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coding-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = attachmentRoot(dir, "claude"), now = Date.now();
  await pruneAttachments(root, now); // a missing folder is not an error
  const file = { filename: "notes.txt", mimeType: "text/plain", content: Buffer.from("notes").toString("base64"), size: 5 };
  const old = await stageClaudeAttachments(root, [file], "");
  const recent = await stageClaudeAttachments(root, [file], "");
  const age = (path: string, ms: number) => utimesSync(path, new Date(now - ms), new Date(now - ms));
  // An old folder outside the root, reached through a link whose name matches a staged folder.
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  age(outside, ATTACHMENT_RETENTION * 2);
  mkdirSync(join(root, "other-folder"));
  symlinkSync(outside, join(root, "file-linked"));
  writeFileSync(join(root, "file-plain1"), "not a folder");
  age(old.directory, ATTACHMENT_RETENTION + 1000);
  age(recent.directory, ATTACHMENT_RETENTION - 60_000);
  for (const name of ["other-folder", "file-plain1"]) age(join(root, name), ATTACHMENT_RETENTION * 2);

  await pruneAttachments(root, now);
  assert.equal(existsSync(old.directory), false);
  assert.deepEqual(readdirSync(root).sort(), [recent.id, "file-linked", "file-plain1", "other-folder"].sort());
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "keep", "a link is never followed");
  // The screen still shows a pruned attachment from its reference text.
  assert.deepEqual(displayedClaudeAttachments(root, old.text)?.attachment, { id: old.id, filenames: ["notes.txt"] });
});
