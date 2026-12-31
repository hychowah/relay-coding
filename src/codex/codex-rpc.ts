// Every connection to Codex's app-server, in one JSON-RPC protocol: our requests, its requests to us, and its
// notifications. The ways to open one:
// - `connectCodex`: the shared app-server, the daemon the Codex app and CLI share (`codex app-server daemon`). Its
//   socket comes from `codex app-server daemon version`, and must be a socket of this user's in a folder no one else
//   can write; Codex speaks in WebSocket text frames there. This module may start the daemon, in a scope of its own so
//   it outlives this app's service; it never stops, restarts, updates or configures it. `openCodexSocket` connects to
//   a socket the caller already knows (the coding mailbox's), with the same check, and never starts the daemon.
// - `spawnCodex`: a short-lived private `codex app-server` on stdio, one message a line, for questions that need no
//   conversation (the model list, account usage). It starts no daemon and loads no conversation.
// - `openPrivateCodex`: a long-lived private `codex app-server` on stdio, whose only environment is one device's executor
//   (codex-remote.ts), for the conversations this app runs on that device, or which has none, for the page assistant's
//   (codex-sealed.ts). It starts no daemon and changes no setting.
import { execFile, spawn } from "node:child_process";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { agentEnvironment, inOwnScope } from "../config.ts";
import { ASSISTANT_CLIENT, DEVICE_CLIENT } from "./codex-transcript.ts";
import { childLink, openPeer, RpcRefused, RpcUnavailable, type Handlers, type Link, type RequestId } from "../json-rpc.ts";

const run = promisify(execFile);

/**
 * Every method this app calls on Codex, over any of its connections. Any other (archive, delete, fork, rollback, compact,
 * rename, a change of its config) is never sent.
 */
export type Method = "initialize" | "thread/loaded/list" | "thread/turns/list" | "thread/start" | "thread/sample"
  | "thread/resume" | "thread/settings/update" | "turn/start" | "turn/interrupt" | "model/list" | "account/rateLimits/read"
  | "config/read" | "experimentalFeature/list" | "mcpServerStatus/list";

/** Codex's connection: the shared peer, with only `Method` ever sent. */
export interface CodexChannel {
  request<T = any>(method: Method, params: object): Promise<T>;
  respond(id: RequestId, result: object): void;
  close(): void;
  /** Settles once the connection has closed, for whatever reason. */
  closed: Promise<void>;
}

const REPLY_WAIT = 60_000; // ms; loading a long conversation takes Codex a few seconds
const COMMAND_WAIT = 30_000;
const PRIVATE_WAIT = 15_000; // ms a short-lived app-server has for its whole exchange
const PRIVATE_OUTPUT = 16 * 1024 * 1024; // bytes it may write on each of stdout and stderr before it is killed

/** The running daemon's socket, or nothing when Codex reports none running. */
async function daemonSocket(codexPath: string) {
  try {
    const { stdout } = await run(codexPath, ["app-server", "daemon", "version"], { env: agentEnvironment(), timeout: COMMAND_WAIT, maxBuffer: 64 * 1024 });
    const answer = JSON.parse(stdout);
    return answer?.status === "running" && typeof answer.socketPath === "string" ? answer.socketPath as string : undefined;
  } catch { return undefined; }
}

// In a scope of its own (`inOwnScope`) the daemon outlives this app's service, as the Codex app and CLI expect of it.
async function startDaemon(codexPath: string) {
  const env = agentEnvironment(), { file, args } = inOwnScope("codex-daemon", codexPath, ["app-server", "daemon", "start"], env);
  await run(file, args, { env, timeout: COMMAND_WAIT, maxBuffer: 1024 * 1024 });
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
 * first; only a user's action on the screen, or a start by an app they allowed, asks for that.
 */
export async function connectCodex(codexPath: string, handlers: Handlers, { start = false } = {}): Promise<CodexChannel> {
  let socket = await daemonSocket(codexPath);
  if (!socket && start) {
    await startDaemon(codexPath).catch(() => undefined);
    socket = await daemonSocket(codexPath);
  }
  if (!socket) throw new RpcUnavailable(start ? "Codex's shared app-server could not be started" : "Codex's shared app-server is not running");
  return openCodexSocket(socket, handlers);
}

/**
 * Opens a connection to Codex's shared app-server at `socket` and initializes it, only when the socket (after its
 * links) is this user's, reachable by no one else, in a folder only this user can write; else RpcUnavailable.
 */
export async function openCodexSocket(socket: string, handlers: Handlers): Promise<CodexChannel> {
  const path = await checkedSocket(socket).catch(() => { throw new RpcUnavailable("Codex's app-server socket is not private to this user"); });
  const ws = new WebSocket(`ws+unix://${path}:/`);
  await new Promise<void>((opened, failed) => {
    ws.once("open", () => opened());
    ws.once("error", () => failed(new RpcUnavailable("Codex's shared app-server did not accept a connection")));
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
  return initialize(link, handlers, REPLY_WAIT, "Codex's shared app-server did not initialize");
}

/**
 * Starts a private `codex app-server` on stdio and initializes it. Codex's own requests there go unanswered, and the
 * process is killed after PRIVATE_WAIT whatever it is doing; close the channel once the answer has come.
 */
export async function spawnCodex(codexPath: string): Promise<CodexChannel> {
  // execFile with an argument list, as every command this app runs; its timeout is the kill after PRIVATE_WAIT.
  const child = execFile(codexPath, ["app-server"], { cwd: homedir(), env: agentEnvironment(), timeout: PRIVATE_WAIT, killSignal: "SIGKILL",
    maxBuffer: PRIVATE_OUTPUT });
  // Closing the channel ends Codex's input, and Codex exits; PRIVATE_WAIT bounds one that does not.
  return initialize(childLink(child), { onNotification() {}, onRequest() {} }, PRIVATE_WAIT, "Codex's app-server did not start");
}

/**
 * Starts a private `codex app-server` on stdio for conversations of its own, in folder `cwd`, and initializes it: the
 * page assistant's, or with `device` those of one device. `env` is its whole environment and `args` follow `app-server`.
 * It lives as long as the channel: closing the channel ends Codex's input, and Codex exits.
 */
export async function openPrivateCodex(codexPath: string, args: string[], env: Record<string, string>, cwd: string, handlers: Handlers, device = false): Promise<CodexChannel> {
  // spawn, with an argument list: a long-lived stream cannot go through execFile, which buffers its output.
  const child = spawn(codexPath, ["app-server", ...args], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  return initialize(childLink(child), handlers, REPLY_WAIT, `Codex's app-server for the ${device ? "device" : "assistant"} did not start`, device ? DEVICE_CLIENT : ASSISTANT_CLIENT);
}

// The peer over any of the connections, initialized: Codex's handshake is `initialize`, then the `initialized` notification.
async function initialize(link: Link, handlers: Handlers, wait: number, failure: string, client = "relay_coding_sessions"): Promise<CodexChannel> {
  const peer = openPeer(link, handlers, { wait, name: "Codex" });
  try {
    await peer.request("initialize", { clientInfo: { name: client, title: "Coding sessions", version: "1" },
      capabilities: { experimentalApi: true } });
  } catch (error) {
    link.terminate();
    throw error instanceof RpcRefused ? error : new RpcUnavailable(failure);
  }
  peer.notify("initialized");
  return peer;
}
