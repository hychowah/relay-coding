import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { parseTargets, type Target } from "../src/config.ts";
import { Hapi } from "../src/hapi.ts";
import { createCodingApp } from "../src/server.ts";
import { listenForClaudePermissions } from "../src/claude-permissions.ts";
import { ConversationNames, ConversationPins, DraftStore, FolderStore } from "../src/store.ts";
import { createCodex } from "../src/codex.ts";
import { standInCodex } from "./codex-stand-in.ts";

export const base = "http://127.0.0.1:3263";
export const parent = "https://relay.test";
// A synthetic hapi settings file. Only cliApiToken may be used; nothing from it may be shown.
export const hapiSettings = { cliApiToken: "synthetic-access-token", machineId: "machine-from-settings",
  serverUrl: "https://private-address.test", otherSecret: "synthetic-other-secret" };
export const secrets = [hapiSettings.cliApiToken, hapiSettings.serverUrl, hapiSettings.otherSecret];
const targets = parseTargets([
  { id: "notes", name: "Notes site", description: "Synthetic notes repository.", directory: "/srv/example/notes", agents: ["claude", "codex"] },
  { id: "planner", name: "Planner", description: "Plan-only target.", directory: "/srv/example/planner", agents: ["claude"], permissionMode: "plan" },
]);

