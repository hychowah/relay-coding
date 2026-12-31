// The one `opencode serve` this app runs: starting it, finding it again after a restart of this app, proving it is ours,
// every request to it, its events, and stopping it when nothing runs in it. Only this file in src/opencode/ starts a
// process or opens a connection. It knows nothing of messages, modes or cards.
//
// Read from OpenCode's source at 1.18.32, and tested against a stand-in made from it (tests/opencode-stand-in.ts). What one run of the
// real one showed (2026-12-31), and what it did not, is in docs/development.md:
// - `serve` binds the port it is given, or ends, and prints "opencode server listening on <url>" only once it listens.
//   With port 0 it would try 4096 first, where the user's own server would be. The user's settings can name another host,
//   port and mDNS, so all three are given as arguments.
// - It takes its password from OPENCODE_SERVER_PASSWORD, does not print it, and answers 401 without it. The commands it runs
//   inherit its environment, the password included; only a plugin could change that.
// - One server serves many folders. A request names one in `x-opencode-directory` and loads it: its OpenCode settings, plugins
//   and tools. Without that header it would load the folder the server runs in.
// - What runs, and which approvals and questions wait, is only in its memory, one list for each folder.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { oneLine } from "../agent-shared.ts";
import { agentEnvironment, folderGone, inOwnScope, isConversationId, PRIVATE_PREFIX, userEnvironment } from "../config.ts";
import { noteDamage, readRecord, replaceRecord } from "../saved-record.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../json-rpc.ts";

const run = promisify(execFile);

export interface Rule { permission: string; pattern: string; action: "allow" | "deny" | "ask" }
/** The tool call a request is about: its message and OpenCode's own id for the call. */
export interface ToolCall { message: string; call: string }
/** What a session, a subagent's included, waits for the user to allow. All text is the agent's. */
export interface Approval { id: string; session: string; permission: string; patterns: string[]; metadata: Record<string, unknown>; tool?: ToolCall }
/** What a session, a subagent's included, asks: one or more questions, answered together. `several`: it takes more than one
    option. `onlyOptions`: OpenCode may take any other text for a yes. */
export interface Question { id: string; session: string; tool?: ToolCall; questions: { question: string; options: { label: string; description: string }[]; several: boolean; onlyOptions: boolean }[] }

/** A model the user can run. `id` is "provider/model", where the model's part may hold more slashes; `provider` is the
    provider's name; `efforts` are OpenCode's own names, none for a model without. */
export interface OpencodeModel { id: string; label: string; provider: string; efforts: string[] }

/**
 * Every request about a folder or a session; besides these, this file asks only for the server's health, its events and
 * its end, which load no folder, and for the models without a folder (`OpencodeServer.models`). So OpenCode's "always"
 * cannot be sent: it has no name here. Each names a folder of `use`, because it loads that folder in the server. With a
 * session's id that must be the folder OpenCode keeps for the session: OpenCode loads that one, whatever the request
 * names. The failures are those of json-rpc.ts: RpcUnavailable (nothing was sent), RpcRefused (OpenCode said no) and
 * RpcUnconfirmed (it may have done it).
 */
