// OpenCode's stored format, read from a synthetic store only (tests/fixture.ts `opencodeStore`); no real OpenCode or
// database is opened.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { pageBlocks } from "../src/blocks.ts";
import { firstPromptAfter, page, session, sessions, subagentsWroteAt, titles } from "../src/opencode/opencode-transcript.ts";
import { OPENCODE_SECRET, opencodeId, opencodeStore } from "./fixture.ts";

const ID = opencodeId("ses", 1), T = 1_790_000_000_000, FOLDER = "/srv/example/notes";
const UNSUPPORTED = /not supported\. This app reads OpenCode 1\.x from 1\.18\.32 on\.$/, NOT_NOW = /could not be read just now\.$/;
function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "opencode-"));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}
const shown = (root: string, options = {}) => pageBlocks(page(root, ID, options).entries, FOLDER).blocks.map(({ at: _, ...block }) => block as any);
const texts = (root: string, options = {}) => shown(root, options).map((block) => block.text ?? block.title);

test("each kind of message and part shows as the screen's own blocks, and OpenCode's own notes do not show", (t) => {
  const root = folder(t), store = opencodeStore(root);
  store.session(ID);
  store.message(ID, 1, T, { role: "user" }, [{ type: "text", text: "Look at this." }, { type: "text", text: "hidden", synthetic: true },
    { type: "file", mime: "image/png", filename: "/srv/example/a.png", url: "data:image/png;base64,AAAA" }]);
  const time = { start: T, end: T + 1500 };
  store.answer(ID, 2, T + 1, [{ type: "step-start" }, { type: "reasoning", text: "Think." }, { type: "text", text: "Two **files**." },
    { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "a.ts", time } },
    { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: `${FOLDER}/a.ts`, oldString: "one", newString: "two" }, output: "ok", time } },
    { type: "tool", tool: "apply_patch", state: { status: "completed", input: { patchText: "*** Begin Patch" }, output: "ok", time,
      metadata: { files: [{ filePath: `${FOLDER}/b.ts`, type: "update", patch: "--- b.ts\n+++ b.ts\n@@ -1 +1 @@\n-old\n+new\n" }] } } },
    { type: "tool", tool: "todowrite", state: { status: "completed", input: { todos: [{}, {}] }, output: "[]", time } },
    { type: "tool", tool: "read", state: { status: "error", input: { filePath: `${FOLDER}/c.ts` }, error: "No such file", time } },
    { type: "tool", tool: "bash", state: { status: "running", input: { command: "sleep 9" }, time: { start: T } } }, { type: "step-finish" }, { type: "patch" }], { finish: "tool-calls" });
  store.message(ID, 3, T + 2, { role: "user" }, [{ type: "compaction", auto: true }]);
  store.answer(ID, 4, T + 3, [{ type: "text", text: "A summary." }], { summary: true });
  store.answer(ID, 40, T + 3, [{ type: "text", text: "Half a summary" }], { summary: true, error: { name: "ContextOverflowError", data: { message: "Session too large to compact" } } });
  store.message(ID, 5, T + 4, { role: "user" }, [{ type: "subtask", description: "Check the tests", prompt: "long" }]);
  store.answer(ID, 6, T + 5, [], { error: { name: "MessageAbortedError", data: { message: "Aborted" } } });
  store.answer(ID, 7, T + 6, [], { error: { name: "APIError", data: { message: "Too many requests" } } });
  store.message(ID, 8, T + 7, { role: "assistant", time: { created: T + 7 } }, [{ type: "tool", tool: "bash", state: { status: "running", input: { command: "npm test" }, time: { start: T } } }]);
  const blocks = shown(root);
  assert.deepEqual(blocks.map(({ kind, title, detail, state, text, type, durationMs }) => [kind, title ?? type ?? text, detail ?? text, state, durationMs].filter((value) => value !== undefined)), [
    ["user", "Look at this.", "Look at this."], ["note", "thinking", "Think."], ["agent", "Two **files**.", "Two **files**."],
    ["step", "Run", "ls", "completed", 1500], ["step", "Update", "a.ts", "completed", 1500], ["step", "Update", "b.ts", "completed", 1500], ["step", "Plan", "2 tasks", "completed", 1500],
    ["step", "Read", "c.ts", "error", 1500], ["step", "Run", "sleep 9", "error", 0],
    ["note", "error", "Session too large to compact"], ["user", "Check the tests", "Check the tests"], ["note", "event", "Interrupted"], ["note", "error", "Too many requests"], ["step", "Run", "npm test", "running"]]);
  assert.deepEqual(blocks[0].filenames, ["a.png"]);
  assert.equal(blocks[2].model, "example-model");
  assert.deepEqual([blocks[4], blocks[5]].map(({ diffs: [diff] }) => [diff.file, diff.added, diff.removed]), [["a.ts", 1, 1], ["b.ts", 1, 1]]);
  assert.deepEqual([blocks[7].output, blocks[8].output], ["No such file", "It did not finish."]);
});

