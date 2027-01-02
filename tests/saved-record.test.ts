// The one rule for this app's own JSON files (saved-record.ts), over every store that keeps one: what a missing, a damaged
// and a repaired file does, and that files as this app writes and wrote them read as before.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openLog } from "../packages/coding-mailbox/src/message-log.ts";
import { askUser } from "../packages/coding-mailbox/src/user-questions.ts";
import { createOpencodeModels } from "../src/opencode/opencode-models.ts";
import { damageNote, noteDamage, SavedRecord, UnreadableRecord } from "../src/saved-record.ts";
import * as stores from "../src/store.ts";
import { claudeLines, gitTarget, setup, transcript } from "./fixture.ts";

const folder = (t: TestContext) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "saved-record-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const numbers = (saved: unknown) => { if (!Array.isArray(saved) || !saved.every(Number.isFinite)) throw new Error("Not numbers"); return saved as number[]; };

test("a missing file is empty, and a record is replaced in one step for the user alone", (t) => {
  const dir = join(folder(t), "data"), file = join(dir, "n.json"), record = () => new SavedRecord(dir, "n.json", { empty: [], check: numbers, what: "The numbers" });
  const first = record();
  assert.deepEqual([first.value, first.unreadable, existsSync(file)], [[], undefined, false]);
  first.save([1, 2]);
  assert.deepEqual([record().value, statSync(file).mode & 0o777, statSync(dir).mode & 0o777, existsSync(`${file}.tmp`)], [[1, 2], 0o600, 0o700, false]);
  mkdirSync(`${file}.tmp`); // so that it cannot be saved
  assert.throws(() => first.save([3]));
  assert.deepEqual(first.value, [1, 2], "a failed save changes nothing");
  assert.equal(first.keep([4]), false);
  assert.deepEqual([first.value, record().value], [[4], [1, 2]], "what no failed save undoes counts all the same");
});

test("a damaged file whose loss matters is never saved over, and counts again once it is repaired or removed", (t) => {
  const dir = folder(t), file = join(dir, "n.json"), reason = "The numbers could not be read. Repair or remove n.json in this app’s data folder";
  for (const damaged of ["", "{", "null", "{}", '["1"]']) {
    writeFileSync(file, damaged);
    const record = new SavedRecord(dir, "n.json", { empty: [], check: numbers, what: "The numbers" });
    assert.deepEqual([record.unreadable, record.shown], [reason, []], damaged);
    assert.throws(() => record.value, (error) => error instanceof UnreadableRecord && error.message === reason);
    assert.throws(() => record.save([9]), UnreadableRecord);
    assert.equal(record.keep([9]), false);
    assert.equal(readFileSync(file, "utf8"), damaged);
    writeFileSync(file, "[5]");
    assert.throws(() => record.save([9]), UnreadableRecord, "what was worked out without the repaired file does not replace it");
    assert.deepEqual([record.value, record.unreadable], [[5], undefined]);
    record.save([...record.value, 6]);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [5, 6]);
  }
  rmSync(file);
  mkdirSync(file); // there, but no file
  const record = new SavedRecord(dir, "n.json", { empty: [], check: numbers, what: "The numbers" });
  assert.equal(record.unreadable, reason);
  rmSync(file, { recursive: true });
  assert.deepEqual([record.value, record.unreadable], [[], undefined]);
});

test("a file that may not be read is damaged, not missing", { skip: process.getuid?.() === 0 && "root reads everything" }, (t) => {
  const dir = folder(t), file = join(dir, "n.json");
  writeFileSync(file, "[5]");
  chmodSync(file, 0);
  const record = new SavedRecord(dir, "n.json", { empty: [], check: numbers, what: "The numbers" });
  assert.ok(record.unreadable);
  chmodSync(file, 0o600);
  assert.deepEqual(record.value, [5]);
});

test("a damaged file that holds a convenience counts as a missing one, and the next save replaces it", (t) => {
  const dir = folder(t), file = join(dir, "n.json");
  writeFileSync(file, "{");
  const record = new SavedRecord(dir, "n.json", { empty: [], check: numbers });
  assert.deepEqual([record.value, record.unreadable], [[], undefined]);
  record.save([7]);
  assert.equal(readFileSync(file, "utf8"), "[\n 7\n]");
});

