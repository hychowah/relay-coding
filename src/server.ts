import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { streamSSE } from "hono/streaming";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codexWeeklyUsage, type WeeklyUsage } from "./usage.ts";
import * as claudeCode from "./claude.ts";
import { agentNames, loadSettings, type Agent, type Target } from "./config.ts";
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_PRESETS, getPermissionModesForFlavor, PERMISSION_MODE_LABELS } from "../build/hapi-chat.js";
import { toBlocks, type SessionActivity } from "./conversation.ts";
import { Hapi, outsideOf, readHapiSettings, sessionActivity, titleOf, type CodexModel, type ListedSession, type MessageFile, type Settings, type Terminal } from "./hapi.ts";
import { draftSummary, relayRoutes } from "./relay.ts";
import { ConversationNames, ConversationPins, DraftStore, FolderStore, unknownOutcome, type Draft } from "./store.ts";
import { claudeSendContext, conversationActivity, CONVERSATION_ID, list, read, watch } from "./transcripts.ts";
import { changes, fileDiff, knownWorktrees, lastChange, worktrees, type Change, type Worktree } from "./workspace.ts";

// The screen's files: its own modules and the two libraries it loads, read once at startup.
const files: Record<string, [string, string]> = {
  "/view/main.js": ["./view/main.js", "text/javascript"],
  "/view/refresh.js": ["./view/refresh.js", "text/javascript"],
  "/view/bridge.js": ["./view/bridge.js", "text/javascript"],
  "/view/bar.js": ["./view/bar.js", "text/javascript"],
  "/view/session.js": ["./view/session.js", "text/javascript"],
  "/view/changes.js": ["./view/changes.js", "text/javascript"],
  "/view/terminal.js": ["./view/terminal.js", "text/javascript"],
  "/view/ui.js": ["./view/ui.js", "text/javascript"],
  "/view/folders.js": ["./view/folders.js", "text/javascript"],
  "/view/view.css": ["./view/view.css", "text/css"],
  "/view/preact.js": ["../node_modules/htm/preact/standalone.module.js", "text/javascript"],
  "/view/markdown-it.js": ["../node_modules/markdown-it/dist/markdown-it.min.js", "text/javascript"],
  "/view/xterm.js": ["../node_modules/@xterm/xterm/lib/xterm.mjs", "text/javascript"],
  "/view/xterm.css": ["../node_modules/@xterm/xterm/css/xterm.css", "text/css"],
  "/view/addon-fit.js": ["../node_modules/@xterm/addon-fit/lib/addon-fit.mjs", "text/javascript"],
};
const assets = new Map(Object.entries(files).map(([path, [file, type]]) => [path, { body: readFileSync(new URL(file, import.meta.url), "utf8"), type }]));
// Take the fingerprint once, with the assets this process serves. A restart of the same build keeps its version.
const version = (() => {
  const hash = createHash("sha256");
  for (const [path, asset] of assets) hash.update(path).update("\0").update(asset.body).update("\0");
  const serverFiles = readdirSync(new URL(".", import.meta.url)).filter((file) => file.endsWith(".ts")).sort();
  for (const file of [...serverFiles, "../build/hapi-chat.js", "../build/hapi-cli.js", "../package-lock.json"]) {
    hash.update(file).update("\0").update(readFileSync(new URL(file, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
})();

const LISTED_SESSIONS = 30;
const BODY_BYTES = 256 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;
const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: "The request is too large." }, 413) });
const screenLimit = limit(BODY_BYTES), messageLimit = limit(BODY_BYTES + 4 * Math.ceil(FILE_BYTES / 3) + 1024);
// hapi's attach answers once the attachment starts, maybe before it marks the session active (ms).
const ATTACH_WAIT = 5_000;
// Claude Code sends remembered by the page's requestId.
const SENDS_KEPT = 64;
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
  names: ConversationNames;
  pins: ConversationPins;
  folders: FolderStore; // the folders the user added on the screen
  codexPath: string;
  claudePath: string; // the Claude Code command
}

