// All projects without the ended sessions another app of the user's started (`startApps`), through the two listings.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSessionList } from "../src/session-list.ts";
import { ConversationNames, ConversationPins, SessionCleanup } from "../src/store.ts";
import { agyLines, antigravityStore, claudeAgents, claudeLines, codexLines, gitTarget, said, setup, transcript } from "./fixture.ts";

const all = "/api/sessions", workspace = "/api/workspaces/repo?sessions=only";
let clock = Math.floor(Date.now() / 1000) * 1000;
const uuids = (length: number) => Array.from({ length }, () => randomUUID());

/** The app over Repo, with the conversations `started` (`agent:id`) recorded as another app's. The clock stands still, a minute
    past the earlier test's, because Claude Code's list is kept for 5 s. */
async function repo(t: any, started: string[]) {
  const now = clock += 60_000;
  const parts = await setup(t, (dir) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "app-starts.json"), JSON.stringify(Object.fromEntries(started.map((key) => [key, "cards"]))));
    return [gitTarget(dir)];
  });
  const { dir, request } = parts, cwd = join(dir, "repo");
  t.mock.timers.enable({ apis: ["Date"], now });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  return { ...parts, now, cwd,
    /** Claude Code conversations, the first the newest, `from` seconds back. */
    claude: (ids: string[], from: number, last?: object) => ids.map((id, i) => transcript(dir, "claude", id,
      [...claudeLines, ...(last ? [last] : [])].map((line) => ({ ...line, cwd })), now - (from + i) * 1000)),
    runs: (agents: object[]) => {
      writeFileSync(claudeAgents.list, JSON.stringify(agents.map((agent) => ({ kind: "background", pid: process.pid, status: "idle", state: "done", ...agent }))));
      t.mock.timers.tick(6_000);
    },
    list: async (path: string) => {
      const body = await (await request(path)).json(), ids = (rows: any[] = []) => rows.map((row) => row.conversation.id);
      return { recent: ids(body.sessions ?? body.groups.flatMap((group: any) => group.sessions)), finished: ids(body.finished),
        activity: body.activity, order: body.workspaceOrder, days: body.cleanupDays, warning: body.warning };
    } };
}

test("ended sessions another app started leave All projects to the user's own and stay in their workspace's list", async (t) => {
  const apps = uuids(40), own = uuids(35);
  const { claude, runs, list } = await repo(t, apps.map((id) => `claude:${id}`));
  claude(apps, 0);
  claude(own, 100);
  runs([{ sessionId: apps[0] }]); // at rest, with its process still there
  const everywhere = await list(all), here = await list(workspace);
  assert.deepEqual(everywhere.recent, own.slice(0, 30));
  assert.deepEqual(here.recent, apps.slice(0, 30));
  assert.deepEqual([everywhere.activity, everywhere.order], [here.activity, here.order]);
  assert.equal(everywhere.order[0], "repo");
});

test("another app's session shows in All projects while it works, stands at a prompt, asks or is pinned", async (t) => {
  const [working, prompting, asking, pinned, codexWorks, codexAsks, codexEnded, agyWorks, agyEnded] = uuids(9) as [string, ...string[]] & string[];
  const ended = uuids(40), own = uuids(35);
  const { claude, runs, list, post, dir, cwd, now } = await repo(t, [...[working, prompting, asking, pinned, ...ended].map((id) => `claude:${id}`),
    ...[codexWorks, codexAsks, codexEnded].map((id) => `codex:${id}`), ...[agyWorks, agyEnded].map((id) => `antigravity:${id}`)]);
  claude([working, prompting!], 0);
  claude([asking!], 2, said("a2", 5, "assistant", [{ type: "text", text: "Which one do you want?" }]));
  const rollout = (id: string, from: number, last: object[]) => transcript(dir, "codex", id, [...codexLines(id).map((line) =>
    line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd } } : line), ...last], now - from * 1000);
  rollout(codexWorks!, 3, []);
  rollout(codexAsks!, 4, [{ type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask", arguments: "{}" } }]);
  rollout(codexEnded!, 5, [{ type: "event_msg", payload: { type: "task_complete" } }]);
  const store = antigravityStore(join(dir, "antigravity"));
  for (const [id, from, busy] of [[agyWorks, 6, true], [agyEnded, 7, false]] as const) {
    store.conversation(id!, { workspace: cwd, working: busy });
    store.steps(id!, agyLines(), now - from * 1000);
  }
  claude(ended, 10);
  claude(own, 100);
  claude([pinned!], 1000);
  assert.equal((await post(`/api/conversations/claude/${pinned}/pin`, { pinned: true })).status, 200);
  runs([{ sessionId: working, status: "busy", state: "working" }, { sessionId: prompting, status: "waiting", state: "blocked", waitingFor: "permission prompt" }]);
  const live = [working, prompting, asking, codexWorks, codexAsks, agyWorks];
  const everywhere = await list(all), here = await list(workspace);
  // Those that show take places as any other session does; a pin stands beyond them.
  assert.deepEqual(everywhere.recent, [...live, ...own.slice(0, 24), pinned]);
  assert.deepEqual(here.recent, [...live.slice(0, 5), codexEnded, agyWorks, agyEnded, ...ended.slice(0, 22), pinned]);
  assert.deepEqual([everywhere.activity, everywhere.order], [here.activity, here.order]);
  assert.deepEqual([everywhere.activity[0].working.length, everywhere.activity[0].waiting.length], [3, 3]);

  // Once it ends, it leaves, and an older one of the user's stands there.
  runs([{ sessionId: working }]);
  assert.deepEqual((await list(all)).recent, [...live.slice(2), ...own.slice(0, 26), pinned]);
});

test("when Claude Code cannot say what runs, another app's sessions of its stay in All projects", async (t) => {
  const mine = randomUUID(), app = randomUUID(), codex = randomUUID();
  const { claude, runs, list, dir, cwd, now } = await repo(t, [`claude:${app}`, `codex:${codex}`]);
  claude([app, mine], 1);
  transcript(dir, "codex", codex, [...codexLines(codex).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd } } : line),
    { type: "event_msg", payload: { type: "task_complete" } }], now);
  runs([]);
  writeFileSync(claudeAgents.list, "not JSON");
  const unsure = await list(all);
  assert.match(unsure.warning, /could not say which/);
  assert.deepEqual(unsure.recent, [app, mine]); // Codex could say, so its ended one is left out
  runs([]);
  assert.deepEqual((await list(all)).recent, [mine]);
});

