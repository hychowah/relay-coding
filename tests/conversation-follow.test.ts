import assert from "node:assert/strict";
import { test } from "node:test";
import { watchAll } from "../src/agent-shared.ts";
import { createConversationFollow } from "../src/conversation-follow.ts";

// Stand-in watches that note each start and what is watching now. `hold()` keeps starts waiting until it is released.
// A stand-in Claude Code conversation watches its saved settings, what this app holds of it live, then its transcript;
// a stand-in Codex one what this app holds of it live, then its transcript, each through watchAll.
function standIns() {
  const started: string[] = [], watching = new Set<string>();
  let held: Promise<void> | undefined, failing = "";
  const start = async (name: string) => {
    started.push(name);
    await held;
    if (name === failing) throw new Error("The watch did not start");
    watching.add(name);
    return () => { watching.delete(name); };
  };
  const live = (agent: string, id: string) => {
    const name = `live ${agent} ${id}`;
    started.push(name);
    watching.add(name);
    return () => { watching.delete(name); };
  };
  const watch = ({ agent, id }: { agent: string; id: string }) => watchAll([
    ...agent === "claude" ? [() => start(`saved ${id}`)] : [],
    () => live(agent, id), () => start(`${agent} ${id}`)]);
  return {
    started, watching, watch,
    hold() { let release!: () => void; held = new Promise((done) => { release = done; }); return () => { held = undefined; release(); }; },
    fail(name: string) { failing = name; },
  };
}
const turns = async () => { for (let count = 0; count < 10; count++) await new Promise((done) => setImmediate(done)); };

test("follows run one at a time, so the last one chosen during a slow start is the one watched", async () => {
  const stand = standIns(), release = stand.hold();
  const following = createConversationFollow(stand.watch, () => {});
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
  const following = createConversationFollow(stand.watch, () => {});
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
  const following = createConversationFollow(stand.watch, () => {});
  await following.follow({ agent: "claude", id: "a" });
  assert.deepEqual([...stand.watching], ["saved a", "live claude a"]);
  await following.close();
  assert.deepEqual([...stand.watching], []);
});
