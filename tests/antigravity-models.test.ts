// agy's model list, against the stand-in `agy` (tests/agy-stand-in.ts) running as a one-shot command; no real agy runs.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAntigravityModels, type ModelWaits } from "../src/antigravity/antigravity-models.ts";
import { HOLD, MODELS_LISTING, standInAgy, USAGE_LISTING, USAGE_READING } from "./agy-stand-in.ts";
import { antigravityStore } from "./fixture.ts";

const COMMAND = "--output-format=json models";
const LISTED = JSON.parse(MODELS_LISTING).command.data.models;
const NOT_LISTED = /^Error: Antigravity's models could not be listed\.$/;

// The folder's name holds a space and shell syntax, so the command runs only when no shell reads its path.
async function setUp(t: { after: (fn: () => unknown) => void }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy models $(false) ")));
  const agy = await standInAgy(t, dir, antigravityStore(join(dir, "antigravity")));
  t.after(async () => { await Promise.all(agy.spawns.map((spawn) => spawn.exited)); rmSync(dir, { recursive: true, force: true }); });
  const models = (waits?: ModelWaits) => createAntigravityModels({ command: agy.command, waits });
  /** Prints `stdout` (one line per entry) and exits with `code`. */
  const prints = (lines: string[], code = 0) => { agy.commands[COMMAND] = () => ({ stdout: lines.join("\n") + "\n", code }); };
  return { dir, agy, models, prints };
}
const envelope = (models: unknown) => JSON.stringify({ conversation_id: "", status: "SUCCESS", command: { name: "models", data: { models } } });
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(ready: () => unknown, what: string) {
  for (const end = Date.now() + 5_000; !ready();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}

test("the list runs agy with exactly its argument list and no shell, in the home folder, with agy acp's environment", async (t) => {
  const { agy, models } = await setUp(t);
  const settings = { PORT: "4000", CODING_DATA_DIR: "/srv/app-data", INVOCATION_ID: "unit", SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22", KEPT: "yes" };
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  assert.deepEqual(await models().list(), LISTED);
  assert.equal(agy.spawns.length, 1);
  const [spawn] = agy.spawns;
  assert.deepEqual(spawn.argv, ["--output-format=json", "models"]);
  assert.equal(spawn.cwd, homedir());
  assert.ok(spawn.env.PATH!.endsWith(`:${join(homedir(), ".local", "bin")}`));
  assert.ok(!spawn.env.PATH!.split(":").some((folder) => folder.endsWith("/node_modules/.bin")));
  // This app's own settings and its launcher's markers stay out; nothing is set for agy's sign-in.
  assert.deepEqual([spawn.env.PORT, spawn.env.CODING_DATA_DIR, spawn.env.INVOCATION_ID], [null, null, null]);
  assert.deepEqual([spawn.env.SSH_CONNECTION, spawn.env.KEPT, spawn.env.GEMINI_FORCE_FILE_STORAGE], [settings.SSH_CONNECTION, "yes", null]);
});

test("the list keeps agy's order, bounds labels, falls back to the id, drops bad and repeated ids, and skips a progress line", async (t) => {
  const { models, prints } = await setUp(t);
  const long = "Gemini\n 9 " + "x".repeat(300);
  prints(["Fetching available models...", envelope([
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
    { id: "gemini-9-future" },
    { id: "gemini-3.7-flash-high", label: long },
    { id: "-leading" }, { id: "has space" }, { id: "x".repeat(129) }, { id: "" }, { id: 7 }, null,
    { id: "gpt-oss-120b-medium", label: "Repeated" },
    { id: "models/claude_4.6", label: "  " },
  ])]);
  assert.deepEqual(await models().list(), [
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
    { id: "gemini-9-future", label: "gemini-9-future" },
    { id: "gemini-3.7-flash-high", label: ("Gemini 9 " + "x".repeat(300)).slice(0, 200) },
    { id: "models/claude_4.6", label: "models/claude_4.6" },
  ]);
});

test("a table, an empty or invalid list, a failed exit, a timeout and a missing or empty command reject the list, and nothing is kept", async (t) => {
  const { dir, agy, models, prints } = await setUp(t);
  const cases: [string, () => void][] = [
    ["a table", () => prints(["Fetching available models...", "gemini-3.7-flash-high\tGemini 3.7 Flash (High)"])],
    ["an empty list", () => prints([envelope([])])],
    ["no valid entry", () => prints([envelope([{ id: "has space" }])])],
    ["another command's envelope", () => prints([JSON.stringify({ command: { name: "usage", data: { models: LISTED } } })])],
    ["a failed exit", () => prints([MODELS_LISTING], 1)],
    ["a timeout", () => { agy.commands[COMMAND] = () => HOLD; }],
  ];
  for (const [what, set] of cases) {
    set();
    const list = models({ timeout: 2_000, fresh: 60_000, retry: 60_000 });
    await assert.rejects(list.list(), NOT_LISTED, what);
    assert.deepEqual(list.kept(), [], what);
  }
  assert.equal(agy.spawns.length, cases.length);
  for (const command of [join(dir, "missing"), ""]) {
    const missing = createAntigravityModels({ command });
    assert.deepEqual(missing.kept(), [], command);
    await assert.rejects(missing.list(), NOT_LISTED, command);
  }
});

test("the first list waits for agy, and a list read within the fresh time is answered without a new run", async (t) => {
  const { agy, models } = await setUp(t);
  const list = models({ timeout: 5_000, fresh: 60_000, retry: 60_000 });
  assert.deepEqual(list.kept(), []);
  assert.deepEqual(await list.list(), LISTED);
  assert.deepEqual(await list.list(), LISTED);
  assert.deepEqual(list.kept(), LISTED);
  await pause(200);
  assert.equal(agy.spawns.length, 1);
});

test("an older list is answered at once while exactly one new read runs, which then replaces it", async (t) => {
  const { agy, models, prints } = await setUp(t);
  const list = models({ timeout: 5_000, fresh: 300, retry: 60_000 });
  assert.deepEqual(await list.list(), LISTED);
  await pause(400);
  const changed = [{ id: "gemini-4-pro-low", label: "Gemini 4 Pro (Low)" }];
  prints([envelope(changed)]);
  assert.deepEqual(await list.list(), LISTED);
  assert.deepEqual(list.kept(), LISTED);
  assert.deepEqual(await list.list(), LISTED);
  await until(() => list.kept()[0]?.id === "gemini-4-pro-low", "the new read");
  assert.deepEqual(await list.list(), changed);
  await pause(200);
  assert.equal(agy.spawns.length, 2);
});

test("an older list is still answered after its new read failed, with no new read for the retry time", async (t) => {
  const { agy, models, prints } = await setUp(t);
  const list = models({ timeout: 5_000, fresh: 300, retry: 60_000 });
  assert.deepEqual(await list.list(), LISTED);
  await pause(400);
  prints([], 1);
  assert.deepEqual(await list.list(), LISTED);
  await until(() => agy.spawns.length === 2 && !agy.running(agy.spawns[1]), "the failed read");
  for (let page = 0; page < 20; page++) { assert.deepEqual(list.kept(), LISTED); assert.deepEqual(await list.list(), LISTED); }
  await pause(200);
  assert.equal(agy.spawns.length, 2);
});

test("two concurrent lists make one run", async (t) => {
  const { agy, models } = await setUp(t);
  const list = models();
  assert.deepEqual(await Promise.all([list.list(), list.list()]), [LISTED, LISTED]);
  await pause(200);
  assert.equal(agy.spawns.length, 1);
});

test("a page or the + form opened many times in a row starts one run", async (t) => {
  const { agy, models } = await setUp(t);
  const list = models();
  const opened: Promise<unknown>[] = [];
  for (let page = 0; page < 50; page++) { list.kept(); opened.push(list.list()); }
  await Promise.all(opened);
  for (let page = 0; page < 50; page++) { assert.deepEqual(list.kept(), LISTED); await list.list(); }
  await pause(200);
  assert.equal(agy.spawns.length, 1);
});

test("after a failed read no new read starts for the retry time, and kept answers [] before a good read", async (t) => {
  const { agy, models, prints } = await setUp(t);
  const list = models({ timeout: 5_000, fresh: 60_000, retry: 400 });
  prints([], 1);
  await assert.rejects(list.list(), NOT_LISTED);
  prints([MODELS_LISTING]);
  for (let page = 0; page < 20; page++) { assert.deepEqual(list.kept(), []); await assert.rejects(list.list(), NOT_LISTED); }
  await pause(200);
  assert.equal(agy.spawns.length, 1);
  await pause(300);
  assert.deepEqual(await list.list(), LISTED);
  assert.equal(agy.spawns.length, 2);
});

test("each read logs one identifier-only line: how many models it read, or why it failed, never agy's output", async (t) => {
  const { dir, agy, models, prints } = await setUp(t);
  const info = t.mock.method(console, "info", () => {});
  const lines = () => info.mock.calls.map((call) => JSON.parse(call.arguments[0] as string)).filter((line) => line.event === "antigravity-models");
  const read = async (list = models({ timeout: 300, fresh: 60_000, retry: 60_000 })) => { await list.list().catch(() => {}); };
  await read();
  prints(["gemini-3.7-flash-high\tGemini 3.7 Flash (High)"]);
  await read();
  prints([MODELS_LISTING], 3);
  await read();
  prints(["x".repeat(1024 * 1024 + 1)]);
  await read();
  agy.commands[COMMAND] = () => HOLD;
  await read();
  await read(createAntigravityModels({ command: join(dir, "missing") }));
  await read(createAntigravityModels({ command: "" }));
  assert.deepEqual(lines().map(({ at, ...line }) => { assert.ok(!Number.isNaN(Date.parse(at))); return line; }), [
    { event: "antigravity-models", models: 3 },
    { event: "antigravity-models", failed: "no envelope" },
    { event: "antigravity-models", failed: "exit code 3" },
    { event: "antigravity-models", failed: "output too large" },
    { event: "antigravity-models", failed: "timeout" },
    { event: "antigravity-models", failed: "spawn error" },
    { event: "antigravity-models", failed: "spawn error" },
  ]);
  const logged = info.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  for (const { id, label } of LISTED) assert.ok(!logged.includes(id) && !logged.includes(label));
});

// agy's account usage: the same runner, its own command line and envelope.
const antigravityUsage = (command: string, timeout = 15_000) => createAntigravityModels({ command, waits: { timeout, fresh: 60_000, retry: 60_000 } }).usage();
const USAGE_COMMAND = "--output-format json -p /usage";
const usageEnvelope = (groups: unknown) => JSON.stringify({ conversation_id: "", status: "SUCCESS", command: { name: "usage", data: { groups } } });

test("usage runs agy's /usage with exactly its argument list and no shell, in the home folder, with agy acp's environment, and reads its groups", async (t) => {
  const { agy } = await setUp(t);
  const settings = { PORT: "4000", CODING_DATA_DIR: "/srv/app-data", INVOCATION_ID: "unit" };
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  assert.deepEqual(await antigravityUsage(agy.command), USAGE_READING);
  const [spawn] = agy.spawns;
  assert.deepEqual(spawn.argv, ["--output-format", "json", "-p", "/usage"]);
  assert.equal(spawn.cwd, homedir());
  assert.ok(spawn.env.PATH!.endsWith(`:${join(homedir(), ".local", "bin")}`));
  assert.deepEqual([spawn.env.PORT, spawn.env.CODING_DATA_DIR, spawn.env.INVOCATION_ID, spawn.env.GEMINI_FORCE_FILE_STORAGE], [null, null, null, null]);
});

test("usage keeps only weekly and 5h windows with a fraction from 0 to 1, a reset time that is a date, the first of each, and the first group of each one-line bounded name", async (t) => {
  const { agy } = await setUp(t);
  const bucket = (window: unknown, remaining_fraction: unknown, reset_time?: unknown) => ({ id: "x", name: "Limit", window, remaining_fraction, reset_time });
  agy.commands[USAGE_COMMAND] = () => ({ stdout: ["Checking usage...", usageEnvelope([
    { name: "Gemini\nModels", buckets: [bucket("weekly", 0.25, "not a date"), bucket("weekly", 0.1), bucket("5h", 1.5), bucket("5h", -0.1),
      bucket("5h", "0.5"), bucket("daily", 0.5), bucket("5h", 0.5, 1930000000), bucket("5h", 0.2)] },
    { name: "x".repeat(300), buckets: [bucket("5h", 0, "2026-12-12T07:55:06Z")] },
    { name: "Gemini Models", buckets: [bucket("weekly", 0.9)] }, { name: "  ", buckets: [bucket("weekly", 0.5)] }, { name: 7, buckets: [bucket("weekly", 0.5)] },
    { name: "No windows", buckets: [bucket("monthly", 0.5)] }, { name: "No buckets" }, null,
  ])].join("\n") + "\n" });
  assert.deepEqual(await antigravityUsage(agy.command), { groups: [
    { name: "Gemini Models", windows: [{ window: "weekly", usedPercent: 75, resetsAt: null }, { window: "5h", usedPercent: 50, resetsAt: null }] },
    { name: "x".repeat(100), windows: [{ window: "5h", usedPercent: 100, resetsAt: Date.parse("2026-12-12T07:55:06Z") }] },
  ] });
});

test("usage is null for a table, no valid group, another command's envelope, a failed exit, a timeout and a missing command, and logs identifiers only", async (t) => {
  const { dir, agy } = await setUp(t);
  const info = t.mock.method(console, "info", () => {});
  const cases: [string, () => void][] = [
    ["a table", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: "Gemini Models\tWeekly Limit Remaining\t99%\n" }); }],
    ["no valid group", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: usageEnvelope([{ name: "Gemini", buckets: [] }]) + "\n" }); }],
    ["another command's envelope", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: MODELS_LISTING + "\n" }); }],
    ["a failed exit", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: USAGE_LISTING + "\n", code: 1 }); }],
    ["a timeout", () => { agy.commands[USAGE_COMMAND] = () => HOLD; }],
  ];
  for (const [what, set] of cases) {
    set();
    assert.equal(await antigravityUsage(agy.command, 1_000), null, what);
  }
  assert.equal(await antigravityUsage(join(dir, "missing")), null);
  agy.commands[USAGE_COMMAND] = () => ({ stdout: USAGE_LISTING + "\n" });
  assert.deepEqual(await antigravityUsage(agy.command), USAGE_READING);
  const lines = info.mock.calls.map((call) => JSON.parse(call.arguments[0] as string)).filter((line) => line.event === "antigravity-usage");
  assert.deepEqual(lines.map(({ at: _, event: __, ...line }) => line), [{ failed: "no envelope" }, { failed: "no envelope" }, { failed: "no envelope" },
    { failed: "exit code 1" }, { failed: "timeout" }, { failed: "spawn error" }, { groups: 2 }]);
  const logged = info.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.ok(!logged.includes("Gemini") && !logged.includes("Claude and GPT"));
});
