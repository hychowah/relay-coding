import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountUsage } from "../src/usage.ts";
import { HOLD, USAGE_LISTING, USAGE_READING as AGY_READING } from "./agy-stand-in.ts";
import { setup } from "./fixture.ts";

const AGY_USAGE = "--output-format json -p /usage";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Reads until the reading is no longer updating (Antigravity's read, which no answer waits for, has ended). */
async function settled(read: () => Promise<any>) {
  for (let wait = 0; ; wait++) {
    const reading = await read();
    if (!reading.updating) return reading;
    assert.ok(wait < 500, "the reading to settle");
    await pause(20);
  }
}

test("weekly usage reads only the account windows and shares concurrent reads", async (t) => {
  const { request, dir, agyModels } = await setup(t);
  const codexCalls = join(dir, "codex-calls");
  writeFileSync(join(dir, "codex-cli"), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] !== "app-server") process.exit(1);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(codexCalls)}, method + "\\n");
  if (method === "initialized") return;
  const result = method === "initialize" ? { home: "private" } : { rateLimitsByLimitId: {
    codex: { primary: { windowDurationMins: 300, usedPercent: 12 }, secondary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: 1930000000 } }
  } };
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o755 });
  assert.equal((await request("/api/usage", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.ok(!existsSync(codexCalls));
  const read = async () => (await request("/api/usage", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const expected = { claude: { usedPercent: 0, resetsAt: Date.parse("2031-03-01T12:00:00Z") },
    codex: { usedPercent: 100, resetsAt: 1930000000000 }, antigravity: AGY_READING };
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual(first, second);
  assert.deepEqual([first.claude, first.codex], [expected.claude, expected.codex]);
  assert.deepEqual(await settled(read), expected);
  assert.deepEqual(agyModels.spawns.map((spawn) => spawn.argv), [["--output-format", "json", "-p", "/usage"]]);
  assert.deepEqual(readFileSync(codexCalls, "utf8").trimEnd().split("\n"), ["initialize", "initialized", "account/rateLimits/read"]);
  rmSync(join(dir, "codex-cli"));
  assert.deepEqual(await read(), expected);
});

test("a reading over a minute old answers at once while one new reading replaces it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let calls = 0, percent = 10, gate = Promise.resolve();
  const claude = async () => { calls++; await gate; return { usedPercent: percent, resetsAt: null }; };
  const usage = accountUsage({ claude, codex: async () => { throw new Error("Codex is not installed."); }, antigravity: async () => null });
  const first = { claude: { usedPercent: 10, resetsAt: null }, codex: null, antigravity: null };
  await Promise.all([usage.read(), usage.read()]);
  assert.deepEqual(await usage.read(), first);
  percent = 20;
  t.mock.timers.setTime(1_000_000 + 59_999);
  assert.deepEqual(await usage.read(), first);
  assert.equal(calls, 1);
  let release!: () => void;
  gate = new Promise((done) => { release = done; });
  t.mock.timers.setTime(1_000_000 + 60_000);
  assert.deepEqual(await Promise.all([usage.read(), usage.read()]), [{ ...first, updating: true }, { ...first, updating: true }]);
  assert.equal(calls, 2);
  release();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(await usage.read(), { claude: { usedPercent: 20, resetsAt: null }, codex: null, antigravity: null });
  assert.equal(calls, 2);
});

test("agy's usage runs at most once a minute however often the screens ask; a failed read is Unavailable (null) and waits for the next minute too", async (t) => {
  const { request, agyModels } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const runs = () => agyModels.spawns.filter((spawn) => spawn.argv.includes("/usage")).length;
  const read = async () => (await request("/api/usage")).json();
  agyModels.commands[AGY_USAGE] = () => ({ stdout: "", code: 1 });
  assert.equal((await settled(read)).antigravity, null);
  for (let screen = 0; screen < 20; screen++) assert.deepEqual([(await read()).antigravity, (await read()).updating], [null, undefined]);
  assert.equal(runs(), 1);
  // A minute later one new read runs in the background, and a later read takes it.
  agyModels.commands[AGY_USAGE] = () => ({ stdout: USAGE_LISTING + "\n" });
  t.mock.timers.setTime(1_000_000 + 60_000);
  assert.equal((await read()).updating, true);
  assert.deepEqual((await settled(read)).antigravity, AGY_READING);
  for (let screen = 0; screen < 20; screen++) await read();
  assert.equal(runs(), 2);
});

test("a held agy delays no reading: Claude Code and Codex answer at once with Antigravity pending and updating, and the next read after agy answers has its groups", async (t) => {
  const { request, agyModels } = await setup(t);
  const held: { socket: { write: (line: string) => void } }[] = [];
  agyModels.commands[AGY_USAGE] = (spawn) => { held.push(spawn); return HOLD; };
  const read = async () => (await request("/api/usage")).json();
  const started = performance.now();
  const first = await read();
  assert.ok(performance.now() - started < 5_000, "the first answer waits for no agy");
  assert.equal(first.claude?.usedPercent, 0);
  assert.deepEqual([first.codex, first.antigravity, first.updating], [null, { pending: true }, true]);
  for (let wait = 0; !held.length; wait++) { assert.ok(wait < 500, "agy's run"); await pause(20); }
  for (let screen = 0; screen < 10; screen++) assert.deepEqual([(await read()).antigravity, (await read()).updating], [{ pending: true }, true]);
  assert.equal(held.length, 1);
  held[0].socket.write(JSON.stringify({ stdout: USAGE_LISTING + "\n", code: 0 }) + "\n");
  const after = await settled(read);
  assert.deepEqual([after.claude, after.antigravity], [first.claude, AGY_READING]);
  assert.equal(held.length, 1);
});

test("each window says what it used since this server's oldest reading of it in the past 24 hours, at least an hour old", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const minutes = (count: number) => 1_000_000 + count * 60_000;
  let claude = 10, codex = { usedPercent: 50, resetsAt: 5_000 }, gemini = 3, hours = 40;
  const usage = accountUsage({ claude: async () => ({ usedPercent: claude, resetsAt: null }), codex: async () => codex,
    antigravity: async () => ({ groups: [{ name: "Gemini Models", windows: [{ window: "weekly", usedPercent: gemini, resetsAt: null },
      { window: "5h", usedPercent: hours, resetsAt: null }] }] }) });
  /** A new reading of every account at that minute. */
  const at = async (minute: number): Promise<any> => {
    t.mock.timers.setTime(minutes(minute));
    await usage.read();
    await new Promise((done) => setImmediate(done));
    return usage.read();
  };
  const first = await at(0);
  assert.deepEqual([first.claude, first.codex], [{ usedPercent: 10, resetsAt: null }, codex]);
  claude = 12;
  assert.equal((await at(30)).claude.dayPercent, undefined);
  claude = 15; codex = { usedPercent: 2, resetsAt: 9_000 }; gemini = 5; hours = 1;
  const hour = await at(61);
  // Codex reset since minute 0 (another reset time): no figure for it.
  assert.deepEqual([hour.claude, hour.codex], [{ usedPercent: 15, resetsAt: null, dayPercent: 5, daySince: minutes(0) }, { usedPercent: 2, resetsAt: 9_000 }]);
  assert.deepEqual(hour.antigravity.groups[0].windows, [{ window: "weekly", usedPercent: 5, resetsAt: null, dayPercent: 2, daySince: minutes(0) },
    { window: "5h", usedPercent: 1, resetsAt: null }]);
  // The oldest reading stays the one from minute 0 for a day; Codex's counts from its first reading after its reset.
  claude = 20; codex = { usedPercent: 6, resetsAt: 9_000 };
  const later = await at(23 * 60);
  assert.deepEqual([later.claude.dayPercent, later.claude.daySince, later.codex.dayPercent, later.codex.daySince], [10, minutes(0), 4, minutes(61)]);
  // Past 24 hours, minute 0 is dropped: minute 30 is the oldest.
  assert.deepEqual([(await at(24 * 60 + 20)).claude.dayPercent, (await at(24 * 60 + 21)).claude.daySince], [8, minutes(30)]);
  // Nothing an hour to 24 hours earlier: none.
  assert.equal((await at(60 * 60)).claude.dayPercent, undefined);
});

test("a reading of Antigravity over a minute old answers at once while one new reading runs, also while Claude Code and Codex are fresh", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let agyCalls = 0, release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const reading = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const usage = accountUsage({ claude: async () => null, codex: async () => null,
    antigravity: async () => { if (++agyCalls > 1) await gate; return reading; } });
  await usage.read();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: reading });
  t.mock.timers.setTime(1_000_000 + 60_000);
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: reading, updating: true });
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: reading, updating: true });
  assert.equal(agyCalls, 2);
  release();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: reading });
  assert.equal(agyCalls, 2);
});