const ID = "0f000001-0000-4000-8000-000000000001", OC = "ses_000000000001AbCdEfGhIjKlMn";
const draft = { id: "d", targetId: "notes", agent: "claude", title: "T", request: "R", status: "draft", createdAt: "2026-11-23T00:00:00.000Z" };
const ask = { id: ID, session: `claude:${ID}`, named: "Other", why: "W", step: "ask", how: "open", rev: 0, requestId: "r", at: 1 };
const own = { mode: "own-rules" }, notes = { projects: {}, sessions: {}, explained: {}, found: [] };
/**
 * Every record of the app but its OpenCode server's (opencode-server.test.ts). `files`: as this version and earlier ones
 * wrote them, each with what `read` then answers. `save` makes a change. `empty`: a damaged file counts as a missing one.
 */
interface Kept { file: string; open: (dir: string) => any; files: [unknown, unknown][]; read: (store: any) => unknown; save: (store: any) => void; empty?: true }
const RECORDS: Kept[] = [
  { file: "drafts.json", open: (dir) => new stores.DraftStore(dir), read: (store) => [store.get("d")?.status, store.get("d")?.conversationId], save: (store) => store.create({ targetId: "notes", agent: "codex", title: "N", request: "N" }),
    files: [[[draft], ["draft", undefined]], [[{ ...draft, status: "started", sessionId: "from an earlier build", startedAt: draft.createdAt }], ["started", undefined]], [[{ ...draft, status: "starting" }], ["failed", undefined]]] },
  { file: "remote-conversations.json", open: (dir) => new stores.DeviceBindings(dir), read: (store) => store.get(ID), save: (store) => store.bind("other", { device: "b", folder: "/srv" }),
    files: [[{ [ID]: { device: "a", folder: "/srv" } }, { device: "a", folder: "/srv" }]] },
  { file: "session-cleanup.json", open: (dir) => new stores.SessionCleanup(dir), read: (store) => [store.days, store.choice("claude", ID)?.finishedAtByte], save: (store) => store.set("codex", ID, 4),
    files: [[{ days: null, choices: {} }, [null, undefined]], [{ days: 3, choices: { [`claude:${ID}`]: { at: 5, finishedAtByte: 9 }, [`codex:${ID}`]: { at: 5 } } }, [3, 9]]] },
  { file: "conversation-pins.json", open: (dir) => new stores.ConversationPins(dir), read: (store) => store.has("claude", ID), save: (store) => store.set("codex", ID, true), files: [[[`claude:${ID}`], true]] },
  ...([["conversation-names.json", stores.ConversationNames], ["dismissed-questions.json", stores.DismissedQuestions], ["app-starts.json", stores.AppStarts],
    ["codex-titles.json", stores.CodexTitles, true], ["claude-asked.json", stores.ClaudeAsked, true]] as const).map(([file, Store, empty]): Kept => (
    { file, open: (dir) => new Store(dir), read: (store) => store.get("claude", ID), save: (store) => store.set("codex", ID, "new"), files: [[{ [`claude:${ID}`]: "kept" }, "kept"]], ...(empty ? { empty } : {}) })),
  { file: "graph-changes.json", empty: true, open: (dir) => new stores.ChangeRecords(dir), read: (store) => store.get("claude:x"), save: (store) => store.keep(new Map([["claude:y", { led: true }]])), files: [[{ "claude:x": { stage: "merged", at: 4 } }, { stage: "merged", at: 4 }]] },
  { file: "orchestrators.json", open: (dir) => new stores.OrchestratorStore(dir), read: (store) => store.get("/p"), save: (store) => store.set("/q", { auto: true }),
    files: [[{ "/p": { auto: true, declined: "claude:x", takeover: { id: "t", rev: 2, by: "user", step: "asked", at: 1, from: "claude:x" } } }, { auto: true, declined: "claude:x", takeover: { id: "t", rev: 2, by: "user", step: "asked", at: 1, from: "claude:x" } }]] },
  { file: "graph-choices.json", empty: true, open: (dir) => new stores.GraphChoices(dir), read: (store) => store.get("claude", ID)?.choice, save: (store) => store.set("codex", ID, { choice: "closed", at: 1, replyRevision: 0 }), files: [[{ [`claude:${ID}`]: { choice: "closed", at: 1, replyRevision: 2 }, "codex:x": { choice: "later", at: 1, replyRevision: 2 } }, "closed"], [{ [`claude:${ID}`]: { choice: "later", at: 1, replyRevision: 2 } }, undefined], [{ [`claude:${ID}`]: { choice: "closed", at: 1, replyRevision: 7 } }, "closed"]] },
  { file: "quiet-sessions.json", open: (dir) => new stores.QuietStore(dir), read: (store) => [store.of("/p"), store.of("/hidden")], save: (store) => { store.begin(); store.ask("/q", { id: "n", at: 3, sessions: ["claude:y"] }); },
    files: [[{ from: 1, projects: { "/p": { named: { "claude:x": 2 }, question: { id: "q", at: 2, asked: "Text.", sessions: ["claude:x"] } }, "/hidden": { hidden: true } } }, [{ from: 1, named: { "claude:x": 2 }, question: { id: "q", at: 2, asked: "Text.", sessions: ["claude:x"] } }, undefined]]] },
  { file: "graph-hide-after.json", empty: true, open: (dir) => new stores.GraphHideAfter(dir), read: (store) => store.hours, save: (store) => store.set(6), files: [[{ hours: 48 }, 48]] },
  { file: "visits.json", empty: true, open: (dir) => new stores.VisitStore(dir), read: (store) => store.read(), save: (store) => store.save({ seenAt: 9 }),
    files: [[{ seenAt: 1 }, { seenAt: 1 }], [{ seenAt: 1, last: { conversation: { agent: "claude", id: ID }, was: "resting" }, absence: { id: "a", from: 1, to: 2, happened: { changed: [] } } }, { seenAt: 1, last: { conversation: { agent: "claude", id: ID }, was: "resting" }, absence: { id: "a", from: 1, to: 2, happened: { changed: [] } } }]] },
  { file: "graph-hidden.json", open: (dir) => new stores.GraphHidden(dir), read: (store) => [...store.projects], save: (store) => store.set("/other", true), files: [[["/srv/p"], ["/srv/p"]]] },
  { file: "graph-places.json", open: (dir) => new stores.GraphPlaces(dir), read: (store) => store.projects.get("/srv/p"), save: (store) => store.set("/other", "down"), files: [[{ "/srv/p": "up" }, "up"]] },
  { file: "settled-questions.json", open: (dir) => new stores.SettledQuestions(dir), read: (store) => store.has(ID), save: (store) => store.add("other"), files: [[[ID], true]] },
  { file: "for-you.json", empty: true, open: (dir) => new stores.ForYouChoices(dir), read: (store) => [[...store.later], [...store.dismissed], store.tells], save: (store) => store.dismiss("other"),
    files: [[{ later: { a: 1 }, dismissed: ["b"], tells: false }, [[["a", 1]], ["b"], false]], [{ later: {}, dismissed: [] }, [[], [], true]]] },
  { file: "project-asks.json", open: (dir) => new stores.ProjectAsks(dir), read: (store) => store.get(ID)?.how, save: (store) => store.set({ ...ask, id: "other" }), files: [[[ask], "open"], [[{ ...ask, how: "queued" }], "unconfirmed"]] },
  { file: "message-tries.json", open: (dir) => new stores.MessageTries(dir), read: (store) => store.all().length, save: (store) => store.set([...store.all(), { requestId: "n", meant: "claude:x", to: "claude:x", at: 1 }]),
    files: [[[{ requestId: "r", meant: "claude:x", to: "claude:y", at: 1, words: ["h"], decision: "d" }, { requestId: "s", meant: "claude:x", to: "claude:x", at: 1 }], 2]] },
  { file: "dismissed-follow-ups.json", empty: true, open: (dir) => new stores.DismissedFollowUps(dir), read: (store) => store.has(ID, "q"), save: (store) => store.add(ID, "other"), files: [[[JSON.stringify([ID, "q"])], true]] },
  { file: "last-models.json", empty: true, open: (dir) => new stores.LastModels(dir), read: (store) => store.get("claude"), save: (store) => store.set("codex", { model: "m" }), files: [[{ claude: { model: "opus", effort: "high" }, codex: {} }, { model: "opus", effort: "high" }]] },
  { file: "opencode-sends.json", open: (dir) => new stores.OpencodeSends(dir), read: (store) => store.get(OC)?.messageId, save: (store) => store.set("ses_other", { requestId: "n", messageId: "msg_n", server: "s", at: 1, state: "open" }),
    files: [[{ [OC]: { requestId: "r", messageId: "msg_1", server: "s", state: "sent" } }, "msg_1"],
      [{ [OC]: { requestId: "r", messageId: "msg_1", server: "s", at: 1, state: "open", passed: [{ requestId: "q", messageId: "msg_0" }, { requestId: "p", messageId: "msg_9", state: "nothing" }], arrived: "msg_0", arrivedFor: "q" } }, "msg_1"]] },
  { file: "opencode-choices.json", open: (dir) => new stores.OpencodeChoices(dir), read: (store) => store.get(OC)?.want.mode, save: (store) => store.set("ses_other", { at: 1, over: own, want: { mode: "plan" } }),
    files: [[{ [OC]: { at: 1, over: { ...own, model: "a/b", effort: "high" }, want: { mode: "ask-first" }, dropped: true } }, "ask-first"]] },
  { file: "opencode-queued.json", open: (dir) => new stores.OpencodeQueued(dir), read: (store) => store.get(OC)?.queued.length, save: (store) => store.set("ses_other", { queued: [] }),
    files: [[{ [OC]: { queued: [{ messageId: "m", from: "claude:x", text: "Hello" }], stopped: { reason: "Held", at: 1, about: "m", look: true } } }, 1]] },
  { file: "antigravity-runs.json", open: (dir) => new stores.AntigravityRuns(dir), read: (store) => [store.get(ID)?.mode, store.get(ID)?.model, store.get(ID)?.processSince, typeof store.endedAt(ID)], save: (store) => store.setMode("other", "plan"),
    files: [[{ [ID]: { mode: "plan", endedAt: 3 } }, ["plan", undefined, undefined, "number"]], [{ [ID]: { mode: "always-proceed", model: "m", processSince: 3 } }, ["always-proceed", "m", undefined, "number"]], [{ [ID]: {} }, [undefined, undefined, undefined, "undefined"]]] },
  { file: "antigravity-kept.json", empty: true, open: (dir) => new stores.AntigravityKept(dir), read: (store) => store.get()?.value, save: (store) => store.set(["new"]), files: [[{ models: { at: 1, value: ["m"] }, usage: { at: 1, value: {} } }, ["m"]]] },
  { file: "folders.json", open: (dir) => new stores.FolderStore(dir), read: (store) => store.list().map(({ name }: any) => name), save: (store) => store.add("/srv/new", []), files: [[[{ id: "folder-1", name: "One", directory: "/srv/one" }], ["One"]]] },
  { file: "hidden-targets.json", open: (dir) => new stores.FolderStore(dir), read: (store) => store.visible("notes"), save: (store) => store.setVisible("other", false), files: [[["notes"], false]] },
  { file: "opencode-models.json", empty: true, open: (dir) => createOpencodeModels({ dataDir: dir, server: { models: async () => ({ models: [], old: false }) } }), read: (store) => store.kept()?.models.length, save: () => {},
    files: [[{ at: 1, models: [{ id: "a/b", label: "B", provider: "A", efforts: ["high"] }], old: false }, 1]] },
];

