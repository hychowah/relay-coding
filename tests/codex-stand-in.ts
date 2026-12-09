// A stand-in for Codex's shared app-server daemon and the `codex` command that finds it. The daemon is a WebSocket
// JSON-RPC server on a private socket: it records every request, answers each method from `answers` (a method
// without one is refused as unknown), and can send notifications and its own requests to its clients. The command
// answers `app-server daemon version` from the daemon's state and `app-server daemon start` by marking it running.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";

type Answer = (params: any) => unknown;
/** Thrown by an answer: the daemon answers with this JSON-RPC error. */
export class StandInError {
  readonly message: string;
  readonly code: number;
  constructor(message: string, code = -32600) { this.message = message; this.code = code; }
}

export async function standInCodex(t: { after: (fn: () => unknown) => void }, dir: string, { running = true } = {}) {
  const home = join(dir, "codex-daemon");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const socketPath = join(home, "control.sock"), state = join(home, "state.json"), log = join(home, "commands.log");
  writeFileSync(state, JSON.stringify({ running, socketPath }));
  writeFileSync(log, "");
  const command = join(dir, "codex-stand-in");
  writeFileSync(command, `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2).join(" ");
appendFileSync(${JSON.stringify(log)}, args + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
if (args === "app-server daemon version") {
  if (!state.running) { console.error("Error: failed to connect"); process.exit(1); }
  console.log(JSON.stringify({ status: "running", socketPath: state.socketPath }));
} else if (args === "app-server daemon start") {
  writeFileSync(${JSON.stringify(state)}, JSON.stringify({ ...state, running: true }));
} else if (args === "app-server") {
  // A private app-server on stdio: it answers initialize, and model/list a page at a time from the state's models.
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line), models = state.models ?? [];
    const answer = (result) => console.log(JSON.stringify({ id: message.id, result }));
    if (message.method === "initialize") answer({ userAgent: "stand-in" });
    if (message.method === "model/list") {
      const from = Number(message.params.cursor ?? 0);
      answer({ data: models.slice(from, from + 1), nextCursor: from + 1 < models.length ? String(from + 1) : null });
    }
  });
} else process.exit(2);
`);
  chmodSync(command, 0o755);

  const calls: { method: string; params: any }[] = [];
  const responses: { id: unknown; result: unknown }[] = [];
  const answers: Record<string, Answer> = { initialize: () => ({ userAgent: "stand-in", platformFamily: "unix", platformOs: "linux" }) };
  const clients = new Set<WebSocket>();
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  server.on("connection", (client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("message", async (data) => {
      const message = JSON.parse(String(data));
      if (message.method === undefined) { responses.push({ id: message.id, result: message.result }); return; }
      calls.push({ method: message.method, params: message.params });
      if (message.id === undefined) return;
      const answer = answers[message.method];
      try {
        if (!answer) throw new StandInError(`unknown method ${message.method}`, -32601);
        client.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: await answer(message.params) ?? {} }));
      } catch (error) {
        if (error === "close") { client.terminate(); return; }
        const { message: text, code } = error instanceof StandInError ? error : { message: String(error), code: -32603 };
        client.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code, message: text } }));
      }
    });
  });
  await new Promise<void>((listening) => http.listen(socketPath, listening));
  chmodSync(socketPath, 0o600);
  let asked = 0;
  const close = () => new Promise<void>((done) => { for (const client of clients) client.terminate(); server.close(); http.close(() => done()); });
  t.after(close);
  const broadcast = (message: object) => { for (const client of clients) client.send(JSON.stringify({ jsonrpc: "2.0", ...message })); };
  return {
    command, socketPath, calls, responses, answers,
    /** The `codex` commands the app ran, one line of arguments each. */
    commands: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    /** Whether the daemon counts as running for `daemon version`. */
    /** The models the private stdio app-server lists, one per page. */
    setModels: (models: object[]) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), models })),
    notify: (method: string, params: object) => broadcast({ method, params }),
    /** Sends one of Codex's own requests to every client; returns its id. */
    ask: (method: string, params: object) => { const id = `ask-${++asked}`; broadcast({ id, method, params }); return id; },
    dropClients: () => { for (const client of clients) client.terminate(); },
    clients: () => clients.size,
    close,
  };
}
