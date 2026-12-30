// A stand-in for the page assistant's private Codex (src/codex/codex-sealed.ts): `codex --version`, and `codex
// app-server` on stdio for conversations without an environment. It writes rollouts as Codex does and answers each turn
// with one reply. How Codex really behaves was seen once, by hand (docs/development.md).
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What a test sets, read again at every request. `version`: what --version prints. `on`: features Codex says stay on
 * whatever the arguments say. `servers`: the user's MCP servers, off when an argument names them, but for those in
 * `stubborn`. `tools`: servers that give a loaded conversation a tool. `config`: over config/read's answer. `project`: the
 * settings of a `.codex` folder above. `reply`: what each check is answered with, {check} being its id and {decision:words},
 * {source:words} or {session:words} the label of the first such line of its data with those words; none leaves the turn open. `talk`: the same for a question of the user's. `hold`: config/read waits while a test leaves it on.
 */
export interface SealedSettings { version?: string; on?: string[]; servers?: string[]; stubborn?: string[]; tools?: string[]; config?: object; project?: object; reply?: string; talk?: string; hold?: boolean }

export function standInSealedCodex(dir: string) {
  const folder = join(dir, "sealed-codex"), command = join(folder, "codex"), file = join(folder, "settings.json"), log = join(folder, "calls.jsonl");
  mkdirSync(folder, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { randomUUID } = require("node:crypto");
const settings = () => JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8")), args = process.argv.slice(2);
const note = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
if (args[0] === "--version") { console.log(settings().version ?? "codex-cli 0.180.0"); process.exit(0); }
if (args[0] !== "app-server") process.exit(2);
note({ start: args.slice(1), cwd: process.cwd(), variables: Object.keys(process.env).filter((name) => /^(CODEX_|CODING_)/.test(name)).sort() });
const given = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "-c" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const labelled = (text, reply) => reply.replace(/\\{(decision|source|session):([^}]*)\\}/g, (_, field, words) =>
  text.split("\\n").filter((line) => line.startsWith('{"' + field + '"') && line.includes(words)).map((line) => JSON.parse(line)[field])[0] ?? "none");
let originator;
const sessions = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "15"), threads = new Map();
const rollout = (id) => path.join(sessions, "rollout-2026-12-15T00-00-00-" + id + ".jsonl");
const record = (id, type, payload) => fs.appendFileSync(rollout(id), JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\\n");
const item = (id, turn, type, text) => record(id, "event_msg", { type: "item_completed", turn_id: turn, item: { type, id: randomUUID(), content: [{ type: "text", text }], ...(type === "AgentMessage" ? { phase: "final_answer" } : {}) } });
const handlers = {
  initialize: ({ clientInfo }) => { originator = clientInfo.name; return { userAgent: "stand-in" }; },
  "config/read": () => {
    while (settings().hold) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    const { servers = [], stubborn = [], config = {}, project } = settings();
    return { config: { mcp_servers: Object.fromEntries(servers.map((name) => [name, { command: "x", enabled: stubborn.includes(name) || !(given.mcp_servers ?? "").includes('"' + name + '"={enabled=false}') }])),
      notify: JSON.parse(given.notify ?? '["say"]'), web_search: JSON.parse(given.web_search ?? '"live"'), agents: { enabled: given["agents.enabled"] !== "false" }, ...config },
      origins: {}, layers: project ? [{ name: { type: "project", dotCodexFolder: "/srv/.codex" }, version: "1", config: project }] : [] };
  },
  "experimentalFeature/list": () => ({ data: ["shell_tool", "apps", "plugins", "hooks", "multi_agent", "multi_agent_v2", "image_generation", "view_image", "goals", "memories", "skill_mcp_dependency_install", "browser_use", "computer_use", "in_app_browser"]
    .map((name) => ({ name, enabled: (settings().on ?? []).includes(name) || given["features." + name] !== "false" })), nextCursor: null }),
  "mcpServerStatus/list": () => ({ data: (settings().servers ?? []).map((name) => ({ name, tools: (settings().tools ?? []).includes(name) ? { read: {} } : {} })), nextCursor: null }),
  "thread/start": (params) => { const id = randomUUID(); threads.set(id, params); return { thread: { id, status: { type: "idle" } } }; },
  "thread/resume": (params) => { threads.set(params.threadId, { ...params, started: true }); return { thread: { id: params.threadId, status: { type: "idle" } } }; },
  "thread/loaded/list": () => ({ data: [...threads.keys()], nextCursor: null }),
  "thread/turns/list": () => ({ data: [] }),
  "turn/start": ({ threadId: id, input }) => {
    const thread = threads.get(id), turn = randomUUID(), text = input.map((part) => part.text ?? "").join(""), { reply: checked, talk } = settings(), reply = text.startsWith("Question ") ? talk : checked;
    fs.mkdirSync(sessions, { recursive: true });
    if (!thread.started) record(id, "session_meta", { id, cwd: thread.cwd, timestamp: new Date().toISOString(), source: "vscode", originator });
    thread.started = true;
    record(id, "turn_context", { cwd: thread.cwd, approval_policy: thread.approvalPolicy, sandbox_policy: { type: thread.sandbox }, model: "gpt-5-codex" });
    record(id, "event_msg", { type: "task_started", turn_id: turn });
    record(id, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
    item(id, turn, "UserMessage", text);
    send({ method: "thread/status/changed", params: { threadId: id, status: { type: "active", activeFlags: [] } } });
    const check = /^(?:Check|Question) (\\S+)/.exec(text)?.[1];
    if (check && reply === undefined) return { turn: { id: turn } };
    item(id, turn, "AgentMessage", check ? labelled(text, reply.replaceAll("{check}", check)) : "ready");
    record(id, "event_msg", { type: "task_complete", turn_id: turn });
    send({ method: "thread/status/changed", params: { threadId: id, status: { type: "idle" } } });
    return { turn: { id: turn } };
  },
};
require("node:readline").createInterface({ input: process.stdin }).on("close", () => { note({ ended: true }); process.exit(0); }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  note({ method: message.method, params: message.params });
  const handler = handlers[message.method];
  send(handler ? { id: message.id, result: handler(message.params ?? {}) } : { id: message.id, error: { code: -32601, message: "unknown method" } });
});
`);
  chmodSync(command, 0o755);
  const set = (settings: SealedSettings) => { writeFileSync(`${file}.new`, JSON.stringify(settings)); renameSync(`${file}.new`, file); };
  set({});
  return { command, set, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { start?: string[]; cwd?: string; variables?: string[]; ended?: true; method?: string; params?: any }) };
}