export interface OpencodeApi {
  /** Names this run of the server: while another one answers, this one has ended and does nothing more. */
  readonly server: string;
  /** Answers the folder OpenCode keeps for the session, the real path when `folder` leads through a link. It counts as used. */
  create(folder: string, session: { agent: string; permission?: Rule[]; metadata?: Record<string, unknown> }): Promise<{ id: string; folder: string }>;
  /** Only for a session this app just made and nothing was said in. */
  remove(folder: string, id: string): Promise<void>;
  /** Each agent's rules, as OpenCode resolved them from its defaults and the user's settings, and the ids of all tools
      but MCP ones; an id is there twice when a tool of the user's took a built-in one's name. */
  rules(folder: string): Promise<{ agents: Map<string, Rule[]>; tools: string[] }>;
  /** The models a message in this folder can run with, those of the project's own settings included. */
  models(folder: string): Promise<OpencodeModel[]>;
  /** Adds rules after the session's own, and replaces its metadata. */
  addRules(folder: string, id: string, rules: Rule[], metadata: Record<string, unknown>): Promise<void>;
  /** OpenCode answers before it stores the message, so this proves only that it took the request. A message without a
      `model` gets the one the user's settings give the agent, else the session's, and none of the session's effort. A
      `model` without an effort runs at its default, also where those settings give the agent one. `tools`, once the
      message is stored and before its turn, replace all rules of the session: each closes or opens one whole tool. */
  prompt(folder: string, id: string, message: { messageId: string; agent: string; model?: { provider: string; id: string; effort?: string }; tools?: Record<string, boolean>; text: string }): Promise<void>;
  abort(folder: string, id: string): Promise<void>;
  /** The sessions at work, and what waits for the user, in this folder. */
  state(folder: string): Promise<{ running: string[]; approvals: Approval[]; questions: Question[] }>;
  /** Allows it this once. `gone`: it no longer waits. */
  approve(folder: string, requestId: string): Promise<"done" | "gone">;
  deny(folder: string, requestId: string): Promise<"done" | "gone">;
  /** One list of answers for each of its questions, in their order. */
  reply(folder: string, requestId: string, answers: string[][]): Promise<"done" | "gone">;
  decline(folder: string, requestId: string): Promise<"done" | "gone">;
}

/** `folder`: something changed there, so read its state again; `failed` is a turn that ended in an error. `lost`: no server
    of this app's runs now, and what it held is gone. */
export type ServerChange = { folder: string; failed?: { session: string; reason: string } } | "lost";

/**
 * The one `opencode serve` this app runs. It listens on this computer only and outlives this app.
 *
 * The rule of folders: a request that names a folder loads that project's OpenCode settings and plugins, which run code.
 * So only the user's start, send, stop or answer, or another session's message (opencode-queue.ts), brings a folder in,
 * through `use`. Listing, opening or watching a session asks only `current`, which starts nothing and refuses any folder `use` did not bring to this server.
 */
export interface OpencodeServer {
  /** Runs `work` with the server, which is started when none runs. Only for the user's start, send, stop or answer, in
      `folder`. The server is not stopped while `work` runs. Throws RpcUnavailable, with the reason, when it cannot run. */
  use<T>(folder: string, work: (api: OpencodeApi) => Promise<T>): Promise<T>;
  /** The models that the user's global OpenCode settings and sign-ins offer. Only for the user's press. OpenCode works the
      list out once for each run of its server, so this starts the server, again when it runs and nothing runs, waits or is
      under way in it; `old`: something did, and the list is that run's. It names no folder, so OpenCode loads the server's
      own empty one, and no project's settings but those it looks for in the folders above that one. */
  models(): Promise<{ models: OpencodeModel[]; old: boolean }>;
  /** Ends the server when nothing runs, waits or is under way in it, so that the next use reads the user's settings as they
      are then. False when something did, or that could not be told. Starts nothing. */
  rest(): Promise<boolean>;
  /** The server when it runs, for reading the state of the folders it was used in. */
  current(): Pick<OpencodeApi, "state"> | undefined;
  /** The folders of the server that still runs from before a restart of this app, once that is known; none without one, or
      when it does not answer. */
  readonly found: Promise<string[]>;
  onChange(listener: (change: ServerChange) => void): () => void;
  /** Keeps the server for as long as `check` says so: a message it took may not be stored yet, and nothing it says shows that. */
  keepWhile(check: () => boolean): void;
}

/** Holds the server's password and nothing else. */
export const passwordFile = (dataDir: string) => join(resolve(dataDir), "opencode-server.key");
/** The files the code browser, diffs and the viewer never show: the password's, and the server's output, where a plugin
    could print its environment. */
export const privateFiles = (dataDir: string) => [passwordFile(dataDir), join(resolve(dataDir), "opencode-server.log")];

