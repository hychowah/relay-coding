import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cliControl } from "../src/cli-control.ts";
import { UsageLog } from "../src/store.ts";
import { accountUsage, groupName, type GroupedUsage } from "../src/usage.ts";
import { HOLD, USAGE_LISTING, USAGE_READING as AGY_READING } from "./agy-stand-in.ts";
import { setup } from "./fixture.ts";

const AGY_USAGE = "--output-format json -p /usage";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** A data folder of the test's own. */
function dataFolder(t: { after: (done: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "coding-usage-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}
/** An empty usage log in a data folder of the test's own. */
const emptyLog = (t: { after: (done: () => void) => void }) => new UsageLog(dataFolder(t));
/** Antigravity's reading at `at` as the usage log's lines, as this server writes them. */
const agyLines = (at: number, reading: GroupedUsage) => reading.groups.flatMap((group) => group.windows.map((window) =>
  JSON.stringify({ at, account: "antigravity", group: group.name, window: window.window, usedPercent: window.usedPercent, resetsAt: window.resetsAt }) + "\n")).join("");
/** A usage log in a data folder of the test's own that holds Antigravity's reading from `at`. */
function agyLog(t: { after: (done: () => void) => void }, at: number, reading: GroupedUsage) {
  const dir = dataFolder(t);
  writeFileSync(join(dir, "usage-log.jsonl"), agyLines(at, reading));
  return new UsageLog(dir);
}
/** An answer without each account's `readAt`, for the tests that are not about it. */
const undated = (answer: any) => Object.fromEntries(Object.entries<any>(answer).map(([key, value]) => {
  if (!value || typeof value !== "object") return [key, value];
  const { readAt, ...reading } = value;
  return [key, reading];
}));
/** `accountUsage`, with undated answers. */
const undatedUsage = (...args: Parameters<typeof accountUsage>) => {
  const usage = accountUsage(...args);
  return { read: async (): Promise<any> => undated(await usage.read()) };
};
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
  const read = async () => undated(await (await request("/api/usage", { headers: { "Sec-Fetch-Site": "same-origin" } })).json());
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
  const usage = undatedUsage({ claude, codex: async () => { throw new Error("Codex is not installed."); }, antigravity: async () => null }, emptyLog(t));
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

test("a command killed at its deadline or for too much output ends the exchange without an answer", { timeout: 10_000 }, async (t) => {
  const command = join(dataFolder(t), "claude");
  // Both take the request and stay; the second first writes more than the 1 MiB an exchange may.
  for (const [writes, timeout] of [["", 300], ["head -c 2000000 /dev/zero | tr '\\0' x", 60_000]] as const) {
    writeFileSync(command, `#!/bin/sh\n${writes}\nexec sleep 30\n`, { mode: 0o755 });
    assert.equal(await cliControl(command, [], tmpdir(), {}, () => undefined, timeout), null);
  }
});

test("a read that never ends counts as failed after 20 s, is logged, holds back no other account, and the next one recovers", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const lines = t.mock.method(console, "info", () => {});
  const turn = () => new Promise((done) => setImmediate(done));
  let claude: () => Promise<any> = async () => ({ usedPercent: 10, resetsAt: null }), codexPercent = 1;
  const usage = accountUsage({ claude: () => claude(), codex: async () => ({ usedPercent: codexPercent++, resetsAt: null }),
    antigravity: async () => ({ groups: [] }) }, emptyLog(t));
  await usage.read();
  // Ten minutes later Claude Code's read hangs: its old reading stays, with when it was read, and Codex's is read as ever.
  claude = () => new Promise(() => {});
  t.mock.timers.setTime(1_000_000 + 600_000);
  const old = await usage.read();
  assert.deepEqual([old.claude, old.codex, old.updating],
    [{ usedPercent: 10, resetsAt: null, readAt: 1_000_000 }, { usedPercent: 1, resetsAt: null, readAt: 1_000_000 }, true]);
  await turn();
  const during = await usage.read();
  assert.deepEqual([during.claude?.readAt, during.codex, during.updating], [1_000_000, { usedPercent: 2, resetsAt: null, readAt: 1_600_000 }, true]);
  t.mock.timers.tick(19_999);
  await turn();
  assert.equal((await usage.read()).updating, true);
  assert.equal(lines.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await turn();
  const failed = await usage.read();
  assert.deepEqual([failed.claude, failed.codex, failed.updating], [null, { usedPercent: 2, resetsAt: null, readAt: 1_600_000 }, undefined]);
  assert.equal(lines.mock.callCount(), 1);
  const { event, account, failed: why } = JSON.parse(String(lines.mock.calls[0].arguments[0]));
  assert.deepEqual([event, account, why], ["usage-read", "claude", "did not end"]);
  // A minute after the failure one new read runs, and its answer shows.
  claude = async () => ({ usedPercent: 17, resetsAt: null });
  t.mock.timers.tick(60_000);
  await usage.read();
  await turn();
  assert.deepEqual((await usage.read()).claude, { usedPercent: 17, resetsAt: null, readAt: 1_680_000 });
  // A read that ends without a reading is logged as such.
  claude = async () => null;
  t.mock.timers.tick(60_000);
  await usage.read();
  await turn();
  assert.equal((await usage.read()).claude, null);
  assert.deepEqual(lines.mock.calls.slice(1).map((call) => { const { account, failed } = JSON.parse(String(call.arguments[0])); return [account, failed]; }),
    [["claude", "no reading"]]);
});

test("agy's usage runs at most once a minute however often the screens ask; a failed read is Unavailable (null) and waits for the next minute too", async (t) => {
  const { request, agyModels } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const runs = () => agyModels.spawns.filter((spawn) => spawn.argv.includes("/usage")).length;
  const read = async () => undated(await (await request("/api/usage")).json());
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
  const read = async () => undated(await (await request("/api/usage")).json());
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
  const usage = undatedUsage({ claude: async () => ({ usedPercent: claude, resetsAt: null }), codex: async () => codex,
    antigravity: async () => ({ groups: [{ name: "Gemini Models", windows: [{ window: "weekly", usedPercent: gemini, resetsAt: null },
      { window: "5h", usedPercent: hours, resetsAt: null }] }] }) }, emptyLog(t));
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

test("the past day's use counts from an early reset that keeps the reset time, and not from a dip of one point or a reset time a second off", async (t) => {
  const start = 1_800_000_000_000, resetsAt = start + 5 * 24 * 60 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let claude = { usedPercent: 20, resetsAt }, codex = { usedPercent: 28, resetsAt };
  const usage = undatedUsage({ claude: async () => claude, codex: async () => codex, antigravity: async () => null }, emptyLog(t));
  /** What Claude Code and Codex used in the past day, as [points, hours since], after a new reading at that hour. */
  const at = async (hour: number, claudeUsed: number, codexUsed: number, codexReset = resetsAt) => {
    claude = { usedPercent: claudeUsed, resetsAt }; codex = { usedPercent: codexUsed, resetsAt: codexReset };
    t.mock.timers.setTime(start + hour * 60 * 60_000);
    await usage.read();
    await new Promise((done) => setImmediate(done));
    const reading = await usage.read();
    return [reading.claude, reading.codex].map(({ dayPercent, daySince }) => dayPercent === undefined ? undefined : [dayPercent, (daySince - start) / (60 * 60_000)]);
  };
  await at(0, 20, 28);
  // Codex's figure dips by a point, as a rounded one does, and its reset time is a second off for one reading.
  assert.deepEqual(await at(10, 39, 27), [[19, 0], undefined]);
  assert.deepEqual(await at(11, 39, 30, resetsAt + 1_000), [[19, 0], [2, 0]]);
  // Claude Code resets early and keeps its reset time: nothing for an hour, then only what it used since.
  assert.deepEqual(await at(12, 0, 30), [undefined, [2, 0]]);
  assert.deepEqual(await at(12.5, 21, 30), [undefined, [2, 0]]);
  assert.deepEqual(await at(14, 25, 31), [[25, 12], [3, 0]]);
  // Another reset time is another window, also when more is used by then.
  assert.deepEqual(await at(15, 26, 40, resetsAt + 24 * 60 * 60_000), [[26, 12], undefined]);
});

test("a reading of Antigravity over a minute old answers at once while one new reading runs, also while Claude Code and Codex are fresh", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let agyCalls = 0, release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const reading = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const usage = undatedUsage({ claude: async () => null, codex: async () => null,
    antigravity: async () => { if (++agyCalls > 1) await gate; return reading; } }, emptyLog(t));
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

test("Antigravity's last reading in the usage log answers at once after a restart with when it was read while one new reading runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  let agyCalls = 0, release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const saved = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const now = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 4, resetsAt: null }] }] };
  const usage = accountUsage({ claude: async () => null, codex: async () => null,
    antigravity: async () => { agyCalls++; await gate; return now; } }, agyLog(t, 10_000_000 - 3 * 60 * 60_000, saved));
  for (let screen = 0; screen < 5; screen++)
    assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: { ...saved, readAt: 10_000_000 - 3 * 60 * 60_000 }, updating: true });
  assert.equal(agyCalls, 1);
  release();
  await new Promise((done) => setImmediate(done));
  // The logged reading is also the start of the new one's past day.
  assert.deepEqual(await usage.read(), { claude: null, codex: null, antigravity: { groups: [{ name: "Gemini Models", windows: [
    { ...now.groups[0].windows[0], dayPercent: 1, daySince: 10_000_000 - 3 * 60 * 60_000 }] }], readAt: 10_000_000 } });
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
  const usage = undated(await (await request("/api/usage")).json());
  assert.deepEqual([usage.antigravity, usage.updating], [{ pending: true }, true]);
  await pause(200);
  assert.deepEqual(agyModels.spawns.map((spawn) => spawn.argv).sort(), [["--output-format", "json", "-p", "/usage"], ["--output-format=json", "models"]]);
});

test("the reads at server start run nothing when the saved list is under ten minutes old and the logged usage under a minute", async (t) => {
  const { app, request, agyModels } = await setup(t, (dir) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "antigravity-kept.json"), JSON.stringify({
      models: { at: Date.now() - 60_000, value: [{ id: "gemini-3-pro-low", label: "Gemini 3 Pro (Low)" }] } }));
    writeFileSync(join(dir, "data", "usage-log.jsonl"), agyLines(Date.now() - 30_000, AGY_READING as GroupedUsage));
    return [];
  });
  app.warm();
  const usage = undated(await (await request("/api/usage")).json());
  assert.deepEqual([usage.antigravity, usage.updating], [AGY_READING, undefined]);
  await pause(300);
  assert.equal(agyModels.spawns.length, 0);
});

