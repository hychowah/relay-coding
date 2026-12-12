// A stand-in for `agy`, so no test starts the real agy. The executable records its arguments, folder and the
// environment that bears on agy's sign-in to a Unix socket this side serves, in `spawns`. As `agy acp` it then relays
// its standard input and output, one JSON-RPC message a line, to that socket; it exits when either side closes. This
// side answers each method from `answers` (one without an answer is refused as unknown) and records `calls` (the app's
// requests and notifications) and `responses` (the app's answers to agy's own requests). As a one-shot command (its
// arguments do not start with `acp`), it prints the standard output `commands` answers for its arguments, joined by
// spaces, and exits with its code; an answer of HOLD never answers, as an agy that hangs, and a command without an
// answer exits 2 with nothing printed. By default `--output-format=json models` prints `MODELS_LISTING`, and
// `--output-format json -p /usage` prints `USAGE_LISTING`.
//
// By default: `initialize` answers version 1.5.27; `session/new` names a fresh UUID; `session/resume`,
// `session/set_mode` and `session/set_model` answer `{}`; `session/prompt` types the text into the synthetic store (`antigravityStore`'s
// `typed`), then answers `end_turn`; `session/cancel` answers a held prompt `cancelled`. An answer may return HOLD,
// which leaves the request open until `finish()`, or throw "exit", which ends that process. After `linger(ms)`, a
// process started from then on reports SIGTERM (`signalled`) and exits only `ms` later, as an agy slow to end.
import { randomUUID } from "node:crypto";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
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

/** The environment variables a process records: agy's sign-in ones, and some this app or its launcher sets. */
const RECORDED = ["PATH", "GEMINI_FORCE_FILE_STORAGE", "SSH_CONNECTION", "PORT", "CODING_DATA_DIR", "INVOCATION_ID", "KEPT"];
/** One `agy` process: its arguments, folder and environment, the socket to it, and whether it reported SIGTERM. */
export interface Spawn { argv: string[]; cwd: string; env: Record<string, string | null>; socket: Socket; exited: Promise<void>; signalled?: boolean }
type Answer = (params: any, spawn: Spawn) => unknown;
/** What a one-shot command prints on its standard output, and its exit code (0 when not given); or HOLD. */
type CommandAnswer = (spawn: Spawn) => { stdout: string; code?: number } | typeof HOLD;

/** agy's models envelope, as hapi's capture of `agy --output-format=json models` (trimmed), on one line. */
export const MODELS_LISTING = JSON.stringify({
  conversation_id: "", status: "SUCCESS", response: "gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n",
  command: { name: "models", data: { models: [
    { id: "gemini-3.7-flash-high", label: "Gemini 3.7 Flash (High)" },
    { id: "gemini-3.7-flash-medium", label: "Gemini 3.7 Flash (Medium)" },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
  ] } },
});

/** agy's models envelope as agy 1.5.29 printed it for `agy --output-format=json models` on 2026-12-12 (its `response` text
    table and token counts left out), on one line: 20 entries in agy's own order. */