/** A stand-in for hapi's HTTP interface, recording every call it receives. */
async function standInHapi() {
  const calls: { path: string; auth?: string; body?: any }[] = [];
  const behaviour = { upload: { success: true, path: "/uploads/assigned-by-hapi" } as object | ((index: number) => object), uploads: 0, messageStatus: 200,
    listStatus: 200, sessions: [] as object[], session: {} as Record<string, any>, messages: [] as unknown[], answerStatus: 200,
    messagePage: undefined as ((query: Record<string, string>) => object) | undefined,
    readThroughRevision: 0, events: [] as object[],
    // hapi keeps its event stream open, as the real one does, until the request ends. Set, each stream ends once it
    // has sent `events`, as when hapi restarts; `eventsStatus` other than 200 refuses it, as while hapi starts.
    eventsEnd: false, eventsStatus: 200 };
  const hapi = new Hono();
  hapi.use(async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    calls.push({ path: pathname + search, auth: c.req.header("Authorization"), body: ["POST", "PATCH", "PUT"].includes(c.req.method) ? await c.req.json() : undefined });
    await next();
  });
  hapi.post("/api/auth", (c) => calls.at(-1)!.body.accessToken === hapiSettings.cliApiToken
    ? c.json({ token: `jwt-${calls.length}`, user: { id: 1 } }) : c.json({ error: "Invalid access token" }, 401));
  // Errors echo the token so the tests can check that it is removed.
  hapi.get("/api/sessions", (c) => behaviour.listStatus === 200 ? c.json({ sessions: behaviour.sessions })
    : c.json({ error: `Not connected; token ${hapiSettings.cliApiToken}` }, behaviour.listStatus as 503));
  // `upload` may answer each upload by its count, starting at 1.
  hapi.post("/api/sessions/:id/upload", (c) => c.json(typeof behaviour.upload === "function" ? behaviour.upload(++behaviour.uploads) : behaviour.upload));
  hapi.post("/api/sessions/:id/upload/delete", (c) => c.json({ success: true }));
  hapi.post("/api/sessions/:id/messages", (c) => behaviour.messageStatus === 200 ? c.json({ ok: true })
    : c.json({ error: `Session is inactive; token ${hapiSettings.cliApiToken}` }, behaviour.messageStatus as 409));
  hapi.get("/api/sessions/:id", (c) => behaviour.session[c.req.param("id")] ? c.json({ session: behaviour.session[c.req.param("id")] })
    : c.json({ error: `Session not found; token ${hapiSettings.cliApiToken}` }, 404));
  hapi.put("/api/sessions/:id/pin", (c) => {
    const session = behaviour.session[c.req.param("id")];
    if (!session) return c.json({ error: "Session not found" }, 404);
    const { mode } = calls.at(-1)!.body;
    if (!["global", "none"].includes(mode)) return c.json({ error: "Invalid mode" }, 400);
    session.globalPinned = mode === "global";
    return c.json({ ok: true });
  });
  hapi.patch("/api/sessions/:id", (c) => {
    const session = behaviour.session[c.req.param("id")];
    if (!session) return c.json({ error: "Session not found" }, 404);
    session.metadata.name = calls.at(-1)!.body.name;
    return c.json({ ok: true });
  });
  hapi.get("/api/sessions/:id/messages", (c) => c.json(behaviour.messagePage?.(c.req.query())
    ?? { messages: behaviour.messages, page: { hasMore: false, readThroughRevision: behaviour.readThroughRevision } }));
  // hapi's resume can merge the stopped session into a new one and answers with that id (syncEngine.resumeSession).
  hapi.post("/api/sessions/:id/resume", (c) => c.json({ type: "success", sessionId: `resumed-${c.req.param("id")}` }));
  hapi.post("/api/sessions/:id/permissions/:requestId/:decision", (c) => c.json({ error: "Request not found" }, behaviour.answerStatus as 200));
  hapi.post("/api/sessions/:id/abort", (c) => c.json({ ok: true }));
  hapi.post("/api/sessions/:id/:setting{model|effort|model-reasoning-effort|permission-mode}", (c) => c.json({ ok: true }));
  const codexModels = [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: ["low", "high"] }];
  hapi.get("/api/sessions/:id/codex-models", (c) => c.json({ success: true, models: codexModels }));
  hapi.get("/api/events", (c) => behaviour.eventsStatus !== 200 ? c.json({ error: "Starting" }, behaviour.eventsStatus as 503) : stream(c, async (events) => {
    await events.write(behaviour.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    if (!behaviour.eventsEnd) await new Promise<void>((done) => events.onAbort(done));
  }));
  const server = serve({ fetch: hapi.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, behaviour, close: () => server.close() };
}

// One stand-in for the `claude` command. `agents --json` prints its list file; `--bg` starts or wakes a session in
// that list, under its `--name` or, for a copy, the copied session's name, and `stop` removes one, printing what the
// real one prints. A `.stop-fails` file beside the list makes `stop` fail. A folder with an `untrusted` file is not
// trusted. It records each other call's folder and arguments. `attach` draws Claude Code's screen as
// claude-attach-stand-in.cjs describes. The app keeps the list's answer for 5 s, so a test that changes the file moves
// the clock on.
const attachStandIn = fileURLToPath(new URL("./claude-attach-stand-in.cjs", import.meta.url));
const standInClaude = (list: string, calls: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2), agents = JSON.parse(fs.readFileSync(${JSON.stringify(list)}, "utf8"));
if (args[0] === "--version") {
  console.log(fs.existsSync(${JSON.stringify(list)} + ".version") ? fs.readFileSync(${JSON.stringify(list)} + ".version", "utf8") : "2.1.332 (Claude Code)");
  process.exit(0);
}
if (args[0] === "workspace-trust") {
  if (fs.existsSync("trust-unsupported")) process.exit(1);
  const root = fs.readFileSync("untrusted", "utf8") || process.cwd();
  console.log(JSON.stringify({ trusted: false, directory: process.cwd(), root }));
  process.exit(0);
}
if (args[0] === "--print") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { type, request_id, request } = JSON.parse(line);
    if (type !== "control_request" || !args.includes("--no-session-persistence")) process.exit(1);
    let trust;
    if (request.subtype === "initialize" && request.workspaceTrust) {
      const root = fs.readFileSync("untrusted", "utf8") || process.cwd();
      const recorded = request.workspaceTrust.directory === root && request.workspaceTrust.accepted === true && !fs.existsSync("trust-unconfirmed");
      if (recorded) fs.unlinkSync("untrusted");
      trust = { workspace_trust_recorded: recorded };
    }
    const response = request.subtype === "initialize" ? trust ?? { account: "private" }
      : request.subtype === "get_usage" && request.skip_behaviors ? {
        rate_limits: { seven_day_opus: { utilization: 90 }, seven_day: { utilization: 0, resets_at: "2031-03-01T12:00:00Z" } }
      } : null;
    if (!response) process.exit(1);
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } }));
  });
  return;
}
if (args[0] === "attach") {
  require(${JSON.stringify(attachStandIn)})(${JSON.stringify(list)}, ${JSON.stringify(calls)}, args[1]);
  return;
}
if (args[0] === "agents") {
  // A \`.slow\` file beside the list makes this one read answer after that many ms, and is removed.
  const slow = ${JSON.stringify(list)} + ".slow";
  if (fs.existsSync(slow)) {
    const wait = Number(fs.readFileSync(slow, "utf8"));
    fs.rmSync(slow);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  }
  process.stdout.write(JSON.stringify(agents));
  // A session started in a folder with a \`listed-late\` file gets its process id at the next look, as real ones can.
  // A \`nextPid\` entry shows that process id from the next look, as a worker that restarted under the same id.
  for (const agent of agents) {
    if (agent.late) { delete agent.late; agent.pid = process.ppid; }
    else if (agent.nextPid) { agent.pid = agent.nextPid; delete agent.nextPid; }
  }
  fs.writeFileSync(${JSON.stringify(list)}, JSON.stringify(agents));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
const save = () => fs.writeFileSync(${JSON.stringify(list)}, JSON.stringify(agents));
if (args[0] === "stop") {
  const index = agents.findIndex((agent) => agent.id === args[1]);
  if (index < 0) { console.error("No background session " + args[1]); process.exit(1); }
  if (fs.existsSync(${JSON.stringify(list)} + ".stop-fails")) { console.error("Could not stop " + args[1]); process.exit(1); }
  agents.splice(index, 1);
  save();
  console.log("stopped " + args[1]);
  process.exit(0);
}
if (fs.existsSync("untrusted")) {
  // The real one exits 0 here too.
  console.error("Workspace not trusted. Run \`claude\` in " + process.cwd() + " once and accept the trust prompt, then retry.");
  process.exit(0);
}
const resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
const promptlessResume = resumed && args.length === 3;
if (promptlessResume && fs.readFileSync(0, "utf8") !== "") process.exit(1);
// A parked session, listed without a process id as the real list shows a stopped job, wakes under its own id.
// A session listed with a process id still runs, and is copied under a new id. So is one that a record in
// CLAUDE_CONFIG_DIR/sessions names under another pid namespace: Claude Code 2.1.335 counts such a record as live.
const parked = resumed ? agents.findIndex((agent) => agent.sessionId === resumed && !agent.pid) : -1;
if (parked >= 0) agents.splice(parked, 1);
const heldElsewhere = (sessionId) => {
  const folder = require("node:path").join(process.env.CLAUDE_CONFIG_DIR, "sessions");
  const machine = fs.existsSync("/etc/machine-id") ? fs.readFileSync("/etc/machine-id", "utf8").trim() : "";
  const domain = "linux:" + machine + ":" + fs.readlinkSync("/proc/self/ns/pid");
  if (!fs.existsSync(folder)) return false;
  return fs.readdirSync(folder).filter((name) => /^\\d+\\.json$/.test(name)).some((name) => {
    const record = JSON.parse(fs.readFileSync(require("node:path").join(folder, name), "utf8"));
    return record.sessionId === sessionId && record.pidDomain !== undefined && record.pidDomain !== domain;
  });
};
const copied = resumed ? agents.find((agent) => agent.sessionId === resumed) ?? (heldElsewhere(resumed) ? {} : undefined) : undefined;
const sessionId = resumed && !copied ? resumed : crypto.randomUUID(), id = sessionId.slice(0, 8);
const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : copied?.name;
agents.push({ id, sessionId, kind: "background", cwd: process.cwd(), status: promptlessResume ? "idle" : "busy", state: promptlessResume ? "done" : "working",
  ...(name !== undefined ? { name } : {}),
  ...(fs.existsSync("listed-late") ? { late: true } : { pid: process.ppid }) });
save();
if (sessionId === resumed) console.log("note: woke session " + id + " with its saved options (--permission-mode, --model).");
console.log("backgrounded · " + id + (resumed ? " · a name" : "") + "\\n  claude attach " + id + "   open it\\n  claude stop " + id + "     stop it");
// In a folder with a \`bg-fails\` file it fails after printing the id.
if (fs.existsSync("bg-fails")) process.exit(1);
`;
// A stand-in for Claude Code's daemon, on the control socket Claude Code uses for this CLAUDE_CONFIG_DIR. It records
// each reply request and answers it with the next of `answers`, the last one again and again; a function's answer
// is what it returns.
export async function standInDaemon(t: { after: (fn: () => void) => void }, config: string) {
  const folder = join("/tmp", `cc-daemon-${process.getuid!()}`, createHash("sha256").update(config).digest("hex").slice(0, 8));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const requests: { op: string; text: string; short: string; nextTurn?: boolean }[] = [], answers: (object | null | (() => object))[] = [];
  const server = createServer((socket) => {
    let got = "";
    socket.on("data", (chunk) => {
      got += chunk;
      if (!got.includes("\n")) return;
      const request = JSON.parse(got.slice(0, got.indexOf("\n")));
      // A real daemon may ping this socket when it looks for stale ones.
      if (request.op !== "reply") return socket.end();
      requests.push(request);
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      // null: it takes the line and closes without an answer.
      if (next === null) return socket.end();
      socket.end(JSON.stringify(typeof next === "function" ? next() : next) + "\n");
    });
  });
  await new Promise<void>((done) => server.listen(join(folder, "control.sock"), done));
  t.after(() => server.close());
  return { requests, answer: (...list: typeof answers) => answers.splice(0, answers.length, ...list) };
}

export const claudeAgents = (() => {
  const folder = mkdtempSync(join(tmpdir(), "coding-claude-")), list = join(folder, "agents.json"), calls = join(folder, "calls.jsonl");
  const command = join(folder, "claude");
  writeFileSync(list, "[]");
  writeFileSync(command, standInClaude(list, calls));
  chmodSync(command, 0o755);
  after(() => rmSync(folder, { recursive: true }));
  /** The calls since the last one read, as {cwd, args}. */
  const ran = () => {
    const text = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    rmSync(calls, { force: true });
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { cwd: string; args: string[] });
  };
  return { command, list, ran };
})();

/**
 * A stand-in for the user's login shell: /bin/sh, after noting its process id in the folder's shells.log,
 * so a test can count the shells the screen opened and those still running.
 */
function standInShell(dir: string) {
  const shell = join(dir, "shell");
  writeFileSync(shell, `#!/bin/sh\necho $$ >> '${join(dir, "shells.log")}'\nexec /bin/sh "$@"\n`);
  chmodSync(shell, 0o755);
  return shell;
}
export function shells(dir: string) {
  const log = join(dir, "shells.log");
  const pids = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number) : [];
  const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return { opened: pids.length, live: pids.filter(running).length };
}