for (const { file: name, open, files, read, save, empty } of RECORDS) test(`${name}: files as they were written read as before, and a damaged one ${empty ? "counts as none" : "is left as it is until it is repaired"}`, (t) => {
  const dir = folder(t), file = join(dir, name), put = (saved: unknown) => writeFileSync(file, JSON.stringify(saved));
  const none = read0(() => read(open(dir)));
  save(open(dir));
  const written = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (written) { save(open(dir)); assert.doesNotThrow(() => read(open(dir)), "what it writes it also reads"); }
  for (const [saved, expected] of files) {
    put(saved);
    assert.deepEqual(read(open(dir)), expected);
    save(open(dir));
    assert.deepEqual(read(open(dir)), name === "message-tries.json" ? 3 : name === "folders.json" ? ["One", "new"] : name === "graph-hide-after.json" ? 6
      : name === "visits.json" ? { seenAt: 9 } : name === "graph-hidden.json" ? ["/srv/p", "/other"] : name === "antigravity-kept.json" ? ["new"] : name === "for-you.json" ? [(expected as any[])[0], [...(expected as any[])[1], "other"], (expected as any[])[2]] : expected, "and a change keeps the rest");
  }
  for (const damaged of ["", "{", "null", "5", '"x"', "[5]", '{"x":5}']) {
    writeFileSync(file, damaged);
    const store = open(dir);
    if (empty) {
      assert.deepEqual(read(store), none.value, damaged);
      save(store);
      if (written) assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")));
      continue;
    }
    // It answers as if there were nothing, or not at all.
    const now = read0(() => read(store));
    if (!now.threw) assert.deepEqual(now.value, none.value, damaged);
    assert.throws(() => save(store), new RegExp(`Repair or remove ${name.replace(".", "\\.")} in`), damaged);
    assert.equal(readFileSync(file, "utf8"), damaged);
    put(files[0]![0]);
    assert.deepEqual(read(store), files[0]![1], "a repaired file counts at once");
    save(store);
  }
});
function read0(look: () => unknown): { value?: unknown; threw?: true } { try { return { value: look() }; } catch { return { threw: true }; } }

