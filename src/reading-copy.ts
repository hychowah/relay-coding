// For the trial of Relay's assistant only: a second, small server that gives Relay the two reading operations and nothing
// else, and the command that starts and stops it. When the trial ends, this file goes, with its test, its lines in
// package.json and .gitignore, its section in docs/setup.md and what docs/api.md, docs/architecture.md and
// docs/development.md say of it. What the operations answer is in coding-history.ts, which stays and needs nothing here.
//
// It opens no transcript, mailbox or agent file and starts no agent: it asks the running app, as an open screen does, and
// reads the list of hidden workspaces from that app's data folder. It writes only its own run file.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createCodingHistory, NoAnswer, readingDescription, readingInstructions, readingOperations, type Conversation, type Snapshot, type Source } from "./coding-history.ts";
import type { ScreenGraph } from "./for-you.ts";
import { readRecord, replaceRecord } from "./saved-record.ts";
import { buildVersion } from "./screen-files.ts";
import { GraphHidden } from "./store.ts";

const READ = 20_000, PROGRESS = 10_000; // ms; Relay waits 60 seconds for the next event
const UNREACHED = "Coding does not answer now. Check that it runs, then try again.";
const OTHER_BUILD = "Coding runs another version than its reading copy. Restart Coding, then stop and start the copy.";

type Get = (url: string, init: RequestInit) => Response | Promise<Response>;
/**
 * The running app at `app`, read with GETs only. Never its update stream (`/api/events`, its follow route) nor
 * `/api/graph/away`, also not to wait for a change: these tell the app that the user is here, and the trial asks what
 * happened while they were not. `version` is this copy's own build, which the app must run too, because another build may
 * mean something else by the same field.
 */
export function appSource({ app, dataDir, version, signal, get = fetch }: { app: string; dataDir: string; version: string; signal?: AbortSignal; get?: Get }): Source {
  async function read(path: string): Promise<any> {
    const limits = [AbortSignal.timeout(READ), ...(signal ? [signal] : [])];
    let answer;
    try { answer = await get(app + path, { redirect: "error", signal: AbortSignal.any(limits) }); } catch { throw new NoAnswer(UNREACHED); }
    if (answer.status === 404) return undefined;
    if (!answer.ok) throw new NoAnswer(UNREACHED);
    try { return await answer.json(); } catch { throw new NoAnswer(UNREACHED); }
  }
  const at = ({ agent, id }: Conversation) => `/api/conversations/${agent}/${encodeURIComponent(id)}`;
  const lists = (...values: unknown[]) => values.every(Array.isArray);
  const whole = <T>(value: T, ok: (value: any) => boolean) => { if (value !== undefined && !ok(value)) throw new NoAnswer(OTHER_BUILD); return value; };
  return {
    async graph(): Promise<ScreenGraph> {
      const graph = await read("/api/graph");
      // After the graph, so that a restart between the two cannot pass.
      if ((await read("/api/version"))?.version !== version || !lists(graph?.projects, graph?.quiet, graph?.workspaces, graph?.forYou?.decisions)) throw new NoAnswer(OTHER_BUILD);
      return graph;
    },
    hidden() {
      // A folder that is not there would read as a list that hides nothing.
      if (!statSync(dataDir).isDirectory()) throw new Error("No data folder");
      const found = readRecord(join(dataDir, "graph-hidden.json"), (saved) => { if (!Array.isArray(saved) || !saved.every(GraphHidden.valid)) throw new Error("Not the list"); return saved as string[]; });
      if (found === "damaged") throw new Error("The list is damaged");
      return found === "missing" ? [] : found.value;
    },
    conversation: async (of) => whole<Snapshot | undefined>(await read(at(of)), (value) => !!value?.session && lists(value.blocks)),
    history: async (of, before) => whole(await read(`${at(of)}/history?before=${before}`), (value) => lists(value?.blocks)),
  };
}