export async function setup(t: { after: (fn: () => void) => void }, extraTargets: (dir: string) => Target[] = () => []) {
  const hapi = await standInHapi();
  t.after(hapi.close);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coding-sessions-")));
  t.after(() => rmSync(dir, { recursive: true }));
  const settingsFile = join(dir, "hapi-settings.json");
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));
  const dataFile = join(dir, "data", "drafts.json");
  // Synthetic transcripts, in the tools' own folders.
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  process.env.CODEX_HOME = join(dir, "codex");
  const client = new Hapi(hapi.url, settingsFile);
  // Codex's shared app-server, running, with no conversation loaded; tests answer more of its methods as they need.
  const codex = await standInCodex(t, dir);
  codex.setModels([{ model: "gpt-5-mini", displayName: "GPT-5 Mini", isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    { model: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }]);
  codex.answers["thread/loaded/list"] = () => ({ data: [], nextCursor: null });
  codex.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "idle" } } });
  codex.answers["thread/start"] = () => ({ thread: { id: "019f0000-0000-7000-8000-00000000c0de" } });
  codex.answers["turn/start"] = () => ({ turn: { id: "turn-1" } });
  // The app's Codex client uses the stand-in; `codexPath` stays the usage tests' own `codex-cli`.
  const codexClient = createCodex(codex.command, join(dir, "data", "codex-attachments"));
  t.after(() => codexClient.close());
  const permissionSocket = join(dir, "data", "claude-permissions", "hook.sock");
  const claudePermissions = await listenForClaudePermissions(permissionSocket, claudeAgents.command);
  t.after(() => claudePermissions.close());
  const app = createCodingApp({ claudePermissions, hosts: ["127.0.0.1:3263", "localhost:3263", "coding.example.test"], targets: [...targets, ...extraTargets(dir)],
    parentOrigins: [parent], dataDir: join(dir, "data"), store: new DraftStore(join(dir, "data")), folders: new FolderStore(join(dir, "data")), hapi: client, hapiSettingsFile: settingsFile,
    pins: new ConversationPins(join(dir, "data")), names: new ConversationNames(join(dir, "data")), claudePath: claudeAgents.command, codexPath: join(dir, "codex-cli"), codex: codexClient,
    terminal: { shell: standInShell(dir), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir } } });
  const seen: string[] = [];
  const request = async (path: string, init?: RequestInit) => {
    const response = await app.request(path.startsWith("http") ? path : base + path, init);
    seen.push(await response.clone().text());
    return response;
  };
  const call = async (operation: string, args: Record<string, unknown>) => {
    const response = await request("/_relay/call", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation, arguments: args }) });
    assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    const body = await response.text();
    assert.ok(body.endsWith("\n"));
    const events = body.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.type === "result" || event.type === "error").length, 1);
    return events.at(-1);
  };
  // A Codex draft, which Codex's shared app-server starts.
  const draft = async (args: Record<string, unknown> = {}) =>
    (await call("sessions.draft", { targetId: "notes", agent: "codex", request: "Add the paper at https://example.org/paper.", ...args })).result.data;
  const status = async (draftId: string) => (await call("sessions.status", { draftId })).result.data;
  const screen = async (draftId: string) => (await request(`/api/drafts/${draftId}`)).json();
  const action = (id: string, kind: "start" | "discard", body: unknown = {}, headers: Record<string, string> = {}) =>
    request(`/api/drafts/${id}/${kind}`, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  return { app, hapi, client, codex, dir, dataFile, settingsFile, seen, request, call, draft, status, screen, action, post, claudePermissions, permissionSocket };
}