test("the saved list of models that was just read replaces a damaged one", async (t) => {
  const dir = folder(t), file = join(dir, "opencode-models.json");
  writeFileSync(file, "{");
  const models = createOpencodeModels({ dataDir: dir, server: { models: async () => ({ models: [{ id: "a/b", label: "B", provider: "A", efforts: [] }], old: false }) } });
  assert.equal(models.kept(), undefined);
  await models.read();
  assert.deepEqual([models.kept()!.models.length, JSON.parse(readFileSync(file, "utf8")).models.length], [1, 1]);
});

test("the sidebar's sentence names each damaged file whose loss matters while it is damaged, and one that is unsafe to remove with its own advice", (t) => {
  const dir = folder(t), rule = { empty: [], check: numbers }, open = (name: string, what?: string) => new SavedRecord(dir, name, { ...rule, what });
  for (const name of ["a.json", "b.json", "c.json", "easy.json"]) writeFileSync(join(dir, name), "{");
  open("b.json", "B");
  open("easy.json");
  assert.equal(damageNote(dir), "This app could not read b.json. Repair or remove it in this app’s data folder.");
  open("a.json", "A");
  assert.equal(damageNote(dir), "This app could not read a.json and b.json. Repair or remove them in this app’s data folder.");
  open("c.json", "C");
  noteDamage(join(dir, "d.json"), () => true, "Leave d.json");
  assert.equal(damageNote(dir), "This app could not read a.json, b.json and c.json. Repair or remove them in this app’s data folder. Leave d.json.");
  writeFileSync(join(dir, "a.json"), "[]");
  rmSync(join(dir, "c.json"));
  assert.equal(damageNote(dir), "This app could not read b.json. Repair or remove it in this app’s data folder. Leave d.json.");
  assert.equal(damageNote(join(dir, "elsewhere")), undefined);
});

