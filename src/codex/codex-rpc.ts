// Every connection to Codex's app-server, in one JSON-RPC protocol: our requests, its requests to us, and its
// notifications. Two ways to open one:
// - `connectCodex`: the shared app-server, the daemon the Codex app and CLI share (`codex app-server daemon`). Its
//   socket comes from `codex app-server daemon version`, and must be a socket of this user's in a folder no one else
//   can write; Codex speaks in WebSocket text frames there. This module may start the daemon, in a scope of its own so
//   it outlives this app's service; it never stops, restarts, updates or configures it.
// - `spawnCodex`: a short-lived private `codex app-server` on stdio, one message a line, for questions that need no
//   conversation (the model list, account usage). It starts no daemon and loads no conversation.
import { execFile } from "node:child_process";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import WebSocket from "ws";

const run = promisify(execFile);

/**
 * Every method this app calls on Codex, over either connection. Any other (archive, delete, fork, rollback, compact,
 * rename, config) is never sent.
 */
export type Method = "initialize" | "thread/loaded/list" | "thread/turns/list" | "thread/start"
  | "thread/resume" | "thread/settings/update" | "turn/start" | "turn/interrupt" | "model/list" | "account/rateLimits/read";
export type RequestId = string | number;

/** Nothing was sent: no daemon, a socket that fails the check, or a connection that did not open. */
export class CodexUnavailable extends Error {}
/** Codex answered with an error. The message is Codex's own, at most 300 characters, shown as text. */
export class CodexRefused extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) { super(message); this.code = code; }
}
/** The request was written, but no answer came: the connection closed, or Codex took too long. */
export class CodexUnconfirmed extends Error {}

export interface CodexHandlers {
  onNotification(method: string, params: any): void;
  /** A request of Codex's to this connection (an approval, a question). Answer with `respond`, or leave it. */
  onRequest(id: RequestId, method: string, params: any): void;
}

export interface CodexChannel {
  request<T = any>(method: Method, params: object): Promise<T>;
  respond(id: RequestId, result: object): void;
  close(): void;
  /** Settles once the connection has closed, for whatever reason. */
  closed: Promise<void>;
}

/** The environment Codex commands run with: a service can leave the standalone installer's folder off PATH. */
export const codexEnvironment = () =>
  ({ ...process.env, PATH: [process.env.PATH ?? "/usr/bin:/bin", join(homedir(), ".local", "bin")].join(delimiter) });

const REPLY_WAIT = 60_000; // ms; loading a long conversation takes Codex a few seconds
const COMMAND_WAIT = 30_000;
const PRIVATE_WAIT = 15_000; // ms a short-lived app-server has for its whole exchange
const PRIVATE_OUTPUT = 16 * 1024 * 1024; // bytes it may write on each of stdout and stderr before it is killed

/** The running daemon's socket, or nothing when Codex reports none running. */
async function daemonSocket(codexPath: string) {
  try {
    const { stdout } = await run(codexPath, ["app-server", "daemon", "version"], { env: codexEnvironment(), timeout: COMMAND_WAIT, maxBuffer: 64 * 1024 });
    const answer = JSON.parse(stdout);
    return answer?.status === "running" && typeof answer.socketPath === "string" ? answer.socketPath as string : undefined;
  } catch { return undefined; }
}

// `daemon start` run inside this app's service would leave the daemon in the service's cgroup, which a restart of the
// service stops. In a scope of its own it outlives the service, as the Codex app and CLI expect of their daemon.
async function startDaemon(codexPath: string) {
  await run("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=coding-sessions-codex-daemon-${Date.now()}`, "--",
    codexPath, "app-server", "daemon", "start"], { env: codexEnvironment(), timeout: COMMAND_WAIT, maxBuffer: 1024 * 1024 });
}

/** The socket behind `path` (following links), when it and its folder are this user's alone. */
async function checkedSocket(path: string) {
  let real = path;
  for (let hops = 0; ; hops++) {
    if (hops >= 40) throw new Error("too many links");
    real = join(await realpath(dirname(real)), basename(real));
    if (!(await lstat(real)).isSymbolicLink()) break;
    real = resolve(dirname(real), await readlink(real));
  }
  const [socket, folder] = await Promise.all([stat(real), stat(dirname(real))]);
  const uid = process.getuid?.();
  if (uid === undefined || !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0 || folder.uid !== uid || (folder.mode & 0o022) !== 0)
    throw new Error("not a private socket");
  return real;
}

/**
 * Opens a connection to Codex's daemon and initializes it. With `start`, a daemon that is not running is started
 * first; only a user's action on the screen asks for that.
 */