/**
 * Runs the real PermissionRequest hook command, as Claude Code would, with `input` on stdin. Settles when it exits,
 * with what it printed and its exit code; `running` is the hook process while it waits.
 */
export function runPermissionHook(socket: string | undefined, input: string | object) {
  let child!: ReturnType<typeof execFile>;
  const done = new Promise<{ stdout: string; code: number | null }>((settle) => {
    child = execFile(process.execPath, [join(import.meta.dirname, "..", "src", "claude-permission-hook.ts"), ...(socket ? [socket] : [])],
      (error, stdout) => settle({ stdout, code: error ? (error as { code?: number }).code ?? null : 0 }));
    child.stdin!.end(typeof input === "string" ? input : JSON.stringify(input));
  });
  return { done, running: child };
}

/** A PermissionRequest hook's input from the conversation `sessionId`, as Claude Code 2.1.340 sends it. */
export const permissionRequest = (sessionId: string, fields: object = {}) => ({
  session_id: sessionId, transcript_path: "/srv/example/transcript.jsonl", cwd: "/srv/example/notes", permission_mode: "default",
  hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "touch /srv/example/notes/b.txt", description: "Create b.txt" },
  permission_suggestions: [{ type: "addDirectories", directories: ["/srv/example/notes"], destination: "session" },
    { type: "setMode", mode: "acceptEdits", destination: "session" }], ...fields });

