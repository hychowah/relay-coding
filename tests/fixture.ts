import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { parseTargets, type Target } from "../src/config.ts";
import { Hapi } from "../src/hapi.ts";
import { createCodingApp } from "../src/server.ts";
import { DraftStore } from "../src/store.ts";

export const base = "http://127.0.0.1:3263";
export const parent = "https://relay.test";
const hapiBrowserUrl = "https://hapi.test";
// A synthetic hapi settings file. Only cliApiToken and machineId may be used; nothing from it may be shown.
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
  const behaviour = { spawnStatus: 200, spawn: { type: "success", sessionId: "session-1" } as object, messageStatus: 200,
    listStatus: 200, sessions: [] as object[], session: {} as Record<string, any>, messages: [] as unknown[], answerStatus: 200,
    events: [] as object[], liveStatus: "sent", machineModelsStatus: 200,
    // Until this settles, hapi keeps its event stream open.
    eventsHeld: undefined as Promise<void> | undefined };
  const hapi = new Hono();
  hapi.use(async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    calls.push({ path: pathname + search, auth: c.req.header("Authorization"), body: c.req.method === "POST" ? await c.req.json() : undefined });
    await next();
  });
  hapi.post("/api/auth", (c) => calls.at(-1)!.body.accessToken === hapiSettings.cliApiToken
    ? c.json({ token: `jwt-${calls.length}`, user: { id: 1 } }) : c.json({ error: "Invalid access token" }, 401));
  hapi.post("/api/machines/:id/spawn", (c) => c.json(behaviour.spawn, behaviour.spawnStatus as 200));
  // Errors echo the token so the tests can check that it is removed.
  hapi.get("/api/sessions", (c) => behaviour.listStatus === 200 ? c.json({ sessions: behaviour.sessions })
    : c.json({ error: `Not connected; token ${hapiSettings.cliApiToken}` }, behaviour.listStatus as 503));
  // Attaching to a conversation outside hapi gives a running session that names it (hapi cli/src/claude/existing.ts).
  hapi.post("/api/existing-sessions/open", (c) => {
    const { flavor, sessionId } = calls.at(-1)!.body, id = `opened-${sessionId}`;
    behaviour.session[id] = { id, active: true, agentState: {}, historyPending: true, metadata: { path: "/srv/example/notes", flavor,
      ...(flavor === "codex" ? { codexLiveAttachment: true, codexSessionId: sessionId } : { claudeLiveAttachment: true, claudeSessionId: sessionId }) } };
    return c.json({ sessionId: id });
  });
  // A conversation hapi attached to in a live Claude Code terminal takes text only through claude-input,
  // while it runs, and hapi refuses commands there (hapi hub/src/web/routes/messages.ts).
  const live = (c: { req: { param: (name: string) => string } }) => behaviour.session[c.req.param("id")]?.metadata?.claudeLiveAttachment;
  hapi.post("/api/sessions/:id/messages", (c) => live(c) ? c.json({ error: "Reply in the live Claude terminal for this conversation." }, 409)
    : behaviour.messageStatus === 200 ? c.json({ ok: true })
    : c.json({ error: `Session is inactive; token ${hapiSettings.cliApiToken}` }, behaviour.messageStatus as 409));
  hapi.post("/api/sessions/:id/claude-input", (c) => {
    const { requestId, text } = calls.at(-1)!.body ?? {};
    if (!behaviour.session[c.req.param("id")]?.active) return c.json({ error: "Session is inactive", code: "session_inactive" }, 409);
    if (!live(c)) return c.json({ error: "Not a live Claude attachment" }, 409);
    if (!/^[0-9a-f-]{36}$/.test(requestId) || typeof text !== "string" || /^[/!]/.test(text.trimStart()))
      return c.json({ error: "Use the terminal for commands or control characters." }, 400);
    // A new attachment types nothing until it has read the conversation's history (hapi cli/src/claude/existing.ts).
    if (behaviour.session[c.req.param("id")].historyPending) {
      delete behaviour.session[c.req.param("id")].historyPending;
      return c.json({ status: "terminal-required" });
    }
    return c.json({ status: behaviour.liveStatus });
  });
  hapi.get("/api/sessions/:id", (c) => behaviour.session[c.req.param("id")] ? c.json({ session: behaviour.session[c.req.param("id")] })
    : c.json({ error: `Session not found; token ${hapiSettings.cliApiToken}` }, 404));
  hapi.get("/api/sessions/:id/messages", (c) => c.json({ messages: behaviour.messages, page: { hasMore: true } }));
  // hapi's resume can merge the stopped session into a new one and answers with that id (syncEngine.resumeSession).
  hapi.post("/api/sessions/:id/resume", (c) => c.json({ type: "success", sessionId: `resumed-${c.req.param("id")}` }));
  hapi.post("/api/sessions/:id/permissions/:requestId/:decision", (c) => c.json({ error: "Request not found" }, behaviour.answerStatus as 200));
  hapi.post("/api/sessions/:id/abort", (c) => c.json({ ok: true }));
  hapi.post("/api/sessions/:id/:setting{model|effort|model-reasoning-effort|permission-mode}", (c) => c.json({ ok: true }));
  const codexModels = [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true, supportedReasoningEfforts: ["low", "high"] }];
  hapi.get("/api/sessions/:id/codex-models", (c) => c.json({ success: true, models: codexModels }));
  hapi.get("/api/machines/:id/codex-models", (c) => behaviour.machineModelsStatus === 200
    ? c.json({ success: true, models: [{ id: "gpt-5-mini", displayName: "GPT-5 Mini", isDefault: false, supportedReasoningEfforts: ["low"] }, ...codexModels] })
    : c.json({ success: false, error: "Not connected" }, behaviour.machineModelsStatus as 503));
  hapi.get("/api/events", (c) => stream(c, async (events) => {
    await events.write(behaviour.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    await behaviour.eventsHeld;
  }));
  const server = serve({ fetch: hapi.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls, behaviour, close: () => server.close() };
}

// One stand-in for `claude agents --json`, which prints its file. The app keeps its answer for 5 s, so a test
// that changes the file moves the clock on.
export const claudeAgents = (() => {
  const folder = mkdtempSync(join(tmpdir(), "coding-claude-")), list = join(folder, "agents.json"), command = join(folder, "claude");
  writeFileSync(list, "[]");
  writeFileSync(command, `#!/bin/sh\ncat '${list}'\n`);
  chmodSync(command, 0o755);
  after(() => rmSync(folder, { recursive: true }));
  return { command, list };
})();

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
  const app = createCodingApp({ hosts: ["127.0.0.1:3263", "localhost:3263", "coding.example.test"], targets: [...targets, ...extraTargets(dir)],
    parentOrigins: [parent], hapiBrowserUrl, store: new DraftStore(join(dir, "data")), hapi: client,
    claudePath: claudeAgents.command });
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
  const draft = async (args: Record<string, unknown> = {}) =>
    (await call("sessions.draft", { targetId: "notes", request: "Add the paper at https://example.org/paper.", ...args })).result.data;
  const status = async (draftId: string) => (await call("sessions.status", { draftId })).result.data;
  const screen = async (draftId: string) => (await request(`/api/drafts/${draftId}`)).json();
  const action = (id: string, kind: "start" | "discard", body: unknown = {}, headers: Record<string, string> = {}) =>
    request(`/api/drafts/${id}/${kind}`, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers } });
  return { app, hapi, client, dir, dataFile, settingsFile, seen, request, call, draft, status, screen, action, post };
}

/** A target over a temporary git repository, with a second worktree outside the repository's folder. */
export function gitTarget(dir: string): Target {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "Start");
  git("worktree", "add", "-q", "-b", "fix-x", join(dir, "repo-fix-x"));
  return { id: "repo", name: "Repo", description: "Synthetic repository.", directory: repo, agents: ["claude"], permissionMode: "acceptEdits" };
}