test("a reading saved before a restart answers at once with when it was read while one new reading runs; one under five minutes old shows no time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  let agyCalls = 0, release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const saved = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const now = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 4, resetsAt: null }] }] };
  const usage = accountUsage({ claude: async () => null, codex: async () => null,
    antigravity: async () => { agyCalls++; await gate; return now; } }, { antigravity: { at: 10_000_000 - 3 * 60 * 60_000, value: saved } });
  for (let screen = 0; screen < 5; screen++)
    assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: { ...saved, readAt: 10_000_000 - 3 * 60 * 60_000 }, updating: true });
  assert.equal(agyCalls, 1);
  release();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: now });
  // Past a minute a new reading runs; until it ends the kept one shows without a time.
  const recent = accountUsage({ claude: async () => null, codex: async () => null, antigravity: () => new Promise(() => {}) },
    { antigravity: { at: 10_000_000 - 4 * 60_000, value: saved } });
  assert.deepEqual(await recent.read(), { claude: null, codex: null, antigravity: saved, updating: true });
});

test("the reads at server start run agy's list and usage once each, in the background, and Weekly usage after them starts none", async (t) => {
  const { app, request, agyModels } = await setup(t);
  agyModels.commands["--output-format=json models"] = () => HOLD;
  agyModels.commands[AGY_USAGE] = () => HOLD;
  const started = performance.now();
  app.warm();
  app.warm();
  assert.ok(performance.now() - started < 1_000, "the reads at start wait for nothing");
  for (let wait = 0; agyModels.spawns.length < 2; wait++) { assert.ok(wait < 500, "agy's runs"); await pause(20); }
  const usage = await (await request("/api/usage")).json();
  assert.deepEqual([usage.antigravity, usage.updating], [{ pending: true }, true]);
  await pause(200);
  assert.deepEqual(agyModels.spawns.map((spawn) => spawn.argv).sort(), [["--output-format", "json", "-p", "/usage"], ["--output-format=json", "models"]]);
});