test("older messages page by position, and messages of the same millisecond stay together", (t) => {
  const root = folder(t), store = opencodeStore(root);
  store.session(ID);
  // The third and fourth have one time.
  for (const [n, at] of [[1, 1], [2, 2], [3, 3], [4, 3], [5, 4]] as const) store.prompt(ID, n, T + at, `m${n}`);
  const last = page(root, ID, { limit: 2 });
  assert.deepEqual(texts(root, { limit: 2 }), ["m3", "m4", "m5"]);
  assert.equal(last.before, T + 3);
  assert.deepEqual(texts(root, { limit: 2, before: T + 3 }), ["m1", "m2"]);
  assert.equal(page(root, ID, { limit: 2, before: T + 3 }).before, null);
  assert.equal(page(root, ID, { limit: 5 }).before, null);
  // The page before asks only for whole messages, so one more message at the end moves nothing.
  store.prompt(ID, 6, T + 5, "m6");
  assert.deepEqual(texts(root, { limit: 2, before: T + 3 }), ["m1", "m2"]);
});

test("messages the user undid do not show, whole or from one part on", (t) => {
  const root = folder(t), store = opencodeStore(root);
  store.prompt(ID, 1, T, "first");
  store.answer(ID, 2, T + 1, [{ type: "text", text: "one" }, { type: "text", text: "two" }]);
  store.prompt(ID, 3, T + 1, "third"); // the same millisecond as the one before
  store.session(ID, { revert: { messageID: opencodeId("msg", 3) } });
  assert.deepEqual(texts(root), ["first", "one", "two"]);
  store.session(ID, { revert: { messageID: opencodeId("msg", 2), partID: opencodeId("prt", 201) } });
  assert.deepEqual(texts(root), ["first", "one"]);
  store.session(ID, { revert: { messageID: opencodeId("msg", 1) } });
  assert.deepEqual(texts(root), []);
  assert.equal(session(root, ID)!.turn, "ended");
  store.session(ID);
  assert.deepEqual(texts(root), ["first", "one", "two", "third"]);
});

test("a large part keeps its name and output, a broken row is left out, and neither stops the page", (t) => {
  const root = folder(t), store = opencodeStore(root), large = "A".repeat(400_000);
  store.session(ID);
  store.message(ID, 1, T, { role: "user" }, [{ type: "file", filename: "photo.png", url: `data:image/png;base64,${large}` }, `{"type":"text","text":"${large}`, "{", "null"]);
  store.message(ID, 2, T + 1, "not json", [{ type: "text", text: "lost" }]);
  store.answer(ID, 3, T + 2, [{ type: "tool", tool: "read", state: { status: "completed", input: { filePath: "/x" }, output: "seen", attachments: [{ url: large }], metadata: { preview: large }, time: {} } },
    { type: "tool" }, { type: "tool", tool: "edit", state: { status: "completed", input: null, output: 5 } }]);
  store.answer(ID, 4, T + 3, [{ type: "text", text: "End." }]);
  const blocks = shown(root);
  assert.deepEqual(blocks[0].filenames, ["photo.png"]);
  assert.equal(blocks[1].output, "seen");
  assert.equal(blocks.at(-1)!.text, "End.");
  store.write((database) => database.exec(`UPDATE session SET revert = '{', model = '['`));
  assert.equal(sessions(root).length, 1);
});

