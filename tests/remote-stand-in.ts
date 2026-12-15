// Stand-ins for other devices, so no test reaches a real machine:
// - `ssh`: a stand-in OpenSSH client. It refuses a call without the options this app must always pass, notes every
//   call, and acts for each destination as `devices.json` in its folder says: a host key not verified, a sign-in
//   refused, a device not reachable, or a device it runs the remote command on, as sshd would (`sh -c <command>`),
//   inside bubblewrap with that device's own folders mounted at the same paths (`/srv/home` its home,
//   `/srv/robot/ws` its workspace). Two devices so share every path and differ only in what they hold.
// - `codex-exec-server`: a stand-in for Codex's executor on standard input and output, with the calls this app and
//   the stand-in Codex app-server use, each noted in `exec-server.log` in the device's home.
// - a Codex standalone package for this computer's target, so the worker's version and files come from it as they do
//   from a real install. Its `bin/codex` is a stand-in for Codex's private app-server on stdio (`deviceCodexScript`).
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { targetOf } from "../src/remote/worker.ts";

export const WORKER_VERSION = "0.177.3";
export const REMOTE_HOME = "/srv/home";
export const REMOTE_WORKSPACE = "/srv/robot/ws";

/** Whether bubblewrap can give a stand-in device its own folders here. */
export function devicesSupported() {
  try { execFileSync("bwrap", ["--dev-bind", "/", "/", "--tmpfs", "/srv", "true"], { stdio: "ignore" }); return true; }
  catch { return false; }
}

/** A stand-in device; `also` is a second path, outside /srv, where it sees its workspace too (its parent is its own there). */
export interface StandInDevice { home: string; workspace: string; also?: string; hostKey?: "unknown"; auth?: "denied"; unreachable?: boolean }

/**
 * The stand-in `ssh`, the devices it reaches (by destination), and a Codex package whose version the worker matches.
 * `codexCommand` is the stand-in Codex command the package's `bin/codex` runs.
 */
export function standInDevices(dir: string, devices: Record<string, Partial<StandInDevice>>) {
  const root = join(dir, "devices");
  mkdirSync(root, { recursive: true });
  const config = join(root, "devices.json"), log = join(root, "ssh.log");
  const resolved: Record<string, StandInDevice> = {};
  for (const [name, device] of Object.entries(devices)) {
    const home = join(root, name, "home"), workspace = join(root, name, "ws");
    mkdirSync(home, { recursive: true }); mkdirSync(workspace, { recursive: true });
    // A home folder others cannot write to, as a real one is, whatever the umask of whoever runs the tests.
    chmodSync(home, 0o755);
    resolved[name] = { home, workspace, ...device };
  }
  const save = () => writeFileSync(config, JSON.stringify(resolved));
  save();
  writeFileSync(log, "");
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const end = args.indexOf("--"), options = args.slice(0, end), [destination, command] = args.slice(end + 1);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ destination, command, options }) + "\\n");
const required = ["BatchMode=yes", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "ClearAllForwardings=yes", "ControlPath=none", "RemoteCommand=none", "RequestTTY=no",
  "VerifyHostKeyDNS=no", "Tunnel=no"];
