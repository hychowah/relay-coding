import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentNames, loadSettings, type Agent, type Target } from "./config.ts";
import { Hapi, readHapiSettings, type ListedSession } from "./hapi.ts";
import { DraftStore, unknownOutcome, type Draft } from "./store.ts";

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

const asset = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const viewScript = asset("./view.js");
const viewStyles = asset("./view.css");

export interface CodingAppOptions {
  hosts: string[];
  targets: Target[];
  parentOrigins: string[];
  hapiBrowserUrl: string;
  hapi: Hapi;
  store: DraftStore;
}

export function createCodingApp({ hosts, targets, parentOrigins, hapiBrowserUrl, hapi, store }: CodingAppOptions) {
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

  const hapiOrigin = new URL(hapiBrowserUrl).origin;
  app.get("/_relay/view", (c) => {
    const parent = c.req.query("parentOrigin");
    if (!parent || !parentOrigins.includes(parent) || !c.req.query("token")) return c.text("This Relay parent is not configured.", 403);
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self' ${parent}; style-src 'self'; connect-src 'self'; ` +
      `img-src 'self'; frame-src ${hapiOrigin}; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'`);
    return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Coding sessions</title>
<link rel="stylesheet" href="/view.css">
<script defer src="${parent}/app-bridge.js"></script><script defer src="/view.js"></script></head>
<body><main id="root"><p class="muted">Ask in the conversation to prepare a coding request. It opens here for you to review and start.</p></main></body></html>`);
  });
  app.get("/view.js", (c) => c.body(viewScript, 200, { "Content-Type": "text/javascript" }));
  app.get("/view.css", (c) => c.body(viewStyles, 200, { "Content-Type": "text/css" }));

  // The screen's own data API, used only by its same-origin fetches. Other sites already get no
  // cross-origin access; this is a second check for browsers that send Sec-Fetch-Site.
  app.use("/api/*", async (c, next) => {
    const site = c.req.header("Sec-Fetch-Site");
    if (site !== undefined && site !== "same-origin") return c.json({ error: "Only this app's own screen can use this." }, 403);
    await next();
  });

  const sessionUrl = (sessionId: string) => `${hapiBrowserUrl}/sessions/${encodeURIComponent(sessionId)}?sidebar=hidden`;
  // What the screen shows the user.
  const view = (draft: Draft) => ({ ...summary(draft), agentName: agentNames[draft.agent], request: draft.request,
    permissionMode: findTarget(draft.targetId)?.permissionMode ?? "",
    ...(draft.sessionId ? { sessionUrl: sessionUrl(draft.sessionId) } : {}) });
  app.get("/api/drafts/:id", (c) => {
    const draft = store.get(c.req.param("id"));
    return draft ? c.json(view(draft)) : c.json({ error: "This request no longer exists." }, 404);
  });

  // Read-only list for the home screen. No operation or result carries it; the view context carries
  // only the id of a session the user opened.
  const listed = ({ sessionId, outside, unavailable, title, folder, agent, active, lastUsedAt }: ListedSession) => ({ sessionId,
    ...(outside ? { outside } : unavailable ? { unavailable } : { url: sessionUrl(sessionId) }), title, folder,
    agent: agentNames[agent as Agent] ?? agent, active, lastUsedAt });
  app.get("/api/sessions", async (c) => {
    try {
      const { groups, warning } = await hapi.sessions();
      return c.json({ groups: groups.map(({ project, sessions }) => ({ project, sessions: sessions.map(listed) })),
        ...(warning ? { warning } : {}) });
    }
    catch (error) { return c.json({ error: `The sessions could not be listed: ${(error as Error).message}.` }, 502); }
  });
  // Builds a session's address without calling hapi, so a restored session view opens even when hapi is down.
  app.get("/api/session-url", (c) => {
    const sessionId = c.req.query("sessionId");
    if (!sessionId || sessionId.length > 200 || /[\s\p{Cc}]/u.test(sessionId)) return c.json({ error: "Not a hapi session id." }, 400);
    return c.json({ url: sessionUrl(sessionId) });
  });

  // Same-origin is enforced by the /api/* check above; only JSON is required on these posts, which a
  // cross-site form or simple request cannot send.
  // Opens a conversation started outside hapi, when the user chooses it in the list. hapi starts no new
  // agent or conversation for it (see Hapi.openOutside).
  app.post("/api/sessions/open", bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "The request is too large." }, 413) }), async (c) => {
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 403);
    const body = await c.req.json().catch(() => null);
    const agent = body?.agent, id = body?.id;
    if ((agent !== "claude" && agent !== "codex") || typeof id !== "string" || !id || id.length > 200 || /[\s\p{Cc}]/u.test(id))
      return c.json({ error: "Not a conversation from the list." }, 400);
    try {
      const sessionId = await hapi.openOutside(agent, id);
      return c.json({ sessionId, url: sessionUrl(sessionId) });
    } catch (error) {
      return c.json({ error: `The conversation could not be opened: ${(error as Error).message}.` }, 502);
    }
  });
  app.post("/api/drafts/:id/:action{start|discard}", bodyLimit({ maxSize: 256 * 1024,
    onError: (c) => c.json({ error: "The request is too large." }, 413) }), async (c) => {
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 403);
    // Read the body first: no await between the status check and the "starting" save.
    const body = await c.req.json().catch(() => null);
    const draft = store.get(c.req.param("id"));
    if (!draft) return c.json({ error: "This request no longer exists." }, 404);
    if (draft.status !== "draft") return c.json({ error: "This request was already started or discarded.", draft: view(draft) }, 409);
    if (c.req.param("action") === "discard") {
      store.update(draft, { status: "discarded" });
      return c.json({ draft: view(draft) });
    }
    let request: string;
    try { request = bounded(body?.text, MAX_REQUEST, "The request"); }
    catch (error) { return c.json({ error: (error as Error).message, draft: view(draft) }, 400); }
    const target = findTarget(draft.targetId);
    if (!target) return c.json({ error: "This repository is no longer configured.", draft: view(draft) }, 409);

    // Saved before the first await, so a second Start sees "starting" and is refused.
    store.update(draft, { status: "starting", request });
    const outcome = await hapi.start(target.directory, draft.agent, target.permissionMode, request);
    if (outcome.kind === "refused") {
      // hapi created nothing, so the draft is ready to start again.
      store.update(draft, { status: "draft" });
      return c.json({ error: `The session was not created: ${outcome.reason}. You can press Start again.`, draft: view(draft) }, 502);
    }
    if (outcome.kind === "unknown")
      store.update(draft, { status: "failed", reason: `hapi's answer was unclear (${outcome.reason}), so ${unknownOutcome}` });
    else if (outcome.kind === "unsent")
      store.update(draft, { status: "failed", sessionId: outcome.sessionId,
        reason: `The session was created, but the request was not sent (${outcome.reason}). Open the session and paste the request.` });
    else store.update(draft, { status: "started", sessionId: outcome.sessionId, startedAt: new Date().toISOString() });
    return c.json({ draft: view(draft) });
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = loadSettings();
  readHapiSettings(settings.hapiSettingsFile); // fail at startup, not at the first Start
  const app = createCodingApp({ ...settings, hapi: new Hapi(settings.hapiUrl, settings.hapiSettingsFile), store: new DraftStore(settings.dataDir) });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port },
    (info) => console.log(`Coding sessions app listening on 127.0.0.1:${info.port}`));
}