export async function connectCodex(codexPath: string, handlers: CodexHandlers, { start = false } = {}): Promise<CodexChannel> {
  let socket = await daemonSocket(codexPath);
  if (!socket && start) {
    await startDaemon(codexPath).catch(() => undefined);
    socket = await daemonSocket(codexPath);
  }
  if (!socket) throw new CodexUnavailable(start ? "Codex's shared app-server could not be started" : "Codex's shared app-server is not running");
  const path = await checkedSocket(socket).catch(() => { throw new CodexUnavailable("Codex's app-server socket is not private to this user"); });
  const ws = new WebSocket(`ws+unix://${path}:/`);
  await new Promise<void>((opened, failed) => {
    ws.once("open", () => opened());
    ws.once("error", () => failed(new CodexUnavailable("Codex's shared app-server did not accept a connection")));
  });
  ws.on("error", () => ws.terminate());
  const link: Link = {
    open: () => ws.readyState === WebSocket.OPEN,
    send: (text) => ws.send(text),
    onText: (listener) => { ws.on("message", (data) => listener(String(data))); },
    closed: new Promise<void>((done) => ws.once("close", () => done())),
    close: () => ws.close(),
    terminate: () => ws.terminate(),
  };
  return initialized(link, handlers, REPLY_WAIT, "Codex's shared app-server did not initialize");
}

/**
 * Starts a private `codex app-server` on stdio and initializes it. Codex's own requests there go unanswered, and the
 * process is killed after PRIVATE_WAIT whatever it is doing; close the channel once the answer has come.
 */
export async function spawnCodex(codexPath: string): Promise<CodexChannel> {
  // execFile with an argument list, as every command this app runs; its timeout is the kill after PRIVATE_WAIT.
  const child = execFile(codexPath, ["app-server"], { cwd: homedir(), env: codexEnvironment(), timeout: PRIVATE_WAIT, killSignal: "SIGKILL",
    maxBuffer: PRIVATE_OUTPUT });
  const lines = createInterface({ input: child.stdout! });
  child.stdin!.on("error", () => {}); // It may exit before it reads a request.
  let ended = false;
  const closed = new Promise<void>((done) => {
    const end = () => { if (ended) return; ended = true; lines.close(); done(); };
    child.once("close", end);
    child.once("error", end); // A command that cannot start emits no close.
  });
  const link: Link = {
    open: () => !ended && child.stdin!.writable,
    send: (text) => { child.stdin!.write(text + "\n"); },
    onText: (listener) => { lines.on("line", listener); },
    closed,
    close: () => { child.stdin!.end(); }, // Codex exits once its input ends; PRIVATE_WAIT bounds one that does not.
    terminate: () => { child.kill("SIGKILL"); },
  };
  return initialized(link, { onNotification() {}, onRequest() {} }, PRIVATE_WAIT, "Codex's app-server did not start");
}

/** A text connection carrying one JSON-RPC message per frame or line. */
interface Link {
  open(): boolean;
  send(text: string): void;
  onText(listener: (text: string) => void): void;
  closed: Promise<void>;
  close(): void;
  terminate(): void;
}

// The protocol over either connection: requests with ids of their own and the replies matched to them, Codex's own
// requests and notifications to `handlers`, and the initialize exchange. A request still unanswered when the connection
// closes or after `wait` is unconfirmed: Codex may have acted on it.
async function initialized(link: Link, handlers: CodexHandlers, wait: number, failure: string): Promise<CodexChannel> {
  const pending = new Map<number, { answered: (value: any) => void; failed: (error: Error) => void; timer: NodeJS.Timeout }>();
  let next = 1;
  const send = (message: object) => link.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const closed = link.closed.then(() => {
    for (const [, waiting] of pending) { clearTimeout(waiting.timer); waiting.failed(new CodexUnconfirmed("the connection to Codex closed")); }
    pending.clear();
  });
  link.onText((text) => {
    let message: any;
    try { message = JSON.parse(text); } catch { return; }
    if (typeof message?.method === "string") {
      if (message.id !== undefined && message.id !== null) handlers.onRequest(message.id, message.method, message.params ?? {});
      else handlers.onNotification(message.method, message.params ?? {});
      return;
    }
    const waiting = pending.get(message?.id);
    if (!waiting) return;
    pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) waiting.failed(new CodexRefused(String(message.error.message ?? "no reason given").slice(0, 300), message.error.code));
    else waiting.answered(message.result);
  });

  const channel: CodexChannel = {
    request: (method, params) => new Promise((answered, failed) => {
      if (!link.open()) return failed(new CodexUnavailable("the connection to Codex is closed"));
      const id = next++;
      const timer = setTimeout(() => { pending.delete(id); failed(new CodexUnconfirmed("Codex did not answer in time")); }, wait);
      pending.set(id, { answered, failed, timer });
      send({ id, method, params });
    }),
    respond: (id, result) => { if (link.open()) send({ id, result }); },
    close: () => link.close(),
    closed,
  };
  try {
    await channel.request("initialize", { clientInfo: { name: "relay_coding_sessions", title: "Coding sessions", version: "1" },
      capabilities: { experimentalApi: true } });
  } catch (error) {
    link.terminate();
    throw error instanceof CodexRefused ? error : new CodexUnavailable(failure);
  }
  send({ method: "initialized" });
  return channel;
}