test("Finished in All projects holds the user's own 30, by hand and by cleanup, without another app's", async (t) => {
  const apps = uuids(3), own = uuids(32), oldApp = uuids(5), old = uuids(5);
  const { claude, list, post, dir, restart, now } = await repo(t, [...apps, ...oldApp].map((id) => `claude:${id}`));
  const files = [...claude(apps, 0), ...claude(own, 10)], day = 86_400;
  claude(oldApp, 9 * day);
  claude(old, 10 * day);
  writeFileSync(join(dir, "data", "session-cleanup.json"), JSON.stringify({ days: null, choices: Object.fromEntries([...apps, ...own].map((id, i) =>
    [`claude:${id}`, { at: now - i * 1000, finishedAtByte: statSync(files[i]!).size }])) }));
  restart();
  const everywhere = await list(all), here = await list(workspace);
  assert.deepEqual([everywhere.finished, everywhere.recent, everywhere.days], [own.slice(0, 30), old, undefined]);
  assert.deepEqual([here.finished, here.recent], [[...apps, ...own.slice(0, 27)], [...oldApp, ...old]]);

  // Ten of the user's finished by hand, and cleanup on: it finishes the user's old ones, and another app's are in neither.
  writeFileSync(join(dir, "data", "session-cleanup.json"), JSON.stringify({ days: null, choices: Object.fromEntries(own.slice(0, 10).map((id, i) =>
    [`claude:${id}`, { at: now - i * 1000, finishedAtByte: statSync(files[apps.length + i]!).size }])) }));
  restart();
  assert.equal((await post("/api/session-cleanup", { days: 7 })).status, 200);
  const cleaned = await list(all);
  assert.deepEqual([cleaned.finished, cleaned.recent, cleaned.days], [[...own.slice(0, 10), ...old], own.slice(10), 7]);
});

test("an app's 200 ended sessions are each looked at once, as those beyond the cut are", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "app-sessions-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const looks: string[] = [], working = "app-0";
  const candidate = (id: string, lastWriteAt: number) => ({ id, lastWriteAt, look: async (accept: (folder: string) => boolean) => {
    const listed = accept("/repo"), runs = id === working;
    looks.push(`${id}${listed ? " listed" : ""}`);
    return listed || runs ? { listed, row: { id, title: id, folder: "/repo", lastWriteAt, replyRevision: 0, activity: { running: runs, status: runs ? "running" : "stopped" } } } : undefined;
  } });
  const candidates = [...Array.from({ length: 201 }, (_, i) => candidate(`app-${i}`, 1000 - i)), ...Array.from({ length: 40 }, (_, i) => candidate(`own-${i}`, 100 - i))];
  const none = { candidates: async () => ({ candidates: [] }) };
  const list = createSessionList({ claude: { candidates: async () => ({ candidates }) }, codex: none, antigravity: none } as any,
    new ConversationPins(dir), new ConversationNames(dir), new SessionCleanup(dir), async () => []);
  const { rows } = await list.sidebar(undefined, (_, id) => id.startsWith("app-"));
  assert.deepEqual(rows.map(({ id }) => id), [working, ...Array.from({ length: 29 }, (_, i) => `own-${i}`)]);
  assert.equal(looks.length, 242); // each once, and the working one again to list it
  assert.equal(looks.filter((look) => look.endsWith(" listed")).length, 30);
});