const LEAST = [1, 18, 32]; // the oldest version whose routes and database this app knows
const WAITS = { start: 30_000, answer: 30_000, models: 15_000, quiet: 10 * 60_000, look: 60_000, stop: 10_000, silence: 35_000, again: 1_000, rest: 2_000 }; // ms
const ABORTED = "MessageAbortedError"; // a turn that was stopped, which says nothing of a message sent since
const EVENTS = /^(session\.(status|idle|error)|permission\.|question\.)/;

/** What this app keeps of its server, besides the password. `started` tells its process from a later one with the same number. */
interface Kept { port: number; pid: number; started: string; folders: string[] }

function keptOf(saved: unknown): Kept {
  if (!isTable(saved) || !Number.isInteger(saved.port) || !Number.isInteger(saved.pid) || !isText(saved.started) || !isTexts(saved.folders)) throw new Error("Not a record");
  return saved as unknown as Kept;
}
// Nothing tells the user which of the OpenCode servers on this computer is this app's, so it names the one safe way to end it.
const LOST = "This app could not read which OpenCode server it started, and that one may still run, so it starts no other. Restart the computer, which ends it, then remove opencode-server.json from this app’s data folder";

/**
 * When a process started, as a text that no other process with that number has; nothing when it does not run. On Linux
 * it is the kernel's own count since the start of the computer: `ps` works a clock time out of it, which moves when the
 * clock is set. Throws RpcUnavailable when it cannot look: a server that still runs must not count as gone.
 */
async function startOf(pid: number): Promise<string | undefined> {
  if (process.platform !== "linux")
    return run("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).then(({ stdout }) => stdout.trim() || undefined, (error) => {
      if (error?.code === 1) return undefined; // no such process
      throw unseen();
    });
  try {
    const [stat, boot] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/sys/kernel/random/boot_id", "utf8")]);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // the name before it may hold anything
    return fields[0] === "Z" || fields[0] === "X" ? undefined : `${boot.trim()}:${fields[19]}`;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw unseen();
  }
}
const unseen = () => new RpcUnavailable("This app could not see whether its OpenCode server runs");

const freePort = () => new Promise<number>((found, failed) => {
  const probe = createServer().once("error", failed);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => found(port)); });
});
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

