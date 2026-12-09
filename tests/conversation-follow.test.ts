import assert from "node:assert/strict";
import { test } from "node:test";
import { createConversationFollow, type ConversationWatches } from "../src/conversation-follow.ts";

// Stand-in watches that note each start and what is watching now. `hold()` keeps starts waiting until it is released.
function standIns() {
  const started: string[] = [], watching = new Set<string>(), changes: (() => void)[] = [];
  let held: Promise<void> | undefined, failing = "";
  const start = async (name: string, onChange: () => void) => {
    started.push(name);
    await held;
    if (name === failing) throw new Error("The watch did not start");
    changes.push(onChange);
    watching.add(name);
    return () => { watching.delete(name); };
  };
  const live = (agent: string, id: string, onChange: () => void) => {
    const name = `live ${agent} ${id}`;
    started.push(name);
    changes.push(onChange);
    watching.add(name);
    return () => { watching.delete(name); };
  };
  const watches: ConversationWatches = { saved: (id, onChange) => start(`saved ${id}`, onChange),
    transcript: (agent, id, onChange) => start(`${agent} ${id}`, onChange), live };
  return {
    started, watching, changes, watches,
    hold() { let release!: () => void; held = new Promise((done) => { release = done; }); return () => { held = undefined; release(); }; },
    fail(name: string) { failing = name; },
  };
}
const turns = async () => { for (let count = 0; count < 10; count++) await new Promise((done) => setImmediate(done)); };

test("a followed conversation's watches start in order, report its changes and stop when another is followed", async () => {
  const stand = standIns();
  let changed = 0;
  const following = createConversationFollow(stand.watches, () => { changed++; });
  await following.follow({ agent: "claude", id: "a" });
  // A Claude Code conversation's saved settings and held permission request are watched before its transcript.
  assert.deepEqual(stand.started, ["saved a", "live claude a", "claude a"]);
  assert.deepEqual([...stand.watching], ["saved a", "live claude a", "claude a"]);
  for (const change of stand.changes) change();
  assert.equal(changed, 3);
  // A Codex conversation has its connection's status and approvals watched, then its transcript.
  await following.follow({ agent: "codex", id: "b" });
  assert.deepEqual(stand.started.slice(3), ["live codex b", "codex b"]);
  assert.deepEqual([...stand.watching], ["live codex b", "codex b"]);
  await following.follow();
  assert.deepEqual([...stand.watching], []);
});

test("follows run one at a time, so the last one chosen during a slow start is the one watched", async () => {
  const stand = standIns(), release = stand.hold();
  const following = createConversationFollow(stand.watches, () => {});
  void following.follow({ agent: "claude", id: "a" });
  const last = following.follow({ agent: "codex", id: "b" });
  await turns();
  assert.deepEqual(stand.started, ["saved a"]);
  release();
  await last;
  assert.deepEqual(stand.started, ["saved a", "live claude a", "claude a", "live codex b", "codex b"]);
  assert.deepEqual([...stand.watching], ["live codex b", "codex b"]);
});

test("closing during a slow start leaves no watch, and a follow after closing starts none", async () => {
  const stand = standIns(), release = stand.hold();
  const following = createConversationFollow(stand.watches, () => {});
  void following.follow({ agent: "claude", id: "a" });
  await turns();
  const closed = following.close();
  release();
  await closed;
  assert.deepEqual(stand.started, ["saved a", "live claude a", "claude a"]);
  assert.deepEqual([...stand.watching], []);
  await following.follow({ agent: "codex", id: "b" });
  assert.deepEqual(stand.started, ["saved a", "live claude a", "claude a"]);
  assert.deepEqual([...stand.watching], []);
});

test("a transcript watch that fails to start leaves the other watches for the next follow to stop", async () => {
  const stand = standIns();
  stand.fail("claude a");
  const following = createConversationFollow(stand.watches, () => {});
  await following.follow({ agent: "claude", id: "a" });
  assert.deepEqual([...stand.watching], ["saved a", "live claude a"]);
  await following.close();
  assert.deepEqual([...stand.watching], []);
});
