// The one kind of connection to Codex: its shared app-server, the daemon the Codex app and CLI share
// (`codex app-server daemon`). Its socket comes from `codex app-server daemon version`, and must be a socket of this
// user's in a folder no one else can write. Codex speaks JSON-RPC in WebSocket text frames there: our requests, its
// requests to us, and its notifications. This module may start the daemon, in a scope of its own so it outlives this
// app's service; it never stops, restarts, updates or configures it.
import { execFile } from "node:child_process";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";

const run = promisify(execFile);

/** Every method this app calls on Codex. Any other (archive, delete, fork, rollback, compact, rename, config) is never sent. */
export type Method = "initialize" | "thread/loaded/list" | "thread/turns/list" | "thread/start"
  | "thread/resume" | "thread/settings/update" | "turn/start" | "turn/interrupt" | "model/list";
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

  const pending = new Map<number, { answered: (value: any) => void; failed: (error: Error) => void; timer: NodeJS.Timeout }>();
  let next = 1;
  const send = (message: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const closed = new Promise<void>((done) => ws.once("close", () => {
    for (const [, waiting] of pending) { clearTimeout(waiting.timer); waiting.failed(new CodexUnconfirmed("the connection to Codex closed")); }
    pending.clear();
    done();
  }));
  ws.on("error", () => ws.terminate());
  ws.on("message", (data) => {
    let message: any;
    try { message = JSON.parse(String(data)); } catch { return; }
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
      if (ws.readyState !== WebSocket.OPEN) return failed(new CodexUnavailable("the connection to Codex is closed"));
      const id = next++;
      const timer = setTimeout(() => { pending.delete(id); failed(new CodexUnconfirmed("Codex did not answer in time")); }, REPLY_WAIT);
      pending.set(id, { answered, failed, timer });
      send({ id, method, params });
    }),
    respond: (id, result) => { if (ws.readyState === WebSocket.OPEN) send({ id, result }); },
    close: () => ws.close(),
    closed,
  };
  try {
    await channel.request("initialize", { clientInfo: { name: "relay_coding_sessions", title: "Coding sessions", version: "1" },
      capabilities: { experimentalApi: true } });
  } catch (error) {
    ws.terminate();
    throw error instanceof CodexRefused ? error : new CodexUnavailable("Codex's shared app-server did not initialize");
  }
  send({ method: "initialized" });
  return channel;
}
