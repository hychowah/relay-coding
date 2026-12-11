// A stand-in for `agy acp`, so no test starts the real agy. The executable records its arguments, folder and the
// environment that bears on agy's sign-in, then relays its standard input and output, one JSON-RPC message a line, to a
// Unix socket this side serves; it exits when either side closes. This side answers each method from `answers` (one
// without an answer is refused as unknown) and records `spawns`, `calls` (the app's requests and notifications) and
// `responses` (the app's answers to agy's own requests).
//
// By default: `initialize` answers version 1.5.27; `session/new` names a fresh UUID; `session/resume` and
// `session/set_mode` answer `{}`; `session/prompt` types the text into the synthetic store (`antigravityStore`'s
// `typed`), then answers `end_turn`; `session/cancel` answers a held prompt `cancelled`. An answer may return HOLD,
// which leaves the request open until `finish()`, or throw "exit", which ends that process.
import { randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { antigravityStore } from "./fixture.ts";

export const HOLD = Symbol("hold");
/** Thrown by an answer: the stand-in answers with this JSON-RPC error. */
export class StandInError {
  readonly message: string;
  readonly code: number;
  constructor(message: string, code = -32603) { this.message = message; this.code = code; }
}

/** One `agy acp` process: its arguments, folder and environment, and the socket to it. */
export interface Spawn { argv: string[]; cwd: string; env: Record<string, string | null>; socket: Socket; exited: Promise<void> }
type Answer = (params: any, spawn: Spawn) => unknown;

export async function standInAgy(t: { after: (fn: () => unknown) => void }, dir: string, store: ReturnType<typeof antigravityStore>) {
  const socketPath = join(dir, "agy.sock"), command = join(dir, "agy-stand-in");
  writeFileSync(command, `#!/usr/bin/env node
const socket = require("node:net").connect(${JSON.stringify(socketPath)});
const env = {};
for (const name of ["PATH", "GEMINI_FORCE_FILE_STORAGE", "SSH_CONNECTION"]) env[name] = process.env[name] ?? null;
socket.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env }) + "\\n");
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
`);
  chmodSync(command, 0o755);

  const spawns: Spawn[] = [];
  const calls: { method: string; params: any; spawn: Spawn }[] = [];
  const responses: { id: unknown; result?: any; error?: any }[] = [];
  const held: { id: unknown; spawn: Spawn; method: string }[] = [];
  const send = (spawn: Spawn, message: object) => { if (!spawn.socket.destroyed) spawn.socket.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const answers: Record<string, Answer> = {
    initialize: () => ({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" }, agentCapabilities: { loadSession: true } }),
    "session/new": () => ({ sessionId: randomUUID() }),
    "session/resume": () => ({}),
    "session/set_mode": () => ({}),
    "session/prompt": (params) => { store.typed(params.sessionId, params.prompt[0].text); return { stopReason: "end_turn" }; },
  };
  const notified: Record<string, (params: any, spawn: Spawn) => void> = {
    "session/cancel": (_, spawn) => finish("cancelled", spawn),
  };
  /** Answers the prompts held open (of one process, or all) with `stopReason`. */
  function finish(stopReason = "end_turn", spawn?: Spawn) {
    for (const prompt of held.filter((entry) => entry.method === "session/prompt" && (!spawn || entry.spawn === spawn))) {
      held.splice(held.indexOf(prompt), 1);
      send(prompt.spawn, { id: prompt.id, result: { stopReason } });
    }
  }

  const server = createServer((socket) => {
    const lines = createInterface({ input: socket });
    let spawn: Spawn | undefined;
    const exited = new Promise<void>((done) => socket.once("close", () => done()));
    socket.on("error", () => {});
    lines.on("line", async (line) => {
      const message = JSON.parse(line);
      if (!spawn) { spawn = { ...message, socket, exited }; spawns.push(spawn!); return; }
      const self = spawn!;
      if (message.method === undefined) { responses.push({ id: message.id, result: message.result, error: message.error }); return; }
      calls.push({ method: message.method, params: message.params, spawn: self });
      if (message.id === undefined) { notified[message.method]?.(message.params, self); return; }
      try {
        const answer = answers[message.method];
        if (!answer) throw new StandInError(`unknown method ${message.method}`, -32601);
        const result = await answer(message.params, self);
        if (result === HOLD) held.push({ id: message.id, spawn: self, method: message.method });
        else send(self, { id: message.id, result: result ?? {} });
      } catch (error) {
        if (error === "exit") { socket.destroy(); return; }
        const { message: text, code } = error instanceof StandInError ? error : { message: String(error), code: -32603 };
        send(self, { id: message.id, error: { code, message: text } });
      }
    });
  });
  await new Promise<void>((listening) => server.listen(socketPath, listening));
  t.after(() => new Promise<void>((done) => { for (const spawn of spawns) spawn.socket.destroy(); server.close(() => done()); }));
  let asked = 0;
  const latest = () => spawns.at(-1)!;
  return {
    command, spawns, calls, responses, answers, notified, finish,
    /** The app's requests and notifications of one method, their params. */
    sent: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    /** Sends one of agy's own requests to a process (the latest by default); returns its id. */
    ask: (method: string, params: object, spawn = latest()) => { const id = `ask-${++asked}`; send(spawn, { id, method, params }); return id; },
    notify: (method: string, params: object, spawn = latest()) => send(spawn, { method, params }),
    /** Ends a process (the latest by default), as an agy that exits on its own. */
    exit: (spawn = latest()) => { spawn.socket.destroy(); return spawn.exited; },
    /** Whether a process still runs. */
    running: (spawn: Spawn) => !spawn.socket.destroyed,
  };
}
