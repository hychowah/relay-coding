import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { streamSSE } from "hono/streaming";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentNames, loadSettings, type Agent, type Target } from "./config.ts";
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_PRESETS, getPermissionModesForFlavor, PERMISSION_MODE_LABELS } from "../build/hapi-chat.js";
import { toBlocks } from "./conversation.ts";
import { Hapi, outsideOf, readHapiSettings, titleOf, type CodexModel, type ListedSession, type Settings, type Terminal } from "./hapi.ts";
import { DraftStore, unknownOutcome, type Draft } from "./store.ts";
import { CONVERSATION_ID, list, read, watch } from "./transcripts.ts";
import { changes, fileDiff, knownWorktrees, lastChange, worktrees, type Change } from "./workspace.ts";

export const MAX_REQUEST = 20_000;
export const MAX_TITLE = 120;

const instructions = `Hands a written request to a Claude Code or Codex session in a configured repository.
1. Call sessions.targets to list the repositories and the agents each allows.
2. Call sessions.draft with a self-contained request (include the links it needs) and a short title.
3. Present the returned presentation with app_present. The user reads the request on this app's screen, may edit it, and presses Start or Discard.
Only the user can start a session. No operation starts one, and presenting a draft does not start it.
Never say a session has started unless sessions.status reports status "started" for that draftId.
This app does not read session transcripts or results. Explanations are not supported.`;

const text = { type: "string" };
const operations = [
  { name: "sessions.targets", description: "List the repositories a request may target, with the agents each allows.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "sessions.draft", description: "Save a request for the user to review. It starts nothing. Present the returned intent so the user can press Start.",
    inputSchema: { type: "object", properties: {
      targetId: text,
      agent: { type: "string", enum: ["claude", "codex"], description: "Defaults to the target's first agent." },
      request: { type: "string", minLength: 1, maxLength: MAX_REQUEST },
      title: { type: "string", maxLength: MAX_TITLE },
    }, required: ["targetId", "request"], additionalProperties: false } },
  { name: "sessions.status", description: "Report whether a draft is still a draft, starting, started, discarded or failed.",
    inputSchema: { type: "object", properties: { draftId: text }, required: ["draftId"], additionalProperties: false } },
];

class InputError extends Error {}
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const bounded = (value: unknown, max: number, name: string) => {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new InputError(`${name} must be non-blank text of at most ${max} characters.`);
  return value;
};

// The screen's files: its own modules and the two libraries it loads, read once at startup.
const files: Record<string, [string, string]> = {
  "/view/main.js": ["./view/main.js", "text/javascript"],
  "/view/bar.js": ["./view/bar.js", "text/javascript"],
  "/view/session.js": ["./view/session.js", "text/javascript"],
  "/view/changes.js": ["./view/changes.js", "text/javascript"],
  "/view/terminal.js": ["./view/terminal.js", "text/javascript"],
  "/view/ui.js": ["./view/ui.js", "text/javascript"],
  "/view/view.css": ["./view/view.css", "text/css"],
  "/view/preact.js": ["../node_modules/htm/preact/standalone.module.js", "text/javascript"],
  "/view/markdown-it.js": ["../node_modules/markdown-it/dist/markdown-it.min.js", "text/javascript"],
  "/view/xterm.js": ["../node_modules/@xterm/xterm/lib/xterm.mjs", "text/javascript"],
  "/view/xterm.css": ["../node_modules/@xterm/xterm/css/xterm.css", "text/css"],
  "/view/addon-fit.js": ["../node_modules/@xterm/addon-fit/lib/addon-fit.mjs", "text/javascript"],
};
const assets = new Map(Object.entries(files).map(([path, [file, type]]) => [path, { body: readFileSync(new URL(file, import.meta.url), "utf8"), type }]));

const LISTED_SESSIONS = 30;
// hapi's attach answers once the attachment starts, maybe before it marks the session active (ms).
const ATTACH_WAIT = 5_000;
// A new Claude Code attachment answers "terminal-required", typing nothing, until it has read the history (ms).
const HISTORY_WAIT = 15_000;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
// Claude Code puts a repository's worktrees in <repository>/.claude/worktrees/<name>.
const projectOf = (path: string) => path.replace(/\/\.claude\/worktrees\/.*$/, "").replace(/\/+$/, "");
const failed = (what: string, error: unknown) => ({ error: `${what}: ${(error as Error).message}.` });

