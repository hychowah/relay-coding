import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { agentNames, AGENTS, type Agent, type Target } from "./config.ts";
import { UnreadableRecord, type Draft, type DraftStore } from "./store.ts";

export const MAX_REQUEST = 20_000;
export const MAX_TITLE = 120;

// The agents a draft may choose, by name: "Claude Code, Codex, Antigravity, or OpenCode".
const agentList = new Intl.ListFormat("en", { type: "disjunction" }).format(AGENTS.map((agent) => agentNames[agent]));
const instructions = `Hands a written request to a ${agentList} session in a configured repository.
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
      agent: { type: "string", enum: [...AGENTS], description: "Defaults to the target's first agent." },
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

// The draft fields the Relay agent may see.
export function draftSummary(draft: Draft, targetName: string | undefined) {
  return {
    draftId: draft.id, status: draft.status, title: draft.title,
    target: { id: draft.targetId, name: targetName ?? draft.targetId },
    agent: draft.agent, createdAt: draft.createdAt,
    ...(draft.startedAt ? { startedAt: draft.startedAt } : {}),
    ...(draft.reason ? { reason: draft.reason } : {}),
    presentation: { viewId: "draft", state: { draftId: draft.id } },
  };
}

type RelayTarget = Pick<Target, "id" | "name" | "description" | "agents">;

export function relayRoutes(configuredTargets: readonly RelayTarget[], store: Pick<DraftStore, "create" | "get">) {
  const app = new Hono();
  const targets = configuredTargets.map(({ id, name, description, agents }) => ({ id, name, description, agents }));

  app.get("/manifest", (c) => c.json({
    version: 2, id: "coding", name: "Coding sessions",
    description: `Prepare a request for a ${agentList} session in a configured repository; the user reviews and starts it.`,
    instructions, view: { path: "/_relay/view" },
  }));
  app.get("/operations", (c) => c.json({ operations }));

  // Read-only or draft-only. Starting and discarding are not reachable from here.
  function run(operation: unknown, args: Record<string, unknown>) {
    const keys = (allowed: string[]) => {
      const extra = Object.keys(args).filter((key) => !allowed.includes(key));
      if (extra.length) throw new InputError(`Unknown arguments: ${extra.join(", ")}.`);
    };
    if (operation === "sessions.targets") {
      keys([]);
      return { targets };
    }
    if (operation === "sessions.draft") {
      keys(["targetId", "agent", "request", "title"]);
      const target = typeof args.targetId === "string" ? targets.find(({ id }) => id === args.targetId) : undefined;
      if (!target) throw new InputError("Unknown targetId. Use sessions.targets.");
      const agent = (args.agent ?? target.agents[0]) as Agent;
      if (!target.agents.includes(agent)) throw new InputError(`${target.name} allows ${target.agents.join(" or ")}.`);
      const request = bounded(args.request, MAX_REQUEST, "request");
      const title = args.title === undefined ? `Request for ${target.name}` : bounded(args.title, MAX_TITLE, "title");
      return draftSummary(store.create({ targetId: target.id, agent, title, request }), target.name);
    }
    if (operation === "sessions.status") {
      keys(["draftId"]);
      const draft = typeof args.draftId === "string" ? store.get(args.draftId) : undefined;
      if (!draft) throw new InputError("Unknown draftId.");
      return draftSummary(draft, targets.find(({ id }) => id === draft.targetId)?.name);
    }
    throw new InputError("Unknown operation. See the published operations.");
  }

  const ndjson = (c: Context, event: unknown) =>
    c.body(JSON.stringify(event) + "\n", 200, { "Content-Type": "application/x-ndjson" });
  app.post("/call", bodyLimit({ maxSize: 256 * 1024,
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
      if (error instanceof UnreadableRecord) return ndjson(c, { type: "error", message: `${error.message}.` });
      throw error;
    }
  });

  return app;
}