if (end < 0 || args.length !== end + 3 || required.some((option) => !options.includes(option)) || !options.includes("-T")) {
  process.stderr.write("stand-in ssh: missing a required option\\n"); process.exit(255);
}
const device = JSON.parse(readFileSync(${JSON.stringify(config)}, "utf8"))[destination];
if (!device || device.unreachable) { process.stderr.write("ssh: connect to host " + destination + " port 22: Connection refused\\n"); process.exit(255); }
if (device.hostKey === "unknown") { process.stderr.write("No ED25519 host key is known for " + destination + " and you have requested strict checking.\\nHost key verification failed.\\n"); process.exit(255); }
if (device.auth === "denied") { process.stderr.write(destination + ": Permission denied (publickey).\\n"); process.exit(255); }
const also = device.also ? ["--tmpfs", require("node:path").dirname(device.also), "--bind", device.workspace, device.also] : [];
const child = spawn("bwrap", ["--dev-bind", "/", "/", "--tmpfs", "/srv", "--bind", device.home, ${JSON.stringify(REMOTE_HOME)},
  "--bind", device.workspace, ${JSON.stringify(REMOTE_WORKSPACE)}, ...also, "--chdir", ${JSON.stringify(REMOTE_HOME)}, "--setenv", "HOME", ${JSON.stringify(REMOTE_HOME)},
  "--die-with-parent", "/bin/sh", "-c", command], { stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => process.exit(code ?? 255));
`);
  chmodSync(ssh, 0o755);

  // This computer's Codex package: the stand-in command as bin/codex, and the stand-in executor beside it.
  const target = targetOf(execFileSync("uname", ["-s", "-m"], { encoding: "utf8" }))!;
  const release = join(dir, "codex-package", "releases", `${WORKER_VERSION}-${target}`);
  mkdirSync(join(release, "bin"), { recursive: true });
  writeFileSync(join(release, "codex-package.json"), JSON.stringify({ layoutVersion: 1, version: WORKER_VERSION, target, variant: "codex",
    entrypoint: "bin/codex", execServer: "bin/codex-exec-server", resourcesDir: "codex-resources", pathDir: "codex-path" }));
  const appServerLog = join(root, "app-server.log");
  writeFileSync(appServerLog, "");
  writeFileSync(join(release, "bin", "codex"), deviceCodexScript(appServerLog));
  // Codex 0.177.3's standalone executor reports its version as unknown, "0.0.0" (seen on a real device).
  writeFileSync(join(release, "bin", "codex-exec-server"), execServerScript("0.0.0"));
  chmodSync(join(release, "bin", "codex"), 0o755);
  chmodSync(join(release, "bin", "codex-exec-server"), 0o755);
  // The sandbox helper Codex ships beside its executor on Linux, copied and checked with it.
  mkdirSync(join(release, "codex-resources"));
  writeFileSync(join(release, "codex-resources", "bwrap"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(release, "codex-resources", "bwrap"), 0o755);

  return {
    ssh, devices: resolved, codexPath: join(release, "bin", "codex"), workersDir: join(dir, "workers"), target,
    /** Changes how a device answers from the next call on. */
    set(name: string, change: Partial<StandInDevice>) { Object.assign(resolved[name], change); save(); },
    /** Every ssh call so far. */
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { destination: string; command: string; options: string[] }),
    /** The executor calls a device's worker took, each `{method, path?}`. */
    /** What each private app-server took: `{start}` with its arguments, then `{method, params}` per request. */
    appServer: () => readFileSync(appServerLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    workerCalls: (name: string) => { try { return readFileSync(join(resolved[name].home, "exec-server.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; } },
  };
}

/** The stand-in executor: newline-delimited JSON-RPC on stdio, as `codex-exec-server --listen stdio` speaks it. */
export function execServerScript(version: string) {
  return `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process"), { fileURLToPath, pathToFileURL } = require("node:url");
const log = path.join(process.env.HOME, "exec-server.log");
const note = (entry) => fs.appendFileSync(log, JSON.stringify(entry) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const processes = new Map();
const meta = (info) => ({ isDirectory: info.isDirectory(), isFile: info.isFile(), isSymlink: info.isSymbolicLink(), size: info.size, createdAtMs: 0, modifiedAtMs: Math.round(info.mtimeMs) });
const fail = (id, error) => send({ id, error: { code: error.code === "ENOENT" ? -32004 : -32000, message: String(error.code || error.message) } });
const handlers = {
  initialize: () => ({ sessionId: "stand-in-session", environmentInfo: { shell: { name: "sh", path: "/bin/sh" }, executorVersion: ${JSON.stringify(version)}, platformOs: "linux" } }),
  "fs/getMetadata": (p) => meta(p.followSymlinks === false ? fs.lstatSync(fileURLToPath(p.path)) : fs.statSync(fileURLToPath(p.path))),
  "fs/getMetadataBatch": (p) => ({ results: p.paths.map((entry) => { try { return { Ok: meta((p.followSymlinks === false ? fs.lstatSync : fs.statSync)(fileURLToPath(entry))) }; } catch (error) { return { Err: { code: -32004, message: String(error.code) } }; } }) }),
  "fs/readDirectory": (p) => ({ entries: fs.readdirSync(fileURLToPath(p.path)).flatMap((name) => { try { const info = fs.statSync(path.join(fileURLToPath(p.path), name)); return [{ fileName: name, isDirectory: info.isDirectory(), isFile: info.isFile() }]; } catch { return []; } }) }),
  "fs/canonicalize": (p) => ({ path: pathToFileURL(fs.realpathSync(fileURLToPath(p.path))).href }),
  "fs/readFile": (p) => {
    const handle = fs.openSync(fileURLToPath(p.path), fs.constants.O_RDONLY | (p.followSymlinks === false ? fs.constants.O_NOFOLLOW : 0));
    try { return { dataBase64: fs.readFileSync(handle).toString("base64") }; } finally { fs.closeSync(handle); }
  },
  "fs/writeFile": (p) => { fs.writeFileSync(fileURLToPath(p.path), Buffer.from(p.dataBase64, "base64")); return {}; },
  "process/start": (p) => {
    const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(p.envPolicy?.set ?? {}), ...p.env };
    const child = spawn(p.argv[0], p.argv.slice(1), { cwd: fileURLToPath(p.cwd), env, stdio: ["ignore", "pipe", "pipe"] });
    // As Codex's executor: every chunk, the exit and the close take the next number; output kept is bounded (here only
    // when the device's home holds keep-output-bytes), the oldest chunks dropped first.
    const entry = { chunks: [], seq: 0, kept: 0, exited: false, closed: false, exitCode: null, waiters: [] };
    const wake = () => { for (const waiter of entry.waiters.splice(0)) waiter(); };
    let keep = Infinity;
    try { keep = Number(fs.readFileSync(path.join(process.env.HOME, "keep-output-bytes"), "utf8")); } catch {}
    for (const stream of ["stdout", "stderr"]) child[stream].on("data", (data) => {
      entry.chunks.push({ seq: ++entry.seq, stream, chunk: data.toString("base64"), size: data.length });
      for (entry.kept += data.length; entry.kept > keep && entry.chunks.length;) entry.kept -= entry.chunks.shift().size;
      wake();
    });
    const end = () => { entry.exited = true; entry.seq += 2; entry.closed = true; wake(); };
    child.on("error", (error) => { entry.failure = String(error.code); end(); });
    child.on("close", (code) => { entry.exitCode = code; end(); });
    processes.set(p.processId, { child, entry });
    return { processId: p.processId };
  },
  "process/read": async (p) => {
    // As Codex's executor: chunks after afterSeq up to maxBytes (at least one), nextSeq the first number not returned,
    // and closed once the process closed, whether or not every chunk was read.
    const { entry } = processes.get(p.processId);
    const fresh = () => entry.chunks.filter((chunk) => chunk.seq > (p.afterSeq ?? 0));
    if (!fresh().length && !entry.closed) await new Promise((done) => { entry.waiters.push(done); setTimeout(done, p.waitMs ?? 0); });
    const chunks = [];
    let bytes = 0;
    for (const chunk of fresh()) {
      if (chunks.length && bytes + chunk.size > (p.maxBytes ?? Infinity)) break;
      bytes += chunk.size;
      chunks.push({ seq: chunk.seq, stream: chunk.stream, chunk: chunk.chunk });
    }
    return { chunks, nextSeq: chunks.length ? chunks.at(-1).seq + 1 : entry.seq + 1, exited: entry.exited, exitCode: entry.exitCode, closed: entry.closed, failure: entry.failure ?? null };
  },
  "process/terminate": (p) => { processes.get(p.processId)?.child.kill("SIGKILL"); return { running: false }; },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined || message.id === undefined) return;
  note({ method: message.method, ...(message.params?.path ? { path: fileURLToPath(message.params.path) } : {}), ...(message.params?.argv ? { argv: message.params.argv } : {}) });
  const handler = handlers[message.method];
  if (!handler) return send({ id: message.id, error: { code: -32601, message: "unknown method " + message.method } });
  try { send({ id: message.id, result: await handler(message.params ?? {}) }); } catch (error) { fail(message.id, error); }
});
`;
}

/**
 * A stand-in for Codex's private `codex app-server` on stdio with CODEX_EXEC_SERVER_URL set, as codex-remote.ts runs
 * it. It reaches its executor only through that URL, refuses a thread or turn that does not name the `remote`
 * environment in the thread's folder, and writes rollouts as Codex does, recording the client's name as the
 * originator. A turn's text is its work, one line each, done through the executor in the thread's folder:
 * `write <file> <text>`, `run <argv>`, `ask <argv>` (run only once the user approves it here), `drop` (close the
 * connection to the executor), `bulk <file> <n>` (read a file n times at once while this reader stalls, and answer
 * each copy's SHA-256) and `crash` (exit before answering the turn). What each ran goes back as the turn's reply.
 */
export function deviceCodexScript(log: string) {
  return `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { createHash, randomUUID } = require("node:crypto"), { pathToFileURL } = require("node:url");
