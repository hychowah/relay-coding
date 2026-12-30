// Files a session showed the user, over the real routes and a synthetic mailbox that its own package wrote.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { build } from "esbuild";
import { openLog, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { askUser } from "../packages/coding-mailbox/src/user-questions.ts";
import { KEPT_DAYS } from "../packages/coding-mailbox/src/session-files.ts";
import { createAssistantFacts } from "../src/assistant-facts.ts";
import { NO_NOTES } from "../src/assistant-notes.ts";
import { mailboxLog } from "../src/mailbox-log.ts";
import { claudeLines, gitTarget, setup, transcript } from "./fixture.ts";

async function showing(t: TestContext) {
  const app = await setup(t, (dir) => [gitTarget(dir)]), { dir, request } = app, db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  const folder = join(dir, "mailbox", "files"), id = randomUUID();
  mkdirSync(folder, { mode: 0o700 });
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo") })));
  return { ...app, db, folder, session: `claude:${id}` as Address,
    show(session: Address, bytes: string, { type = "html", title = "A page", at = Date.now(), gone = null as string | null, size = bytes.length, question = null as string | null } = {}) {
      const file = randomUUID();
      if (!gone) writeFileSync(join(folder, file), bytes, { mode: 0o600 });
      db.prepare("INSERT INTO session_files VALUES (?, ?, ?, ?, ?, 'page.html', ?, ?, ?, ?)").run(file, session, question, at, title, type, size, gone && 6, gone);
      return file;
    },
    snapshot: async (at = id) => (await request(`/api/conversations/claude/${at}`)).json(),
    get: (file: string, headers = {}) => request(`/api/files/${file}`, { headers }) };
}

test("a conversation lists the files its session showed, bounded, and those that are gone with the reason", async (t) => {
  const { show, session, snapshot, db } = await showing(t);
  assert.deepEqual((await snapshot()).files, []);
  const at = Date.now(), page = show(session, "<p>Hi</p>", { title: `Two\nlines ${"x".repeat(400)}`, at }), gone = show(session, "", { gone: "replaced", at: 4 });
  show(session, "x", { type: "program" });
  show(`claude:${randomUUID()}`, "another's");
  const { files } = await snapshot();
  assert.deepEqual(files.map(({ title: _, ...file }: any) => file), [{ id: gone, at: 4, name: "page.html", type: "html", size: 0, gone: "replaced" }, { id: page, at, name: "page.html", type: "html", size: 9 }]);
  assert.ok(files[1].title.startsWith("Two lines") && files[1].title.length <= 120);
  db.exec("BEGIN EXCLUSIVE");
  const held = await snapshot();
  db.exec("ROLLBACK");
  assert.deepEqual([held.files, held.filesUnavailable, held.blocks.length > 0], [undefined, true, true]);
});

test("a file is served by its id only, as bytes that no browser shows as a page of this app", async (t) => {
  const { show, session, get, folder, db, dir, request } = await showing(t);
  const page = "<script>alert(1)</script>", file = show(session, page), answer = await get(file);
  assert.equal(await answer.text(), page);
  assert.deepEqual([answer.status, ...["Content-Type", "Content-Disposition", "Content-Security-Policy", "X-Content-Type-Options", "Cache-Control", "X-File-Type"].map((name) => answer.headers.get(name))],
    [200, "application/octet-stream", "attachment", "default-src 'none'; sandbox", "nosniff", "no-store", "html"]);
  assert.equal((await get(file, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await get(file, { "Sec-Fetch-Site": "same-site" })).status, 403);

  writeFileSync(join(folder, "notes.txt"), "secret", { mode: 0o600 });
  for (const path of ["notes.txt", "..%2Fmailbox.sqlite", encodeURIComponent(join(dir, "mailbox", "mailbox.sqlite")), file.toUpperCase(), `${file}%00`]) assert.equal((await get(path)).status, 400, path);
  assert.equal((await request(`/api/files/../../mailbox/files/${file}`)).status, 404);
  assert.equal((await get(randomUUID())).status, 404);
  const unrecorded = randomUUID();
  writeFileSync(join(folder, unrecorded), "secret", { mode: 0o600 });
  assert.equal((await get(unrecorded)).status, 404);

  // What stands at a copy's place but is not the copy.
  const secret = join(dir, "secret");
  writeFileSync(secret, "secret", { mode: 0o600 });
  for (const swap of [(at: string) => symlinkSync(secret, at), (at: string) => linkSync(secret, at), (at: string) => writeFileSync(at, "longer than it was", { mode: 0o600 }),
    (at: string) => writeFileSync(at, "secret", { mode: 0o644 }), (at: string) => mkdirSync(at), () => {}]) {
    const id = show(session, "copied"), at = join(folder, id);
    rmSync(at);
    swap(at);
    const refused = await get(id);
    assert.deepEqual([refused.status, await refused.json()], [404, { error: "This file is no longer kept." }], String(swap));
  }
  const removed = show(session, "x");
  db.prepare("UPDATE session_files SET gone_at = 6, gone = 'removed' WHERE id = ?").run(removed);
  assert.equal((await get(removed)).status, 404);
  db.exec("BEGIN EXCLUSIVE");
  assert.equal((await get(file)).status, 502);
  db.exec("ROLLBACK");
  chmodSync(folder, 0o755);
  assert.equal((await get(file)).status, 404);
});

test("a mailbox from before files, and none at all, leave the conversation and the graph as they were", async (t) => {
  const { db, dir, snapshot, request, get } = await showing(t);
  db.exec("DROP TABLE session_files");
  assert.deepEqual((await snapshot()).files, []);
  assert.equal((await get(randomUUID())).status, 404);
  assert.equal((await (await request("/api/graph")).json()).notice, undefined);
  rmSync(join(dir, "mailbox"), { recursive: true });
  assert.deepEqual((await snapshot()).files, []);
  assert.equal((await get(randomUUID())).status, 404);
});

test("a file can be opened as long as the mailbox promises, also while no mailbox runs to delete it", async (t) => {
  const { show, session, snapshot, get, db } = await showing(t), day = 24 * 60 * 60 * 1000 * KEPT_DAYS, now = Date.now();
  const [open, closed, over] = ["Open?", "Closed today?", "Over?"].map((question) => askUser(db, session, { question, choices: [] }));
  db.prepare("UPDATE user_questions SET closed_at = ? WHERE id = ?").run(now - day / 2, closed);
  db.prepare("UPDATE user_questions SET closed_at = ? WHERE id = ?").run(now - 1.1 * day, over);
  const old = now - 9 * day;
  const opens = [show(session, "a", { at: now - 0.9 * day }), show(session, "b", { at: old, question: open }), show(session, "c", { at: old, question: closed })];
  const ended = [show(session, "d", { at: now - 1.1 * day }), show(session, "e", { at: old, question: over }), show(session, "f", { at: old, question: randomUUID() })];
  for (const file of opens) assert.equal((await get(file)).status, 200);
  for (const file of ended) assert.equal((await get(file)).status, 404);
  // Many that are gone never hide one that opens.
  for (let count = 0; count < 100; count++) show(session, "", { gone: "removed", at: now });
  const { files } = await snapshot();
  assert.equal(files.length, 100);
  assert.deepEqual(files.filter(({ gone }: any) => !gone).map(({ id }: any) => id).sort(), opens.sort());
  assert.deepEqual(files.map(({ at }: any) => at), files.map(({ at }: any) => at).sort((a: number, b: number) => a - b));
});

test("the card and the guides tell the time a file is kept", () => {
  assert.equal(KEPT_DAYS, 1, "say the new time in src/view/shown-files.js, docs/using.md and the mailbox's README");
});

test("a file's card stands before the first message written after it, and waits while earlier messages are not loaded", async () => {
  // Node cannot resolve the screen's library names, and placing a card needs none of them.
  const { outputFiles } = await build({ entryPoints: ["src/view/shown-files.js"], bundle: true, write: false, format: "esm", logLevel: "silent",
    plugins: [{ name: "alone", setup: (build) => {
      build.onResolve({ filter: /ui\.js$/ }, () => ({ path: "ui", namespace: "none" }));
      build.onResolve({ filter: /file-viewer\.js$/ }, () => ({ path: "./file-viewer.js", external: true }));
      build.onLoad({ filter: /.*/, namespace: "none" }, () => ({ contents: "export const html = null, useState = null;" }));
    } }] });
  const { placeFiles } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0]!.text)}`);
  const place = (blocks: object[], files: object[], complete: boolean) => placeFiles(blocks, files, complete).map(({ id }: any) => id);
  const blocks = [{ id: "a", at: 10 }, { id: "undated" }, { id: "b", at: 20 }], file = (id: string, at: number) => ({ id, at });
  const files = [file("early", 5), file("same", 10), file("between", 15), file("late", 30), file("later", 31)];
  assert.deepEqual(place(blocks, files, true), ["file-early", "a", "undated", "file-same", "file-between", "b", "file-late", "file-later"]);
  assert.deepEqual(place(blocks, files, false), ["a", "undated", "file-same", "file-between", "b", "file-late", "file-later"]);
  assert.equal(place([], files, true).length, 5);
  assert.equal(placeFiles(blocks, undefined, true), blocks, "a snapshot without files");
});

test("what pdf.js loads is served from this app, with a policy that keeps its worker to this app's own files", async (t) => {
  const { request } = await setup(t), screen = readdirSync(new URL("../build/view/", import.meta.url), { recursive: true, encoding: "utf8" });
  for (const [name, type] of [["worker.js", "text/javascript; charset=utf-8"], ["openjpeg_nowasm_fallback.js", "text/javascript; charset=utf-8"], ["GBK-EUC-H.bcmap", "application/octet-stream"]]) {
    const path = screen.find((file) => file.startsWith("pdf-") && file.endsWith(name!))!, answer = await request(`/view/${path}`);
    assert.deepEqual([answer.status, answer.headers.get("Content-Type"), answer.headers.get("Content-Security-Policy")], [200, type, "default-src 'none'; script-src 'self'"]);
  }
  for (const path of ["pdf-0/worker.js", "..%2Fmanifest.json", "%2E%2E/%2E%2E/package.json", "manifest.json"]) assert.equal((await request(`/view/${path}`)).status, 404, path);
  const { preload, entry } = JSON.parse(readFileSync(new URL("../build/view/manifest.json", import.meta.url), "utf8"));
  for (const name of [entry, ...preload]) assert.doesNotMatch(readFileSync(new URL(`../build/view/${name}`, import.meta.url), "utf8"), /PasswordException/, "pdf.js is not in what the page loads at first");
});

test("a question in the graph lists the files it came with, in order, and the page assistant's check carries none", async (t) => {
  const { show, session, db, request, dir } = await showing(t), at = Date.now();
  const id = askUser(db, session, { question: "Which layout?", choices: [] }), plain = askUser(db, session, { question: "Which name?", choices: [] });
  const first = show(session, "a", { title: "Layout A", question: id, at }), second = show(session, "", { title: "Layout B", question: id, at: at + 1, gone: "removed" });
  show(session, "c", { title: "Not with a question" });
  const graph = async () => (await request("/api/graph")).json(), asked = async () => (await graph()).forYou.decisions.filter(({ kind }: any) => kind === "question");
  const items = await asked();
  assert.deepEqual(items.find((item: any) => item.id === id).files.map(({ id, title, type, gone }: any) => [id, title, type, gone]), [[first, "Layout A", "html", undefined], [second, "Layout B", "html", "removed"]]);
  assert.equal(items.find((item: any) => item.id === plain).files, undefined);

  const known = async (): Promise<any> => { const { forYou, ...shown } = await graph(); return { graph: shown, decisions: forYou.decisions.map((one: any) => ({ ...one, answers: one.choices })) }; };
  const look = await createAssistantFacts({ known, mailbox: mailboxLog(join(dir, "mailbox")), read: async () => undefined })();
  const facts = JSON.stringify(await look!.facts([...look!.now.keys()], NO_NOTES));
  assert.match(facts, /Which layout/);
  assert.doesNotMatch(facts, /Layout A|Layout B|page\.html/);

  // Revised often and long ago: the newest revision stands there and opens, while the question is open.
  for (let count = 0; count < 12; count++) show(session, "", { title: "An older layout", question: plain, at: at - 9 * 86_400_000 + count, gone: "replaced" });
  const newest = show(session, "d", { title: "The newest layout", question: plain, at: at - 8 * 86_400_000 });
  assert.deepEqual((await asked()).find((item: any) => item.id === plain).files.map(({ id, gone }: any) => [id, gone]), [[newest, undefined]]);

  // A mailbox that no newer process has opened yet.
  db.exec("DROP TABLE session_files");
  assert.deepEqual((await asked()).map(({ files }: any) => files), [undefined, undefined]);
});