export function createOpencodeServer({ command, dataDir, waits: given = {} }: { command: string; dataDir: string; waits?: Partial<typeof WAITS> }): OpencodeServer {
  const waits = { ...WAITS, ...given }, root = resolve(dataDir);
  const keptFile = join(root, "opencode-server.json"), [keyFile, logFile] = privateFiles(dataDir) as [string, string], workFolder = join(root, "opencode");
  const listeners = new Set<(change: ServerChange) => void>();
  let kept: Kept | undefined, password = "", connected = false, inHand = 0, heard = Date.now(), used = 0, needed = () => false;
  noteDamage(keptFile, () => !kept && readRecord(keptFile, keptOf) === "damaged", LOST);

  const tell = (change: ServerChange) => { for (const listener of listeners) listener(change); };
  const isOurs = async (server: Kept) => await startOf(server.pid) === server.started;
  function save() {
    replaceRecord(keptFile, kept);
  }

  // Finding, starting and stopping the server, one at a time.
  let last: Promise<unknown> = Promise.resolve();
  function alone<T>(work: () => Promise<T>): Promise<T> {
    const next = last.then(work);
    last = next.catch(() => {});
    return next;
  }

  /** One request. Its errors name neither the address nor the password. */
  async function request(method: string, path: string, { folder, body, wait = waits.answer, signIn = true }: { folder?: string; body?: object; wait?: number; signIn?: boolean } = {}) {
    let response: Response, text: string;
    try {
      response = await fetch(`http://127.0.0.1:${kept!.port}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(wait),
        headers: { ...(signIn ? { Authorization: authorization() } : {}), ...(folder ? { "x-opencode-directory": encodeURIComponent(folder) } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      text = await response.text();
    } catch (error) {
      if ((error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") throw new RpcUnavailable("OpenCode's server does not run");
      throw new RpcUnconfirmed("OpenCode's server did not answer");
    }
    let answer: any;
    try { answer = text ? JSON.parse(text) : undefined; } catch { /* an answer in no form this app knows */ }
    if (response.ok) return answer;
    const reason = [answer?.data?.message, answer?.message, answer?.name].find(isText) ?? "it gave no reason";
    throw new RpcRefused(clean(reason), response.status);
  }
  const authorization = () => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  // A plugin of the user's could put its environment into an error.
  const clean = (text: string) => (password ? text.replaceAll(password, "…") : text).replace(/\s+/g, " ").trim().slice(0, 300);
  const unknownForm = () => new RpcRefused("OpenCode answered in a form this app does not know");

  /** Waits until the process of `kept` is seen to listen and to be the one that knows the password, for at most `wait`. */
  async function proven(wait: number): Promise<boolean> {
    const server = kept!, line = `opencode server listening on http://127.0.0.1:${server.port}\n`, until = Date.now() + wait;
    while (await isOurs(server)) {
      // The password goes only to a port that our own process says it has, and that asks for one.
      if (await readFile(logFile, "utf8").then((text) => text.includes(line), () => false)) {
        const open = await request("GET", "/global/health", { signIn: false }).then(() => true, (error) => !(error instanceof RpcRefused && error.code === 401));
        if (!open && (await request("GET", "/global/health").catch(() => undefined))?.healthy === true) return true;
      }
      if (Date.now() >= until) break;
      await pause(50);
    }
    return false;
  }

  function forget() {
    const had = connected;
    kept = undefined; connected = false; password = "";
    rmSync(keptFile, { force: true });
    rmSync(keyFile, { force: true });
    if (had) tell("lost");
  }

  /** The server this app started before, if it still runs. One that runs and does not answer is not replaced, and neither is
      one whose record is damaged: two servers could then work in one session. */
  async function find(): Promise<boolean> {
    if (connected && await isOurs(kept!)) return true;
    if (!kept) {
      const read = readRecord(keptFile, keptOf);
      if (read === "missing") return false;
      if (read === "damaged") throw new RpcUnavailable(LOST);
      kept = read.value;
      try { password = readFileSync(keyFile, "utf8"); } catch { password = ""; /* It fits no server, so ours counts as one that does not answer. */ }
    }
    if (!await isOurs(kept)) { forget(); return false; }
    if (!await proven(waits.answer)) {
      if (!await isOurs(kept)) { forget(); return false; }
      throw new RpcUnavailable(`This app's OpenCode server (process ${kept.pid}) runs but does not answer. Try again, or end that process`);
    }
    connect();
    return true;
  }

  async function launch() {
    const env = userEnvironment(agentEnvironment());
    // This app reads the database in its usual place, so nothing sent there could be confirmed.
    if (env.OPENCODE_DB) throw new RpcUnavailable("OPENCODE_DB names another database for OpenCode, which this app does not read. Remove it from this app's environment");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    readyFolder(workFolder);
    await supported(env);
    password = PRIVATE_PREFIX + randomBytes(32).toString("base64url");
    // A new file each time: a link to the last one keeps only a password that opens nothing.
    rmSync(keyFile, { force: true });
    writeFileSync(keyFile, password, { mode: 0o600, flag: "wx" });
    rmSync(logFile, { force: true });
    const port = await freePort(), log = openSync(logFile, "wx", 0o600);
    const { file, args } = inOwnScope("opencode", command, ["serve", "--hostname=127.0.0.1", `--port=${port}`, "--mdns=false"], env);
    // spawn, with an argument list: it lives on by itself. Its output goes to a file, which stays when this app ends.
    const child = spawn(file, args, { cwd: workFolder, detached: true, stdio: ["ignore", log, log],
      env: { ...env, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password } });
    closeSync(log);
    child.on("error", () => { /* it has no process number then */ });
    child.unref();
    try {
      const started = child.pid === undefined ? undefined : await startOf(child.pid);
      if (started !== undefined) {
        kept = { port, pid: child.pid!, started, folders: [] };
        save();
        if (await proven(waits.start)) return connect();
      }
    } catch { /* It could not be seen or saved, so it could not be found again. */ }
    child.kill();
    forget();
    throw new RpcUnavailable("OpenCode's server did not start");
  }

  async function supported(env: Record<string, string>) {
    const { stdout } = await run(command, ["--version"], { cwd: workFolder, env, timeout: waits.answer, maxBuffer: 64 * 1024 }).catch((error) => {
      throw new RpcUnavailable(error?.code === "ENOENT" ? "OpenCode was not found on this computer. OPENCODE_PATH names its command (docs/setup.md)" : "OpenCode did not say its version");
    });
    const version = /^(\d+)\.(\d+)\.(\d+)/.exec(stdout.trim())?.slice(1).map(Number);
    if (!version) throw new RpcUnavailable("OpenCode did not say its version");
    const older = version[1]! - LEAST[1]! || version[2]! - LEAST[2]!;
    if (version[0] !== LEAST[0] || older < 0) throw new RpcUnavailable(`OpenCode ${version.join(".")} is not supported. This app needs version 1, from ${LEAST.join(".")} on`);
  }

  function connect() {
    connected = true;
    heard = Date.now();
    void listen(kept!);
  }

  /** Follows the server's events until it ends. */
  async function listen(server: Kept) {
    for (let first = true; kept === server; first = false) {
      if (!first) await pause(waits.again);
      if (kept !== server) return;
      if (!await isOurs(server).catch(() => true)) { if (kept === server) forget(); return; }
      const stop = new AbortController();
      let silent: NodeJS.Timeout | undefined;
      const alive = () => { clearTimeout(silent); silent = setTimeout(() => stop.abort(), waits.silence); silent.unref(); }; // it sends a sign of life every 10 s
      try {
        alive();
        const { ok, body } = await fetch(`http://127.0.0.1:${server.port}/global/event`, { headers: { Authorization: authorization() }, redirect: "error", signal: stop.signal });
        if (!ok || !body) continue;
        let rest = "";
        for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
          alive();
          const lines = (rest + chunk).split("\n");
          rest = lines.pop()!;
          for (const line of lines) if (line.startsWith("data:")) happened(server, line.slice(5));
        }
      } catch { /* The connection ended. Whether the server did is asked above. */ }
      finally { clearTimeout(silent); }
    }
  }

  function happened(server: Kept, data: string) {
    let event: any;
    try { event = JSON.parse(data); } catch { return; }
    const { directory: folder, payload } = event ?? {}, { type, properties } = payload ?? {};
    // The first event of each connection. What changed before it was not heard, so every folder is told.
    if (kept === server && type === "server.connected") for (const used of server.folders) tell({ folder: used });
    if (kept !== server || !server.folders.includes(folder) || !isText(type) || !EVENTS.test(type)) return;
    heard = Date.now();
    const { sessionID: session, error } = properties ?? {};
    tell({ folder, ...(type === "session.error" && isText(session) && error?.name !== ABORTED ? { failed: { session, reason: clean([error?.data?.message, error?.name].find(isText) ?? "it gave no reason") } } : {}) });
  }

  /** Whether nothing runs or waits in any folder it was used in. */
  async function isQuiet() {
    for (const folder of kept!.folders) {
      const now = await state(folder).catch(async (error) => {
        // Nothing works in a folder that OpenCode cannot load: one that was removed, or whose settings it refuses (400).
        if (error instanceof RpcRefused && (error.code === 400 || await folderGone(folder))) return;
        throw error;
      });
      if (now && (now.running.length || now.approvals.length || now.questions.length)) return false;
    }
    return true;
  }

  // The next use starts the version that is installed then, with the settings as they are then.
  async function stopQuiet() {
    if (!connected || inHand || Date.now() - heard < waits.quiet) return;
    if (!await end()) heard = Date.now();
  }
  /** Ends the server when nothing runs, waits or is under way in it, and says whether it did. Only inside `alone`, so a use that
      comes meanwhile has asked nothing of it yet, and gets the next one. `mine`: the uses in hand that are the caller's own. */
  async function end(mine = 0): Promise<boolean> {
    const last = heard, server = kept!;
    // A message that was just stored has a turn that may not show yet.
    if (inHand > mine || Date.now() - used < waits.rest || needed() || !await isQuiet()) return false;
    // Something may have come while it was asked.
    if (inHand > mine || heard !== last || !await isOurs(server)) return false;
    await request("POST", "/global/dispose");
    // It may have ended by itself meanwhile, and its number may be another program's now.
    if (!await isOurs(server)) { forget(); return true; }
    process.kill(server.pid, "SIGTERM");
    for (const until = Date.now() + waits.stop; await isOurs(server) && Date.now() < until;) await pause(50);
    if (await isOurs(server)) return false;
    if (kept === server) forget(); // else `listen` saw its end first
    return true;
  }
  setInterval(() => void alone(stopQuiet).catch(() => {}), waits.look).unref();

  function brought(folder: string) {
    if (!kept!.folders.includes(folder)) { kept!.folders.push(folder); save(); }
  }
  function loaded(folder: string) {
    if (!kept) throw new RpcUnavailable("OpenCode's server does not run");
    if (!kept.folders.includes(folder)) throw new Error("Only a folder the user acted in from this app may be named to OpenCode's server");
    return folder;
  }
  const inSession = (id: string) => `/session/${encodeURIComponent(id)}`;
  const ask = async (method: string, path: string, folder: string, body?: object) => request(method, path, { folder: loaded(folder), body });
  const settle = (path: string, folder: string, body?: object) => ask("POST", path, folder, body).then(() => "done" as const, (error) => {
    if (error instanceof RpcRefused && error.code === 404) return "gone" as const;
    throw error;
  });

  async function state(folder: string): ReturnType<OpencodeApi["state"]> {
    const [sessions, approvals, questions] = await Promise.all(["/session/status", "/permission", "/question"].map((path) => ask("GET", path, folder)));
    if (!isTable(sessions) || !Array.isArray(approvals) || !Array.isArray(questions)) throw unknownForm();
    return { running: Object.entries(sessions).flatMap(([id, status]: [string, any]) => status?.type === "idle" ? [] : [id]), approvals: approvals.map(approvalOf), questions: questions.map(questionOf) };
  }
  const toolOf = (tool: any) => isText(tool?.callID) && isText(tool.messageID) ? { tool: { message: tool.messageID, call: tool.callID } } : {};
  function approvalOf({ id, sessionID: session, permission, patterns, metadata, tool }: any): Approval {
    if (![id, session, permission].every(isText) || !isTexts(patterns) || !isTable(metadata)) throw unknownForm();
    return { id, session, permission, patterns, metadata, ...toolOf(tool) };
  }
  function questionOf({ id, sessionID: session, questions, tool }: any): Question {
    if (![id, session].every(isText) || !Array.isArray(questions)) throw unknownForm();
    return { id, session, ...toolOf(tool), questions: questions.map(({ question, options, multiple, custom }: any) => {
      if (!isText(question) || !Array.isArray(options) || !options.every((option) => isText(option?.label) && isText(option.description))) throw unknownForm();
      return { question, options: options.map(({ label, description }) => ({ label, description })), several: multiple === true, onlyOptions: custom === false };
    }) };
  }
  /** The one place that sees OpenCode's answer about its models. It holds the user's keys, so only names leave here, and
      no error carries a piece of it. */
  async function models(folder?: string): Promise<OpencodeModel[]> {
    const answer = await request("GET", "/config/providers", { folder, wait: waits.models }).catch((error) => {
      throw error instanceof RpcRefused ? new RpcRefused("OpenCode could not list its models", error.code) : error;
    });
    if (!Array.isArray(answer?.providers)) throw unknownForm();
    return answer.providers.flatMap((provider: any) => {
      if (!isText(provider?.id) || !isTable(provider.models)) throw unknownForm();
      const nameOf = (name: unknown, id: string) => isText(name) && name.trim() ? oneLine(name, 200) : id;
      return Object.entries(provider.models).map(([id, model]: [string, any]) => ({ id: `${provider.id}/${id}`, label: nameOf(model?.name, id),
        provider: nameOf(provider.name, provider.id), efforts: isTable(model?.variants) ? Object.keys(model.variants) : [] }));
    });
  }
  function rulesOf(rules: unknown): Rule[] {
    if (!Array.isArray(rules) || !rules.every((rule) => isText(rule?.permission) && isText(rule.pattern) && ["allow", "deny", "ask"].includes(rule.action))) throw unknownForm();
    return rules.map(({ permission, pattern, action }) => ({ permission, pattern, action }));
  }

  const api: OpencodeApi = {
    get server() {
      if (!kept) throw new RpcUnavailable("OpenCode's server does not run");
      return `${kept.pid} ${kept.started}`;
    },
    state,
    async create(folder, session) {
      const made = await ask("POST", "/session", folder, session);
      if (!isConversationId("opencode", made?.id) || !isText(made.directory)) throw new RpcUnconfirmed("OpenCode answered in a form this app does not know");
      if (kept) brought(made.directory);
      return { id: made.id, folder: made.directory };
    },
    remove: (folder, id) => ask("DELETE", inSession(id), folder),
    async rules(folder) {
      const [agents, tools] = await Promise.all([ask("GET", "/agent", folder), ask("GET", "/experimental/tool/ids", folder)]);
      if (!Array.isArray(agents) || !agents.every((agent) => isText(agent?.name)) || !isTexts(tools)) throw unknownForm();
      return { agents: new Map(agents.map((agent) => [agent.name as string, rulesOf(agent.permission)])), tools };
    },
    models: async (folder) => models(loaded(folder)),
    addRules: (folder, id, permission, metadata) => ask("PATCH", inSession(id), folder, { permission, metadata }),
    prompt: (folder, id, { messageId: messageID, agent, model, tools, text }) => ask("POST", `${inSession(id)}/prompt_async`, folder, { messageID, agent,
      ...(model ? { model: { providerID: model.provider, modelID: model.id }, variant: model.effort ?? "default" } : {}), ...(tools ? { tools } : {}), parts: [{ type: "text", text }] }),
    abort: (folder, id) => ask("POST", `${inSession(id)}/abort`, folder),
    approve: (folder, id) => settle(`/permission/${encodeURIComponent(id)}/reply`, folder, { reply: "once" }),
    deny: (folder, id) => settle(`/permission/${encodeURIComponent(id)}/reply`, folder, { reply: "reject" }),
    reply: (folder, id, answers) => settle(`/question/${encodeURIComponent(id)}/reply`, folder, { answers }),
    decline: (folder, id) => settle(`/question/${encodeURIComponent(id)}/reject`, folder),
  };

  // A server from before a restart of this app: its turns and cards show again without the user's doing.
  const found = alone(find).then((ours) => ours ? [...kept!.folders] : [], () => [] /* The next use says why. */);

  return {
    async use(folder, work) {
      inHand++;
      try {
        await alone(async () => {
          if (!await find()) await launch();
          brought(folder);
        });
        return await work(api);
      } finally { inHand--; heard = used = Date.now(); }
    },
    async models() {
      inHand++;
      try {
        const old = await alone(async () => {
          const runs = await find() && !await end(1).catch(() => false);
          if (!await find()) { await launch(); return false; }
          return runs;
        });
        return { models: await models(), old };
      } finally { inHand--; }
    },
    async rest() {
      await pause(waits.rest - (Date.now() - used));
      return alone(async () => !await find() || await end()).catch(() => false);
    },
    current: () => connected ? api : undefined,
    found,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    keepWhile(check) { needed = check; },
  };
}

/** The folder the server runs in: an empty one of this app's own, so nothing a project left there reaches OpenCode. */
function readyFolder(folder: string) {
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new RpcUnavailable("The folder OpenCode's server runs in could not be made"); }
  const info = lstatSync(folder);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || readdirSync(folder).length)
    throw new RpcUnavailable("The folder opencode in this app's data folder must be an empty folder of yours. Empty it, then try again");
}
