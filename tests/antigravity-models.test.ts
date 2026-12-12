// agy's model list, against the stand-in `agy` (tests/agy-stand-in.ts) running as a one-shot command; no real agy runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { catalogOf, createAntigravityModels, type ModelWaits } from "../src/antigravity/antigravity-models.ts";
import { AntigravityKept } from "../src/store.ts";
import { HOLD, MODELS_LISTING, OBSERVED_MODELS_LISTING, type Spawn, standInAgy, USAGE_LISTING, USAGE_READING } from "./agy-stand-in.ts";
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

test("usage is null for a table, no valid group, another command's envelope (one with groups included), a failed exit, a timeout and a missing command, and logs identifiers only", async (t) => {
  const { dir, agy } = await setUp(t);
  const info = t.mock.method(console, "info", () => {});
  const cases: [string, () => void][] = [
    ["a table", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: "Gemini Models\tWeekly Limit Remaining\t99%\n" }); }],
    ["no valid group", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: usageEnvelope([{ name: "Gemini", buckets: [] }]) + "\n" }); }],
    ["another command's envelope", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: MODELS_LISTING + "\n" }); }],
    // Another command's envelope that carries usage groups is still not a usage reading.
    ["groups in another command's envelope", () => { agy.commands[USAGE_COMMAND] = () => ({ stdout: JSON.stringify({ ...JSON.parse(USAGE_LISTING),
      command: { ...JSON.parse(USAGE_LISTING).command, name: "models" } }) + "\n" }); }],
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
  assert.deepEqual(lines.map(({ at: _, event: __, ...line }) => line), [{ failed: "no envelope" }, { failed: "no envelope" }, { failed: "no envelope" }, { failed: "no envelope" },
    { failed: "exit code 1" }, { failed: "timeout" }, { failed: "spawn error" }, { groups: 2 }]);
  const logged = info.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.ok(!logged.includes("Gemini") && !logged.includes("Claude and GPT"));
});

// agy's entries as models and efforts.
const OBSERVED = JSON.parse(OBSERVED_MODELS_LISTING).command.data.models as { id: string; label: string }[];

test("the observed list splits into eight models: efforts in menu order, the effort + takes named, labels without the effort, the Orchestrator variants whole", () => {
  const catalog = catalogOf(OBSERVED);
  assert.deepEqual(catalog.models, [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], effort: "high" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], effort: "medium" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], effort: "high" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
    { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", efforts: [] },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"], effort: "low" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], effort: "low" },
  ]);
  // A model's named effort is the one a + with that model alone takes.
  for (const { id, effort } of catalog.models) assert.equal(catalog.change(id), effort === undefined ? id : catalog.entry(id, effort));
  // Every entry splits back to itself, and nothing outside agy's list comes out.
  for (const { id } of OBSERVED) {
    const parts = catalog.parts(id)!;
    assert.equal(catalog.entry(parts.model, parts.effort), id);
  }
  const produced = catalog.models.flatMap(({ id, efforts }) => efforts.length ? efforts.map((effort) => catalog.entry(id, effort)) : [catalog.entry(id)]);
  assert.deepEqual(produced.sort(), OBSERVED.map(({ id }) => id).sort());
  assert.deepEqual([catalog.parts("gemini-4-neon"), catalog.parts("gemini-4-neon-max"), catalog.entry("gemini-4-neon"),
    catalog.entry("gemini-4-carbon", "xhigh"), catalog.entry("gemini-pro-orchestrator", "high"), catalog.entry("gemini-9")],
    [undefined, undefined, undefined, undefined, undefined, undefined]);
});

test("a model change keeps the effort the new model has, else takes the first effort agy lists for it", () => {
  const catalog = catalogOf(OBSERVED);
  assert.equal(catalog.change("gemini-4-hydrogen", "xhigh"), "gemini-4-hydrogen-xhigh");
  // Carbon has no xhigh; agy lists medium first for it, and high first for Neon (not the menu's low).
  assert.equal(catalog.change("gemini-4-carbon", "xhigh"), "gemini-4-carbon-medium");
  assert.equal(catalog.change("gemini-4-neon"), "gemini-4-neon-high");
  assert.equal(catalog.change("claude-opus-5-5", "medium"), "claude-opus-5-5-medium");
  assert.equal(catalog.change("gemini-pro-orchestrator", "high"), "gemini-pro-orchestrator");
  assert.equal(catalog.change("gemini-9", "high"), undefined);
});