test("the reads at server start run nothing when the saved list is under ten minutes old and the saved usage under a minute", async (t) => {
  const groups = JSON.parse(USAGE_LISTING).command.data.groups;
  const { app, request, agyModels } = await setup(t, (dir) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "antigravity-kept.json"), JSON.stringify({
      models: { at: Date.now() - 60_000, value: [{ id: "gemini-3-pro-low", label: "Gemini 3 Pro (Low)" }] },
      usage: { at: Date.now() - 30_000, value: groups } }));
    return [];
  });
  app.warm();
  const usage = await (await request("/api/usage")).json();
  assert.deepEqual([usage.antigravity, usage.updating], [AGY_READING, undefined]);
  await pause(300);
  assert.equal(agyModels.spawns.length, 0);
});

test("a reading saved before a restart gives way to Unavailable when the first read after the restart fails", async () => {
  const saved = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const usage = accountUsage({ claude: async () => null, codex: async () => null, antigravity: () => pause(100).then(() => null) },
    { antigravity: { at: Date.now() - 3 * 60 * 60_000, value: saved } });
  assert.equal((await usage.read()).antigravity?.hasOwnProperty("groups"), true);
  assert.deepEqual(await settled(() => usage.read()), { claude: null, codex: null, antigravity: null });
});

test("weekly usage still reports Claude Code when Codex is unavailable", async (t) => {
  const { request } = await setup(t);
  const result = await (await request("/api/usage")).json();
  assert.equal(result.claude?.usedPercent, 0);
  assert.equal(result.codex, null);
});

test("Codex weekly usage finds the user install when the service PATH omits it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coding-codex-path-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const serviceBin = join(dir, "service-bin"), userBin = join(dir, ".local", "bin");
  mkdirSync(serviceBin);
  mkdirSync(userBin, { recursive: true });
  const usage = new URL("../src/usage.ts", import.meta.url).href;
  const read = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { codexWeeklyUsage } from ${JSON.stringify(usage)};
    console.log(JSON.stringify(await codexWeeklyUsage("codex")));
  `], { env: { HOME: dir, PATH: serviceBin }, encoding: "utf8", timeout: 20_000 }));
  const standIn = (bin: string, usedPercent: number) => writeFileSync(join(bin, "codex"), `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
  if (method === "account/rateLimits/read") console.log(JSON.stringify({ id, result: {
    rateLimits: { secondary: { windowDurationMins: 10080, usedPercent: ${usedPercent} } }
  } }));
});
`, { mode: 0o755 });
  standIn(userBin, 42);
  assert.deepEqual(read(), { usedPercent: 42, resetsAt: null });
  standIn(serviceBin, 19);
  assert.deepEqual(read(), { usedPercent: 19, resetsAt: null });
});
