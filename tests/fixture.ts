import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { Hono } from "hono";
import type { FrameLocator, Page } from "playwright";
import { parseTargets, type Target } from "../src/config.ts";
import { createCodingApp } from "../src/server.ts";
import { listenForClaudePermissions } from "../src/claude/claude-permissions.ts";
import { AntigravityKept, AntigravityRuns, ConversationNames, ConversationPins, DraftStore, FolderStore, OpencodeChoices, OpencodeSends, UsageLog } from "../src/store.ts";
import { createCodex, sharedRuntime } from "../src/codex/codex.ts";
import { createAntigravityAcp } from "../src/antigravity/antigravity-acp.ts";
import { createAntigravityModels } from "../src/antigravity/antigravity-models.ts";
import { standInCodex } from "./codex-stand-in.ts";
import { standInAgy } from "./agy-stand-in.ts";
import { standInOpencode } from "./opencode-stand-in.ts";
import { createOpencodeDrive } from "../src/opencode/opencode-drive.ts";
import { createOpencodeModels } from "../src/opencode/opencode-models.ts";
import { createOpencodeServer } from "../src/opencode/opencode-server.ts";
import { claudeAgents, standInDaemon } from "./claude-stand-in.ts";
import { createRemoteWorkspaces, type RemoteWorkspaces } from "../src/remote/remote-workspace.ts";
import { codexBuild } from "../src/remote/worker.ts";
import type { ReplyQuestions } from "../src/reply-questions.ts";
import { createCodexes } from "../src/codex/codex-remote.ts";

export const base = "http://127.0.0.1:3263";
export const parent = "https://relay.test";
const targets = parseTargets([
  { id: "notes", name: "Notes site", description: "Synthetic notes repository.", directory: "/srv/example/notes", agents: ["claude", "codex"] },
  { id: "planner", name: "Planner", description: "Plan-only target.", directory: "/srv/example/planner", agents: ["claude"], permissionMode: "plan" },
]);

export { claudeAgents, standInDaemon };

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

/**
 * The app over a temporary folder, with stand-ins for every agent. `extraTargets` runs before any store loads, so a test
 * may also seed the data folder there.
 */