test("a logged reading from before a restart gives way to Unavailable when the first read after the restart fails", async (t) => {
  const saved = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null }] }] };
  const usage = undatedUsage({ claude: async () => null, codex: async () => null, antigravity: () => pause(100).then(() => null) },
    agyLog(t, Date.now() - 3 * 60 * 60_000, saved));
  assert.equal((await usage.read()).antigravity?.hasOwnProperty("groups"), true);
  assert.deepEqual(await settled(() => usage.read()), { claude: null, codex: null, antigravity: null });
});

test("every good reading is logged, one line per window with only what the screen shows, and a restart over the log keeps each weekly window's past day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000_000 });
  const dir = dataFolder(t);
  let claude: any = { usedPercent: 10, resetsAt: 5_000 }, codex: any = null;
  const agy = { groups: [{ name: "Gemini Models", windows: [{ window: "weekly" as const, usedPercent: 3, resetsAt: null },
    { window: "5h" as const, usedPercent: 40, resetsAt: 7_000 }] }] };
  const readers = { claude: async () => claude, codex: async () => codex, antigravity: async () => agy };
  const usage = undatedUsage(readers, new UsageLog(dir));
  await usage.read();
  await new Promise((done) => setImmediate(done));
  // A failed read (Codex here) is not logged. Each account's reading is appended when it ends.
  const lines = () => readFileSync(join(dir, "usage-log.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const accounts = ["claude", "codex", "antigravity"];
  assert.deepEqual(lines().sort((a, b) => accounts.indexOf(a.account) - accounts.indexOf(b.account)), [{ at: 10_000_000, account: "claude", window: "weekly", usedPercent: 10, resetsAt: 5_000 },
    { at: 10_000_000, account: "antigravity", group: "Gemini Models", window: "weekly", usedPercent: 3, resetsAt: null },
    { at: 10_000_000, account: "antigravity", group: "Gemini Models", window: "5h", usedPercent: 40, resetsAt: 7_000 }]);
  assert.equal(statSync(join(dir, "usage-log.jsonl")).mode & 0o777, 0o600);
  // Two hours later, after a restart, the new server compares with the logged readings; the 5h window gets no figure.
  t.mock.timers.setTime(10_000_000 + 2 * 60 * 60_000);
  claude = { usedPercent: 14, resetsAt: 5_000 }; codex = { usedPercent: 1, resetsAt: null };
  agy.groups[0].windows = [{ window: "weekly", usedPercent: 8, resetsAt: null }, { window: "5h", usedPercent: 50, resetsAt: 7_000 }];
  const restarted = undatedUsage(readers, new UsageLog(dir));
  const read = await settled(() => restarted.read());
  assert.deepEqual([read.claude, read.codex], [{ usedPercent: 14, resetsAt: 5_000, dayPercent: 4, daySince: 10_000_000 }, { usedPercent: 1, resetsAt: null }]);
  assert.deepEqual(read.antigravity.groups[0].windows, [{ window: "weekly", usedPercent: 8, resetsAt: null, dayPercent: 5, daySince: 10_000_000 },
    { window: "5h", usedPercent: 50, resetsAt: 7_000 }]);
  assert.equal(lines().length, 7);
});

test("logged rows over a day old, from the future or of another shape are not read back", async (t) => {
  const now = 100 * 60 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const dir = dataFolder(t);
  const row = (fields: object) => JSON.stringify({ at: now - 2 * 60 * 60_000, account: "claude", window: "weekly", usedPercent: 10, resetsAt: null, ...fields });
  writeFileSync(join(dir, "usage-log.jsonl"), [row({ at: now - 25 * 60 * 60_000 }), row({ at: now + 60_000 }), row({ account: "other" }),
    row({ window: "daily" }), row({ usedPercent: 101 }), row({ usedPercent: "10" }), row({ resetsAt: "soon" }), row({ group: 7 }), "[1]", "not json", ""].join("\n"));
  const usage = undatedUsage({ claude: async () => ({ usedPercent: 20, resetsAt: null }), codex: async () => null, antigravity: async () => null }, new UsageLog(dir));
  assert.deepEqual((await usage.read()).claude, { usedPercent: 20, resetsAt: null });
  // Malformed Antigravity rows under a day old do not stand in, nor does a well-formed one over a day old.
  const agyRow = (fields: object) => row({ account: "antigravity", group: "Gemini Models", ...fields });
  const malformed = dataFolder(t);
  writeFileSync(join(malformed, "usage-log.jsonl"), [agyRow({ group: 7 }), agyRow({ resetsAt: "soon" }), agyRow({ usedPercent: 101 }),
    agyRow({ usedPercent: "3" }), agyRow({ window: "daily" }), agyRow({ group: "Gemini\nModels" }), agyRow({ group: "x".repeat(101) }),
    agyRow({ group: " Gemini" }), agyRow({ group: "" }), agyRow({ group: undefined })].join("\n") + "\n");
  const unread = undatedUsage({ claude: async () => null, codex: async () => null, antigravity: () => new Promise(() => {}) }, new UsageLog(malformed));
  assert.deepEqual((await unread.read()).antigravity, { pending: true });
  // The stand-in keeps the first ten groups, a name of 100 characters (or one agy's cut after a space left at 99),
  // and the first row of each window.
  const many = dataFolder(t);
  const cut = groupName("x".repeat(99) + " yy");
  assert.equal(cut, "x".repeat(99));
  writeFileSync(join(many, "usage-log.jsonl"), [...Array.from({ length: 11 }, (_, n) => agyRow({ group: n === 0 ? "x".repeat(100) : n === 1 ? cut : `Group ${n}` })),
    agyRow({ group: "Group 2", usedPercent: 50 })].join("\n") + "\n");
  const capped: any = await undatedUsage({ claude: async () => null, codex: async () => null, antigravity: () => new Promise(() => {}) }, new UsageLog(many)).read();
  assert.deepEqual(capped.antigravity.groups.map((group: any) => group.name), ["x".repeat(100), cut, ...Array.from({ length: 8 }, (_, n) => `Group ${n + 2}`)]);
  assert.deepEqual(capped.antigravity.groups[2].windows, [{ window: "weekly", usedPercent: 10, resetsAt: null }]);
  const old = undatedUsage({ claude: async () => null, codex: async () => null, antigravity: () => new Promise(() => {}) },
    agyLog(t, now - 25 * 60 * 60_000, { groups: [{ name: "Gemini Models", windows: [{ window: "weekly", usedPercent: 3, resetsAt: null }] }] }));
  assert.deepEqual((await old.read()).antigravity, { pending: true });
});

test("the usage log reads back rows in order from its last 4 MiB only, skips a line cut short and starts the next append on a new line", (t) => {
  const dir = dataFolder(t), file = join(dir, "usage-log.jsonl");
  assert.deepEqual(new UsageLog(dir).since(0), []);
  writeFileSync(file, JSON.stringify({ at: 1, old: "x".repeat(5 * 1024 * 1024) }) + "\n" + JSON.stringify({ at: 2 }) + "\n" + JSON.stringify({ at: 3 }) + "\n{\"at\":4,\"cut");
  const log = new UsageLog(dir);
  assert.deepEqual(log.since(0), [{ at: 2 }, { at: 3 }]);
  assert.deepEqual(log.since(3), [{ at: 3 }]);
  log.append([{ at: 5 }, { at: 6 }]);
  assert.deepEqual(log.since(0), [{ at: 2 }, { at: 3 }, { at: 5 }, { at: 6 }]);
  appendFileSync(file, "\n");
  assert.deepEqual(new UsageLog(dir).since(0).map((row) => row.at), [2, 3, 5, 6]);
  // A folder where the file should be: nothing is read, and an append is skipped.
  const other = dataFolder(t);
  mkdirSync(join(other, "usage-log.jsonl"));
  const blocked = new UsageLog(other);
  blocked.append([{ at: 1 }]);
  assert.deepEqual(blocked.since(0), []);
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
