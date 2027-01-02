// How Relay's server reaches the reading operations: the stream and who may call, over a made-up reading; then, over the app
// with its stand-ins, that reading changes nothing and is no visit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { relayRoutes, type Reading } from "../src/relay.ts";
import { base, claudeAgents, codexLines, inFolder, said, transcript, updateStream } from "./fixture.ts";
import { contents, everything, hour, world } from "./reading-world.ts";

const routes = (call: Reading["call"]) => relayRoutes([], {} as Parameters<typeof relayRoutes>[1], { operations: [{ name: "sessions.overview", description: "Reads.", inputSchema: { type: "object" } }], instructions: "How to read.", call });
const call = (operation: unknown, args: unknown = {}, headers = {}) => ({ method: "POST", body: JSON.stringify({ operation, arguments: args }), headers: { "Content-Type": "application/json", ...headers } });
const events = async (answer: Response) => (await answer.text()).trimEnd().split("\n").map((line) => JSON.parse(line));

test("a reading streams a sign of life at once and while it lasts, then its one answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let answer!: (value: { data: object }) => void, asked: unknown[] = [];
  const app = routes((...given) => { asked = given.slice(0, 2); return new Promise((done) => { answer = done; }); });
  const response = await app.request("/call", call("sessions.overview", { page: "2" }));
  assert.deepEqual([response.headers.get("content-type"), response.headers.get("access-control-allow-origin"), asked], ["application/x-ndjson", null, ["sessions.overview", { page: "2" }]]);
  const reader = response.body!.getReader(), next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal((await next()).type, "progress");
  t.mock.timers.tick(10_000);
  assert.equal((await next()).type, "progress");
  answer({ data: { complete: true } });
  assert.deepEqual(await next(), { type: "result", result: { data: { complete: true } } });
  assert.equal((await reader.read()).done, true);
  assert.match((await (await app.request("/manifest")).json()).instructions, /How to read\.$/);
  assert.ok((await (await app.request("/operations")).json()).operations.some(({ name }: any) => name === "sessions.overview"));
});

test("a call that goes wrong says so in a fixed sentence, and the log gets nothing of it", async (t) => {
  const logged = ["log", "warn", "error"].map((name) => t.mock.method(console, name as "log", () => {}));
  const last = async (init: RequestInit, answer: Reading["call"] = async () => ({ data: {} })) => (await events(await routes(answer).request("/call", init))).at(-1);
  assert.deepEqual(await last(call("sessions.overview"), async () => { throw new Error("secret words of /home/robin"); }), { type: "error", message: "Coding could not answer this now. Try again in a moment." });
  assert.deepEqual(await last(call("sessions.overview"), async () => ({ refused: "Not now." })), { type: "error", message: "Not now." });
  assert.match((await last(call("sessions.start"))).message, /^Unknown operation/);
  assert.match((await last(call("sessions.overview", []))).message, /^Expected/);
  assert.match((await last({ ...call(""), body: "not json" })).message, /^Expected/);
  assert.deepEqual(logged.map(({ mock }) => mock.callCount()), [0, 0, 0]);
});

test("no page in a browser may call, whatever it says of itself", async () => {
  let asked = 0;
  const app = routes(async () => { asked++; return { data: {} }; });
  for (const extra of [{ Origin: "https://relay.test" }, { Origin: "null" }, { Origin: base }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }])
    for (const operation of ["sessions.overview", "sessions.targets"]) assert.equal((await app.request("/call", call(operation, {}, extra))).status, 403, JSON.stringify(extra));
  assert.equal((await app.request("/call", call("sessions.overview", {}, { "Content-Type": "text/plain" }))).status, 415);
  assert.equal(asked, 0);
  await (await app.request("/call", call("sessions.overview", {}, { "Sec-Fetch-Mode": "cors" }))).text(); // as Relay's own server sends it
  assert.equal(asked, 1);
});

test("a reader that leaves ends the reading", async () => {
  let signal!: AbortSignal;
  const app = routes((_, __, given) => { signal = given; return new Promise(() => {}); });
  const reader = (await app.request("/call", call("sessions.overview"))).body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(signal.aborted, true);
});

test("reading sends, starts and changes nothing, and is no visit", async (t) => {
  const w = await world(t), { dir } = w, one = w.claude(w.repo, [["u", "Go"], ["a", "Shall I?"]], hour), codexId = randomUUID();
  transcript(dir, "codex", codexId, inFolder(codexLines(codexId), w.repo), Date.now() - hour);
  // The user was here, and left nine hours ago.
  await (await w.request("/api/graph")).text();
  const stream = (await w.app.request(`${base}/api/events`, { headers: { "Sec-Fetch-Site": "same-origin" } })).body!;
  await new Promise((done) => setTimeout(done, 50));
  await stream.cancel();
  await new Promise((done) => setTimeout(done, 50));
  t.mock.timers.tick(9 * hour);
  appendFileSync(one.file, JSON.stringify({ ...said("later", 0, "assistant", [{ type: "text", text: "Done. Shall I go on?" }]), cwd: w.repo, timestamp: new Date(Date.now() - hour).toISOString() }) + "\n");
  // Nothing of this state was seen by an open screen, so not even the app's own notes may change.
  const folders = ["data", "mailbox", "claude", "codex"].map((name) => join(dir, name)), before = folders.map(contents), visits = readFileSync(join(dir, "data", "visits.json"), "utf8");
  claudeAgents.ran();
  w.codex.calls.length = 0;
  const answers = await everything(w, [one.side, `codex:${codexId}`]);
  assert.ok(answers.length >= 4 && answers[0]!.includes("Shall I go on?"), answers.join("\n"));
  assert.deepEqual(folders.map(contents), before);
  assert.equal(readFileSync(join(dir, "data", "visits.json"), "utf8"), visits);
  assert.deepEqual(claudeAgents.ran().filter(({ args }: any) => args[0] !== "agents" && args[0] !== "--version"), []);
  assert.deepEqual(w.codex.calls.filter(({ method }) => /start|resume|steer|interrupt|archive|set|write/i.test(method)).map(({ method }) => method), []);
  assert.deepEqual([w.agy.spawns.length, w.agyModels.spawns.length, w.opencode.runs().length], [0, 0, 0]);
  assert.equal((await (await w.request("/api/graph")).json()).away, undefined, "nobody came back yet");
  // The next page that opens still gets the recap.
  await updateStream(w.app, t);
  await new Promise((done) => setTimeout(done, 50));
  await w.check();
  const { away } = await (await w.request("/api/graph")).json();
  assert.equal(away.to - away.from, 9 * hour);
  assert.ok(away.changed.some(({ conversation }: any) => conversation.id === one.id));
});
