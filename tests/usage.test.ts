import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountUsage } from "../src/usage.ts";
import { USAGE_LISTING, USAGE_READING as AGY_READING } from "./agy-stand-in.ts";
import { setup } from "./fixture.ts";

const AGY_USAGE = "--output-format json -p /usage";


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
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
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
  assert.deepEqual(await Promise.all([usage.read(), usage.read()]), [first, first]);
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
  for (let screen = 0; screen < 20; screen++) assert.equal((await read()).antigravity, null);
  assert.equal(runs(), 1);
  // A minute later one new read runs in the background, and a later read takes it.
  agyModels.commands[AGY_USAGE] = () => ({ stdout: USAGE_LISTING + "\n" });
  t.mock.timers.setTime(1_000_000 + 60_000);
  assert.equal((await read()).updating, true);
  for (let wait = 0; (await read()).updating; wait++) {
    assert.ok(wait < 500, "the new reading");
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.deepEqual((await read()).antigravity, AGY_READING);
  for (let screen = 0; screen < 20; screen++) await read();
  assert.equal(runs(), 2);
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