/** A target over a temporary git repository, with a second worktree outside the repository's folder. */
export function gitTarget(dir: string): Target {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "Start");
  git("worktree", "add", "-q", "-b", "fix-x", join(dir, "repo-fix-x"));
  return { id: "repo", name: "Repo", description: "Synthetic repository.", directory: repo, agents: ["claude"], permissionMode: "acceptEdits" };
}

// Synthetic transcripts in the tools' own formats, under the folders setup() points them to.
export const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
export const said = (uuid: string, second: number, role: "user" | "assistant", content: unknown, fields: object = {}) =>
  ({ type: role, uuid, sessionId: "x", cwd: "/srv/example/notes", timestamp: at(second), message: { role, content }, ...fields });
export function transcript(dir: string, agent: "claude" | "codex", id: string, lines: object[], mtime?: number) {
  const file = agent === "claude" ? join(dir, "claude", "projects", "-srv-example-notes", `${id}.jsonl`)
    : join(dir, "codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => JSON.stringify(line) + "\n").join(""));
  if (mtime !== undefined) utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}
export const claudeLines = [
  { type: "ai-title", aiTitle: "Login fix", sessionId: "x" },
  said("u1", 1, "user", "Fix the login check."),
  said("m1", 2, "user", "<command-name>/model</command-name>", { isMeta: true }),
  said("s1", 3, "assistant", [{ type: "text", text: "A subagent's line." }], { isSidechain: true }),
  said("a1", 4, "assistant", [{ type: "text", text: "I will **fix** it." }]),
];
/** A record of Codex's completed item: what a rollout shows of typed text and replies. */
export const codexItem = (second: number, type: "UserMessage" | "AgentMessage" | "Plan", text: string) => ({ timestamp: at(second), type: "event_msg",
  payload: { type: "item_completed", turn_id: "turn-1", item: { type, id: `item-${second}`,
    ...(type === "Plan" ? { text } : { content: [{ type: "text", text }] }), ...(type === "AgentMessage" ? { phase: "final_answer" } : {}) } } });
/** A rollout as Codex stores it: its start, a turn's start, the prompt as the model reads it, and the completed items. */
export const codexLines = (id: string): Record<string, any>[] => [
  { timestamp: at(1), type: "session_meta", payload: { id, cwd: "/srv/example/notes", timestamp: at(1), source: "cli" } },
  { timestamp: at(2), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
  { timestamp: at(2), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add a test." }] } },
  codexItem(2, "UserMessage", "Add a test."),
  { timestamp: at(3), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Added it." }] } },
  codexItem(3, "AgentMessage", "Added it."),
];

/**
 * The screen's update stream, read as the page reads it: `next()` answers its next event. It has already given
 * `ready`, whose stream id `follow` posts to.
 */
export async function updateStream(app: Hono, t: { after: (fn: () => unknown) => void }) {
  const response = await app.request(base + "/api/events", { headers: { "Sec-Fetch-Site": "same-origin" } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let buffer = "";
  const next = async (): Promise<Record<string, unknown>> => {
    let end;
    while ((end = buffer.indexOf("\n\n")) < 0) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The update stream ended.");
      buffer += value;
    }
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return JSON.parse(frame.slice(frame.indexOf("data:") + 5));
  };
  const ready = await next();
  const follow = (conversation: object, streamId = ready.streamId) => app.request(base + `/api/events/${streamId}/follow`, {
    method: "POST", headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, body: JSON.stringify(conversation) });
  return { ready, next, follow };
}

export async function recentConversation(request: (path: string) => Promise<Response>, id: string) {
  const { groups } = await (await request("/api/sessions")).json();
  return groups.flatMap((group: { sessions: unknown[] }) => group.sessions).find((row: { conversation?: { id: string } }) => row.conversation?.id === id);
}