export const OBSERVED_MODELS_LISTING = JSON.stringify({
  conversation_id: "", status: "SUCCESS", num_turns: 0, command: { name: "models", data: { models: [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
    { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
    { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
    { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
    { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  ] } },
});

/** agy's usage envelope, as agy 1.5.29 printed it for `agy --output-format json -p /usage` on 2026-12-12, on one line. */
export const USAGE_LISTING = JSON.stringify({
  "conversation_id": "",
  "status": "SUCCESS",
  "response": "Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-16T18:37:50Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-12T07:55:06Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n",
  "duration_seconds": 0,
  "num_turns": 0,
  "usage": {
    "input_tokens": 0,
    "output_tokens": 0,
    "thinking_tokens": 0,
    "cache_read_tokens": 0,
    "total_tokens": 0
  },
  "command": {
    "name": "usage",
    "data": {
      "description": "Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.",
      "groups": [
        {
          "name": "Gemini Models",
          "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
          "buckets": [
            {
              "id": "gemini-weekly",
              "name": "Weekly Limit Remaining",
              "description": "You have used some of your weekly limit, it will fully refresh in 4 days, 15 hours.",
              "window": "weekly",
              "remaining_fraction": 0.9919530749320984,
              "reset_time": "2026-12-16T18:37:50Z"
            },
            {
              "id": "gemini-5h",
              "name": "Five Hour Limit Remaining",
              "window": "5h",
              "remaining_fraction": 1,
              "reset_time": "2026-12-12T07:55:06Z"
            }
          ]
        },
        {
          "name": "Claude and GPT models",
          "description": "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          "buckets": [
            {
              "id": "3p-weekly",
              "name": "Weekly Limit Remaining",
              "window": "weekly",
              "remaining_fraction": 1
            },
            {
              "id": "3p-5h",
              "name": "Five Hour Limit Remaining",
              "window": "5h",
              "remaining_fraction": 1
            }
          ]
        }
      ]
    }
  }
});

/** USAGE_LISTING as this app reads it: each group with its windows, used percent = round((1 − remaining) × 100). */
export const USAGE_READING = { groups: [
  { name: "Gemini Models", windows: [{ window: "weekly", usedPercent: 1, resetsAt: Date.parse("2026-12-16T18:37:50Z") },
    { window: "5h", usedPercent: 0, resetsAt: Date.parse("2026-12-12T07:55:06Z") }] },
  { name: "Claude and GPT models", windows: [{ window: "weekly", usedPercent: 0, resetsAt: null }, { window: "5h", usedPercent: 0, resetsAt: null }] },
] };

export async function standInAgy(t: { after: (fn: () => unknown) => void }, dir: string, store: Pick<ReturnType<typeof antigravityStore>, "typed">) {
  const socketPath = join(dir, "agy.sock"), command = join(dir, "agy-stand-in"), lingerFile = join(dir, "agy-linger");
  writeFileSync(command, `#!/usr/bin/env node
const fs = require("node:fs");
const socket = require("node:net").connect(${JSON.stringify(socketPath)});
const env = {};
for (const name of ${JSON.stringify(RECORDED)}) env[name] = process.env[name] ?? null;
socket.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env }) + "\\n");
if (process.argv[2] !== "acp") {
  require("node:readline").createInterface({ input: socket }).once("line", (line) => {
    const { stdout, code } = JSON.parse(line);
    process.stdout.write(stdout, () => process.exit(code));
  });
} else {
  if (fs.existsSync(${JSON.stringify(lingerFile)})) {
    const linger = Number(fs.readFileSync(${JSON.stringify(lingerFile)}, "utf8"));
    process.on("SIGTERM", () => { socket.write(JSON.stringify({ signal: "SIGTERM" }) + "\\n"); setTimeout(() => process.exit(0), linger); });
  }
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}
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
    "session/set_model": () => ({}),
    "session/prompt": (params) => { store.typed(params.sessionId, params.prompt[0].text); return { stopReason: "end_turn" }; },
  };
  const commands: Record<string, CommandAnswer> = {
    "--output-format=json models": () => ({ stdout: MODELS_LISTING + "\n" }),
    "--output-format json -p /usage": () => ({ stdout: USAGE_LISTING + "\n" }),
  };
  const notified: Record<string, (params: any, spawn: Spawn) => void> = {
    "session/cancel": (_, spawn) => finish("cancelled", spawn),
  };
  /** Answers the prompts held open (of one process, or all) with `stopReason`, or with an error. */
  function finish(stopReason: string | StandInError = "end_turn", spawn?: Spawn) {
    for (const prompt of held.filter((entry) => entry.method === "session/prompt" && (!spawn || entry.spawn === spawn))) {
      held.splice(held.indexOf(prompt), 1);
      send(prompt.spawn, typeof stopReason === "string" ? { id: prompt.id, result: { stopReason } }
        : { id: prompt.id, error: { code: stopReason.code, message: stopReason.message } });
    }
  }

  const server = createServer((socket) => {
    const lines = createInterface({ input: socket });
    let spawn: Spawn | undefined;
    const exited = new Promise<void>((done) => socket.once("close", () => done()));
    socket.on("error", () => {});
    lines.on("line", async (line) => {
      const message = JSON.parse(line);
      if (!spawn) {
        spawn = { ...message, socket, exited };
        spawns.push(spawn!);
        if (spawn!.argv[0] !== "acp") {
          const answer = commands[spawn!.argv.join(" ")]?.(spawn!) ?? { stdout: "", code: 2 };
          if (answer !== HOLD) socket.write(JSON.stringify({ stdout: answer.stdout, code: answer.code ?? 0 }) + "\n");
        }
        return;
      }
      const self = spawn!;
      if (message.signal) { self.signalled = true; return; }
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
    command, spawns, calls, responses, answers, commands, notified, finish,
    /** The app's requests and notifications of one method, their params. */
    sent: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    /** Sends one of agy's own requests to a process (the latest by default); returns its id. */
    ask: (method: string, params: object, spawn = latest()) => { const id = `ask-${++asked}`; send(spawn, { id, method, params }); return id; },
    notify: (method: string, params: object, spawn = latest()) => send(spawn, { method, params }),
    /** Ends a process (the latest by default), as an agy that exits on its own. */
    exit: (spawn = latest()) => { spawn.socket.destroy(); return spawn.exited; },
    /** Whether a process still runs. */
    running: (spawn: Spawn) => !spawn.socket.destroyed,
    /** Processes started from now on exit `ms` after SIGTERM; none to start them as before. */
    linger: (ms?: number) => { if (ms === undefined) rmSync(lingerFile, { force: true }); else writeFileSync(lingerFile, String(ms)); },
  };
}