test("a session's turn is open while its answer is not finished, also behind a prompt that waits", (t) => {
  const root = folder(t), store = opencodeStore(root), turn = () => session(root, ID)!.turn;
  store.session(ID, { at: T, model: { id: "example-model", providerID: "example", variant: "high" } });
  assert.deepEqual([turn(), session(root, ID)!.lastMessageAt], ["ended", 0]);
  store.session(ID, { at: T, model: { id: "example-model", providerID: "example", variant: "default" } });
  assert.equal(session(root, ID)!.effort, undefined);
  store.session(ID, { at: T, model: { id: "example-model", providerID: "example", variant: "high" } });
  store.prompt(ID, 1, T + 1, "Go.");
  assert.equal(turn(), "between");
  store.message(ID, 2, T + 2, { role: "assistant", time: { created: T + 2 } }, [{ type: "text", text: "…" }], T + 50);
  assert.equal(turn(), "open");
  const { lastWriteAt, lastMessageAt, model, effort, mark } = session(root, ID)!;
  assert.deepEqual([lastWriteAt, lastMessageAt, model, effort], [T + 50, T + 2, "example-model", "high"]);
  store.prompt(ID, 3, T + 3, "And this.");
  assert.equal(turn(), "open");
  assert.equal(session(root, ID)!.lastWriteAt, T + 50);
  assert.equal(shown(root).length, 3);
  assert.notEqual(session(root, ID)!.mark, mark);
  for (const [finish, error, expected] of [["tool-calls", undefined, "between"], ["unknown", undefined, "between"], ["stop", undefined, "ended"], ["tool-calls", { name: "APIError" }, "ended"]] as const) {
    store.answer(ID, 4, T + 4, [{ type: "text", text: "Done." }], { finish, error });
    assert.equal(turn(), expected, finish);
  }
});

test("a session's mark changes with each write to its newest message, and not with another session's", (t) => {
  const root = folder(t), store = opencodeStore(root), mark = () => session(root, ID)!.mark;
  store.session(ID, { at: T });
  store.answer(ID, 1, T, [{ type: "text", text: "a" }]);
  const seen = [mark()];
  store.answer(ID, 1, T, [{ type: "text", text: "ab" }]); // the same millisecond
  seen.push(mark());
  store.answer(ID, 1, T, [{ type: "text", text: "ab" }, { type: "text", text: "c" }]);
  seen.push(mark());
  store.session(ID, { at: T, created: T, title: "A title: made later" });
  seen.push(mark());
  store.session(ID, { at: T, revert: { messageID: "msg_x" } });
  seen.push(mark());
  assert.equal(new Set(seen).size, 5);
  store.session(opencodeId("ses", 2));
  store.prompt(opencodeId("ses", 2), 9, T + 5, "Other.");
  assert.equal(mark(), seen.at(-1));
});