const note = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const args = process.argv.slice(2), url = process.env.CODEX_EXEC_SERVER_URL;
if (args[0] !== "app-server") process.exit(2);
note({ start: args, executor: url ? new URL(url).hostname : null, cwd: process.cwd(),
  settings: Object.keys(process.env).filter((name) => /^(CODEX_|CODING_|PORT$)/.test(name)).sort() });
// The user's Codex settings, as a test sets them in $CODEX_HOME/stand-in-settings.json ({mcp_servers, notify, features,
// project_root_markers,
// profile and profiles (whose features apply over the rest, as Codex resolves them), projects: folders with a
// project's .codex settings here, projectServers: the MCP servers those define, ignoreOverrides, exitOnCheck: end before
// answering config/read, unlisted: a feature experimentalFeature/list leaves out, odd: answer config/read without its
// config, slowTurn: ms before answering turn/start, lateStatus: ms after answering it before the turn says it runs}), read again for every answer, with the -c overrides this app passes merged over them as Codex merges them,
// table by table. As in Codex, an MCP server with neither a command nor a URL (one disabled by name that the settings
// no longer define) stops the settings from loading.
function settings() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "stand-in-settings.json"), "utf8")); } catch {}
  const merged = JSON.parse(JSON.stringify({ mcp_servers: user.mcp_servers ?? {}, features: user.features ?? {}, ...(user.notify ? { notify: user.notify } : {}),
    ...(user.project_root_markers ? { project_root_markers: user.project_root_markers } : {}) }));
  for (let index = 0; !user.ignoreOverrides && index < args.length; index++) {
    if (args[index] !== "-c") continue;
    const override = args[++index], [key, value] = [override.slice(0, override.indexOf("=")), override.slice(override.indexOf("=") + 1)];
    if (key === "notify" && value === "[]") merged.notify = [];
    else if (key.startsWith("features.")) merged.features[key.slice(9)] = value === "true";
    else if (key === "mcp_servers") for (const [, name] of value.matchAll(/"([^"]+)"={enabled=false}/g)) merged.mcp_servers[name] = { ...merged.mcp_servers[name], enabled: false };
    else throw new Error("stand-in: unknown override " + override);
  }
  for (const [name, server] of Object.entries(merged.mcp_servers))
    if (!server.command && !server.url) throw new Error("invalid transport in mcp_servers." + name);
  return { user, merged };
}
// As Codex: a thread starts every MCP server its settings leave enabled; the stand-in notes which.
const startServers = () => {
  const live = Object.entries(settings().merged.mcp_servers).flatMap(([name, server]) => server.enabled === false ? [] : [name]);
  if (live.length) note({ mcpStarted: live });
};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const sessions = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "15");
const threads = new Map(), asked = new Map();
let client = "", executor, nextAsk = 1;