test("a choice becomes one of agy's entries by one rule for + and settings, else the refusal the screen shows", () => {
  const { choose } = catalogOf(OBSERVED);
  const NOT_MODEL = { refused: "Not one of Antigravity's models." }, NOT_EFFORT = { refused: "Not one of this Antigravity model's efforts." };
  // + : nothing is recorded, so a model alone takes the first effort agy lists for it.
  assert.deepEqual([choose({ model: "gemini-4-neon" }), choose({ model: "gemini-4-carbon", effort: "high" }),
    choose({ model: "gemini-pro-orchestrator" }), choose({ model: "gemini-4-carbon", effort: "xhigh" }),
    choose({ model: "gemini-pro-orchestrator", effort: "high" }), choose({ model: "gemini-4-neon-high" }),
    choose({ model: "gemini-9", effort: "high" })],
    [{ entry: "gemini-4-neon-high" }, { entry: "gemini-4-carbon-high" }, { entry: "gemini-pro-orchestrator" }, NOT_EFFORT,
      NOT_EFFORT, NOT_MODEL, NOT_MODEL]);
  // Settings: a model alone keeps the recorded effort when it has it, else takes the first effort agy lists; a recorded
  // entry agy does not list keeps no effort, though its id ends in one.
  const recorded = "gemini-4-neon-xhigh";
  assert.deepEqual([choose({ model: "gemini-4-hydrogen" }, recorded), choose({ model: "gemini-4-carbon" }, recorded),
    choose({ model: "gemini-pro-orchestrator" }, recorded), choose({ model: "gemini-4-neon" }, "gemini-9-xhigh"),
    choose({ model: "gemini-9" }, recorded)],
    [{ entry: "gemini-4-hydrogen-xhigh" }, { entry: "gemini-4-carbon-medium" }, { entry: "gemini-pro-orchestrator" },
      { entry: "gemini-4-neon-high" }, NOT_MODEL]);
  // An effort alone is that effort of the recorded model: first a model to apply it to, then one agy still lists.
  assert.deepEqual([choose({ effort: "low" }, recorded), choose({ effort: "max" }, "gemini-4-carbon-medium"),
    choose({ effort: "high" }, "gemini-pro-orchestrator"), choose({ effort: "high" }), choose({ effort: "low" }, "gemini-9-high")],
    [{ entry: "gemini-4-neon-low" }, NOT_EFFORT, NOT_EFFORT,
      { refused: "Choose an Antigravity model first: agy keeps the effort of its own model." },
      { refused: "Antigravity no longer lists this conversation's model. Choose a model first." }]);
});

test("a model id that is itself one of agy's entries keeps its suffixed entries as whole models, and a label naming another effort is kept", () => {
  const catalog = catalogOf([
    { id: "flash-high", label: "Flash (High)" }, { id: "flash", label: "Flash" }, { id: "flash-low", label: "Flash (Low)" },
    { id: "pro-max", label: "Pro (Fast)" }, { id: "pro-low", label: "Pro (Low)" }, { id: "solo-high", label: "solo-high" },
  ]);
  assert.deepEqual(catalog.models, [
    { id: "flash-high", label: "Flash (High)", efforts: [] }, { id: "flash", label: "Flash", efforts: [] },
    { id: "flash-low", label: "Flash (Low)", efforts: [] },
    { id: "pro", label: "Pro", efforts: ["low", "max"], effort: "max" }, { id: "solo", label: "solo-high", efforts: ["high"], effort: "high" },
  ]);
  assert.deepEqual([catalog.entry("flash"), catalog.entry("flash-high"), catalog.entry("flash", "high"), catalog.entry("pro", "max"),
    catalog.change("pro")], ["flash", "flash-high", undefined, "pro-max", "pro-max"]);
  assert.deepEqual(catalog.parts("flash-low"), { model: "flash-low" });
});

