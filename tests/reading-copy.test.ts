// The trial's reading copy: what its server lets in, and its start and stop as real processes of its own, over the app with
// its stand-ins. The app answers on a port of the test's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { createCodingHistory, type Source } from "../src/coding-history.ts";
import { appSource, readingCopy } from "../src/reading-copy.ts";
import { base, claudeAgents, claudeLines, codexLines, gitTarget, inFolder, said, setup, transcript, updateStream } from "./fixture.ts";
import { contents, everything, hour, refused, world } from "./reading-world.ts";

const HOST = "127.0.0.1:3273", at = (path: string) => `http://${HOST}${path}`;
const empty = { projects: [], quiet: [], workspaces: [], forYou: { decisions: [], count: 0 } };
const source = (change: Partial<Source> = {}): Source => ({ graph: async () => empty as any, hidden: () => [], conversation: async () => undefined, history: async () => undefined, ...change });
const copy = (change?: Partial<Source>) => readingCopy({ hosts: [HOST], mark: "m", source: () => source(change) });
const call = (operation: unknown, args: unknown = {}, headers = {}) => ({ method: "POST", body: JSON.stringify({ operation, arguments: args }), headers: { "Content-Type": "application/json", ...headers } });
const events = async (answer: Response) => (await answer.text()).trimEnd().split("\n").map((line) => JSON.parse(line));

test("the copy has three routes, for Relay's server and for no page in a browser", async () => {
  const app = copy(), manifest = await (await app.request(at("/_relay/manifest"), { headers: { "Sec-Fetch-Mode": "cors" } })).json();
  assert.deepEqual([manifest.version, manifest.id, manifest.name, manifest.view], [2, "coding", "Coding sessions", { path: "/_relay/view" }]);
  assert.deepEqual((await (await app.request(at("/_relay/operations"))).json()).operations.map(({ name }: any) => name), ["sessions.overview", "sessions.messages"]);
  const answer = await app.request(at("/_relay/call"), call("sessions.overview"));
  assert.deepEqual([answer.headers.get("content-type"), answer.headers.get("access-control-allow-origin")], ["application/x-ndjson", null]);
  const [progress, result, ...more] = await events(answer);
  assert.deepEqual([progress.type, result.type, result.result.data.needsYou, result.result.data.complete, more], ["progress", "result", 0, true, []]);

  for (const path of ["/", "/_relay/view?token=x", "/api/graph", "/api/version", "/api/conversations/claude/x", "/view/main.js"]) assert.equal((await app.request(at(path))).status, 404, path);
  for (const path of ["/_relay/manifest", "/_relay/operations", "/_relay/call"]) {
    const init = path.endsWith("call") ? call("sessions.overview") : { headers: {} };
    for (const extra of [{ Origin: "https://relay.test" }, { Origin: "null" }, { Origin: `http://${HOST}` }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }] as Record<string, string>[])
      assert.equal((await app.request(at(path), { ...init, headers: { ...init.headers, ...extra } })).status, 403, JSON.stringify(extra));
    for (const host of ["evil.example", "127.0.0.1:3263", "127.0.0.1"]) assert.equal((await app.request(at(path), { ...init, headers: { ...init.headers, Host: host } })).status, 421, host);
  }
  assert.equal((await app.request(at("/_relay/call"), call("sessions.overview", {}, { "Content-Type": "text/plain" }))).status, 415);
  assert.equal((await app.request(at("/_relay/call"), call("x".repeat(20_000)))).status, 413);
});

test("a call that goes wrong says so in a fixed sentence", async () => {
  const message = async (init: RequestInit, change?: Partial<Source>) => { const found = await events(await copy(change).request(at("/_relay/call"), init)); assert.equal(found.length, 2); return found[1].type === "error" ? found[1].message : found[1]; };
  assert.match(await message(call("sessions.start")), /^Unknown operation/);
  assert.match(await message(call("sessions.overview", [])), /^Expected/);
  assert.match(await message({ ...call(""), body: "not json" }), /^Expected/);
  assert.equal(await message(call("sessions.overview"), { graph: async () => { throw new Error("secret words of /home/robin"); } }), "Coding's reading copy could not answer this.");
});