test("subagents' and archived sessions do not show, in the list or by id, and a subagent's last write is known", (t) => {
  const root = folder(t), store = opencodeStore(root), child = opencodeId("ses", 2), old = opencodeId("ses", 3);
  store.session(ID, { title: "Maps", at: T });
  store.session(child, { parent: ID, at: T });
  store.answer(child, 1, T + 1, [], {}, T + 70);
  store.session(old, { archived: T });
  store.session(opencodeId("ses", 4), { folder: "relative/folder" });
  assert.deepEqual(sessions(root).map(({ id }) => id), [ID]);
  assert.deepEqual([session(root, child), session(root, old)], [undefined, undefined]);
  assert.deepEqual([...titles(root, [child, ID, old, opencodeId("ses", 4), opencodeId("ses", 5)])], [[ID, "Maps"]]);
  assert.deepEqual([subagentsWroteAt(root, ID), subagentsWroteAt(root, child)], [T + 70, 0]);
});

test("the first prompt after a time is found, and a later look reads on from where the last one stopped", (t) => {
  const root = folder(t), store = opencodeStore(root), counts = (text: string) => text !== "skip";
  store.session(ID);
  store.prompt(ID, 1, T, "before");
  store.prompt(ID, 2, T + 1, "skip");
  assert.deepEqual(firstPromptAfter(root, ID, T, 0, counts), { end: T + 1 });
  store.message(ID, 3, T + 2, { role: "user" }); // its text is not written yet
  const { end } = firstPromptAfter(root, ID, T, T + 1, counts);
  store.message(ID, 3, T + 2, { role: "user" }, [{ type: "text", text: "after" }]);
  store.prompt(ID, 4, T + 3, "later");
  assert.deepEqual(firstPromptAfter(root, ID, T, end, counts), { at: T + 2, end: T + 3 });
});

test("a missing store has no sessions, and one that cannot be read says why within a moment", (t) => {
  const root = folder(t);
  assert.deepEqual([sessions(root), session(root, ID), page(root, ID)], [[], undefined, { entries: [], before: null }]);
  const locked = join(root, "locked"), store = opencodeStore(locked);
  store.session(ID);
  const other = new DatabaseSync(join(locked, "opencode.db"));
  other.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE session SET title = 'x'; COMMIT;");
  const started = performance.now();
  assert.throws(() => sessions(locked), { message: NOT_NOW });
  assert.ok(performance.now() - started < 1_000);
  other.close();
  assert.equal(sessions(locked)[0]!.title, "x");
  const damaged = join(root, "damaged");
  mkdirSync(damaged);
  writeFileSync(join(damaged, "opencode.db"), "This is not a database. ".repeat(100));
  assert.throws(() => sessions(damaged), { message: NOT_NOW });
  const older = join(root, "older");
  opencodeStore(older).write((database) => database.exec("ALTER TABLE session DROP COLUMN model"));
  assert.throws(() => sessions(older), { message: UNSUPPORTED });
  const newer = join(root, "newer");
  opencodeStore(newer).write((database) => database.exec("CREATE TABLE session_v2 (id TEXT)"));
  for (const read of [() => sessions(newer), () => page(newer, ID)]) assert.throws(read, { message: UNSUPPORTED });
});

test("the sign-in tables are never named in a query, nor their contents in an answer", (t) => {
  const source = readFileSync(new URL("../src/opencode/opencode-transcript.ts", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*\*[\s\S]*?\*\//g, "");
  const tables = [...code.matchAll(/\b(?:FROM|JOIN)\s+([\w."[\]`${}]+)/g)].map(([, table]) => table!);
  assert.ok(tables.length >= 10);
  assert.deepEqual([...new Set(tables)].sort(), ["message", "part", "session", "sqlite_master"]);
  assert.equal([...code.matchAll(/sqlite_master/g)].length, 1);
  assert.doesNotMatch(source.replace(/^\s*\/\/.*$/gm, ""), /account|credential|auth\.json|SELECT \*/i);
  const root = folder(t), store = opencodeStore(root);
  store.session(ID);
  store.prompt(ID, 1, T, "Hello.");
  assert.doesNotMatch(JSON.stringify([sessions(root), session(root, ID), page(root, ID), firstPromptAfter(root, ID, 0, 0, () => true)]), new RegExp(OPENCODE_SECRET));
});