export function createCodingApp({ hosts, targets, parentOrigins, hapiBrowserUrl, hapi, store, folders, names, pins, claudePath, codexPath }: CodingAppOptions) {
  const app = new Hono();
  // Drafts and Relay operations use only the configured targets; the screen's workspaces add the user's folders.
  const findTarget = (id: string) => targets.find((target) => target.id === id);
  const workspaces = () => [...targets, ...folders.list()];
  const findWorkspace = (id: string) => workspaces().find((target) => target.id === id);
  const isAdded = (target: Target) => !targets.includes(target);
  // Each target's real folder, so adding it through a symlink or a trailing slash answers the target itself.
  const realFolders = new Map(targets.map((target): [string, Target] => {
    try { return [realpathSync(target.directory), target]; } catch { return [resolve(target.directory), target]; }
  }));
  app.use(async (c, next) => {
    // Only this app's own names, which closes DNS-rebinding paths to Start.
    if (!hosts.includes(new URL(c.req.url).host)) return c.text("Unknown host.", 421);
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
  });

  app.route("/_relay", relayRoutes(targets, store));

  app.get("/_relay/view", (c) => {
    const parent = c.req.query("parentOrigin");
    if (!parent || !parentOrigins.includes(parent) || !c.req.query("token")) return c.text("This Relay parent is not configured.", 403);
    // xterm draws its colours and cell sizes with <style> elements it writes, so inline styles are allowed.
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; ` +
      `img-src 'self'; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'`);
    return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Coding sessions</title>
<meta name="app-version" content="${version}">
<link rel="stylesheet" href="/view/xterm.css"><link rel="stylesheet" href="/view/view.css">
<script defer src="/view/markdown-it.js"></script>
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
    const acceptsFile = c.req.method === "POST" && /^\/api\/(?:sessions|conversations\/codex)\/[^/]+\/messages$/.test(c.req.path);
    return (acceptsFile ? messageLimit : screenLimit)(c, next);
  });
  app.get("/api/version", (c) => c.json({ version }));
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const value = await c.req.json().catch(() => null);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  const hapiUrl = (sessionId: string) => `${hapiBrowserUrl}/sessions/${encodeURIComponent(sessionId)}`;
  // A session's mode from its target. Claude Code always gets one of its own modes, else its default.
  const modeOf = (target: Target, agent: Agent) => agent === "codex" || claudeCode.PERMISSION_MODES.includes(target.permissionMode)
    ? target.permissionMode : claudeCode.DEFAULT_MODE;
  // What the screen shows the user.
  const view = (draft: Draft) => {
    const target = findTarget(draft.targetId);
    return { ...draftSummary(draft, target?.name), agentName: agentNames[draft.agent], request: draft.request,
      permissionMode: target ? modeOf(target, draft.agent) : "",
      ...(draft.conversationId ? { conversation: { agent: draft.agent, id: draft.conversationId } }
        : draft.sessionId ? { sessionId: draft.sessionId, hapiUrl: hapiUrl(draft.sessionId) } : {}) };
  };
  app.get("/api/drafts/:id", (c) => {
    const draft = store.get(c.req.param("id"));
    return draft ? c.json(view(draft)) : c.json({ error: "This request no longer exists." }, 404);
  });

  // The one start path, for a draft's Start and for a new session from "+". Claude Code starts its own background
  // session with the text, always in an explicit permission mode; for Codex, hapi creates the session in the
  // chosen mode, then gets the text. The answer's sessionId is Claude Code's conversation id or hapi's session
  // id. Each reason is a sentence the screen shows.
  async function start(target: Target, agent: Agent, directory: string, text: string, choice: Settings & { name?: string; acceptedDirectory?: string } = {}) {
    const permissionMode = choice.permissionMode ?? modeOf(target, agent);
    const outcome = agent === "claude"
      ? await claudeCode.start(claudePath, directory, text, { ...choice, permissionMode })
      : await hapi.start(directory, agent, permissionMode, text, choice);
    if (outcome.kind === "refused") return { ...outcome, reason: `The session was not created: ${outcome.reason}.` };
    if (outcome.kind === "unknown") return { kind: outcome.kind,
      reason: `${agent === "claude" ? "Claude Code" : "hapi"}'s answer was unclear (${outcome.reason}), so ${unknownOutcome}` };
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
    const accepted = input.trustDirectory;
    if (accepted !== undefined && (draft.agent !== "claude" || typeof accepted !== "string" || !isAbsolute(accepted)))
      return c.json({ error: "Invalid trust directory." }, 400);
    store.update(draft, { status: "starting", request });
    // A draft starts in its repository's own folder.
    const result = await start(target, draft.agent, target.directory, request, { name: draft.title, acceptedDirectory: accepted });
    if (result.kind === "refused") {
      // Nothing was created, so the draft is ready to start again.
      store.update(draft, { status: "draft" });
      return c.json({ error: `${result.reason} You can press Start again.`, trustDirectory: result.trustDirectory, draft: view(draft) }, 502);
    }
    if (result.kind === "started") store.update(draft, { status: "started", startedAt: new Date().toISOString(),
      ...(draft.agent === "claude" ? { conversationId: result.sessionId } : { sessionId: result.sessionId }) });
    else store.update(draft, { status: "failed", reason: result.reason, ...(result.sessionId ? { sessionId: result.sessionId } : {}) });
    return c.json({ draft: view(draft) });
  });

  // A new session from "+" uses the chosen worktree and settings.
  app.post("/api/sessions", async (c) => {
    const input = await body(c);
    const target = typeof input.targetId === "string" ? findWorkspace(input.targetId) : undefined;
    if (!target) return c.json({ error: "Unknown workspace." }, 400);
    const agent = input.agent as Agent;
    if (!target.agents.includes(agent)) return c.json({ error: `${target.name} allows ${target.agents.join(" or ")}.` }, 400);
    const text = typed(input.text);
    if (!text) return c.json({ error: "The request is empty." }, 400);
    const choice = chosen(input, ["model", "effort", "permissionMode"]);
    if (!choice) return c.json({ error: "Not a model, effort or permission mode." }, 400);
    const allowedModes = agent === "claude" ? claudeCode.PERMISSION_MODES : getPermissionModesForFlavor(agent);
    if (choice.permissionMode !== undefined && !allowedModes.includes(choice.permissionMode))
      return c.json({ error: `Not a ${agentNames[agent]} permission mode.` }, 400);
    let places: string[];
    try { places = foldersOf(target, await treesOf(target)); }
    catch (error) { return c.json(failed("The worktrees could not be listed", error), 502); }
    if (typeof input.worktree !== "string" || !places.includes(input.worktree)) return c.json({ error: "Not a worktree of this workspace." }, 400);
    const accepted = input.trustDirectory;
    if (accepted !== undefined && (agent !== "claude" || typeof accepted !== "string" || !isAbsolute(accepted)))
      return c.json({ error: "Invalid trust directory." }, 400);
    if (agent === "claude") {
      const result = await start(target, agent, input.worktree, text, { permissionMode: claudeCode.DEFAULT_MODE, ...choice, acceptedDirectory: accepted });
      return result.kind === "started" ? c.json({ agent, id: result.sessionId }) : c.json({ error: result.reason, trustDirectory: result.kind === "refused" ? result.trustDirectory : undefined }, 502);
    }
    const result = await start(target, agent, input.worktree, text, choice);
    // A session that was created but did not get the text opens with the reason, so the user can paste it.
    return c.json({ ...(result.sessionId ? { sessionId: result.sessionId } : {}), ...(result.reason ? { error: result.reason } : {}) },
      result.kind === "started" ? 200 : 502);
  });

  // The workspaces, their worktrees and sessions, for the bar. No operation or result carries them; the
  // view context carries only the target id, or the id of a session or conversation the user opened.
  type Row = SessionActivity & { replyRevision?: number; sessionId?: string; agentSessionId?: string; conversation?: { agent: Agent; id: string }; title: string; path: string; agent: string; active: boolean; lastUsedAt: number; pinned: boolean };
  const listed = ({ sessionId, conversation, title, path, agent, active, lastUsedAt, status, asking, pinned, replyRevision }: Row) => ({
    ...(conversation ? { conversation } : { sessionId }), title, folder: lastName(path), agent: agentNames[agent as Agent] ?? agent, active, lastUsedAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}) });
  // Read settings only for known Claude attachments so unopened conversations need only the native transcript.
  const claudeAttachments = new Map<string, string>();
  // hapi's sessions and the conversations started outside it (in folders `accept`s), most recently used first.
  // A conversation hapi attached to is listed once, as itself; one hapi started has a transcript too, and is listed
  // once, as its hapi session, unless archived. hapi's list does not say which a session is, so its summary does.
  async function sessions(accept: (folder: string) => boolean = () => true) {
    const [own, { conversations, older, warning }] = await Promise.all([hapi.sessions(),
      list(claudePath, LISTED_SESSIONS, accept, (agent, id) => pins.has(agent, id))]);
    const isAttachment = async (sessionId: string) => outsideOf((await hapi.summary(sessionId).catch(() => null))?.metadata);
    const outside = new Map(conversations.map((conversation) => [`${conversation.agent}:${conversation.id}`, conversation]));
    const attachments = new Map<string, ListedSession>();
    const rows: Row[] = [];
    await Promise.all(own.map(async (session: ListedSession) => {
      const key = `${session.agent}:${session.agentSessionId}`, conversation = outside.get(key);
      if (conversation && await isAttachment(session.sessionId)) {
        if (session.active) {
          attachments.set(key, session);
          if (conversation.agent === "claude") claudeAttachments.set(conversation.id, session.sessionId);
        }
        return;
      }
      outside.delete(key);
      if (!session.archived) rows.push(conversation ? { ...session, active: session.active || conversation.running,
        lastUsedAt: Math.max(session.lastUsedAt, conversation.lastWriteAt) } : session);
    }));
    for (const conversation of outside.values()) {
      const { agent, id, title, folder, running, lastWriteAt } = conversation;
      const attached = attachments.get(`${agent}:${id}`);
      // The Codex conversation screen takes status from its live hapi attachment. Claude Code takes it from its daemon.
      const activity = agent === "codex" && attached ? attached : conversationActivity(conversation);
      rows.push({ replyRevision: conversation.replyRevision, status: activity.status, asking: activity.asking, conversation: { agent, id },
        pinned: pins.has(agent, id), title: names.get(agent, id) ?? title, path: folder, agent, active: running || !!attached, lastUsedAt: lastWriteAt });
    }
    const visible: Row[] = [];
    for (const row of rows.filter((row) => accept(row.path)).sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
      if (visible.length >= LISTED_SESSIONS && !row.pinned) continue;
      // An older, unpinned transcript must not reappear as its more recent hapi attachment.
      if (row.sessionId && older.has(`${row.agent}:${row.agentSessionId}`) && await isAttachment(row.sessionId)) continue;
      visible.push(row);
    }
    return { rows: visible, warning };
  }
  // A workspace's worktrees as git reports them now, main first. An added folder that is not one of its repository's
  // worktrees has none: its sessions run in the folder itself.
  async function treesOf(target: Target): Promise<Worktree[]> {
    if (!isAdded(target)) return worktrees(target);
    const trees = await worktrees(target).catch(() => []);
    return trees.some((tree) => tree.folder === target.directory) ? trees : [];
  }
  const foldersOf = (target: Target, trees: Worktree[]) => trees.length ? trees.map((tree) => tree.folder) : [target.directory];
  const entry = (target: Target) => ({ id: target.id, name: target.name, agents: target.agents, ...(isAdded(target) ? { added: true } : {}) });
  app.get("/api/workspaces", (c) => c.json({ workspaces: workspaces().map(entry) }));
  // "Choose a folder…": one folder's subfolders, by name only, hidden ones last. It starts at the home folder.
  app.get("/api/folders", async (c) => {
    const asked = c.req.query("folder") ?? homedir();
    if (!isAbsolute(asked)) return c.json({ error: "Type an absolute path, starting with /." }, 400);
    const folder = resolve(asked);
    try {
      // A symbolic link to a folder is listed too; a broken one is not.
      const items = await readdir(folder, { withFileTypes: true });
      const names = (await Promise.all(items.map(async (item) => (item.isDirectory()
        || item.isSymbolicLink() && await stat(join(folder, item.name)).then((found) => found.isDirectory(), () => false)) ? [item.name] : [])))
        .flat().sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b));
      return c.json({ folder, parent: dirname(folder) === folder ? null : dirname(folder), folders: names });
    } catch { return c.json({ error: "This folder cannot be opened." }, 400); }
  });
  // Adds an existing folder to the workspace menu, or answers the workspace that already has it.
  app.post("/api/workspaces", async (c) => {
    const { folder } = await body(c);
    let directory = "";
    if (typeof folder === "string" && isAbsolute(folder))
      directory = await realpath(folder).then(async (path) => (await stat(path)).isDirectory() ? path : "", () => "");
    if (!directory) return c.json({ error: "Not an existing folder." }, 400);
    return c.json({ workspace: entry(realFolders.get(directory) ?? folders.add(directory, workspaces().map((target) => target.name))) });
  });
  app.post("/api/workspaces/:id/remove", (c) => folders.remove(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Not an added folder." }, 404));
  app.get("/api/workspaces/:targetId", async (c) => {
    const target = findWorkspace(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    try {
      const trees = await treesOf(target);
      const branches = new Map(foldersOf(target, trees).map((folder) =>
        [folder, trees.find((tree) => tree.folder === folder)?.branch || lastName(folder)]));
      const sessionRows = async () => {
        const { rows, warning } = await sessions((folder) => branches.has(folder));
        return { sessions: rows.map((row) => ({ ...listed(row), worktree: branches.get(row.path) })), ...(warning ? { warning } : {}) };
      };
      // A sidebar status refresh needs the session rows only, without counting git changes.
      if (c.req.query("sessions") === "only") return c.json(await sessionRows());
      // Each worktree's uncommitted work. One that git cannot read shows no counts rather than hiding the workspace.
      const sum = (list: Change[], key: "added" | "removed") => list.reduce((total, change) => total + change[key], 0);
      const [listing, changed, counts] = await Promise.all([sessionRows(), Promise.all(trees.map((tree) => lastChange(tree.folder))),
        Promise.all(trees.map((tree) => changes(tree.folder)
          .then((list) => ({ files: list.length, added: sum(list, "added"), removed: sum(list, "removed") }), () => ({}))))]);
      return c.json({ name: target.name, folder: target.directory, agents: target.agents, permissionMode: target.permissionMode,
        worktrees: trees.map((tree, index) => ({ ...tree, lastChangeAt: changed[index], ...counts[index] })), ...listing });
    } catch (error) { return c.json(failed("The workspace could not be listed", error), 502); }
  });
  // A worktree's uncommitted changes, or one changed file's diff. The worktree is checked against a fresh
  // `git worktree list` and the file against that worktree's current changes; git runs only on what passes.
  app.get("/api/workspaces/:targetId/worktrees/:what{changes|file}", async (c) => {
    const target = findWorkspace(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const folder = c.req.query("worktree");
    try {
      if (!folder || !(await treesOf(target)).some((tree) => tree.folder === folder)) return c.json({ error: "Not a worktree of this workspace." }, 400);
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
      for (const row of rows) {
        const project = projectOf(row.path);
        if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
        groups.get(project)!.sessions.push(listed(row));
      }
      return c.json({ groups: [...groups.values()], ...(warning ? { warning } : {}) });
    }
    catch (error) { return c.json(failed("The sessions could not be listed", error), 502); }
  });

  // The workspace and worktree a session's folder belongs to, from the worktrees git last listed for each
  // workspace, wherever they are, so a snapshot or a send does not run git. An added folder that is not one of
  // its repository's worktrees has none.
  async function placeOf(folder: string) {
    for (const target of workspaces()) {
      const trees = await knownWorktrees(target);
      if (isAdded(target) && !trees.some((tree) => tree.folder === target.directory)) continue;
      const tree = trees.find((tree) => tree.folder === folder);
      if (tree) return { target, worktree: tree.folder, branch: tree.branch };
    }
  }

  // All screens on this server share the same CLI accounts and a one-minute quota snapshot.
  let usage: { at: number; answer: Promise<Record<Agent, WeeklyUsage | null>> } | undefined;
  app.get("/api/usage", async (c) => {
    if (!usage || Date.now() - usage.at >= 60_000) {
      const answer = Promise.all([claudeCode.weeklyUsage(claudePath).catch(() => null), codexWeeklyUsage(codexPath).catch(() => null)])
        .then(([claude, codex]) => ({ claude, codex }));
      usage = { at: Date.now(), answer };
    }
    return c.json(await usage.answer);
  });

  // A Codex model lists its own efforts. The top-level efforts are for the machine's default model.
  const claudeModels = (current?: string | null) => [...new Set([...CLAUDE_MODEL_PRESETS, ...(current ? [current] : [])])]
    .map((id) => ({ id, label: id }));
  const modes = (agent: string, ids: string[] = getPermissionModesForFlavor(agent)) => ids.map((id) => ({
    id, label: agent === "codex" && id === "yolo" ? "Yolo (full access)" : PERMISSION_MODE_LABELS[id] ?? id,
  }));
  app.get("/api/choices/:agent{claude|codex}", async (c) => {
    if (c.req.param("agent") === "claude") return c.json({ models: claudeModels(), efforts: CLAUDE_EFFORT_LEVELS,
      permissionModes: modes("claude", claudeCode.PERMISSION_MODES), permissionMode: claudeCode.DEFAULT_MODE });
    const models = await hapi.machineCodexModels();
    return c.json({ models: models.map(({ id, label, efforts }) => ({ id, label, efforts })),
      efforts: (models.find((model) => model.default) ?? models[0])?.efforts ?? [], permissionModes: modes("codex") });
  });

  // Native Claude Code's picker accepts the preset aliases or Default and an explicit effort level.
  const nativeClaudeModels = [{ id: "default", label: "Default" }, ...claudeModels()];
  const claudeSettingsUnavailable = (running: boolean, busy: boolean, blocked: boolean) =>
    !running ? "Resume Claude Code before changing model or effort."
      : blocked ? "Finish the Claude Code prompt before changing model or effort."
      : busy ? "Wait for Claude Code to finish its turn." : "";

  // What a session's or a conversation's header and composer show, from hapi's own lists.
  async function header(agent: string, folder: string, session: any, models: CodexModel[] | undefined, directClaude: boolean) {
    const place = await placeOf(folder);
    const model: string | null = session?.model ?? null;
    const effort: string | null = (agent === "codex" ? session?.modelReasoningEffort : session?.effort) ?? null;
    return { agent, agentName: agentNames[agent as Agent] ?? agent, maxAttachmentBytes: directClaude ? 0 : FILE_BYTES, model, effort,
      permissionMode: directClaude ? null : session?.permissionMode ?? null,
      folder, branch: session?.metadata?.worktree?.branch || place?.branch || "", ...(place ? { worktree: place.worktree, targetId: place.target.id } : {}),
      choices: directClaude ? { models: nativeClaudeModels, efforts: CLAUDE_EFFORT_LEVELS, permissionModes: [] } : {
        models: agent === "codex" ? (models ?? []).map(({ id, label }) => ({ id, label })) : claudeModels(model),
        efforts: agent === "codex" ? models?.find((entry) => entry.id === model)?.efforts ?? [] : CLAUDE_EFFORT_LEVELS,
        permissionModes: modes(agent),
      } };
  }
  // The status line's elapsed time counts from hapi's start of the current turn, when it has one.
  const turnOf = (session: any) => session?.activeTurnStartedAt ? { turnStartedAt: session.activeTurnStartedAt as number } : {};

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
      replyRevision: data.replyRevision, id: sessionId, title: titleOf(meta) || lastName(folder), ...await header(agent, folder, session, data.models, false),
      ...sessionActivity(session), startedAt: session.createdAt ?? 0, ...turnOf(session),
      ...(contextUsed !== undefined ? { contextUsed } : {}), hapiUrl: hapiUrl(sessionId), canSend: true,
    }, blocks, earlier: data.earlier });
  });

  // Read the native transcript. An existing hapi attachment can supply settings, plus approvals and status for Codex.
  const CONVERSATION = "/api/conversations/:agent/:id";
  for (const path of [CONVERSATION, `${CONVERSATION}/*`]) app.use(path, async (c, next) => {
    if (!["claude", "codex"].includes(c.req.param("agent")!) || !CONVERSATION_ID.test(c.req.param("id")!)) return c.json({ error: "Not a conversation." }, 404);
    await next();
  });
  async function attached(id: string) {
    for (const listedSession of (await hapi.sessions().catch(() => [])).filter((s) => s.active && s.agent === "codex" && s.agentSessionId === id)) {
      const session = await hapi.summary(listedSession.sessionId).catch(() => null);
      if (outsideOf(session?.metadata)) return session;
    }
  }
  const isLiveClaudeAttachment = (session: any, id: string) =>
    session?.active === true && session.metadata?.claudeLiveAttachment === true && session.metadata.claudeSessionId === id;

  app.get(CONVERSATION, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id");
    const [transcript, codex] = await Promise.all([read(claudePath, agent, id), agent === "codex" ? attached(id) : undefined]);
    if (!transcript) return c.json({ error: "This conversation has no transcript here." }, 404);
    const directClaude = agent === "claude";
    const claudeSessionId = directClaude && transcript.running && !transcript.terminal ? claudeAttachments.get(id) : undefined;
    const claude = claudeSessionId ? await hapi.summary(claudeSessionId).catch(() => null) : undefined;
    const session = isLiveClaudeAttachment(claude, id) ? claude : codex;
    const models = codex ? await hapi.models(codex.id, codex) : undefined;
    const { blocks, contextUsed } = toBlocks(transcript.messages, codex?.agentState ?? {}, { agent, folder: transcript.folder, model: session?.model });
    return c.json({ session: {
      replyRevision: transcript.replyRevision, id, conversation: { agent, id }, title: names.get(agent, id) || transcript.title || lastName(transcript.folder),
      ...await header(agent, transcript.folder, session, models, directClaude),
      ...(codex ? sessionActivity(codex) : conversationActivity(transcript)),
      startedAt: transcript.startedAt, ...turnOf(codex), ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(session ? { hapiSessionId: session.id, hapiUrl: hapiUrl(session.id) } : {}),
      ...(directClaude ? { settingsUnavailable: claudeSettingsUnavailable(transcript.running, transcript.busy, transcript.blocked) } : {}),
      // An interactive Claude Code session takes input only in its own terminal.
      canSend: !transcript.terminal, prompt: transcript.prompt,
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

  // The hapi session an action goes to. For a Codex conversation outside hapi without a running attachment, hapi
  // attaches to it first, only on the user's action (see Hapi.attach), and the action waits a little for it to run.
  async function acting(c: Context) {
    const agent = c.req.param("agent"), id = c.req.param("id")!;
    if (!agent) return id;
    if (agent === "claude") throw new Error("Claude Code takes this only in its own terminal");
    const running = await attached(id);
    if (running) return running.id as string;
    const sessionId = await hapi.attach("codex", id);
    await waitForAttachment(sessionId);
    return sessionId;
  }
  // The open call returns an id before hapi necessarily marks the attachment active.
  async function waitForAttachment(sessionId: string) {
    for (const end = Date.now() + ATTACH_WAIT; Date.now() < end;) {
      const session = await hapi.summary(sessionId).catch(() => null);
      if (session?.active) return session;
      await new Promise((done) => setTimeout(done, 250));
    }
  }

  // Only hapi supplies the path used on the agent machine. The screen supplies the bytes.
  function message(c: Context, input: Record<string, unknown>): Response | { text: string; file?: MessageFile } {
    const text = typed(input.text);
    if (typeof input.text === "string" && Buffer.byteLength(input.text) > BODY_BYTES)
      return c.json({ error: "The message text is too large." }, 413);
    if (input.file === undefined) return text ? { text } : c.json({ error: "The message is empty." }, 400);
    if (c.req.param("agent") === "claude") return c.json({ error: "This Claude Code conversation accepts text only." }, 400);
    if (input.text !== undefined && typeof input.text !== "string") return c.json({ error: "The caption must be text." }, 400);
    const { filename, mimeType, content } = (input.file ?? {}) as Partial<MessageFile>;
    if (typeof filename !== "string" || !filename.trim() || filename.length > 255 || /[\/\\\x00-\x1f\x7f]/.test(filename)
      || filename === "." || filename === ".." || typeof mimeType !== "string" || mimeType.length > 255
      || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mimeType))
      return c.json({ error: "Invalid attachment name or file type." }, 400);
    if (typeof content !== "string" || !content.length || content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content))
      return c.json({ error: "The file is empty or its contents are invalid." }, 400);
    const size = Buffer.byteLength(content, "base64");
    if (size > FILE_BYTES) return c.json({ error: "Choose a file of 8 MiB or less." }, 413);
    return { text: text ?? "", file: { filename, mimeType, content, size } };
  }

  // Sends exactly the user's text. A stopped session is started again first, always with an explicit
  // permission mode, since hapi's own fallback may skip approvals: the session's current one (which the
  // user may have chosen in the composer), else its target's, else hapi's "default".
  app.post("/api/sessions/:id/messages", async (c) => {
    const parsed = message(c, await body(c));
    if (parsed instanceof Response) return parsed;
    let sessionId = c.req.param("id");
    try {
      const session = await hapi.summary(sessionId);
      if (!session?.active) {
        const target = (await placeOf(String(session?.metadata?.path ?? "")))?.target;
        sessionId = await hapi.resume(sessionId, session?.permissionMode ?? target?.permissionMode ?? "default");
      }
      await hapi.send(sessionId, parsed.text, parsed.file);
      return c.json({ sessionId });
    } catch (error) { return c.json({ ...failed(parsed.file ? "Attachment send failed" : "The message was not sent", error), sessionId }, 502); }
  });
  // A Codex conversation gets the text through hapi's attachment. A Claude Code one steers or wakes its background
  // session with it, in the conversation's own folder (see claudeCode.send), and answers whether it was queued
  // behind a working turn or sent. The page reuses a requestId for retries of the same text and delivery choice.
  // Keep accepted and unconfirmed sends so a retried request cannot deliver them twice.
  const claudeSends = new Map<string, Promise<"queued" | "sent">>();
  // Claude Code actions run one after another for each conversation.
  const turns = new Map<string, Promise<void>>();
  function inTurn<T>(id: string, work: () => Promise<T>) {
    const done = (turns.get(id) ?? Promise.resolve()).then(work);
    const settled = done.then(() => {}, () => {});
    turns.set(id, settled);
    settled.then(() => { if (turns.get(id) === settled) turns.delete(id); });
    return done;
  }
  app.post(`${CONVERSATION}/messages`, async (c) => {
    const input = await body(c), id = c.req.param("id")!, requestId = input.requestId;
    const parsed = message(c, input);
    if (parsed instanceof Response) return parsed;
    const { text, file } = parsed;
    if (c.req.param("agent") === "codex") {
      try { await hapi.send(await acting(c), text, file); return c.json({}); }
      catch (error) { return c.json(failed(file ? "Attachment send failed" : "The message was not sent", error), 502); }
    }
    if (typeof requestId !== "string") return c.json({ error: "Expected a requestId." }, 400);
    const answerTo = input.answerTo;
    if (answerTo !== undefined && (typeof answerTo !== "string" || !/^[0-9a-f]{64}$/.test(answerTo)))
      return c.json({ error: "Invalid question." }, 400);
    // Claude Code takes commands only in a terminal; its daemon skips them.
    if (/^[/!]/.test(text.trimStart())) return c.json({ error: "Type commands in its terminal." }, 400);
    const key = JSON.stringify([id, requestId]);
    let sending = claudeSends.get(key);
    if (!sending) {
      sending = inTurn(id, async () => {
        const context = await claudeSendContext(id, !!answerTo);
        if (!context) throw new Error("this conversation has no transcript here");
        return claudeCode.send(claudePath, id, context.folder, text, answerTo, context.questionTurn);
      });
      claudeSends.set(key, sending);
      sending.catch((error) => {
        if (!(error instanceof claudeCode.UnconfirmedSend) && claudeSends.get(key) === sending) claudeSends.delete(key);
      });
      if (claudeSends.size > SENDS_KEPT) claudeSends.delete(claudeSends.keys().next().value!);
    }
    try { return c.json({ status: await sending }); }
    catch (error) {
      if (error instanceof claudeCode.QuestionAlreadySubmitted) return c.json({ error: error.message }, 409);
      if (error instanceof claudeCode.UnconfirmedSend) return c.json({ error: error.message }, 502);
      return c.json(failed("The message was not sent", error), 502);
    }
  });
  for (const base of ["/api/sessions/:id", CONVERSATION]) {
    app.post(`${base}/pin`, async (c) => {
      const { pinned } = await body(c);
      if (typeof pinned !== "boolean") return c.json({ error: "Expected a pin state." }, 400);
      const agent = c.req.param("agent") as Agent | undefined, id = c.req.param("id")!;
      if (agent) {
        try { pins.set(agent, id, pinned); }
        catch { return c.json({ error: "The conversation pin could not be saved." }, 500); }
      } else {
        try { await hapi.pin(id, pinned); }
        catch (error) { return c.json(failed("The session pin could not be saved", error), 502); }
      }
      return c.json({ ok: true });
    });
    app.post(`${base}/rename`, async (c) => {
      const title = typed((await body(c)).title)?.trim();
      if (!title || title.length > 200 || /[\r\n]/.test(title))
        return c.json({ error: "Enter a single-line name of up to 200 characters." }, 400);
      const agent = c.req.param("agent") as Agent | undefined, id = c.req.param("id")!;
      if (agent) {
        try {
          names.set(agent, id, title);
        } catch { return c.json({ error: "The conversation name could not be saved." }, 500); }
      } else {
        try { await hapi.rename(id, title); }
        catch (error) { return c.json(failed("The session was not renamed", error), 502); }
      }
      return c.json({ ok: true });
    });
    app.post(`${base}/questions/:requestId`, async (c) => {
      const input = await body(c), text = typed(input.text);
      const dismiss = input.dismiss === true && input.text === undefined;
      if (!dismiss && (!text || input.dismiss !== undefined)) return c.json({ error: "Enter a reply or dismiss the question." }, 400);
      try {
        const agent = c.req.param("agent"), id = c.req.param("id")!;
        const sessionId = !agent ? id : agent === "codex" && (await attached(id))?.id;
        const accepted = sessionId && await hapi.answerFollowUp(sessionId, c.req.param("requestId"), text);
        return accepted ? c.json({ ok: true }) : c.json({ error: "This question is no longer available." }, 409);
      } catch (error) { return c.json(failed("The question could not be updated", error), 502); }
    });
    app.post(`${base}/approvals/:requestId`, async (c) => {
      const { decision } = await body(c);
      if (decision !== "approve" && decision !== "deny") return c.json({ error: "Expected approve or deny." }, 400);
      try { await hapi.answer(await acting(c), c.req.param("requestId"), decision); return c.json({ ok: true }); }
      catch (error) { return c.json(failed("The answer was not sent", error), 502); }
    });
    // A Claude Code conversation's background session stops; its conversation stays, and a later send wakes it.
    app.post(`${base}/stop`, async (c) => {
      try {
        if (c.req.param("agent") === "claude") await inTurn(c.req.param("id")!, () => claudeCode.stop(claudePath, c.req.param("id")!));
        else await hapi.abort(await acting(c));
        return c.json({ ok: true });
      }
      catch (error) { return c.json(failed("The session was not stopped", error), 502); }
    });
    app.post(`${base}/settings`, async (c) => {
      const input = await body(c);
      const settings = chosen(input, ["model", "effort", "permissionMode"]);
      if (!settings) return c.json({ error: "Not a model, effort or permission mode." }, 400);
      if (c.req.param("agent") === "claude") {
        const { model, effort, permissionMode } = settings, id = c.req.param("id")!;
        if (permissionMode !== undefined || (model === undefined) === (effort === undefined)
          || model !== undefined && !nativeClaudeModels.some((option) => option.id === model)
          || effort !== undefined && !CLAUDE_EFFORT_LEVELS.includes(effort))
          return c.json({ error: "Choose a Claude Code model or effort level." }, 400);
        try {
          return await inTurn(id, async () => {
            if (!await claudeSendContext(id, false)) return c.json({ error: "This conversation has no transcript here." }, 404);
            const running = (await claudeCode.roster(claudePath, true)).get(id);
            if (running?.terminal) return c.json({ error: "Change settings in the Claude Code terminal." }, 409);
            const reason = claudeSettingsUnavailable(!!running, !!running?.busy, !!running?.blocked);
            if (reason) return c.json({ error: reason }, 409);
            const sessionId = await hapi.attach("claude", id);
            const session = await waitForAttachment(sessionId);
            if (!isLiveClaudeAttachment(session, id))
              return c.json({ error: "hapi could not attach to this running Claude Code conversation." }, 409);
            claudeAttachments.set(id, sessionId);
            await hapi.setSettings(sessionId, "claude", settings);
            return c.json({ ok: true });
          });
        } catch (error) { return c.json(failed("The setting was not changed", error), 502); }
      }
      try {
        const sessionId = await acting(c);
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
  const app = createCodingApp({ ...settings, hapi, store: new DraftStore(settings.dataDir), folders: new FolderStore(settings.dataDir),
    pins: new ConversationPins(settings.dataDir), names: new ConversationNames(settings.dataDir) });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port },
    (info) => console.log(`Coding sessions app listening on 127.0.0.1:${info.port}`));
}