const MARK = "X-Reading-Copy";
/** The copy's server: the three routes of Relay's protocol, for Relay's server alone. `mark` tells this run from any other program on the port. */
export function readingCopy({ hosts, mark, source }: { hosts: string[]; mark: string; source: (signal: AbortSignal) => Source }) {
  const app = new Hono();
  app.use(async (c, next) => {
    // A browser names the page's origin or how the request relates to it, and another name for this computer shows a page that
    // made its own name point here. Relay's server sends none of these.
    if (!hosts.includes(c.req.header("Host") ?? new URL(c.req.url).host)) return c.text("Unknown host.", 421);
    if (c.req.header("Origin") !== undefined || c.req.header("Sec-Fetch-Site") !== undefined) return c.text("Only Relay's server can use this.", 403);
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });
  app.get("/_relay/manifest", (c) => c.json({ version: 2, id: "coding", name: "Coding sessions", description: readingDescription, instructions: readingInstructions,
    view: { path: "/_relay/view" } }, 200, { [MARK]: mark })); // Relay wants a view named, and there is none
  app.get("/_relay/operations", (c) => c.json({ operations: readingOperations }));
  app.post("/_relay/call", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "The call is too large." }, 413) }), async (c) => {
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/json") return c.json({ error: "Expected application/json." }, 415);
    const body = await c.req.json().catch(() => null), args = body?.arguments;
    const stop = new AbortController(), encoder = new TextEncoder();
    c.req.raw.signal.addEventListener("abort", () => stop.abort());
    let beat: NodeJS.Timeout | undefined;
    return c.body(new ReadableStream({
      async start(stream) {
        const say = (event: object) => { if (!stop.signal.aborted) stream.enqueue(encoder.encode(JSON.stringify(event) + "\n")); };
        const progress = () => say({ type: "progress", message: "Reading Coding's sessions" });
        progress();
        beat = setInterval(progress, PROGRESS);
        try {
          if (!args || typeof args !== "object" || Array.isArray(args)) throw new NoAnswer("Expected {operation, arguments}.");
          say({ type: "result", result: { data: await createCodingHistory(source(stop.signal)).call(body.operation, args) } });
        } catch (error) {
          // Nothing of another error's words goes out or into a log: it can hold what was read.
          say({ type: "error", message: error instanceof NoAnswer ? error.message : "Coding's reading copy could not answer this." });
        }
        clearInterval(beat);
        if (!stop.signal.aborted) stream.close();
      },
      cancel() { clearInterval(beat); stop.abort(); },
    }), 200, { "Content-Type": "application/x-ndjson" });
  });
  return app;
}

// ---- The command ----
class Refused extends Error {}
interface Run { pid: number; port: number; mark: string }
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const runFile = (own: string) => join(own, "run.json");
const isRun = (saved: any): Run => { if (!Number.isSafeInteger(saved?.pid) || saved.pid <= 1 || !Number.isSafeInteger(saved.port) || typeof saved.mark !== "string") throw new Error("Not a run"); return saved; };
/** Whether that very run answers on its port. Throws when something is there and gives no answer, which can be that run at work. */
async function answers({ port, mark }: Run, within = 5_000) {
  try { return (await fetch(`http://127.0.0.1:${port}/_relay/manifest`, { redirect: "error", signal: AbortSignal.timeout(within) })).headers.get(MARK) === mark; }
  catch (error) {
    if ((error as Error).name === "TimeoutError") throw new Refused(`Port ${port} does not answer now. The reading copy may be busy. Try again in a moment.`);
    return false;
  }
}
const USAGE = `Usage:
  npm run reading-copy -- start --data <Coding's data folder> [--app http://127.0.0.1:3263] [--port 3273] [--own <folder>]
  npm run reading-copy -- stop [--own <folder>]`;