/** The names of all of the app's records, for a data folder in which each is damaged. */
const EVERY = [...RECORDS.map(({ file }) => file), "opencode-server.json"];

test("the app starts and answers with every one of its files damaged, and leaves those whose loss matters", { timeout: 60_000 }, async (t) => {
  const dir = folder(t), data = join(dir, "data"), root = fileURLToPath(new URL("..", import.meta.url)), missing = join(dir, "no-such-command");
  mkdirSync(data);
  for (const name of EVERY) writeFileSync(join(data, name), "{");
  writeFileSync(join(dir, "targets.json"), JSON.stringify([{ id: "notes", name: "Notes", description: "Notes.", directory: dir, agents: ["claude", "codex", "antigravity", "opencode"], permissionMode: "default" }]));
  writeFileSync(join(dir, "devices.json"), "[]");
  const port = await new Promise<number>((found) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => found(port)); }); });
  // Its own home and agents that do not exist, so it reaches nothing of the user's.
  const server = spawn(process.execPath, [join(root, "src/server.ts")], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, PORT: String(port), CODING_DATA_DIR: data,
    CODING_TARGETS_FILE: join(dir, "targets.json"), CODING_DEVICES_FILE: join(dir, "devices.json"), CODING_MAILBOX_DIR: join(dir, "mailbox"), CLAUDE_PATH: missing, CODEX_PATH: missing, AGY_PATH: missing, OPENCODE_PATH: missing, CODING_SSH_PATH: missing } });
  let said = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (text) => { said += text; });
  const ended = new Promise<void>((done) => server.once("exit", () => done()));
  t.after(async () => { server.kill(); await ended; });
  await Promise.race([ended, new Promise<void>((up) => server.stdout.on("data", () => { if (said.includes("listening on")) up(); }))]);
  assert.match(said, /listening on 127\.0\.0\.1/);
  for (const path of ["/api/workspaces", "/api/sessions", "/api/graph", "/api/choices/opencode", "/api/choices/antigravity"]) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 200, path);
  const { unreadable } = await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json();
  const empty = new Set(RECORDS.filter((record) => record.empty).map(({ file }) => file));
  for (const name of EVERY) if (!empty.has(name)) assert.equal(readFileSync(join(data, name), "utf8"), "{", name);
  for (const name of EVERY) assert.equal(unreadable.includes(name), !empty.has(name), `${name} in the sidebar`);
  // Only removing this one would let a second server start beside it.
  assert.match(unreadable, /Restart the computer, which ends it, then remove opencode-server\.json/);
  assert.doesNotMatch(unreadable.split("Repair or remove")[0], /opencode-server/);
  assert.equal(server.exitCode, null);
});