test("a reader that leaves ends the reading", async () => {
  let signal!: AbortSignal;
  const app = readingCopy({ hosts: [HOST], mark: "m", source: (given) => { signal = given; return source({ graph: () => new Promise(() => {}) }); } });
  const reader = (await app.request(at("/_relay/call"), call("sessions.overview"))).body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"progress"/);
  await reader.cancel();
  assert.equal(signal.aborted, true);
});

/** What the copy itself reads with. */
const copySource = async (request: (path: string) => Promise<Response>, dataDir: string) => appSource({ app: base, dataDir, version: (await (await request("/api/version")).json()).version,
  get: (url, init) => { assert.equal(init.method ?? "GET", "GET"); return request(url.slice(base.length)); } });

test("reading sends, starts and changes nothing, asks only for what an open screen reads, and is no visit", async (t) => {
  const w = await world(t, copySource), { dir } = w, one = w.claude(w.repo, [["u", "Go"], ["a", "Shall I?"]], hour), codexId = randomUUID();
  transcript(dir, "codex", codexId, inFolder(codexLines(codexId), w.repo), Date.now() - hour);
  // The user was here, and left nine hours ago.
  await (await w.request("/api/graph")).text();
  const stream = (await w.app.request(`${base}/api/events`, { headers: { "Sec-Fetch-Site": "same-origin" } })).body!;
  await new Promise((done) => setTimeout(done, 50));
  await stream.cancel();
  await new Promise((done) => setTimeout(done, 50));
  t.mock.timers.tick(9 * hour);
  appendFileSync(one.file, JSON.stringify({ ...said("later", 0, "assistant", [{ type: "text", text: "Done. Shall I go on?" }]), cwd: w.repo, timestamp: new Date(Date.now() - hour).toISOString() }) + "\n");
  const round = () => everything(w, [one.side, `codex:${codexId}`]);
  await round(); // the app's own notes for this state, as for an open screen
  const folders = ["data", "mailbox", "claude", "codex"].map((name) => join(dir, name)), before = folders.map(contents), visits = readFileSync(join(dir, "data", "visits.json"), "utf8");
  claudeAgents.ran();
  w.codex.calls.length = 0; w.asked.length = 0;
  await round();
  assert.deepEqual(folders.map(contents), before);
  assert.equal(readFileSync(join(dir, "data", "visits.json"), "utf8"), visits);
  assert.ok(w.asked.length > 4 && w.asked.every((path) => /^\/api\/(?:graph|version|conversations\/(?:claude|codex)\/[\w-]+(?:\/history\?before=\d+)?)$/.test(path)), w.asked.join());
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

test("an app that is another build, or answers without what is needed, answers nothing here", async (t) => {
  const w = await world(t, copySource), { version } = await (await w.request("/api/version")).json(), dataDir = join(w.dir, "data");
  const over = (fields: object) => createCodingHistory(appSource({ app: base, dataDir, version, get: (url, init) => w.request(url, init), ...fields })).call("sessions.overview", {});
  await over({});
  await refused(over({ version: "another" }), /another version/);
  for (const graph of [{}, { projects: [], quiet: [], workspaces: [] }, []]) await refused(over({ get: (url: string, init: RequestInit) => url.endsWith("/graph") ? Response.json(graph) : w.request(url, init) }), /another version/);
  for (const get of [() => { throw new Error("/home/robin"); }, () => new Response("/home/robin", { status: 502 }), () => new Response("<html>")]) await refused(over({ get }), /^Coding does not answer now\./);
  await refused(over({ dataDir: join(w.dir, "nowhere") }), /which workspaces are hidden/);
});

test("one command starts the copy and one stops it, and it writes only its own run file", { timeout: 60_000 }, async (t) => {
  const app = await setup(t, (dir) => [gitTarget(dir)]), { dir } = app, id = randomUUID(), own = join(dir, "own"), data = join(dir, "data");
  transcript(dir, "claude", id, inFolder(claudeLines, join(dir, "repo")).map((line) => "timestamp" in line ? { ...line, timestamp: new Date(Date.now() - 60_000).toISOString() } : line), Date.now() - 60_000);
  let away = false;
  const live = serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => away ? new Response("", { status: 503 }) : app.request(base + new URL(request.url).pathname + new URL(request.url).search) });
  await new Promise<void>((done) => live.listening ? done() : live.once("listening", done));
  t.after(() => { live.close(); });
  const free = createServer();
  const port = await new Promise<number>((done) => free.listen(0, "127.0.0.1", () => { const { port } = free.address() as AddressInfo; free.close(() => done(port)); }));
  const run = (...args: string[]) => new Promise<{ code: number; text: string }>((done) => execFile(process.execPath, [join(import.meta.dirname, "..", "src", "reading-copy.ts"), ...args], (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, text: (stdout + stderr).trim() })));
  const start = (change: Record<string, string> = {}) => run("start", ...Object.entries({ data, app: `http://127.0.0.1:${(live.address() as AddressInfo).port}`, port: String(port), own, ...change }).flatMap(([name, value]) => [`--${name}`, value]));
  t.after(() => run("stop", "--own", own));

  for (const wrong of [["start"], ["go"], ["start", "--data", data, "more"], ["stop", "--what"]]) assert.match((await run(...wrong)).text, /^Usage:/);
  for (const app of ["http://192.0.2.1:3263", "https://127.0.0.1:3263", "http://127.0.0.1:3263/x", "http://example.com"]) assert.match((await start({ app })).text, /^--app must be/);
  assert.match((await start({ data: join(dir, "nowhere") })).text, /^--data must be/);
  assert.match((await start({ port: "80" })).text, /^--port must be/);
  symlinkSync(data, join(dir, "link"));
  const kept = () => readdirSync(data, { recursive: true, encoding: "utf8" }).filter((name) => !/graph-changes|claude-asked/.test(name)).sort(), before = kept();
  for (const own of [data, join(data, "copy"), join(dir, "link", "copy", "x")]) assert.match((await start({ own })).text, /^--own must be/);
  writeFileSync(join(data, "graph-hidden.json"), "[\"/srv");
  assert.match((await start()).text, /which workspaces are hidden/);
  writeFileSync(join(data, "graph-hidden.json"), "[]");
  away = true;
  assert.match((await start()).text, /^Coding does not answer now/);
  away = false;
  assert.ok(!existsSync(own), "a start that is refused leaves nothing");

  assert.deepEqual(await start(), { code: 0, text: `The reading copy answers Relay on http://127.0.0.1:${port}.` });
  const answer = await events(await fetch(`http://127.0.0.1:${port}/_relay/call`, call("sessions.overview")));
  assert.equal(answer.at(-1).result.data.projects[0].sessions[0].sessionId, `claude:${id}`);
  assert.equal((await fetch(`http://localhost:${port}/`)).status, 404);
  assert.match((await start()).text, /already runs/);
  assert.deepEqual([readdirSync(own), kept()], [["run.json"], [...before, "graph-hidden.json"].sort()]);
  const { pid } = JSON.parse(readFileSync(join(own, "run.json"), "utf8"));
  assert.deepEqual(await run("stop", "--own", own), { code: 0, text: "The reading copy stopped." });
  assert.throws(() => process.kill(pid, 0));
  assert.deepEqual(readdirSync(own), []);

  // What a crash left names a process that may be another's by now: it is not touched.
  writeFileSync(join(own, "run.json"), JSON.stringify({ pid: process.pid, port, mark: "old" }));
  assert.equal((await run("stop", "--own", own)).text, "The reading copy does not run.");
  const other = createServer().listen(port, "127.0.0.1");
  t.after(() => other.close());
  mkdirSync(own, { recursive: true });
  assert.match((await start()).text, /did not start\. Another program may use port/);
  // One that is there and says nothing can be the copy at work, so nothing is forgotten.
  writeFileSync(join(own, "run.json"), JSON.stringify({ pid: process.pid, port, mark: "old" }));
  assert.match((await run("stop", "--own", own)).text, /does not answer now/);
  assert.deepEqual(readdirSync(own), ["run.json"]);
});