export async function setup(t: { after: (fn: () => void) => void }, extraTargets: (dir: string) => Target[] = () => [],
  options: { opencodeWaits?: { confirm: number }; remote?: (dir: string) => RemoteWorkspaces; deviceCodexPath?: () => string; claudePath?: string } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coding-sessions-")));
  // Before the folder's own removal, because it ends the processes that its log there names.
  const opencodeRoot = join(dir, "opencode"), opencode = standInOpencode(t, dir, opencodeRoot);
  t.after(() => rmSync(dir, { recursive: true }));
  const extra = extraTargets(dir);
  const dataFile = join(dir, "data", "drafts.json");
  // Synthetic transcripts, in the tools' own folders.
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  process.env.CODEX_HOME = join(dir, "codex");
  // Codex's shared app-server, running, with no conversation loaded; tests answer more of its methods as they need.
  const codex = await standInCodex(t, dir);
  codex.setModels([{ model: "gpt-5-mini", displayName: "GPT-5 Mini", isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    { model: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }]);
  codex.answers["thread/loaded/list"] = () => ({ data: [], nextCursor: null });
  codex.answers["thread/resume"] = (params) => ({ thread: { id: params.threadId, status: { type: "idle" } } });
  codex.answers["thread/start"] = () => ({ thread: { id: "019f0000-0000-7000-8000-00000000c0de" } });
  codex.answers["turn/start"] = () => ({ turn: { id: "turn-1" } });
  // The app's Codex client uses the stand-in; `codexPath` stays the usage tests' own `codex-cli`.
  const codexClient = createCodex(codex.command, sharedRuntime(codex.command, join(dir, "data", "codex-attachments")));
  t.after(() => codexClient.close());
  const permissionSocket = join(dir, "data", "claude-permissions", "hook.sock");
  const claudePermissions = await listenForClaudePermissions(permissionSocket, claudeAgents.command);
  t.after(() => claudePermissions.close());
  // agy acp, as the stand-in, typing each prompt into the synthetic store's transcript; it waits less than the product.
  const antigravityRoot = join(dir, "antigravity"), agy = await standInAgy(t, dir, { typed: (id, text) => agyTyped(antigravityRoot, id, text) });
  const antigravity = createAntigravityAcp({ command: agy.command, root: antigravityRoot,
    attachmentRoot: join(dir, "data", "antigravity-attachments"), runs: new AntigravityRuns(join(dir, "data")),
    waits: { confirm: 500, stop: 300, idle: 60_000 } });
  t.after(async () => { antigravity.close(); await Promise.all(agy.spawns.map((spawn) => spawn.exited)); });
  // `agy models` and agy's usage, as a stand-in of its own, so their runs stay apart from the `agy acp` processes a test
  // counts.
  mkdirSync(join(dir, "agy-models"));
  const agyModels = await standInAgy(t, join(dir, "agy-models"), { typed: () => {} });
  const antigravityModels = createAntigravityModels({ command: agyModels.command, kept: new AntigravityKept(join(dir, "data")) });
  // This app's OpenCode server, as that stand-in over the synthetic store (opencodeStore); it runs once a test starts or sends.
  const opencodeServer = createOpencodeServer({ command: opencode.command, dataDir: join(dir, "data"), waits: { again: 10 } });
  const opencodeDrive = createOpencodeDrive({ root: opencodeRoot, sends: new OpencodeSends(join(dir, "data")), choices: new OpencodeChoices(join(dir, "data")), waits: { confirm: 5000, late: 300, look: 10, again: 10, ...options.opencodeWaits }, server: opencodeServer });
  // Other devices, when a test gives them (tests/remote-stand-in.ts), each Codex conversation there through the stand-in
  // for Codex's private app-server the test names; else none.
  const build = () => {
    const remote = options.remote?.(dir) ?? createRemoteWorkspaces([], { sshPath: "ssh", build: () => codexBuild(codex.command, join(dir, "data", "workers")) });
    const codexes = createCodexes({ local: codexClient, codexPath: options.deviceCodexPath?.() ?? codex.command, dataDir: join(dir, "data"), remote });
    t.after(() => { remote.close(); codexes.close(); });
    return createCodingApp({ remote, claudePermissions, hosts: ["127.0.0.1:3263", "localhost:3263", "coding.example.test"], targets: [...targets, ...extra],
      parentOrigins: [parent], dataDir: join(dir, "data"), store: new DraftStore(join(dir, "data")), folders: new FolderStore(join(dir, "data")),
      pins: new ConversationPins(join(dir, "data")), names: new ConversationNames(join(dir, "data")), claudePath: options.claudePath ?? claudeAgents.command, codexPath: join(dir, "codex-cli"),
      codex: codexes,
      mailboxDir: join(dir, "mailbox"), opencodeRoot, opencode: opencodeDrive, opencodeModels: createOpencodeModels({ server: opencodeServer, dataDir: join(dir, "data") }), antigravityRoot, antigravity, antigravityModels, usageLog: new UsageLog(join(dir, "data")),
      terminal: { shell: standInShell(dir), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir } } });
  };
  let app = build();
  app.opencodeMail.begin();
  // The app again over the same data folder, as after a service restart: this one's device clients stay until the test ends.
  const restart = () => { app = build(); app.opencodeMail.begin(); };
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
  return { app, codex, opencode, agy, agyModels, antigravity, dir, dataFile, seen, request, call, draft, status, screen, action, post, claudePermissions, permissionSocket, restart,
    /** A message the coding mailbox hands over for an OpenCode conversation. */
    take: (...handed: Parameters<typeof app.opencodeMail.take>) => app.opencodeMail.take(...handed),
    /** What the server's timer does for the orchestrators and quiet sessions. */
    check: () => app.check(),
    /** From now on `check` asks about quiet sessions too, as the app does once it runs alone on its mailbox. */
    askAboutQuiet: () => app.askAboutQuiet() };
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
/** Those lines of a session that ran in `folder`. A session at rest gets a message only where its folder is. */
export const inFolder = (lines: Record<string, any>[], folder: string) => lines.map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: folder } } : "cwd" in line ? { ...line, cwd: folder } : line);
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
/** A subagent's rollout, which Codex writes beside its parent's and the sidebar never shows. */
export const codexSubagentLines = (id: string, parent: string) => codexLines(id).map((line) => line.type === "session_meta"
  ? { ...line, payload: { ...line.payload, source: { subagent: "review" }, parent_thread_id: parent } } : line);