function connect() {
  return executor ??= new Promise((ready, failed) => {
    const ws = new WebSocket(url), pending = new Map();
    let next = 1, stalled = 0;
    const call = (method, params) => new Promise((ok, fail) => { const id = next++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params })); });
    ws.onmessage = (event) => {
      // A busy Codex: it reads nothing more from the bridge for a while, so the executor's replies pile up there.
      if (stalled) { const until = Date.now() + stalled; stalled = 0; while (Date.now() < until); }
      const message = JSON.parse(event.data), waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      message.error ? waiting.fail(new Error(message.error.message)) : waiting.ok(message.result);
    };
    ws.onerror = () => failed(new Error("the executor could not be reached"));
    ws.onclose = () => { executor = undefined; for (const waiting of pending.values()) waiting.fail(new Error("the executor closed")); };
    ws.onopen = () => call("initialize", { clientName: "codex-app-server" }).then((info) => { ws.send(JSON.stringify({ method: "initialized", params: {} })); ready({ call, info, ws, stall: (ms) => { stalled = ms; } }); }, failed);
  });
}
async function run(argv, cwd) {
  const { call } = await connect(), processId = randomUUID();
  await call("process/start", { processId, argv, cwd: pathToFileURL(cwd).href, env: {}, tty: false, envPolicy: { inherit: "core", ignoreDefaultExcludes: false, exclude: [], set: {}, includeOnly: [] } });
  let output = "", afterSeq = 0;
  for (;;) {
    const read = await call("process/read", { processId, afterSeq, maxBytes: 65536, waitMs: 1000 });
    for (const chunk of read.chunks) output += Buffer.from(chunk.chunk, "base64").toString();
    afterSeq = read.nextSeq - 1;
    if (read.closed && !read.chunks.length) return output.trim();
  }
}
const rollout = (id) => path.join(sessions, "rollout-2026-12-15T00-00-00-" + id + ".jsonl");
const record = (id, type, payload) => fs.appendFileSync(rollout(id), JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\\n");
const item = (id, turn, type, text) => record(id, "event_msg", { type: "item_completed", turn_id: turn, item: { type, id: randomUUID(), content: [{ type: "text", text }], ...(type === "AgentMessage" ? { phase: "final_answer" } : {}) } });
const environmentOf = (environments, cwd) => Array.isArray(environments) && environments.length === 1 && environments[0].environmentId === "remote" && environments[0].cwd === cwd;
const ask = (params) => new Promise((answered) => { const id = "ask-" + nextAsk++; asked.set(id, answered); send({ id, method: "item/commandExecution/requestApproval", params }); });

async function work(id, turn, text) {
  const thread = threads.get(id), said = [];
  send({ method: "thread/status/changed", params: { threadId: id, status: { type: "active", activeFlags: [] } } });
  for (const line of text.split("\\n")) {
    const [verb, ...rest] = line.trim().split(" ");
    try {
      if (verb === "write") {
        const { call } = await connect();
        await call("fs/writeFile", { path: pathToFileURL(path.join(thread.cwd, rest[0])).href, dataBase64: Buffer.from(rest.slice(1).join(" ")).toString("base64"), sandbox: null });
        said.push("wrote " + rest[0]);
      } else if (verb === "run") said.push(await run(rest, thread.cwd));
      else if (verb === "drop") {
        // Codex's executor connection ends, so the next command connects again.
        const open = await executor?.catch(() => undefined);
        executor = undefined;
        open?.ws.close();
        said.push("dropped");
      }
      else if (verb === "bulk") {
        const { call, stall } = await connect(), file = pathToFileURL(path.join(thread.cwd, rest[0])).href;
        stall(500);
        const reads = await Promise.all(Array.from({ length: Number(rest[1]) }, () => call("fs/readFile", { path: file, sandbox: null })));
        said.push(reads.map((read) => createHash("sha256").update(Buffer.from(read.dataBase64, "base64")).digest("hex")).join(" "));
      }
      else if (verb === "ask") {
        const decision = await ask({ threadId: id, turnId: turn, itemId: randomUUID(), command: rest.join(" "), cwd: thread.cwd, environmentId: "remote" });
        said.push(decision?.decision === "accept" ? await run(rest, thread.cwd) : "declined");
      }
    } catch (error) { said.push("failed: " + error.message); }
  }
  item(id, turn, "AgentMessage", said.join("\\n"));
  record(id, "event_msg", { type: "task_complete", turn_id: turn });
  send({ method: "thread/status/changed", params: { threadId: id, status: { type: "idle" } } });
  send({ method: "turn/completed", params: { threadId: id, turn: { id: turn, status: "completed" } } });
}

const handlers = {
  initialize: (params) => { client = params.clientInfo?.name ?? ""; return { userAgent: "stand-in" }; },
  "model/list": () => ({ data: [], nextCursor: null }),
  "config/read": (params) => {
    const { user, merged } = settings(), project = params.cwd && (user.projects ?? []).includes(params.cwd);
    if (user.exitOnCheck) process.exit(1);
    if (user.odd) return { origins: {}, layers: [] };
    if (project) Object.assign(merged.mcp_servers, user.projectServers ?? {});
    return { config: merged, origins: {}, layers: [{ name: { type: "user", file: path.join(process.env.CODEX_HOME, "config.toml") }, version: "1", config: {} },
      ...(project ? [{ name: { type: "project", dotCodexFolder: path.join(params.cwd, ".codex") }, version: "1", config: {} }] : [])] };
  },
  "experimentalFeature/list": () => {
    const { user, merged } = settings(), profile = user.profile ? user.profiles?.[user.profile]?.features ?? {} : {};
    const names = ["plugins", "hooks", "apps", "skill_mcp_dependency_install", "browser_use", "computer_use", "in_app_browser", "js_repl"];
    return { data: names.filter((name) => name !== user.unlisted).map((name) => ({ name, stage: "stable", enabled: profile[name] ?? merged.features[name] ?? true, defaultEnabled: true })), nextCursor: null };
  },
  "thread/start": (params) => {
    if (!environmentOf(params.environments, params.cwd)) throw new Error("no remote environment for the thread");
    const id = randomUUID();
    startServers();
    threads.set(id, { cwd: params.cwd, policy: params, started: false });
    return { thread: { id, status: { type: "idle" } } };
  },
  "thread/resume": (params) => {
    const meta = JSON.parse(fs.readFileSync(rollout(params.threadId), "utf8").split("\\n")[0]).payload;
    startServers();
    threads.set(params.threadId, { cwd: meta.cwd, policy: params, started: true });
    return { thread: { id: params.threadId, status: { type: "idle" } } };
  },
  "thread/loaded/list": () => ({ data: [...threads.keys()], nextCursor: null }),
  "thread/turns/list": () => ({ data: [] }),
  "thread/settings/update": () => ({}),
  "turn/interrupt": () => ({}),
  "turn/start": async (params) => {
    const { user } = settings(), thread = threads.get(params.threadId);
    if (!thread) throw new Error("thread not loaded");
    if (!environmentOf(params.environments, thread.cwd)) throw new Error("no remote environment for the turn");
    const text = params.input.map((part) => part.text ?? "").join("");
    if (text.trim() === "crash") process.exit(1);
    fs.mkdirSync(sessions, { recursive: true });
    if (!thread.started) {
      thread.started = true;
      record(params.threadId, "session_meta", { id: params.threadId, cwd: thread.cwd, originator: client, timestamp: new Date().toISOString(), source: "vscode" });
    }
    const turn = randomUUID();
    record(params.threadId, "turn_context", { cwd: thread.cwd, approval_policy: thread.policy.approvalPolicy ?? "on-request", sandbox_policy: { type: thread.policy.sandbox ?? "workspace-write" }, model: "gpt-5-codex" });
    record(params.threadId, "event_msg", { type: "task_started", turn_id: turn });
    record(params.threadId, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
    item(params.threadId, turn, "UserMessage", text);
    if (user.slowTurn) await new Promise((done) => setTimeout(done, user.slowTurn));
    setTimeout(() => work(params.threadId, turn, text), user.lateStatus ?? 0);
    return { turn: { id: turn } };
  },
};
// Like Codex, it ends when its client closes its input.
require("node:readline").createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) { asked.get(message.id)?.(message.result); asked.delete(message.id); return; }
  if (message.id === undefined) return;
  note({ method: message.method, params: message.params });
  const handler = handlers[message.method];
  if (!handler) return send({ id: message.id, error: { code: -32601, message: "unknown method" } });
  try { send({ id: message.id, result: await handler(message.params ?? {}) }); }
  catch (error) { send({ id: message.id, error: { code: -32600, message: error.message } }); }
});
`;
}