test("each press that a damaged file stops says which file it is, saves nothing, and works once it is repaired", async (t) => {
  const { dir, request, post, call, draft, action, restart } = await setup(t, (dir) => [{ ...gitTarget(dir), startApps: ["cards"] }]);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`, added = join(dir, "added"), data = join(dir, "data"), { draftId } = await draft();
  transcript(dir, "claude", id, claudeLines, Date.now() - 60_000);
  mkdirSync(added);
  const db = openLog(join(dir, "mailbox")), question = askUser(db, `claude:${id}`, { question: "Which?", choices: [] });
  t.after(() => db.close());
  const session = async () => (await (await request("/api/sessions")).json()).groups.flatMap(({ sessions }: any) => sessions).find(({ conversation }: any) => conversation.id === id);
  const files: Record<string, () => Promise<Response>> = {
    "conversation-names.json": () => post(`${path}/rename`, { title: "Mine" }), "conversation-pins.json": () => post(`${path}/pin`, { pinned: true }),
    "session-cleanup.json": () => post("/api/session-cleanup", { days: 3 }), "dismissed-questions.json": () => post(`${path}/not-waiting`, { asked: "reply:1" }),
    "folders.json": () => post("/api/workspaces", { folder: added }), "hidden-targets.json": () => post("/api/workspaces/notes/remove", {}),
    "settled-questions.json": () => post("/api/for-you/dismiss", { id: question }), "graph-hidden.json": () => post("/api/graph/hidden", { project: "/srv/p", hidden: true }), "graph-places.json": () => post("/api/graph/place", { project: "/srv/p", place: "up" }),
    "drafts.json": () => action(draftId, "discard"),
    "app-starts.json": () => post("/api/sessions", { targetId: "repo", agent: "claude", worktree: join(dir, "repo"), text: "Go.", permissionMode: "auto", caller: "cards" }),
  };
  const good = Object.fromEntries(Object.keys(files).map((name) => [name, existsSync(join(data, name)) ? readFileSync(join(data, name), "utf8") : undefined]));
  for (const name of Object.keys(files)) writeFileSync(join(data, name), "{");
  restart();
  assert.ok(await session(), "the sessions are listed all the same");
  for (const [name, press] of Object.entries(files)) {
    const answer = await press(), { error } = await answer.json();
    assert.ok(answer.status >= 500, `${name}: ${answer.status} ${error}`);
    assert.match(error, new RegExp(`could not be read\\. Repair or remove ${name.replace(".", "\\.")} in this app’s data folder\\.`));
    assert.equal(readFileSync(join(data, name), "utf8"), "{");
  }
  assert.match((await call("sessions.status", { draftId })).message, /drafts\.json/);
  // An answer that would go to another session is refused, because only that file says that one went before.
  const redirected = await post(`${path}/messages`, { text: "Yes.", requestId: randomUUID(), meantFor: `claude:${randomUUID()}`, asked: "reply:1" });
  assert.match((await redirected.json()).error, /dismissed-questions\.json.*Nothing was sent\.$/);
  // Nor one to the session itself from For you: the first may have gone to the orchestrator. Its own message box is not refused for this file.
  const box = (fields: object) => post(`${path}/messages`, { text: "Yes.", requestId: randomUUID(), ...fields }).then((answer) => answer.text());
  for (const reply of ["reply:1", "call_1"]) assert.match(await box({ decision: `claude:${id}:${reply}` }), /dismissed-questions\.json.*Nothing was sent\./);
  for (const fields of [{}, { decision: `claude:${id}:stopped:1` }]) assert.doesNotMatch(await box(fields), /dismissed-questions/);
  for (const [name, text] of Object.entries(good)) if (text === undefined) rmSync(join(data, name)); else writeFileSync(join(data, name), text);
  for (const [name, press] of Object.entries(files)) if (name !== "app-starts.json") assert.equal((await press()).status, 200, name);
});