// The copy kept in the data folder (antigravity-kept.json), so that after a restart the screen answers at once.
const DAY = 24 * 60 * 60_000;
const savedGroups = JSON.parse(USAGE_LISTING).command.data.groups;
/** The data folder with `saved` as its kept file, and a new app's models over it. */
function restarted(dir: string, agy: { command: string }, saved: unknown) {
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "antigravity-kept.json"), typeof saved === "string" ? saved : JSON.stringify(saved));
  return createAntigravityModels({ command: agy.command, kept: new AntigravityKept(data) });
}

test("after a restart a saved list is an ordinary kept list: answered at once while one read runs, also after that read failed", async (t) => {
  const { dir, agy } = await setUp(t);
  const held: Spawn[] = [];
  agy.commands[COMMAND] = (spawn) => { held.push(spawn); return HOLD; };
  const savedList = [{ id: "gemini-3-pro-low", label: "Gemini 3 Pro (Low)" }];
  const list = restarted(dir, agy, { models: { at: Date.now() - 3 * 60 * 60_000, value: savedList } });
  assert.deepEqual(list.kept(), savedList);
  assert.deepEqual(await list.list(), savedList);
  await until(() => held.length === 1, "the one read");
  for (let page = 0; page < 20; page++) { assert.deepEqual(list.kept(), savedList); assert.deepEqual(await list.list(), savedList); }
  held[0].socket.write(JSON.stringify({ stdout: MODELS_LISTING + "\n", code: 0 }) + "\n");
  await until(() => list.kept().length === LISTED.length, "the new list");
  assert.deepEqual(await list.list(), LISTED);
  assert.equal(agy.spawns.length, 1);
  // The new list is saved for the next restart, with when it was read.
  const file = JSON.parse(readFileSync(join(dir, "data", "antigravity-kept.json"), "utf8"));
  assert.deepEqual(file.models.value, LISTED);
  assert.ok(Date.now() - file.models.at < 5_000);

  agy.commands[COMMAND] = () => ({ stdout: "", code: 1 });
  const failing = restarted(dir, agy, { models: { at: Date.now() - 60 * 60_000, value: savedList } });
  assert.deepEqual(await failing.list(), savedList);
  await until(() => agy.spawns.length === 2 && !agy.running(agy.spawns[1]), "the failed read");
  assert.deepEqual(await failing.list(), savedList);
});

test("a saved list or usage reading a day old, from the future, or of the wrong shape is not served, and the list waits for agy", async (t) => {
  const { dir, agy } = await setUp(t);
  for (const at of [Date.now() - DAY - 60_000, Date.now() + 60 * 60_000]) {
    const list = restarted(dir, agy, { models: { at, value: [{ id: "gemini-3-pro-low" }] }, usage: { at, value: savedGroups } });
    assert.deepEqual(list.kept(), []);
    assert.equal(list.savedUsage(), undefined);
    assert.deepEqual(await list.list(), LISTED);
  }
  for (const value of [{ id: "gemini-3-pro-low" }, [], [{ id: "has space" }], "gemini-3-pro-low"]) {
    const list = restarted(dir, agy, { models: { at: Date.now(), value }, usage: { at: Date.now(), value } });
    assert.deepEqual(list.kept(), []);
    assert.equal(list.savedUsage(), undefined);
  }
});

test("a corrupt, oversized or unreadable kept file is ignored and replaced by the next good read", async (t) => {
  const { dir, agy } = await setUp(t);
  const entry = { at: Date.now(), value: [{ id: "gemini-3-pro-low" }] };
  const big = JSON.stringify({ models: entry, padding: "x".repeat(300 * 1024) });
  for (const saved of ["{not json", "", "null", "[1,2]", JSON.stringify({ models: { value: entry.value } }), big]) {
    const list = restarted(dir, agy, saved);
    assert.deepEqual(list.kept(), []);
    assert.equal(list.savedUsage(), undefined);
    assert.deepEqual(await list.list(), LISTED);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "data", "antigravity-kept.json"), "utf8")).models.value, LISTED);
  // A folder where the file should be: nothing is kept or saved, and agy's list is still answered.
  const data = join(dir, "data2");
  mkdirSync(join(data, "antigravity-kept.json"), { recursive: true });
  const list = createAntigravityModels({ command: agy.command, kept: new AntigravityKept(data) });
  assert.deepEqual(await list.list(), LISTED);
  assert.ok(statSync(join(data, "antigravity-kept.json")).isDirectory());
});

