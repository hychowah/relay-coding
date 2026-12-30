import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLog } from "../src/message-log.ts";
import { pruneFiles } from "../src/session-files.ts";
import { mailboxSessions } from "./mailbox-sessions.ts";

const DAY = 24 * 60 * 60 * 1000;
const PDF = Buffer.from("%PDF-1.7\nsynthetic\n"), PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

async function showing(t: TestContext) {
  const mailbox = await mailboxSessions(t);
  const { folder, worktree } = mailbox.repository("app"), session = await mailbox.session(folder);
  const put = (name: string, bytes: Buffer | string, at = folder) => { const path = join(at, name); writeFileSync(path, bytes); return path; };
  const kept = () => readdirSync(join(mailbox.mail, "files")).sort();
  const live = () => mailbox.rows("SELECT id FROM session_files WHERE gone_at IS NULL ORDER BY id").map(row => row.id);
  return { ...mailbox, folder, worktree, session, connect: mailbox.session, put, kept, live };
}

test("a session shows a file of its repository as a private copy that later changes do not touch", async t => {
  const { mail, rows, folder, worktree, session, put, kept } = await showing(t);
  const pdf = put("Report 1.pdf", PDF);
  const shown = await session.call("show_file", { path: pdf, title: "The report" });
  assert.deepEqual({ ...shown, fileId: "" }, { fileId: "", name: "Report 1.pdf", type: "pdf", size: PDF.length, keptDays: 1 });
  assert.deepEqual(rows("SELECT id, session, question_id, title, name, type, size, gone FROM session_files"),
    [{ id: shown.fileId, session: session.address, question_id: null, title: "The report", name: "Report 1.pdf", type: "pdf", size: PDF.length, gone: null }]);
  assert.doesNotMatch(JSON.stringify(rows("SELECT * FROM session_files")), new RegExp(folder), "no path is kept");
  const copy = join(mail, "files", shown.fileId);
  assert.deepEqual([statSync(copy).mode & 0o777, statSync(join(mail, "files")).mode & 0o777], [0o600, 0o700]);
  writeFileSync(pdf, "changed");
  rmSync(pdf);
  assert.deepEqual(readFileSync(copy), PDF);

  for (const [name, bytes, type] of [["a.PNG", PNG, "png"], ["b.html", "<p>Hi</p>", "html"], ["c.md", "# Hi", "markdown"], ["d.txt", "Hi", "text"],
    ["e.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "jpeg"], ["f.gif", "GIF89a..", "gif"], ["g.webp", "RIFF0000WEBPVP8 ", "webp"]] as const)
    assert.equal((await session.call("show_file", { path: put(name, bytes, worktree), title: name })).type, type);
  assert.equal(kept().length, 8);
});

test("a file outside, through a link, in Git's data, of another kind or too large is refused and nothing is kept", async t => {
  const { root, folder, session, put, kept, live, rows } = await showing(t);
  const refused = (path: string, reason: RegExp) => session.refused("show_file", { path, title: "Look" }, reason);
  const key = join(root, "claude", "daemon", "control.key"), outside = put("private.txt", "secret", root);

  await refused(outside, /not in a worktree of your repository\. Copy it to .*coding-mailbox-\d+\/claude-/);
  await refused(join(folder, "..", "private.txt"), /not in a worktree/);
  await refused("notes.txt", /full path/);
  symlinkSync(outside, join(folder, "link.txt"));
  symlinkSync(root, join(folder, "linked"));
  await refused(join(folder, "link.txt"), /unavailable or is a symbolic link/);
  await refused(join(folder, "linked", "private.txt"), /unavailable or is a symbolic link/);
  mkdirSync(join(folder, "folder.txt"));
  await refused(join(folder, "folder.txt"), /unavailable/);
  await refused(join(folder, "missing.txt"), /unavailable/);

  // The daemon's key by its own path, and under an innocent name.
  await refused(key, /Only PDF/);
  linkSync(key, join(folder, "key.txt"));
  await refused(join(folder, "key.txt"), /never shown/);
  // The app's own password for its OpenCode server, by how it begins: the mailbox does not know the app's data folder.
  await refused(put("copied.txt", "coding-sessions-private-invented"), /never shown/);
  put("inside.txt", "ref", join(folder, ".git"));
  await refused(join(folder, ".git", "inside.txt"), /never shown/);

  for (const name of ["a.svg", ".env", "id.pem", "id_rsa", "a.json"]) await refused(put(name, "text"), /Only PDF, PNG/);
  await refused(put("a.pdf", PNG), /named \.pdf, but its contents are not a PDF/);
  await refused(put("a.png", "<svg onload=alert(1)>"), /not a PNG picture/);
  await refused(put("a.txt", Buffer.from([0xff, 0xfe, 0])), /not UTF-8 text/);
  await refused(put("empty.txt", ""), /empty/);
  await refused(put("long.txt", "x".repeat(512 * 1024 + 1)), /larger than 512 KiB/);
  await refused(put("long.pdf", Buffer.concat([PDF, Buffer.alloc(32 * 1024 * 1024)])), /larger than 32 MiB/);
  await session.refused("show_file", { path: put("b.txt", "Hi"), title: "Two\nlines" }, /one line/i);

  // One bad file among a question's stores neither the question nor the good one.
  await session.refused("ask_user", { question: "Which?", files: [{ path: put("good.txt", "Hi"), title: "Good" }, { path: outside, title: "Bad" }] }, /private\.txt: This file is not/);
  await session.refused("ask_user", { question: "Which?", files: Array(6).fill({ path: join(folder, "good.txt"), title: "Good" }) }, /ask_user/);
  assert.deepEqual([rows("SELECT id FROM user_questions"), live(), kept()], [[], [], []]);
});

test("a file from elsewhere is shown from the session's own folder, which another session cannot use", async t => {
  const { root, connect, repository, session, put } = await showing(t);
  const refusal = await session.refused("show_file", { path: put("far.pdf", PDF, root), title: "Far" }, /Copy it to/);
  const own = /Copy it to (\S+) and/.exec(refusal)![1];
  assert.equal(statSync(own).mode & 0o777, 0o700);
  assert.equal((await session.call("show_file", { path: put("far.pdf", PDF, own), title: "Far" })).type, "pdf");

  const other = await connect(repository("other").folder);
  await other.refused("show_file", { path: join(own, "far.pdf"), title: "Far" }, /not in a worktree/);
  // Open to others, it is no longer private, so nothing is taken from it.
  chmodSync(own, 0o755);
  await session.refused("show_file", { path: join(own, "far.pdf"), title: "Far" }, /not in a worktree of your repository\. Copy it there/);
  // Something else at its place is a refusal like any other.
  rmSync(join(own, ".."), { recursive: true });
  put(basename(join(own, "..")), "", root);
  await session.refused("show_file", { path: join(root, "far.pdf"), title: "Far" }, /not in a worktree of your repository\. Copy it there/);
});

test("a question holds its files until a day after it closes, and others go after a day, each said for 30 more", async t => {
  const { mail, db, rows, folder, session, connect, put, kept, live } = await showing(t);
  const path = put("a.txt", "Hi");
  const { questionId, files } = await session.call("ask_user", { question: "Is this right?", files: [{ path, title: "Draft" }] });
  const beside = await session.call("show_file", { path, title: "Beside a reply" });
  const age = (days: number) => db.prepare("UPDATE session_files SET shown_at = ? WHERE gone_at IS NULL").run(Date.now() - days * DAY);
  const gone = (id: string) => rows("SELECT gone FROM session_files WHERE id = ?", id)[0]?.gone;
  assert.equal(rows("SELECT question_id FROM session_files WHERE id = ?", files[0].fileId)[0].question_id, questionId);

  age(0.9);
  pruneFiles(db, mail);
  assert.equal(live().length, 2);
  age(400);
  pruneFiles(db, mail);
  assert.deepEqual([live(), kept(), gone(beside.fileId)], [[files[0].fileId], [files[0].fileId], "expired"]);

  await session.call("close_question", { questionId });
  pruneFiles(db, mail);
  assert.equal(live().length, 1, "for one more day");
  db.prepare("UPDATE user_questions SET closed_at = ?").run(Date.now() - 1.1 * DAY);
  pruneFiles(db, mail);
  assert.deepEqual([live(), kept(), gone(files[0].fileId)], [[], [], "expired"]);
  db.prepare("UPDATE session_files SET gone_at = ?").run(Date.now() - 31 * DAY);
  pruneFiles(db, mail);
  assert.deepEqual(rows("SELECT id FROM session_files"), []);

  // Any mailbox that starts does it.
  const last = await session.call("show_file", { path, title: "Last" });
  age(2);
  await connect(folder);
  assert.deepEqual([gone(last.fileId), kept()], ["expired", []]);

  // A copy without a row goes once no call can still be making it. A file of another name is not this mailbox's.
  const files_ = join(mail, "files"), [young, old] = [randomUUID(), randomUUID()];
  for (const name of [young, old, "notes"]) put(name, "x", files_);
  for (const name of [old, "notes"]) utimesSync(join(files_, name), 1, 1);
  pruneFiles(db, mail);
  assert.deepEqual(kept(), [young, "notes"].sort());
  assert.ok(existsSync(join(folder, "a.txt")), "never the original");
});

test("a session takes back or replaces its own files only, and holds at most 30", async t => {
  const { db, folder, session, connect, put, kept, live, rows } = await showing(t);
  const other = await connect(folder), path = put("a.txt", "First");
  const { files: [first] } = await session.call("ask_user", { question: "Right?", files: [{ path, title: "Draft" }] });
  await other.refused("remove_file", { fileId: first.fileId }, /showed no file with this ID/);
  await other.refused("show_file", { path, title: "Draft", replaces: first.fileId }, /showed no file with this ID/);
  assert.deepEqual(live(), [first.fileId]);
  assert.deepEqual(kept(), [first.fileId]);

  const second = await session.call("show_file", { path: put("a.txt", "Second"), title: "Draft 2", replaces: first.fileId });
  assert.deepEqual([live(), kept()], [[second.fileId], [second.fileId]]);
  const row = (id: string) => rows("SELECT question_id, gone FROM session_files WHERE id = ?", id)[0];
  assert.equal(row(first.fileId).gone, "replaced");
  assert.equal(row(second.fileId).question_id, row(first.fileId).question_id);
  for (let i = 0; i < 2; i++) await session.call("remove_file", { fileId: second.fileId });
  assert.deepEqual([row(second.fileId).gone, kept()], ["removed", []]);

  for (let i = 0; i < 30; i++) await session.call("show_file", { path, title: `File ${i}` });
  await session.refused("show_file", { path, title: "One more" }, /30 files at a time/);
  assert.equal(kept().length, 30);
  await session.call("show_file", { path, title: "In its place", replaces: live()[0] });
  assert.equal(kept().length, 30);
  await other.call("show_file", { path, title: "Another session's" });

  // The room of one session, then of all.
  await other.call("remove_file", { fileId: live().find(id => rows("SELECT session FROM session_files WHERE id = ?", id)[0].session === other.address) });
  const fill = (owner: string, size: number) => db.prepare("UPDATE session_files SET size = ? WHERE id = (SELECT id FROM session_files WHERE gone_at IS NULL AND session = ? LIMIT 1)").run(size, owner);
  await other.call("show_file", { path, title: "Mine" });
  fill(other.address, 256 * 1024 * 1024);
  await other.refused("show_file", { path, title: "One more" }, /256 MiB at a time/);
  fill(other.address, 1);
  fill(session.address, 2048 * 1024 * 1024);
  await other.refused("show_file", { path, title: "One more" }, /fill the 2 GiB/);
});

test("a mailbox from before files goes on working on the same store", async t => {
  const { mail, db, session, put } = await showing(t);
  await session.call("show_file", { path: put("a.txt", "Hi"), title: "A" });
  // What an older process does at its start and with a question, by its own statements.
  db.prepare("DELETE FROM user_questions WHERE closed_at < ?").run(Date.now());
  db.prepare("INSERT INTO user_questions (id, session, asked_at, question, choices) VALUES (?, ?, ?, ?, ?)").run(randomUUID(), session.address, 1, "Q", "[]");
  openLog(mail).close();
  assert.equal(db.prepare("SELECT count(*) AS n FROM session_files").get()!.n, 1);
});