export interface CodingAppOptions {
  hosts: string[];
  targets: Target[];
  parentOrigins: string[];
  hapiBrowserUrl: string;
  hapi: Hapi;
  store: DraftStore;
  claudePath: string; // the Claude Code command
}

export function createCodingApp({ hosts, targets, parentOrigins, hapiBrowserUrl, hapi, store, claudePath }: CodingAppOptions) {
  const app = new Hono();
  const findTarget = (id: string) => targets.find((target) => target.id === id);
  // What the Relay agent sees. No hapi address or session id: they would reach the model provider and Relay's records.
  const summary = (draft: Draft) => ({
    draftId: draft.id, status: draft.status, title: draft.title,
    target: { id: draft.targetId, name: findTarget(draft.targetId)?.name ?? draft.targetId },
    agent: draft.agent, createdAt: draft.createdAt,
    ...(draft.startedAt ? { startedAt: draft.startedAt } : {}),
    ...(draft.reason ? { reason: draft.reason } : {}),
    presentation: { viewId: "draft", state: { draftId: draft.id } },
  });

  app.use(async (c, next) => {
    // Only this app's own names, which closes DNS-rebinding paths to Start.
    if (!hosts.includes(new URL(c.req.url).host)) return c.text("Unknown host.", 421);
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
  });

  app.get("/_relay/manifest", (c) => c.json({
    version: 2, id: "coding", name: "Coding sessions",
    description: "Prepare a request for a Claude Code or Codex session in a configured repository; the user reviews and starts it.",
    instructions, view: { path: "/_relay/view" },
  }));
  app.get("/_relay/operations", (c) => c.json({ operations }));

  // Read-only or draft-only. Starting and discarding are not reachable from here.
  function run(operation: unknown, args: Record<string, unknown>) {
    const keys = (allowed: string[]) => {
      const extra = Object.keys(args).filter((key) => !allowed.includes(key));
      if (extra.length) throw new InputError(`Unknown arguments: ${extra.join(", ")}.`);
    };
    if (operation === "sessions.targets") {
      keys([]);
      return { targets: targets.map(({ id, name, description, agents }) => ({ id, name, description, agents })) };
    }
    if (operation === "sessions.draft") {
      keys(["targetId", "agent", "request", "title"]);
      const target = typeof args.targetId === "string" ? findTarget(args.targetId) : undefined;
      if (!target) throw new InputError("Unknown targetId. Use sessions.targets.");
      const agent = (args.agent ?? target.agents[0]) as Agent;
      if (!target.agents.includes(agent)) throw new InputError(`${target.name} allows ${target.agents.join(" or ")}.`);
      const request = bounded(args.request, MAX_REQUEST, "request");
      const title = args.title === undefined ? `Request for ${target.name}` : bounded(args.title, MAX_TITLE, "title");
      return summary(store.create({ targetId: target.id, agent, title, request }));
    }
    if (operation === "sessions.status") {
      keys(["draftId"]);
      const draft = typeof args.draftId === "string" ? store.get(args.draftId) : undefined;
      if (!draft) throw new InputError("Unknown draftId.");
      return summary(draft);
    }
    throw new InputError("Unknown operation. See the published operations.");
  }

  const ndjson = (c: Context, event: unknown) =>
    c.body(JSON.stringify(event) + "\n", 200, { "Content-Type": "application/x-ndjson" });
  app.post("/_relay/call", bodyLimit({ maxSize: 256 * 1024,
    onError: (c) => ndjson(c, { type: "error", message: "The call is too large." }) }), async (c) => {
    // A simple cross-site request cannot send JSON, so other websites cannot add drafts.
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 415);
    const body = await c.req.json().catch(() => null);
    try {
      if (!isObject(body) || !isObject(body.arguments)) throw new InputError("Expected {operation, arguments}.");
      return ndjson(c, { type: "result", result: { data: run(body.operation, body.arguments) } });
    } catch (error) {
      if (error instanceof InputError) return ndjson(c, { type: "error", message: error.message });
      throw error;
    }
  });

  app.get("/_relay/view", (c) => {
    const parent = c.req.query("parentOrigin");
    if (!parent || !parentOrigins.includes(parent) || !c.req.query("token")) return c.text("This Relay parent is not configured.", 403);
    // xterm draws its colours and cell sizes with <style> elements it writes, so inline styles are allowed.
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self' ${parent}; style-src 'self' 'unsafe-inline'; connect-src 'self'; ` +
      `img-src 'self'; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'`);
    return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Coding sessions</title>
<link rel="stylesheet" href="/view/xterm.css"><link rel="stylesheet" href="/view/view.css">
<script defer src="${parent}/app-bridge.js"></script><script defer src="/view/markdown-it.js"></script>
<script type="module" src="/view/main.js"></script></head><body><div id="root"></div></body></html>`);
  });
  app.get("/view/:file", (c) => {
    const asset = assets.get(c.req.path);
    return asset ? c.body(asset.body, 200, { "Content-Type": asset.type }) : c.notFound();
  });

  // The screen's own API, used only by its same-origin fetches. Other sites already get no cross-origin
  // access; this is a second check for browsers that send Sec-Fetch-Site. Writes take JSON only, which a
  // cross-site form or simple request cannot send.
  app.use("/api/*", async (c, next) => {
    const site = c.req.header("Sec-Fetch-Site");
    if (site !== undefined && site !== "same-origin") return c.json({ error: "Only this app's own screen can use this." }, 403);
    if (c.req.method !== "GET" && c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 403);
    await next();
  }, bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "The request is too large." }, 413) }));
  const body = async (c: Context) => {
    const value = await c.req.json().catch(() => null);
    return isObject(value) ? value : {};
  };

  const hapiUrl = (sessionId: string) => `${hapiBrowserUrl}/sessions/${encodeURIComponent(sessionId)}`;
  // What the screen shows the user.
  const view = (draft: Draft) => ({ ...summary(draft), agentName: agentNames[draft.agent], request: draft.request,
    permissionMode: findTarget(draft.targetId)?.permissionMode ?? "",
    ...(draft.sessionId ? { sessionId: draft.sessionId, hapiUrl: hapiUrl(draft.sessionId) } : {}) });
  app.get("/api/drafts/:id", (c) => {
    const draft = store.get(c.req.param("id"));
    return draft ? c.json(view(draft)) : c.json({ error: "This request no longer exists." }, 404);
  });

  // The one start path, for a draft's Start and for a new session from "+": hapi creates the session, in
  // the target's permission mode, then gets the text. Each reason is a sentence the screen shows.
  async function start(target: Target, agent: Agent, directory: string, text: string, choice: Settings = {}) {
    const outcome = await hapi.start(directory, agent, target.permissionMode, text, choice);
    if (outcome.kind === "refused") return { kind: outcome.kind, reason: `The session was not created: ${outcome.reason}.` };
    if (outcome.kind === "unknown") return { kind: outcome.kind, reason: `hapi's answer was unclear (${outcome.reason}), so ${unknownOutcome}` };
    if (outcome.kind === "unsent") return { kind: outcome.kind, sessionId: outcome.sessionId,
      reason: `The session was created, but the request was not sent (${outcome.reason}). Open the session and paste the request.` };
    return { kind: outcome.kind, sessionId: outcome.sessionId };
  }
  // Text the user typed on the screen: the body limit bounds it, so only blank text is refused.
  const typed = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  // The settings the screen chose, or undefined when one given is not non-blank text; hapi checks the values.
  const chosen = (input: Record<string, unknown>, keys: (keyof Settings)[]) => {
    const settings: Settings = {};
    for (const key of keys) {
      if (input[key] === undefined) continue;
      if (!typed(input[key])) return undefined;
      settings[key] = input[key] as string;
    }
    return settings;
  };

  app.post("/api/drafts/:id/:action{start|discard}", async (c) => {
    // Read the body first: no await between the status check and the "starting" save, so a draft starts at most once.
    const input = await body(c);
    const draft = store.get(c.req.param("id"));
    if (!draft) return c.json({ error: "This request no longer exists." }, 404);
    if (draft.status !== "draft") return c.json({ error: "This request was already started or discarded.", draft: view(draft) }, 409);
    if (c.req.param("action") === "discard") {
      store.update(draft, { status: "discarded" });
      return c.json({ draft: view(draft) });
    }
    const request = typed(input.text);
    if (!request) return c.json({ error: "The request is empty.", draft: view(draft) }, 400);
    const target = findTarget(draft.targetId);
    if (!target) return c.json({ error: "This repository is no longer configured.", draft: view(draft) }, 409);
    store.update(draft, { status: "starting", request });
    // A draft starts in its repository's own folder.
    const result = await start(target, draft.agent, target.directory, request);
    if (result.kind === "refused") {
      // hapi created nothing, so the draft is ready to start again.
      store.update(draft, { status: "draft" });
      return c.json({ error: `${result.reason} You can press Start again.`, draft: view(draft) }, 502);
    }
    if (result.kind === "started") store.update(draft, { status: "started", sessionId: result.sessionId, startedAt: new Date().toISOString() });
    else store.update(draft, { status: "failed", reason: result.reason, ...(result.sessionId ? { sessionId: result.sessionId } : {}) });
    return c.json({ draft: view(draft) });
  });

  // A new session from "+", in an existing worktree of the target, with an optional model and effort; hapi
  // gives either one left out its own default. It keeps no record: the session is the result.
  app.post("/api/sessions", async (c) => {
    const input = await body(c);
    const target = typeof input.targetId === "string" ? findTarget(input.targetId) : undefined;
    if (!target) return c.json({ error: "Unknown workspace." }, 400);
    const agent = input.agent as Agent;
    if (!target.agents.includes(agent)) return c.json({ error: `${target.name} allows ${target.agents.join(" or ")}.` }, 400);
    const text = typed(input.text);
    if (!text) return c.json({ error: "The request is empty." }, 400);
    const choice = chosen(input, ["model", "effort"]);
    if (!choice) return c.json({ error: "Not a model or effort." }, 400);
    let folders: string[];
    try { folders = (await worktrees(target)).map((worktree) => worktree.folder); }
    catch (error) { return c.json(failed("The worktrees could not be listed", error), 502); }
    if (typeof input.worktree !== "string" || !folders.includes(input.worktree)) return c.json({ error: "Not a worktree of this workspace." }, 400);
    const result = await start(target, agent, input.worktree, text, choice);
    // A session that was created but did not get the text opens with the reason, so the user can paste it.
    return c.json({ ...(result.sessionId ? { sessionId: result.sessionId } : {}), ...(result.reason ? { error: result.reason } : {}) },
      result.kind === "started" ? 200 : 502);
  });

  // The workspaces, their worktrees and sessions, for the bar. No operation or result carries them; the
  // view context carries only the target id, or the id of a session or conversation the user opened.
  type Row = { sessionId?: string; conversation?: { agent: Agent; id: string }; title: string; path: string; agent: string; active: boolean; lastUsedAt: number };
  const listed = ({ sessionId, conversation, title, path, agent, active, lastUsedAt }: Row) => ({
    ...(conversation ? { conversation } : { sessionId }), title, folder: lastName(path), agent: agentNames[agent as Agent] ?? agent, active, lastUsedAt });
  // hapi's sessions and the conversations started outside it (in folders `accept`s), most recently used first.
  // A conversation hapi attached to is listed once, as itself; one hapi started has a transcript too, and is listed
  // once, as its hapi session, unless archived. hapi's list does not say which a session is, so its summary does.
  async function sessions(accept?: (folder: string) => boolean) {
    const [own, { conversations, warning }] = await Promise.all([hapi.sessions(), list(claudePath, LISTED_SESSIONS, accept)]);
    const outside = new Map(conversations.map((conversation) => [`${conversation.agent}:${conversation.id}`, conversation]));
    const rows: Row[] = [];
    await Promise.all(own.map(async (session: ListedSession) => {
      const key = `${session.agent}:${session.agentSessionId}`, conversation = outside.get(key);
      if (conversation && outsideOf((await hapi.summary(session.sessionId).catch(() => null))?.metadata)) {
        conversation.running ||= session.active;
        return;
      }
      outside.delete(key);
      if (!session.archived) rows.push(conversation ? { ...session, active: session.active || conversation.running,
        lastUsedAt: Math.max(session.lastUsedAt, conversation.lastWriteAt) } : session);
    }));
    for (const { agent, id, title, folder, running, lastWriteAt } of outside.values())
      rows.push({ conversation: { agent, id }, title, path: folder, agent, active: running, lastUsedAt: lastWriteAt });
    return { rows: rows.sort((a, b) => b.lastUsedAt - a.lastUsedAt), warning };
  }
  app.get("/api/workspaces", (c) => c.json({ workspaces: targets.map(({ id, name, agents }) => ({ id, name, agents })) }));
  app.get("/api/workspaces/:targetId", async (c) => {
    const target = findTarget(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    try {
      const trees = await worktrees(target);
      const branches = new Map(trees.map((tree) => [tree.folder, tree.branch || lastName(tree.folder)]));
      // Each worktree's uncommitted work. One that git cannot read shows no counts rather than hiding the workspace.
      const sum = (list: Change[], key: "added" | "removed") => list.reduce((total, change) => total + change[key], 0);
      const [{ rows, warning }, changed, counts] = await Promise.all([sessions((folder) => branches.has(folder)),
        Promise.all(trees.map((tree) => lastChange(tree.folder))),
        Promise.all(trees.map((tree) => changes(tree.folder)
          .then((list) => ({ files: list.length, added: sum(list, "added"), removed: sum(list, "removed") }), () => ({}))))]);
      return c.json({ name: target.name, folder: target.directory, agents: target.agents,
        worktrees: trees.map((tree, index) => ({ ...tree, lastChangeAt: changed[index], ...counts[index] })),
        sessions: rows.filter((row) => branches.has(row.path)).slice(0, LISTED_SESSIONS)
          .map((row) => ({ ...listed(row), worktree: branches.get(row.path) })),
        ...(warning ? { warning } : {}) });
    } catch (error) { return c.json(failed("The workspace could not be listed", error), 502); }
  });
  // A worktree's uncommitted changes, or one changed file's diff. The worktree is checked against a fresh
  // `git worktree list` and the file against that worktree's current changes; git runs only on what passes.
  app.get("/api/workspaces/:targetId/worktrees/:what{changes|file}", async (c) => {
    const target = findTarget(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const folder = c.req.query("worktree");
    try {
      if (!folder || !(await worktrees(target)).some((tree) => tree.folder === folder)) return c.json({ error: "Not a worktree of this workspace." }, 400);
      const list = await changes(folder);
      if (c.req.param("what") === "changes") return c.json({ changes: list });
      const change = list.find((entry) => entry.file === c.req.query("file"));
      if (!change) return c.json({ error: "This file has no uncommitted changes." }, 404);
      return c.json({ diff: await fileDiff(folder, change) });
    } catch (error) { return c.json(failed("The changes could not be read", error), 502); }
  });
  // Recent sessions in all projects, grouped by project folder. A worktree session belongs to its
  // repository's project, as in hapi's own list. Groups keep the order of their most recent session.
  app.get("/api/sessions", async (c) => {
    try {
      const { rows, warning } = await sessions();
      const groups = new Map<string, { project: string; sessions: ReturnType<typeof listed>[] }>();
      for (const row of rows.slice(0, LISTED_SESSIONS)) {
        const project = projectOf(row.path);
        if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
        groups.get(project)!.sessions.push(listed(row));
      }
      return c.json({ groups: [...groups.values()], ...(warning ? { warning } : {}) });
    }
    catch (error) { return c.json(failed("The sessions could not be listed", error), 502); }
  });

  // The configured target and worktree a session's folder belongs to, from the worktrees git last listed
  // for each target, wherever they are, so a snapshot or a send does not run git.
  async function placeOf(folder: string) {
    for (const target of targets) {
      const tree = (await knownWorktrees(target)).find((tree) => tree.folder === folder);
      if (tree) return { target, worktree: tree.folder, branch: tree.branch };
    }
  }

  // The models and efforts a new session may choose, from the lists the composer's menu uses. A Codex model
  // lists its own efforts; `efforts` is for hapi's default model. hapi lists Codex models per machine; when
  // it cannot, only the defaults are offered.
  const claudeModels = (current?: string | null) => [...new Set([...CLAUDE_MODEL_PRESETS, ...(current ? [current] : [])])]
    .map((id) => ({ id, label: id }));
  app.get("/api/choices/:agent{claude|codex}", async (c) => {
    if (c.req.param("agent") === "claude") return c.json({ models: claudeModels(), efforts: CLAUDE_EFFORT_LEVELS });
    const models = await hapi.machineCodexModels();
    return c.json({ models: models.map(({ id, label, efforts }) => ({ id, label, efforts })),
      efforts: (models.find((model) => model.default) ?? models[0])?.efforts ?? [] });
  });

  // What a session's or a conversation's header and composer show, from hapi's own lists. A Claude Code
  // conversation outside hapi runs in its own terminal (`live`): hapi types the user's text there, and the
  // terminal owns its permission mode, so the menu offers only model and effort.
  async function header(agent: string, folder: string, session: any, models: CodexModel[] | undefined, live: boolean) {
    const place = await placeOf(folder);
    const model: string | null = session?.model ?? null;
    const effort: string | null = (agent === "codex" ? session?.modelReasoningEffort : session?.effort) ?? null;
    return { agent, agentName: agentNames[agent as Agent] ?? agent, model, effort, permissionMode: session?.permissionMode ?? null,
      folder, branch: session?.metadata?.worktree?.branch || place?.branch || "", ...(place ? { worktree: place.worktree, targetId: place.target.id } : {}),
      ...(live ? { live } : {}),
      choices: {
        models: agent === "codex" ? (models ?? []).map(({ id, label }) => ({ id, label })) : claudeModels(model),
        efforts: agent === "codex" ? models?.find((entry) => entry.id === model)?.efforts ?? [] : CLAUDE_EFFORT_LEVELS,
        permissionModes: live ? [] : getPermissionModesForFlavor(agent).map((id: string) => ({ id, label: PERMISSION_MODE_LABELS[id] ?? id })),
      } };
  }
  const statusOf = (session: any) => Object.keys(session.agentState?.requests ?? {}).length ? "waiting" : session.thinking ? "running" : "idle";

  // One session as the screen draws it: its header and its latest blocks. A session hapi attached to a
  // conversation outside it, such as one a restored tab names, answers with that conversation instead.
  app.get("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    let data;
    try { data = await hapi.session(sessionId); }
    catch (error) { return c.json(failed("The session could not be read", error), 502); }
    const session = data.session ?? {}, meta = session.metadata ?? {};
    const conversation = outsideOf(meta);
    if (conversation) return c.json({ conversation });
    const agent: string = typeof meta.flavor === "string" ? meta.flavor : "claude";
    const folder: string = typeof meta.path === "string" ? meta.path : "";
    const { blocks, contextUsed } = toBlocks(data.messages, session.agentState, { agent, folder, model: session.model });
    return c.json({ session: {
      id: sessionId, title: titleOf(meta) || lastName(folder), ...await header(agent, folder, session, data.models, false),
      status: session.active ? statusOf(session) : "stopped", startedAt: session.createdAt ?? 0,
      ...(contextUsed !== undefined ? { contextUsed } : {}), hapiUrl: hapiUrl(sessionId), canSend: true,
    }, blocks, earlier: data.earlier });
  });

  // A conversation started outside hapi, read from its transcript; reading it starts and attaches nothing. The
  // running hapi session attached to it, if any, adds its settings, approvals and status.
  const CONVERSATION = "/api/conversations/:agent/:id";
  for (const path of [CONVERSATION, `${CONVERSATION}/*`]) app.use(path, async (c, next) => {
    if (!["claude", "codex"].includes(c.req.param("agent")!) || !CONVERSATION_ID.test(c.req.param("id")!)) return c.json({ error: "Not a conversation." }, 404);
    await next();
  });
  async function attached(agent: string, id: string) {
    for (const listedSession of (await hapi.sessions().catch(() => [])).filter((s) => s.active && s.agent === agent && s.agentSessionId === id)) {
      const session = await hapi.summary(listedSession.sessionId).catch(() => null);
      if (outsideOf(session?.metadata)) return session;
    }
  }
  app.get(CONVERSATION, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id");
    const [transcript, session] = await Promise.all([read(claudePath, agent, id), attached(agent, id)]);
    if (!transcript) return c.json({ error: "This conversation has no transcript here." }, 404);
    const models = session ? await hapi.models(session.id, session) : undefined;
    const { blocks, contextUsed } = toBlocks(transcript.messages, session?.agentState ?? {}, { agent, folder: transcript.folder, model: session?.model });
    return c.json({ session: {
      id, conversation: { agent, id }, title: transcript.title || lastName(transcript.folder),
      ...await header(agent, transcript.folder, session, models, agent === "claude"),
      status: session ? statusOf(session) : transcript.busy ? "running" : transcript.running || agent === "codex" ? "idle" : "stopped",
      startedAt: transcript.startedAt, ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(session ? { hapiSessionId: session.id, hapiUrl: hapiUrl(session.id) } : {}),
      // hapi attaches only to a Claude Code conversation running in the background.
      canSend: agent === "codex" || transcript.running,
    }, blocks, earlier: transcript.earlier });
  });
  // {type: "conversation-changed"} each time the conversation's transcript changes, while the page shows it.
  app.get(`${CONVERSATION}/events`, (c) => streamSSE(c, async (stream) => {
    const stop = await watch(c.req.param("agent") as Agent, c.req.param("id"),
      () => { stream.writeSSE({ data: JSON.stringify({ type: "conversation-changed" }) }).catch(() => {}); });
    // A page gone while the watch started never aborts again.
    if (stop && !stream.aborted) await new Promise<void>((done) => stream.onAbort(done));
    stop?.();
  }));

  // "Session X changed" ({type, sessionId, active?}), from hapi's event stream. When hapi's stream ends,
  // this one ends too, and the page's EventSource reconnects and fetches again.
  app.get("/api/events", (c) => streamSSE(c, async (stream) => {
    const controller = new AbortController();
    stream.onAbort(() => controller.abort());
    try {
      for await (const event of hapi.events(controller.signal)) await stream.writeSSE({ data: JSON.stringify(event) });
    } catch {}
  }));

  // The hapi session an action goes to, and whether hapi just attached it. For a conversation outside hapi
  // without a running attachment, hapi attaches to it first, only on the user's action (see Hapi.attach), and
  // the action waits a little for the attachment to run.
  async function acting(c: Context) {
    const agent = c.req.param("agent") as Agent | undefined, id = c.req.param("id")!;
    const running = agent && await attached(agent, id);
    if (!agent || running) return { sessionId: running ? running.id as string : id, fresh: false };
    const sessionId = await hapi.attach(agent, id);
    // hapi takes input only while it runs; one still stopped after the wait gets hapi's own refusal.
    for (const end = Date.now() + ATTACH_WAIT; Date.now() < end;) {
      if ((await hapi.summary(sessionId).catch(() => null))?.active) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    return { sessionId, fresh: true };
  }

  // Sends exactly the user's text. A stopped session is started again first, always with an explicit
  // permission mode, since hapi's own fallback may skip approvals: the session's current one (which the
  // user may have chosen in the composer), else its target's, else hapi's "default".
  app.post("/api/sessions/:id/messages", async (c) => {
    const input = await body(c);
    const text = typed(input.text);
    if (!text) return c.json({ error: "The message is empty." }, 400);
    let sessionId = c.req.param("id");
    try {
      const session = await hapi.summary(sessionId);
      if (!session?.active) {
        const target = (await placeOf(String(session?.metadata?.path ?? "")))?.target;
        sessionId = await hapi.resume(sessionId, session?.permissionMode ?? target?.permissionMode ?? "default");
      }
      await hapi.send(sessionId, text);
      return c.json({ sessionId });
    } catch (error) { return c.json({ ...failed("The message was not sent", error), sessionId }, 502); }
  });
  // A Claude Code conversation gets the text typed into its terminal: the page keeps one requestId per text, so
  // hapi types it at most once, and gets hapi's {status}.
  app.post(`${CONVERSATION}/messages`, async (c) => {
    const input = await body(c);
    const text = typed(input.text), live = c.req.param("agent") === "claude";
    if (!text) return c.json({ error: "The message is empty." }, 400);
    if (live && typeof input.requestId !== "string") return c.json({ error: "Expected a requestId." }, 400);
    try {
      const { sessionId, fresh } = await acting(c);
      if (!live) {
        await hapi.send(sessionId, text);
        return c.json({});
      }
      // hapi drops a "terminal-required" attempt, so the same requestId can be tried again without typing twice.
      let status = await hapi.sendLive(sessionId, input.requestId as string, text);
      for (const end = Date.now() + HISTORY_WAIT; fresh && status === "terminal-required" && Date.now() < end;) {
        await new Promise((done) => setTimeout(done, 500));
        status = await hapi.sendLive(sessionId, input.requestId as string, text);
      }
      return c.json({ status });
    } catch (error) { return c.json(failed("The message was not sent", error), 502); }
  });
  for (const base of ["/api/sessions/:id", CONVERSATION]) {
    app.post(`${base}/approvals/:requestId`, async (c) => {
      const { decision } = await body(c);
      if (decision !== "approve" && decision !== "deny") return c.json({ error: "Expected approve or deny." }, 400);
      try { await hapi.answer((await acting(c)).sessionId, c.req.param("requestId"), decision); return c.json({ ok: true }); }
      catch (error) { return c.json(failed("The answer was not sent", error), 502); }
    });
    app.post(`${base}/stop`, async (c) => {
      try { await hapi.abort((await acting(c)).sessionId); return c.json({ ok: true }); }
      catch (error) { return c.json(failed("The session was not stopped", error), 502); }
    });
    app.post(`${base}/settings`, async (c) => {
      const input = await body(c);
      const settings = chosen(input, ["model", "effort", "permissionMode"]);
      if (!settings) return c.json({ error: "Not a model, effort or permission mode." }, 400);
      try {
        const { sessionId } = await acting(c);
        await hapi.setSettings(sessionId, (await hapi.summary(sessionId))?.metadata?.flavor ?? "claude", settings);
        return c.json({ ok: true });
      } catch (error) { return c.json(failed("The setting was not changed", error), 502); }
    });
  }

  // The Terminal tab: a shell hapi runs in the session's folder, for the user on this screen only. No
  // operation or view context reaches these terminals. Each one closes when its output stream closes.
  // Only this screen sends sizes and keys, and hapi checks them, so they pass on unchecked.
  const terminals = new Map<string, Terminal>();
  app.post("/api/sessions/:id/terminal", async (c) => {
    const { cols, rows } = await body(c);
    try {
      const terminalId = randomUUID();
      terminals.set(terminalId, await hapi.openTerminal(c.req.param("id"), cols as number, rows as number));
      return c.json({ terminalId });
    } catch (error) { return c.json(failed("The terminal could not be opened", error), 502); }
  });
  app.get("/api/terminals/:id/output", (c) => {
    const terminalId = c.req.param("id"), terminal = terminals.get(terminalId);
    if (!terminal) return c.json({ error: "This terminal is closed." }, 404);
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => terminal.close());
      let reason = "The terminal closed.";
      try { for await (const data of terminal.output) await stream.writeSSE({ data: JSON.stringify(data) }); }
      catch (error) { reason = `The terminal closed: ${(error as Error).message}.`; }
      terminal.close();
      terminals.delete(terminalId);
      if (!stream.aborted) await stream.writeSSE({ event: "close", data: JSON.stringify(reason) });
    });
  });
  app.post("/api/terminals/:id/:action{input|resize}", async (c) => {
    const input = await body(c), terminal = terminals.get(c.req.param("id"));
    if (!terminal) return c.json({ error: "This terminal is closed." }, 404);
    if (c.req.param("action") === "input") terminal.write(input.data as string);
    else terminal.resize(input.cols as number, input.rows as number);
    return c.json({ ok: true });
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = loadSettings();
  readHapiSettings(settings.hapiSettingsFile); // fail at startup, not at the first Start
  const hapi = new Hapi(settings.hapiUrl, settings.hapiSettingsFile);
  const app = createCodingApp({ ...settings, hapi, store: new DraftStore(settings.dataDir) });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port },
    (info) => console.log(`Coding sessions app listening on 127.0.0.1:${info.port}`));
}