test("a good usage reading is saved with only the windows the screen shows, and read back after a restart within a day", async (t) => {
  const { dir, agy } = await setUp(t);
  agy.commands[USAGE_COMMAND] = () => ({ stdout: usageEnvelope([
    { name: "Gemini Models", extra: "dropped", buckets: [
      { window: "weekly", remaining_fraction: 0.25, reset_time: "Mon, 14 Dec 2026 09:00:00 GMT", tokens: 7 },
      { window: "daily", remaining_fraction: 0.5 }, { window: "5h", remaining_fraction: 1, reset_time: "soon" }] },
  ]) + "\n" });
  const first = restarted(dir, agy, "");
  const reading = { groups: [{ name: "Gemini Models", windows: [
    { window: "weekly", usedPercent: 75, resetsAt: Date.parse("2026-12-14T09:00:00Z") }, { window: "5h", usedPercent: 0, resetsAt: null }] }] };
  assert.deepEqual(await first.usage(), reading);
  const file = JSON.parse(readFileSync(join(dir, "data", "antigravity-kept.json"), "utf8"));
  assert.deepEqual(Object.keys(file), ["usage"]);
  assert.deepEqual(file.usage.value, [{ name: "Gemini Models", buckets: [
    { window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-14T09:00:00.000Z" }, { window: "5h", remaining_fraction: 1 }] }]);
  const second = createAntigravityModels({ command: agy.command, kept: new AntigravityKept(join(dir, "data")) });
  assert.deepEqual(second.savedUsage(), { at: file.usage.at, value: reading });
  // A failed reading leaves the saved file as it was (usage.ts shows it as Unavailable, as any failed read).
  agy.commands[USAGE_COMMAND] = () => ({ stdout: "", code: 1 });
  assert.equal(await second.usage(), null);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "data", "antigravity-kept.json"), "utf8")).usage, file.usage);
  assert.equal(agy.spawns.length, 2);
});

test("a saved entry that is not served is left out of the next save, and a saved list stops being served a day after it was read by the wall clock", async (t) => {
  const { dir, agy } = await setUp(t);
  const old = { at: Date.now() - DAY - 60_000, value: savedGroups };
  const list = restarted(dir, agy, { models: { at: Date.now() - 60 * 60_000, value: [{ id: "has space" }] }, usage: old, junk: "x" });
  assert.equal(list.savedUsage(), undefined);
  assert.deepEqual(await list.list(), LISTED);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "data", "antigravity-kept.json"), "utf8"))), ["models"]);

  agy.commands[COMMAND] = () => HOLD;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const slept = restarted(dir, agy, { models: { at: start - 60 * 60_000, value: [{ id: "gemini-3-pro-low" }] } });
  assert.deepEqual(slept.kept().map((model) => model.id), ["gemini-3-pro-low"]);
  // The computer slept a day: the monotonic clock did not move, the wall clock did.
  t.mock.timers.setTime(start + DAY);
  assert.deepEqual(slept.kept(), []);
});

test("a usage run that answers as a conversation or a turn, also one that exits with an error, is a failed read, logged, and usage runs no more", async (t) => {
  for (const [answered, code] of [[{ conversation_id: "a9100099-0000-4000-8000-000000000099" }, 0], [{ num_turns: 1 }, 0], [{ num_turns: 2 }, 1]] as const) {
    const { dir, agy } = await setUp(t);
    const info = t.mock.method(console, "info", () => {});
    const listing = JSON.parse(USAGE_LISTING);
    agy.commands[USAGE_COMMAND] = () => ({ stdout: JSON.stringify({ ...listing, ...answered }) + "\n", code });
    const models = restarted(dir, agy, "");
    assert.equal(await models.usage(), null);
    assert.equal(await models.usage(), null);
    assert.equal(agy.spawns.length, 1);
    const lines = info.mock.calls.map((call) => JSON.parse(call.arguments[0] as string)).filter((line) => line.event === "antigravity-usage");
    assert.deepEqual(lines.map(({ event, failed, stopped }) => ({ event, failed, stopped })),
      [{ event: "antigravity-usage", failed: "answered as a conversation", stopped: "until restart" }]);
    assert.ok(!JSON.stringify(lines).includes("a9100099"));
    info.mock.restore();
  }
});