/** One step of an Antigravity transcript, as agy 1.5.27 writes `transcript_full.jsonl` (src/antigravity/antigravity-transcript.ts). */
export const agyStep = (index: number, second: number, type: string, fields: object = {}) =>
  ({ step_index: index, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", type, status: "DONE", created_at: at(second).replace(/\.000Z$/, "Z"), ...fields });
/** A conversation's steps: a typed request in agy's wrapping, a command, its result and the reply. */
export const agyLines = (prompt = "List the files.") => [
  agyStep(0, 1, "USER_INPUT", { content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe time is now.\n</ADDITIONAL_METADATA>` }),
  agyStep(1, 2, "PLANNER_RESPONSE", { model: "gemini-model", thinking: "Look first.", tool_calls: [{ name: "run_command",
    args: { CommandLine: "ls", WaitMsBeforeAsync: 5000, toolSummary: "List" } }] }),
  agyStep(2, 3, "GENERIC", { content: "Created At: 2026-01-01 08:00:03\nCompleted At: 2026-01-01 08:00:03\na.ts\nb.ts" }),
  agyStep(3, 4, "PLANNER_RESPONSE", { model: "gemini-model", content: "Two **files**." }),
];

/**
 * A synthetic Antigravity data folder at `root`, in agy's own layout: its conversation list (conversation_summaries.db
 * in WAL mode, with the columns the probe found) and each conversation's full transcript. `conversation` writes a row;
 * `workspace` is a folder, or the raw `workspace_uris` text; `background` keeps `not_fully_idle` at 1 (by default it
 * follows `working`). `steps` writes a transcript, with its mtime when given; `typed` appends a typed request to one.
 */
export function antigravityStore(root: string) {
  mkdirSync(root, { recursive: true });
  const database = () => new DatabaseSync(join(root, "conversation_summaries.db"));
  const created = database();
  created.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT,
      parent_conversation_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, last_modified_time TEXT, last_user_input_time TEXT);`);
  created.close();
  const conversation = (id: string, { title = "", preview = "", workspace = "/srv/example/notes", parent = "", working = false, background = working, modified = Date.now() }:
    { title?: string; preview?: string; workspace?: string; parent?: string; working?: boolean; background?: boolean; modified?: number } = {}) => {
    const uris = workspace.startsWith("/") ? JSON.stringify([pathToFileURL(workspace).href]) : workspace;
    const time = new Date(modified).toISOString().replace("T", " ").replace("Z", "123456+00:00");
    const write = database();
    write.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)").run(id, title, preview, uris, parent,
      working ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE", background ? 1 : 0, time, time);
    write.close();
  };
  const path = (id: string) => join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const steps = (id: string, lines: object[], mtime?: number) => {
    const file = path(id);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, lines.map((line) => JSON.stringify(line) + "\n").join(""));
    if (mtime !== undefined) utimesSync(file, mtime / 1000, mtime / 1000);
    return file;
  };
  return { conversation, steps, typed: (id: string, text: string) => agyTyped(root, id, text) };
}

/** Appends a typed request to a conversation's transcript in the synthetic agy store at `root`, as agy writes a prompt. */
export function agyTyped(root: string, id: string, text: string) {
  const file = join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const index = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(agyStep(index, index + 1, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })) + "\n");
}

/** What the sign-in tables of a synthetic OpenCode store hold; no answer of this app may contain it. */
export const OPENCODE_SECRET = "invented-secret-token";
/** An id as OpenCode makes them: a prefix, 12 hex digits that grow, and 14 letters and digits. */
export const opencodeId = (prefix: "ses" | "msg" | "prt", n: number, tail = "AbCdEfGhIjKlMn") => `${prefix}_${n.toString(16).padStart(12, "0")}${tail}`;

/**
 * A synthetic OpenCode store under `root`, OpenCode's data folder: the tables of OpenCode 1.18.32 this app reads, with
 * the columns its source gives them, and its sign-in tables with an invented secret. `session` and `message` write a row
 * or replace it. A message's `parts` are its parts' data in order; their ids follow the message's own number `n`.
 */
