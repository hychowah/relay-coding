import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSessionList } from "../src/session-list.ts";
import { ConversationNames, ConversationPins, SessionCleanup } from "../src/store.ts";
import { latestReply, listingCache } from "../src/transcripts.ts";
import { decoder } from "../src/claude/claude-transcript.ts";
import { claudeLines, gitTarget, setup, transcript } from "./fixture.ts";

test("listings that overlap gather once, and one asked for after the user acted gathers again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-list-"));
  t.after(() => rmSync(dir, { recursive: true }));
  let gathered = 0;
  const waits: (() => void)[] = [], none = { candidates: async () => ({ candidates: [] }) };
  const claude = { candidates: () => { gathered++; return new Promise<{ candidates: [] }>((done) => waits.push(() => done({ candidates: [] }))); } };
  const list = createSessionList({ claude, codex: none, antigravity: none, opencode: none } as any, new ConversationPins(dir), new ConversationNames(dir), new SessionCleanup(dir), async () => []);
  const first = [list.sidebar(), list.all(() => true)];
  assert.equal(gathered, 1);
  list.changed();
  const later = [list.sidebar(), list.sidebar()];
  assert.equal(gathered, 2);
  waits[0]!();
  await Promise.all(first);
  later.push(list.sidebar()); // the older one's end does not end the sharing of the newer
  assert.equal(gathered, 2);
  waits[1]!();
  await Promise.all(later);
  const last = list.sidebar();
  assert.equal(gathered, 3);
  waits[2]!();
  await last;
});

test("a write through the app ends the sharing for the listings after it", async (t) => {
  const { request, post, dir } = await setup(t, (dir) => [gitTarget(dir)]), id = "99999999-9999-4999-8999-999999999999";
  const under = request("/api/sessions");
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: join(dir, "repo") })));
  assert.equal((await post(`/api/conversations/claude/${id}/pin`, { pinned: true })).status, 200);
  const rows = (await (await request("/api/sessions")).json()).groups.flatMap(({ sessions }: any) => sessions);
  assert.deepEqual(rows.map(({ conversation }: any) => conversation.id), [id]);
  await under;
});

test("listings that overlap read a transcript once, and one that changed meanwhile again", async () => {
  const cache = listingCache<string>(), file = { path: "/a", size: 1, mtime: 1 } as any, changed = { ...file, size: 2 };
  let reads = 0;
  const waits: ((value: string) => void)[] = [], read = () => { reads++; return new Promise<string>((done) => waits.push(done)); };
  const both = [cache([file])(file, read), cache([file])(file, read)], newer = cache([changed])(changed, read);
  assert.equal(reads, 2);
  waits[1]!("new");
  assert.equal((await newer)!.about, "new");
  waits[0]!("old");
  const [one, two] = await Promise.all(both);
  assert.equal(one, two);
  assert.equal((await cache([changed])(changed, read))!.about, "new", "the older read's end replaces nothing");
  assert.equal(reads, 2);
});

test("looks that overlap read a transcript's latest reply once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-list-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = transcript(dir, "claude", "one", claudeLines), { size, mtimeMs: mtime } = statSync(path), entry = {};
  let reads = 0;
  const look = () => latestReply(entry, { path, size, mtime } as any, () => { reads++; return decoder(); });
  const [one, two] = await Promise.all([look(), look()]);
  assert.deepEqual([one, one === two, reads], [await look(), true, 1]);
  assert.ok(one.replyRevision > 0);
});

test("listings that overlap share one gathering, and a quiet one only with its like", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-list-")), asked: boolean[] = [];
  t.after(() => rmSync(dir, { recursive: true }));
  const none = { candidates: async () => ({ candidates: [] }) };
  const list = createSessionList({ claude: { candidates: async (quiet: boolean) => { asked.push(quiet); return { candidates: [] }; } }, codex: none, antigravity: none, opencode: none } as any, new ConversationPins(dir), new ConversationNames(dir), new SessionCleanup(dir), async () => []);
  await Promise.all([list.sidebar(), list.all(() => true), list.all(() => true, true), list.all(() => true, true)]);
  assert.deepEqual(asked, [false, true]);
});

test("what the listing leaves out comes as older, the newest first, and is read only when asked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-list-")), now = Date.now(), hour = 3_600_000;
  t.after(() => rmSync(dir, { recursive: true }));
  const read: string[] = [], cleanup = new SessionCleanup(dir);
  const candidates = ([["taken", 1], ["old", 30], ["asked", 10], ["cleaned", 100]] as const).map(([id, age]) => ({ id, lastWriteAt: now - age * hour, look: async (accept: (folder: string) => boolean) => {
    if (!accept("/a")) return;
    read.push(id);
    return { listed: true, row: { id, folder: "/a", title: id, lastWriteAt: now - age * hour, lastEntryAt: now - age * hour, startedAt: 1, replyRevision: 1, activity: id === "asked" ? { running: false, status: "waiting", asking: true } : { running: false, status: "idle" } } };
  } }));
  const none = { candidates: async () => ({ candidates: [] }) };
  const list = createSessionList({ claude: { candidates: async () => ({ candidates }) }, codex: none, antigravity: none, opencode: none } as any, new ConversationPins(dir), new ConversationNames(dir), cleanup, async () => []);
  cleanup.setDays(3);
  const { rows, older } = await list.all(({ id }) => id === "taken");
  assert.deepEqual([rows.map(({ id }) => id), older.map(({ id, folder, lastWriteAt, cleaned }) => [id, folder, lastWriteAt, cleaned]), read], [["taken"], [["asked", "/a", now - 10 * hour, undefined], ["old", "/a", now - 30 * hour, undefined], ["cleaned", "/a", now - 100 * hour, true]], ["taken"]]);
  // A question too old for its agent to look for, which only this read finds again, does not come back.
  const row = (await older[0]!.read())!;
  assert.deepEqual([row.id, row.status, row.asking, read], ["asked", "idle", undefined, ["taken", "asked"]]);
});