function optionsIn(args: string[]) {
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options: { data: { type: "string" }, app: { type: "string", default: "http://127.0.0.1:3263" }, port: { type: "string", default: "3273" }, own: { type: "string", default: join(ROOT, "data-reading-copy") } } }); }
  catch { throw new Refused(USAGE); }
  const { positionals: [command, ...more], values } = parsed;
  if (more.length || !["start", "stop", "serve"].includes(command ?? "")) throw new Refused(USAGE);
  const own = resolve(values.own);
  if (command === "stop") return { command, own } as const;
  if (!values.data) throw new Refused(USAGE);
  const app = URL.parse(values.app), port = Number(values.port);
  if (app?.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(app.hostname) || app.pathname !== "/" || app.search || app.hash || app.username || app.password) throw new Refused("--app must be an address of this computer, such as http://127.0.0.1:3263.");
  if (!/^\d+$/.test(values.port) || port < 1024 || port > 65535 || port === Number(app.port || 80)) throw new Refused("--port must be from 1024 to 65535, and not the app's.");
  let data;
  try { data = realpathSync(values.data); if (!statSync(data).isDirectory()) throw new Error(); } catch { throw new Refused("--data must be Coding's data folder."); }
  return { command: command as "start" | "serve", own, data, app: app.origin, port } as const;
}

async function main(args: string[]) {
  const options = optionsIn(args), { own } = options, last = readRecord(runFile(own), isRun);
  if (options.command === "stop") {
    if (typeof last !== "object" || !await answers(last.value)) { rmSync(runFile(own), { force: true }); return "The reading copy does not run."; }
    process.kill(last.value.pid, "SIGTERM");
    for (let tries = 0; tries < 50 && await answers(last.value); tries++) await sleep(100);
    if (await answers(last.value)) throw new Refused("The reading copy did not stop.");
    rmSync(runFile(own), { force: true });
    return "The reading copy stopped.";
  }
  const { data, app, port } = options, version = buildVersion();
  const source = (signal?: AbortSignal) => appSource({ app, dataDir: data, version, signal });
  if (options.command === "serve") {
    const mark = process.env.READING_COPY_MARK ?? randomUUID(), hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const server = serve({ fetch: readingCopy({ hosts, mark, source }).fetch, hostname: "127.0.0.1", port });
    server.on("error", () => process.exit(1));
    process.on("SIGTERM", () => process.exit(0));
    return;
  }
  if (typeof last === "object" && await answers(last.value)) throw new Refused("The reading copy already runs. Stop it first.");
  // Looked at before the folder is made, and through links, so that nothing is ever written in the app's data.
  let there = own;
  while (!existsSync(there)) there = dirname(there);
  if ((realpathSync(there) + sep).startsWith(data + sep)) throw new Refused("--own must be a folder of the copy's own, outside Coding's data folder.");
  await createCodingHistory(source()).ready();
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const mark = randomUUID(), child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve", "--data", data, "--app", app, "--port", String(port), "--own", own],
    { detached: true, stdio: "ignore", env: { READING_COPY_MARK: mark } });
  const run = { pid: child.pid ?? 0, port, mark };
  let ended = false;
  child.on("error", () => { ended = true; }).on("exit", () => { ended = true; });
  for (let tries = 0; tries < 100 && !ended; tries++) {
    if (await answers(run, 500).catch(() => false)) {
      try { replaceRecord(runFile(own), run); } catch (error) { child.kill(); throw error; }
      child.unref();
      return `The reading copy answers Relay on http://127.0.0.1:${port}.`;
    }
    await sleep(100);
  }
  child.kill();
  throw new Refused(`The reading copy did not start. Another program may use port ${port}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const said = await main(process.argv.slice(2)); if (said) console.log(said); }
  catch (error) {
    console.error(error instanceof Refused || error instanceof NoAnswer ? error.message : `The reading copy failed${(error as NodeJS.ErrnoException).code ? ` (${(error as NodeJS.ErrnoException).code})` : ""}.`);
    process.exitCode = 1;
  }
}