export function opencodeStore(root: string) {
  mkdirSync(root, { recursive: true });
  const write = (run: (database: DatabaseSync) => void) => { const database = new DatabaseSync(join(root, "opencode.db")); try { run(database); } finally { database.close(); } };
  write((database) => database.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL,
      path TEXT, title TEXT NOT NULL, version TEXT NOT NULL, revert TEXT, metadata TEXT, permission TEXT, agent TEXT, model TEXT, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, time_compacting INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX part_message_id_id_idx ON part (message_id, id);
    CREATE TABLE account (id TEXT, access_token TEXT); INSERT INTO account VALUES ('a', '${OPENCODE_SECRET}');
    CREATE TABLE control_account (email TEXT, access_token TEXT); INSERT INTO control_account VALUES ('b', '${OPENCODE_SECRET}');
    CREATE TABLE credential (id TEXT, value TEXT); INSERT INTO credential VALUES ('c', '${OPENCODE_SECRET}');`));
  const text = (value: unknown) => value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value);
  const session = (id: string, { title = "", folder = "/srv/example/notes", parent, at = Date.now(), created = at, archived, revert, model }:
    { title?: string; folder?: string; parent?: string; at?: number; created?: number; archived?: number; revert?: object; model?: object } = {}) =>
    write((database) => database.prepare(`INSERT OR REPLACE INTO session (id, project_id, slug, version, parent_id, directory, title, revert, model, time_created, time_updated, time_archived)
      VALUES (?, 'project', 'slug', '1.18.32', ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, parent ?? null, folder, title, text(revert), text(model), created, at, archived ?? null));
  const message = (sessionId: string, n: number, at: number, data: object | string, parts: (object | string)[] = [], written = at) => write((database) => {
    const id = opencodeId("msg", n);
    database.prepare("INSERT OR REPLACE INTO message VALUES (?, ?, ?, ?, ?)").run(id, sessionId, at, written, text(data));
    parts.forEach((part, k) => database.prepare("INSERT OR REPLACE INTO part VALUES (?, ?, ?, ?, ?, ?)").run(opencodeId("prt", n * 100 + k), id, sessionId, at, written, text(part)));
  });
  const read = (query: string, ...values: string[]) => { let rows: object[] = []; write((database) => { rows = database.prepare(query).all(...values); }); return rows; };
  return { session, message, write, read,
    /** A prompt, and an answer: finished with `stop` unless `fields` say otherwise. */
    prompt: (sessionId: string, n: number, at: number, said: string) => message(sessionId, n, at, { role: "user", time: { created: at } }, [{ type: "text", text: said }]),
    answer: (sessionId: string, n: number, at: number, parts: (object | string)[], fields: object = {}, written = at) =>
      message(sessionId, n, at, { role: "assistant", modelID: "example-model", time: { created: at, completed: written }, finish: "stop", ...fields }, parts, written) };
}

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
    if (frame.startsWith(":")) return next(); // a keep-alive comment
    return JSON.parse(frame.slice(frame.indexOf("data:") + 5));
  };
  const ready = await next();
  const follow = (conversation: object, streamId = ready.streamId) => app.request(base + `/api/events/${streamId}/follow`, {
    method: "POST", headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, body: JSON.stringify(conversation) });
  return { ready, next, follow };
}

/**
 * Opens the workspace menu of a screen in a browser test, and answers once its rows are at rest. The menu takes 200 ms
 * to unfold. Playwright scrolls a click's target into view, which scrolls the half-open menu; the browser takes that
 * scroll back as the menu grows, so the rows move under the pointer and a press and its release can land on two rows.
 * That chooses nothing, and Playwright still reports the click done. So every press in the menu comes after this.
 */
export async function openWorkspaceMenu(screen: Page | FrameLocator) {
  await screen.getByRole("button", { name: /Open workspace/ }).click();
  await screen.locator(".menu").evaluate((menu) => Promise.all(menu.closest(".fold")!.getAnimations().map((animation) => animation.finished)));
}

/** Opens the workspace menu and presses its row `name`: a workspace, or one of the menu's own actions. */
export async function chooseWorkspace(screen: Page | FrameLocator, name: string) {
  await openWorkspaceMenu(screen);
  await screen.getByRole("button", { name, exact: true }).click();
}

export async function recentConversation(request: (path: string) => Promise<Response>, id: string) {
  const { groups } = await (await request("/api/sessions")).json();
  return groups.flatMap((group: { sessions: unknown[] }) => group.sessions).find((row: { conversation?: { id: string } }) => row.conversation?.id === id);
}

/** The rule for replies that ask (reply-questions.ts), for a conversations module made without the app: none asks. */
export const noQuestions: ReplyQuestions = { mayAsk: () => false, of: () => ({}) };
