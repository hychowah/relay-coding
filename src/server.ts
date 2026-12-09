import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { html, raw } from "hono/html";
import { stream, streamSSE } from "hono/streaming";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accountUsage, codexWeeklyUsage } from "./usage.ts";
import { readScreenFiles } from "./screen-files.ts";
import * as claudeCode from "./claude.ts";
import { StaleClaim } from "./claude-claims.ts";
import { keepRunningState, savedSelections, setKeepRunningWhenIdle, watchSavedSelections, type SavedSelections } from "./claude-retention.ts";
import { claudeAttachmentRoot, keepClaudeAttachmentsPruned } from "./claude-attachments.ts";
import { claudeSettingsUnavailable, createClaudeConversations } from "./claude-conversations.ts";
import { codexAttachmentRoot, CodexUnconfirmed, createCodex, isPermissionMode as isCodexMode, PERMISSION_MODES as CODEX_MODES, type Codex, type PermissionMode as CodexMode } from "./codex.ts";
import { listenForClaudePermissions, type ClaudePermissions } from "./claude-permissions.ts";
import { followUpReply } from "./codex-transcript.ts";
import { createConversationFollow, type ConversationFollow, type ConversationWatches } from "./conversation-follow.ts";
import { agentNames, CONVERSATION_ID, loadSettings, type Agent, type CodexModel, type MessageFile, type SessionSettings, type Target } from "./config.ts";
import { getPermissionModesForFlavor, PERMISSION_MODE_LABELS } from "../build/hapi-chat.js";
import { pageBlocks, type Request } from "./blocks.ts";
import { toBlocks } from "./conversation.ts";
import { Hapi, outsideOf, readHapiSettings, sessionActivity, titleOf, type MessagePosition } from "./hapi.ts";
import { draftSummary, relayRoutes } from "./relay.ts";
import { ConversationNames, ConversationPins, DismissedFollowUps, DismissedQuestions, DraftStore, FolderStore, unknownOutcome, type Draft } from "./store.ts";
import { codexLatest, conversationActivity, QUESTION_LENGTH, read, readHistory, watch, type SessionActivity, type Transcript } from "./transcripts.ts";
import { withSendLog } from "./send-log.ts";
import { openTerminal, type Terminal, type TerminalLaunch } from "./terminal.ts";
import * as codeBrowser from "./code-browser.ts";
import { activityByWorkspace, createSessionList, listed, type Row } from "./session-list.ts";
import { changes, fileDiff, knownWorktrees, lastChange, relistFor, worktrees, type Change, type Worktree } from "./workspace.ts";

const screen = readScreenFiles();
// The fingerprint of this build: the screen's files and the server's own code. Open screens reload when it changes.
// A restart of the same build keeps its version.
const version = (() => {
  const hash = createHash("sha256").update(screen.version).update("\0");
  const serverFiles = readdirSync(new URL(".", import.meta.url)).filter((file) => file.endsWith(".ts")).sort();
  for (const file of [...serverFiles, "../build/hapi-chat.js", "../package-lock.json"]) {
    hash.update(file).update("\0").update(readFileSync(new URL(file, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
})();

const BODY_BYTES = 256 * 1024;
// One message's files. `message()` is the check; the screen gets these in the snapshot only to avoid a wasted upload.
const ATTACHMENT_LIMITS = { files: 10, fileBytes: 8 * 1024 * 1024, messageBytes: 32 * 1024 * 1024 };
const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: "The request is too large." }, 413) });
const screenLimit = limit(BODY_BYTES),
  messageLimit = limit(BODY_BYTES + 4 * Math.ceil(ATTACHMENT_LIMITS.messageBytes / 3) + ATTACHMENT_LIMITS.files * 1024);
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
// Claude Code puts a repository's worktrees in <repository>/.claude/worktrees/<name>.
const projectOf = (path: string) => path.replace(/\/\.claude\/worktrees\/.*$/, "").replace(/\/+$/, "");
/** What else is known about a Claude Code session's model and effort, besides hapi's values. */
interface ClaudeKnown { saved?: SavedSelections; lastUsedModel?: string }
const failed = (what: string, error: unknown) => ({ error: `${what}: ${(error as Error).message}.` });
// Codex may have taken the message, and it keeps every copy, so the user checks before sending it again.
const unconfirmed = (error: Error) => ({ error: `Codex did not confirm the message (${error.message}). Check the conversation before sending it again.` });
// Nothing started: the screen offers to clear the stale Claude Code record, and only the user's next press does.
const staleClaim = (c: Context, what: string, error: unknown) =>
  error instanceof StaleClaim ? c.json({ ...failed(what, error), staleClaim: true }, 409) : undefined;

export interface CodingAppOptions {
  hosts: string[];
  targets: Target[];
  parentOrigins: string[];
  hapi: Hapi;
  hapiSettingsFile: string; // excluded from code reads, including hard links
  store: DraftStore;
  names: ConversationNames;
  pins: ConversationPins;
  folders: FolderStore; // the folders the user added on the screen
  codexPath: string;
  codex?: Codex; // Codex's shared app-server client; made from codexPath when not given
  claudePath: string; // the Claude Code command
  claudePermissions: ClaudePermissions; // tool permission requests Claude Code background sessions hold for the screen
  dataDir: string;
  terminal: TerminalLaunch; // how the Terminal dock's shell starts
}

export function createCodingApp({ hosts, targets, parentOrigins, hapi, hapiSettingsFile, store, folders, names, pins, claudePath, claudePermissions, codexPath, codex: givenCodex, dataDir, terminal: terminalLaunch }: CodingAppOptions) {
  const app = new Hono();
  const attachmentRoot = claudeAttachmentRoot(dataDir);
  const claudeConversations = createClaudeConversations(claudePath, attachmentRoot);
  const codex = givenCodex ?? createCodex(codexPath, codexAttachmentRoot(dataDir));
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
    // Only the screen's hashed files, marked immutable, may be kept. Event streams set their own no-cache, which a
    // cache may still store, so it is replaced too.
    if (!/\bimmutable\b/.test(c.res.headers.get("Cache-Control") ?? "")) c.header("Cache-Control", "no-store");
  });

  app.route("/_relay", relayRoutes(targets, store));

  app.get("/_relay/view", (c) => {
    const parent = c.req.query("parentOrigin");
    if (!parent || !parentOrigins.includes(parent) || !c.req.query("token")) return c.text("This Relay parent is not configured.", 403);
    // xterm draws its colours and cell sizes with <style> elements it writes, so inline styles are allowed.
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; ` +
      `img-src 'self' blob:; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'`);
    return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Coding sessions</title>
<meta name="app-version" content="${version}">
${raw(screen.head)}</head><body><div id="root"></div></body></html>`);
  });
  // A file's name carries a hash of its contents, so the browser keeps it for good.
  app.get("/view/:file", (c) => {
    const file = screen.file(c.req.param("file"), /\bgzip\b/.test(c.req.header("Accept-Encoding") ?? ""));
    if (!file) return c.notFound();
    return c.body(file.body, 200, { "Content-Type": file.type, "Cache-Control": "public, max-age=31536000, immutable",
      Vary: "Accept-Encoding", ...(file.gzip ? { "Content-Encoding": "gzip" } : {}) });
  });

  // The screen's own API, used only by its same-origin fetches. Other sites already get no cross-origin
  // access; this is a second check for browsers that send Sec-Fetch-Site. Writes take JSON only, which a
  // cross-site form or simple request cannot send.
  app.use("/api/*", async (c, next) => {
    const site = c.req.header("Sec-Fetch-Site");
    if (site !== undefined && site !== "same-origin") return c.json({ error: "Only this app's own screen can use this." }, 403);
    if (c.req.method !== "GET" && c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 403);
    const acceptsFile = c.req.method === "POST" && /^\/api\/(?:sessions|conversations\/(?:claude|codex))\/[^/]+\/messages$/.test(c.req.path);
    return (acceptsFile ? messageLimit : screenLimit)(c, next);
  });
  // JSON answers only: event streams and the terminal's output must reach the page as they are written. Its answers
  // carry no secret, and cross-site requests are refused above, so compression reveals nothing.
  app.use("/api/*", compress({ encoding: "gzip", contentTypeFilter: /^application\/json/ }));
  app.get("/api/version", (c) => c.json({ version }));
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const value = await c.req.json().catch(() => null);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  // A session's mode from its target. Each agent always gets one of its own modes, else its default.
  const modeOf = (target: Target, agent: Agent): string => agent === "codex"
    ? (isCodexMode(target.permissionMode) ? target.permissionMode : "default")
    : claudeCode.PERMISSION_MODES.includes(target.permissionMode) ? target.permissionMode : claudeCode.DEFAULT_MODE;
  // What the screen shows the user.
  const view = (draft: Draft) => {
    const target = findTarget(draft.targetId);
    return { ...draftSummary(draft, target?.name), agentName: agentNames[draft.agent], request: draft.request,
      permissionMode: target ? modeOf(target, draft.agent) : "",
      ...(draft.conversationId ? { conversation: { agent: draft.agent, id: draft.conversationId } }
        : draft.sessionId ? { sessionId: draft.sessionId } : {}) };
  };
  app.get("/api/drafts/:id", (c) => {
    const draft = store.get(c.req.param("id"));
    return draft ? c.json(view(draft)) : c.json({ error: "This request no longer exists." }, 404);
  });

  // The one start path, for a draft's Start and for a new session from "+". Claude Code starts its own background
  // session with the text, always in an explicit permission mode; Codex's shared app-server creates the conversation
  // in the chosen mode, then gets the text. The answer's sessionId is the new conversation's id. Each reason is a
  // sentence the screen shows.
  async function start(target: Target, agent: Agent, directory: string, text: string, choice: SessionSettings & { name?: string; acceptedDirectory?: string } = {}) {
    const permissionMode = choice.permissionMode ?? modeOf(target, agent);
    const outcome = agent === "claude"
      ? await claudeCode.start(claudePath, directory, text, { ...choice, permissionMode })
      : await codex.start(directory, text, { model: choice.model, effort: choice.effort, permissionMode: permissionMode as CodexMode });
    if (outcome.kind === "refused") return { ...outcome, reason: `The session was not created: ${outcome.reason}.` };
    if (outcome.kind === "unknown") return { kind: outcome.kind,
      reason: `${agentNames[agent]}'s answer was unclear (${outcome.reason}), so ${unknownOutcome}` };
    return { kind: outcome.kind, sessionId: outcome.sessionId };
  }
  // Text the user typed on the screen: the body limit bounds it, so only blank text is refused.
  const typed = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  // A name the user typed on the screen: this app's title for a session, or Claude Code's name for a new one, which
  // other Claude Code sessions use to reach it. One trimmed line of 1 to 200 characters without control characters.
  const singleLineName = (value: unknown) => {
    const name = typeof value === "string" ? value.trim() : "";
    return name && name.length <= 200 && !/\p{Cc}/u.test(name) ? name : undefined;
  };
  const nameRule = "Enter a single-line name of up to 200 characters.";
  // The settings the screen chose, or undefined when one given is not non-blank text; hapi checks the values.
  const chosen = (input: Record<string, unknown>, keys: (keyof SessionSettings)[]) => {
    const settings: SessionSettings = {};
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
    if (result.kind === "started") store.update(draft, { status: "started", startedAt: new Date().toISOString(), conversationId: result.sessionId });
    else store.update(draft, { status: "failed", reason: result.reason });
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
    // Claude Code takes a name only at its start. hapi's start has none.
    const name = input.name === undefined ? undefined : singleLineName(input.name);
    if (input.name !== undefined && agent !== "claude") return c.json({ error: "Only a Claude Code session takes a name here." }, 400);
    if (input.name !== undefined && !name) return c.json({ error: nameRule }, 400);
    const choice = chosen(input, ["model", "effort", "permissionMode"]);
    if (!choice) return c.json({ error: "Not a model, effort or permission mode." }, 400);
    if (choice.permissionMode !== undefined && !(agent === "claude" ? claudeCode.PERMISSION_MODES.includes(choice.permissionMode) : isCodexMode(choice.permissionMode)))
      return c.json({ error: `Not a ${agentNames[agent]} permission mode.` }, 400);
    let places: string[];
    try { places = foldersOf(target, await treesOf(target)); }
    catch (error) { return c.json(failed("The worktrees could not be listed", error), 502); }
    if (typeof input.worktree !== "string" || !places.includes(input.worktree)) return c.json({ error: "Not a worktree of this workspace." }, 400);
    const accepted = input.trustDirectory;
    if (accepted !== undefined && (agent !== "claude" || typeof accepted !== "string" || !isAbsolute(accepted)))
      return c.json({ error: "Invalid trust directory." }, 400);
    const result = await start(target, agent, input.worktree, text,
      { ...(agent === "claude" ? { permissionMode: claudeCode.DEFAULT_MODE } : {}), ...choice, name, acceptedDirectory: accepted });
    return result.kind === "started" ? c.json({ agent, id: result.sessionId }) : c.json({ error: result.reason, trustDirectory: result.kind === "refused" ? result.trustDirectory : undefined }, 502);
  });

  const dismissed = new DismissedQuestions(dataDir), dismissedFollowUps = new DismissedFollowUps(dataDir);
  const sessions = createSessionList(hapi, claudePath, pins, names, dismissed, (id) => codex.live(id));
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
        try {
          const { rows, counted, warning } = await sessions((folder) => branches.has(folder));
          return { sessions: rows.map((row) => ({ ...listed(row), worktree: branches.get(row.path) })), activity: await activityOf(counted),
            ...(warning ? { warning } : {}) };
        } catch (error) {
          // Session services do not own local roots. Keep browsing usable and expose the listing failure.
          return { sessions: [], activity: [], warning: failed("The sessions could not be listed", error).error };
        }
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
      const scope = await codeBrowser.readScope(folder, [hapiSettingsFile, claudeCode.daemonControlKeyPath()]);
      const candidate = await stat(join(folder, change.file)).catch(() => null);
      if (codeBrowser.isProtected(scope, change.file, candidate))
        return c.json({ error: "This file is not available in the code browser." }, 403);
      return c.json({ diff: await fileDiff(folder, change) });
    } catch (error) { return c.json(failed("The changes could not be read", error), 502); }
  });
  // A code pane's root: one of the workspace's folders by a fresh worktree listing (an added folder outside git is
  // its own), and still that real folder, not a symbolic link. Code browsing and the terminal open only in one.
  // Throws when git or the file system cannot answer.
  async function worktreeRoot(target: Target, folder: unknown) {
    const trees = await treesOf(target);
    if (typeof folder !== "string" || !foldersOf(target, trees).includes(folder))
      return { refused: "Not a worktree of this workspace.", status: 400 as const };
    if (await realpath(folder) !== folder) return { refused: "The workspace folder has moved or become a symbolic link.", status: 404 as const };
    return { root: folder, git: trees.length > 0 };
  }
  // File browsing is screen-only. Paths are normalized relative names, never paths provided by a session or Relay.
  app.get("/api/workspaces/:targetId/browser/:what{directory|text|search}", async (c) => {
    const target = findWorkspace(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    try {
      const checked = await worktreeRoot(target, c.req.query("worktree")), what = c.req.param("what");
      if ("refused" in checked) return c.json({ error: checked.refused }, checked.status);
      const { root } = checked;
      const scope = await codeBrowser.readScope(root, [hapiSettingsFile, claudeCode.daemonControlKeyPath()]);
      if (what === "search") {
        const query = c.req.query("q") ?? "", mode = c.req.query("mode");
        if (!query.trim() || query.length > 200 || /[\x00-\x1f]/.test(query) || !["names", "text"].includes(mode ?? ""))
          return c.json({ error: "Search needs 1–200 characters and a names or text scope." }, 400);
        return c.json(await codeBrowser.search(scope, query, mode as "names" | "text", checked.git));
      }
      const path = c.req.query("path") ?? "";
      if (path.length > 4096 || isAbsolute(path) || /[\x00-\x1f\\]/.test(path)
        || (path && path.split("/").some((part) => !part || [".", "..", ".git"].includes(part))) || (what === "text" && !path))
        return c.json({ error: "Not a relative file or folder in this worktree." }, 400);
      return c.json(what === "directory" ? await codeBrowser.directory(root, path) : await codeBrowser.fileText(scope, path));
    } catch { return c.json({ error: "This path is unavailable. It may have moved or be a symbolic link." }, 404); }
  });
  // Recent sessions in all projects, grouped by project folder. A worktree session belongs to its
  // repository's project, as in hapi's own list. Groups keep the order of their most recent session.
  app.get("/api/sessions", async (c) => {
    try {
      const { rows, counted, warning } = await sessions();
      const groups = new Map<string, { project: string; sessions: ReturnType<typeof listed>[] }>();
      for (const row of rows) {
        const project = projectOf(row.path);
        if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
        groups.get(project)!.sessions.push(listed(row));
      }
      return c.json({ groups: [...groups.values()], activity: await activityOf(counted), ...(warning ? { warning } : {}) });
    }
    catch (error) { return c.json(failed("The sessions could not be listed", error), 502); }
  });
  // For the workspace menu, with each sidebar listing: which sessions in each workspace are working or waiting for the
  // user, by workspace id and opaque session key only. Placed by the worktrees git last listed, which a live folder they lack lists again.
  // Each refresh reads the listings once for all folders, since one git cannot list is asked again each time.
  const activityOf = (rows: Row[]) => activityByWorkspace(rows, async (folders) => {
    await relistFor(workspaces(), folders);
    const listed = await listings();
    return new Map(folders.flatMap((folder) => {
      const id = placeIn(listed, folder)?.target.id;
      return id ? [[folder, id] as const] : [];
    }));
  });

  // The workspace and worktree a session's folder belongs to, from the worktrees git last listed for each
  // workspace, wherever they are, so a snapshot or a send does not run git. An added folder that is not one of
  // its repository's worktrees has none.
  const listings = () => Promise.all(workspaces().map(async (target) => ({ target, trees: await knownWorktrees(target) })));
  async function placeOf(folder: string) { return placeIn(await listings(), folder); }
  function placeIn(listed: { target: Target; trees: Worktree[] }[], folder: string) {
    for (const { target, trees } of listed) {
      if (isAdded(target) && !trees.some((tree) => tree.folder === target.directory)) {
        if (folder === target.directory) return { target, worktree: folder, branch: "", hasGit: false };
        continue;
      }
      const tree = trees.find((tree) => tree.folder === folder);
      if (tree) return { target, worktree: tree.folder, branch: tree.branch, hasGit: true };
    }
  }

  const usage = accountUsage({ claude: () => claudeCode.weeklyUsage(claudePath), codex: () => codexWeeklyUsage(codexPath) });
  app.get("/api/usage", async (c) => c.json(await usage.read()));

  // A Codex model lists its own efforts. The top-level efforts are for the machine's default model.
  const claudeModels = (current?: string | null) => [...new Set([...claudeCode.MODEL_ALIASES, ...(current ? [current] : [])])]
    .map((id) => ({ id, label: id }));
  // Codex's modes are this app's own; a hapi session's are hapi's for its agent.
  const modes = (agent: string, ids: string[] = getPermissionModesForFlavor(agent)) => agent === "codex"
    ? Object.entries(CODEX_MODES).map(([id, { label }]) => ({ id, label })) : ids.map((id) => ({ id, label: PERMISSION_MODE_LABELS[id] ?? id }));
  app.get("/api/choices/:agent{claude|codex}", async (c) => {
    if (c.req.param("agent") === "claude") return c.json({ models: claudeModels(), efforts: claudeCode.EFFORT_LEVELS,
      permissionModes: modes("claude", claudeCode.PERMISSION_MODES), permissionMode: claudeCode.DEFAULT_MODE });
    let models: CodexModel[];
    try { models = await codex.models(); }
    catch (error) { return c.json(failed("Codex's models could not be listed", error), 502); }
    return c.json({ models: models.map(({ id, label, efforts }) => ({ id, label, efforts })),
      efforts: (models.find((model) => model.default) ?? models[0])?.efforts ?? [], permissionModes: modes("codex") });
  });

  // Native Claude Code's picker accepts the preset aliases or Default and an explicit effort level.
  const nativeClaudeModels = [{ id: "default", label: "Default" }, ...claudeModels()];

  // What a session's or a conversation's header and composer show: hapi's values for its session, a Codex rollout's
  // latest settings for a Codex conversation. The composer shows `model` and `effort` as reported.
  async function header(agent: string, folder: string, session: any, models: CodexModel[] | undefined, directClaude: boolean,
    known: ClaudeKnown = {}) {
    const place = await placeOf(folder);
    const model: string | null = session?.model ?? null;
    const effort: string | null = (agent === "codex" ? session?.modelReasoningEffort : session?.effort) ?? null;
    return { agent, agentName: agentNames[agent as Agent] ?? agent, attachmentLimits: ATTACHMENT_LIMITS, model, effort,
      ...(agent === "claude" ? { claudeSettings: claudeSettings(model, effort, known) } : {}),
      permissionMode: directClaude ? null : session?.permissionMode ?? null,
      folder, branch: session?.metadata?.worktree?.branch || place?.branch || "", ...(place ? { worktree: place.worktree, targetId: place.target.id, ...(place.hasGit === false ? { hasGit: false } : {}) } : {}),
      choices: directClaude ? { models: nativeClaudeModels, efforts: claudeCode.EFFORT_LEVELS, permissionModes: [] } : {
        models: agent === "codex" ? (models ?? []).map(({ id, label }) => ({ id, label })) : claudeModels(model),
        efforts: agent === "codex" ? models?.find((entry) => entry.id === model)?.efforts ?? [] : claudeCode.EFFORT_LEVELS,
        permissionModes: modes(agent),
      } };
  }
  /**
   * The model and thinking effort the header shows for a Claude Code session. A job's explicit saved choice follows
   * every change Claude Code makes, also in its terminal, so it wins; then hapi's value, which only a session hapi
   * started has; then a saved Default. With no
   * model from any of these, `lastUsed` marks the model of the latest reply instead. Null: nothing reports it.
   */
  function claudeSettings(model: string | null, effort: string | null, { saved, lastUsedModel }: ClaudeKnown) {
    const pick = (savedValue: string | undefined, reported: string | null) =>
      savedValue && savedValue !== "default" ? savedValue : reported || savedValue || null;
    const selected = pick(saved?.model, model);
    return { model: selected ?? lastUsedModel ?? null, effort: pick(saved?.effort, effort), ...(!selected && lastUsedModel ? { lastUsed: true } : {}) };
  }
  // The status line's elapsed time counts from the start of the current turn, when it is known.
  const turnOf = (session: any) => session?.activeTurnStartedAt ? { turnStartedAt: session.activeTurnStartedAt as number } : {};

  // A Codex conversation's settings as the header reads them, from its rollout.
  const codexSettings = (latest: Transcript["codex"]) =>
    ({ model: latest?.model ?? null, modelReasoningEffort: latest?.effort ?? null, permissionMode: latest?.permissionMode ?? null });
  // Its open follow-up questions the user has not dismissed, as requests the page shows at its end.
  const followUps = (id: string, latest: Transcript["codex"]) => new Map<string, Request>((latest?.followUps ?? [])
    .filter((question) => !dismissedFollowUps.has(id, question.id)).map((question) => [question.id, { requestId: question.id, state: "pending",
      tool: "request_user_input", input: {}, at: question.at, followUp: { id: question.id, text: question.text, options: question.options.map((label) => ({ label })) } }]));
  // A Codex conversation's activity: Codex's own, when this app's connection follows it, else its rollout's. An open
  // follow-up question waits for the user while the conversation does not work.
  function codexActivity(id: string, transcript: Transcript, open: number): SessionActivity & { followed: boolean; turnStartedAt?: number } {
    const live = codex.live(id);
    const activity: SessionActivity = live ? { status: live.status, ...(live.asking ? { asking: true } : {}) } : conversationActivity(transcript, dismissed.get("codex", id));
    const working = activity.status === "running";
    const turnStartedAt = live?.turnStartedAt ?? (working ? transcript.codex?.turnStartedAt : undefined);
    return { ...(open && !working ? { status: "waiting", asking: true } : activity), followed: !!live, ...(turnStartedAt ? { turnStartedAt } : {}) };
  }
  // The mode a Codex conversation loads in when no Codex program has it: its latest, else its workspace's, else the default.
  async function codexMode(id: string): Promise<CodexMode> {
    const latest = await codexLatest(id);
    if (isCodexMode(latest?.permissionMode)) return latest.permissionMode;
    const target = latest && (await placeOf(latest.folder))?.target;
    return target ? modeOf(target, "codex") as CodexMode : "default";
  }

  const cursorNumber = (value = "") => /^(?:0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
  const hapiCursor = (before: MessagePosition | null) => before ? `${before.at}:${before.seq}` : null;
  const transcriptCursor = (before: number | null) => before === null ? null : String(before);
  app.get("/api/sessions/:id/history", async (c) => {
    const cursor = c.req.query("before")?.split(":") ?? [];
    const [at, seq] = cursor.map(cursorNumber);
    if (cursor.length !== 2 || !Number.isFinite(at) || !(seq > 0)) return c.json({ error: "Invalid history cursor." }, 400);
    const id = c.req.param("id");
    try {
      const { metadata: meta, model } = await hapi.summary(id);
      if (outsideOf(meta)) return c.json({ error: "Open the original conversation to read its history." }, 404);
      const page = await hapi.messages(id, { at, seq });
      const { blocks, sidechains } = toBlocks(page.messages, null, { agent: meta?.flavor ?? "claude", folder: meta?.path ?? "", model });
      return c.json({ blocks, sidechains, before: hapiCursor(page.before), historyEpoch: page.epoch });
    } catch (error) { return c.json(failed("Earlier messages could not be read", error), 502); }
  });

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
    const { blocks, contextUsed, sidechains, lastUsedModel } = toBlocks(data.messages, session.agentState, { agent, folder, model: session.model });
    return c.json({ session: {
      replyRevision: data.replyRevision, id: sessionId, title: titleOf(meta) || lastName(folder),
      ...await header(agent, folder, session, data.models, false, { lastUsedModel }),
      ...(data.nativeSessionId ? { nativeSessionId: data.nativeSessionId } : {}),
      ...sessionActivity(session), startedAt: session.createdAt ?? 0, ...turnOf(session),
      ...(contextUsed !== undefined ? { contextUsed } : {}), canSend: true,
    }, blocks, sidechains, before: hapiCursor(data.before), historyEpoch: data.epoch, historyRange: data.range });
  });

  // Read the native transcript. For Codex, this app's connection adds the approvals it holds and Codex's own status.
  const CONVERSATION = "/api/conversations/:agent/:id";
  const isConversation = (agent: unknown, id: unknown) => (agent === "claude" || agent === "codex") && typeof id === "string" && CONVERSATION_ID.test(id);
  for (const path of [CONVERSATION, `${CONVERSATION}/*`]) app.use(path, async (c, next) => {
    if (!isConversation(c.req.param("agent"), c.req.param("id"))) return c.json({ error: "Not a conversation." }, 404);
    await next();
  });
  app.get(CONVERSATION, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id");
    const transcript = await read(claudePath, agent, id, attachmentRoot);
    if (!transcript) return c.json({ error: "This conversation has no transcript here." }, 404);
    const directClaude = agent === "claude";
    const saved = directClaude && !transcript.terminal ? await savedSelections(claudePath, id) : undefined;
    const models = directClaude ? undefined : await codex.models().catch(() => []);
    // A Codex conversation's approvals are those this app's connection holds, and its follow-up questions its rollout's.
    const asked = directClaude ? new Map<string, Request>() : followUps(id, transcript.codex);
    const requests = new Map([...codex.live(id)?.requests ?? [], ...asked]);
    const { blocks, contextUsed, lastUsedModel } = pageBlocks(transcript.entries, transcript.folder, requests);
    const { followed, turnStartedAt, ...activity } = directClaude ? { ...conversationActivity(transcript, dismissed.get(agent, id)), followed: false, turnStartedAt: undefined }
      : codexActivity(id, transcript, asked.size);
    return c.json({ session: {
      replyRevision: transcript.replyRevision, id, conversation: { agent, id }, title: names.get(agent, id) || transcript.title || lastName(transcript.folder),
      // The name other Claude Code sessions reach it by, and the other running sessions listed under that name.
      ...(transcript.listedName ? { claudeName: transcript.listedName.name,
        ...(transcript.listedName.namesakes.length ? { namesakes: transcript.listedName.namesakes } : {}) } : {}),
      ...await header(agent, transcript.folder, directClaude ? undefined : codexSettings(transcript.codex), models, directClaude, { saved, lastUsedModel }), ...activity,
      // What Not waiting would set aside: the question or reply this snapshot shows as waiting for the user.
      ...(!followed && !asked.size && activity.asking && transcript.question ? { asked: transcript.question } : {}),
      startedAt: transcript.startedAt, ...(turnStartedAt ? { turnStartedAt } : {}), ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(directClaude ? { settingsUnavailable: claudeSettingsUnavailable(transcript.busy, transcript.blocked),
        ...await keepRunningState(claudePath, id) } : {}),
      // An interactive Claude Code session takes input only in its own terminal.
      canSend: !transcript.terminal, prompt: transcript.prompt,
      ...(directClaude ? { permissionRequest: claudePermissions.held(id) } : {}),
    }, blocks, before: transcriptCursor(transcript.before) });
  });

  app.get(`${CONVERSATION}/history`, async (c) => {
    const before = cursorNumber(c.req.query("before"));
    if (!(before > 0)) return c.json({ error: "Invalid history cursor." }, 400);
    const agent = c.req.param("agent") as Agent;
    try {
      const page = await readHistory(agent, c.req.param("id"), before, attachmentRoot);
      if (!page) return c.json({ error: "This conversation has no history at that position." }, 404);
      return c.json({ blocks: pageBlocks(page.entries, page.folder).blocks, before: transcriptCursor(page.before) });
    } catch { return c.json({ error: "Earlier messages could not be read from the transcript." }, 502); }
  });
  app.post(`${CONVERSATION}/keep-running`, async (c) => {
    if (c.req.param("agent") !== "claude") return c.json({ error: "This setting belongs to Claude Code." }, 400);
    const { enabled } = await body(c);
    if (typeof enabled !== "boolean") return c.json({ error: "Choose whether to keep the session running." }, 400);
    try {
      if (!await setKeepRunningWhenIdle(claudePath, c.req.param("id")!, enabled))
        return c.json({ error: "This Claude Code version does not have a verified native pin format." }, 409);
    } catch { return c.json({ error: "Could not update the native pin. Refresh the conversation and try again." }, 409); }
    return c.json({ ok: true });
  });
  // The user's Resume: a stopped Claude Code conversation runs again without a prompt, so other agents' and later
  // messages can reach it. A conversation Claude Code lists as running is left as it is. `clearStaleClaim`: the
  // user's second press, after the screen offered to clear a stale record.
  app.post(`${CONVERSATION}/resume`, async (c) => {
    if (c.req.param("agent") !== "claude") return c.json({ error: "Only a Claude Code conversation resumes here." }, 400);
    const { clearStaleClaim } = await body(c);
    if (clearStaleClaim !== undefined && clearStaleClaim !== true) return c.json({ error: "Expected a confirmation." }, 400);
    try {
      const result = await claudeConversations.resume(c.req.param("id")!, clearStaleClaim === true);
      return result.kind === "missing" ? c.json({ error: "This conversation has no transcript here." }, 404) : c.json({ ok: true });
    } catch (error) {
      return staleClaim(c, "The conversation was not resumed", error) ?? c.json(failed("The conversation was not resumed", error), 502);
    }
  });
  // One update stream per shown screen, so HTTP/1.1's six connections per host stay free for the screens' requests.
  // It opens with {type: "ready", streamId}, then carries hapi's "session X changed" ({type, sessionId, active?}),
  // `missed` when hapi's stream opens again after it ended or failed, and `conversation-changed` for the conversation
  // the screen follows. A screen reads again what it shows on `ready` (unless its first reads are still being
  // answered), so the first open of hapi's stream sends no `missed`.
  const updateStreams = new Map<string, ConversationFollow["follow"]>();
  const conversationWatches: ConversationWatches = {
    saved: (id, onChange) => watchSavedSelections(claudePath, id, onChange), transcript: watch,
    live: (agent, id, onChange) => agent === "claude" ? claudePermissions.watch(id, onChange) : codex.watch(id, onChange) };
  app.get("/api/events", (c) => streamSSE(c, async (stream) => {
    const streamId = randomUUID(), controller = new AbortController();
    const send = (event: object) => stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {});
    // The followed conversation refreshes when its watch starts, when its transcript changes, when its Claude Code
    // job's saved model or effort changes, and when what this app holds for it live changes: a tool permission request
    // held for the screen, or Codex's status and approvals.
    const following = createConversationFollow(conversationWatches, () => { void send({ type: "conversation-changed" }); });
    // Closing stops the watch at once, not when hapi's stream ends, which can wait on a hapi that does not answer.
    const close = () => { controller.abort(); updateStreams.delete(streamId); return following.close(); };
    stream.onAbort(() => { void close(); });
    updateStreams.set(streamId, following.follow);
    try {
      await send({ type: "ready", streamId });
      for await (const event of hapi.events(controller.signal)) await send(event);
    } finally {
      await close();
    }
  }));
  // The conversation, {agent, id}, whose changes the screen's update stream carries from now on; {} for none.
  app.post("/api/events/:streamId/follow", async (c) => {
    const follow = updateStreams.get(c.req.param("streamId"));
    if (!follow) return c.json({ error: "This update stream has closed." }, 404);
    const { agent, id } = await body(c);
    if ((agent !== undefined || id !== undefined) && !isConversation(agent, id)) return c.json({ error: "Not a conversation." }, 400);
    await follow(agent === undefined ? undefined : { agent: agent as Agent, id: id as string });
    return c.json({ ok: true });
  });

  // The screen supplies bytes and names. The agent adapter supplies the paths.
  function message(c: Context, input: Record<string, unknown>): Response | { text: string; files: MessageFile[] } {
    const text = typed(input.text);
    if (typeof input.text === "string" && Buffer.byteLength(input.text) > BODY_BYTES)
      return c.json({ error: "The message text is too large." }, 413);
    // A page from before several files would otherwise send the caption without its file, and holding a file keeps it
    // from reloading.
    if (input.file !== undefined)
      return c.json({ error: "This page is out of date. Remove the attachment so it can reload, then attach it again." }, 400);
    if (input.files === undefined || (Array.isArray(input.files) && !input.files.length))
      return text ? { text, files: [] } : c.json({ error: "The message is empty." }, 400);
    if (input.text !== undefined && typeof input.text !== "string") return c.json({ error: "The caption must be text." }, 400);
    if (!Array.isArray(input.files) || input.files.length > ATTACHMENT_LIMITS.files)
      return c.json({ error: `Attach up to ${ATTACHMENT_LIMITS.files} files.` }, 400);
    const files: MessageFile[] = [];
    let total = 0;
    for (const file of input.files) {
      const { filename, mimeType, content } = (file ?? {}) as Partial<MessageFile>;
      if (typeof filename !== "string" || !filename.trim() || filename.length > 255 || /[\/\\\x00-\x1f\x7f]/.test(filename)
        || filename === "." || filename === ".." || typeof mimeType !== "string" || mimeType.length > 255
        || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mimeType))
        return c.json({ error: "Invalid attachment name or file type." }, 400);
      if (typeof content !== "string" || !content.length || content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content))
        return c.json({ error: "A file is empty or its contents are invalid." }, 400);
      const size = Buffer.byteLength(content, "base64");
      total += size;
      if (size > ATTACHMENT_LIMITS.fileBytes || total > ATTACHMENT_LIMITS.messageBytes)
        return c.json({ error: "Attach files of 8 MiB or less, 32 MiB in all." }, 413);
      files.push({ filename, mimeType, content, size });
    }
    return { text: text ?? "", files };
  }

  // Sends exactly the user's text. A stopped session is started again first, always with an explicit
  // permission mode, since hapi's own fallback may skip approvals: the session's current one (which the
  // user may have chosen in the composer), else its target's, else hapi's "default".
  app.post("/api/sessions/:id/messages", async (c) => {
    const parsed = message(c, await body(c));
    if (parsed instanceof Response) return parsed;
    const targetId = c.req.param("id");
    let sessionId = targetId;
    return withSendLog(targetId, async (receipt) => {
      try {
        const session = await hapi.summary(targetId);
        if (!session) throw new Error("hapi could not identify this session");
        if (outsideOf(session.metadata)?.agent === "claude")
          return c.json({ error: "Open the Claude Code conversation to send this message." }, 409);
        if (!session.active) {
          const target = (await placeOf(String(session.metadata?.path ?? "")))?.target;
          receipt.method = "hapi-resume";
          receipt.outcome = "unconfirmed";
          sessionId = await hapi.resume(targetId, session.permissionMode ?? target?.permissionMode ?? "default");
        } else receipt.method = "hapi";
        receipt.resultingSessionId = sessionId;
        receipt.outcome = "unconfirmed";
        await hapi.send(sessionId, parsed.text, parsed.files);
        receipt.outcome = "sent";
        return c.json({ sessionId });
      } catch (error) {
        return c.json({ ...failed(parsed.files.length ? "Attachment send failed" : "The message was not sent", error), sessionId }, 502);
      }
    });
  });
  app.post(`${CONVERSATION}/messages`, async (c) => {
    const input = await body(c), id = c.req.param("id")!, requestId = input.requestId;
    const parsed = message(c, input);
    if (parsed instanceof Response) return parsed;
    const { text, files } = parsed;
    if (typeof requestId !== "string") return c.json({ error: "Expected a requestId." }, 400);
    // Codex keeps every copy of a message, so a send is never repeated: an unclear one asks the user to check first.
    if (c.req.param("agent") === "codex") {
      return withSendLog(id, async (receipt) => {
        try {
          const mode = await codexMode(id);
          receipt.method = "codex";
          receipt.resultingSessionId = id;
          receipt.outcome = "unconfirmed";
          await codex.send(id, { text, files, requestId }, mode);
          receipt.outcome = "sent";
          return c.json({});
        } catch (error) {
          if (error instanceof CodexUnconfirmed) return c.json(unconfirmed(error), 502);
          return c.json(failed(files.length ? "Attachment send failed" : "The message was not sent", error), 502);
        }
      });
    }
    const answerTo = input.answerTo;
    if (answerTo !== undefined && (typeof answerTo !== "string" || !/^[0-9a-f]{64}$/.test(answerTo)))
      return c.json({ error: "Invalid question." }, 400);
    if (files.length && answerTo) return c.json({ error: "Send attachments as a follow-up to Claude Code." }, 400);
    // Resume and send: only the user's send to a stopped conversation, never as a reply to a question.
    const resume = input.resume;
    if (resume !== undefined && (resume !== true || answerTo !== undefined)) return c.json({ error: "Resume only to send a new message." }, 400);
    const clearStaleClaim = input.clearStaleClaim;
    if (clearStaleClaim !== undefined && (clearStaleClaim !== true || resume !== true))
      return c.json({ error: "Clear a stale record only to resume." }, 400);
    // Claude Code takes commands only in a terminal; its daemon skips them.
    if (/^[/!]/.test(text.trimStart())) return c.json({ error: "Type commands in its terminal." }, 400);
    try {
      const result = await claudeConversations.send(id, requestId, { text, files, answerTo, resume: resume === true, clearStaleClaim: clearStaleClaim === true });
      if (result.kind === "accepted") return c.json(result.delivery);
      return c.json({ error: result.reason }, result.kind === "question-closed" ? 409 : 502);
    } catch (error) { return staleClaim(c, "The message was not sent", error) ?? c.json(failed("The message was not sent", error), 502); }
  });
  // Not waiting: the user says what a conversation outside hapi asked, as the page showed it (`asked` from its
  // snapshot), no longer needs them. conversationActivity compares it with what the conversation asks at each read, so
  // a stale one sets nothing aside and a new question waits again.
  app.post(`${CONVERSATION}/not-waiting`, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id")!, { asked } = await body(c);
    if (typeof asked !== "string" || !asked || asked.length > QUESTION_LENGTH) return c.json({ error: "Invalid question." }, 400);
    try { dismissed.set(agent, id, asked); return c.json({ ok: true }); }
    catch { return c.json({ error: "The choice could not be saved." }, 500); }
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
      const title = singleLineName((await body(c)).title);
      if (!title) return c.json({ error: nameRule }, 400);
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
        const agent = c.req.param("agent"), id = c.req.param("id")!, requestId = c.req.param("requestId");
        if (!agent) {
          const accepted = await hapi.answerFollowUp(id, requestId, text);
          return accepted ? c.json({ ok: true }) : c.json({ error: "This question is no longer available." }, 409);
        }
        // A Codex follow-up question still open in its rollout. Dismissing it only sets it aside here; a reply is a
        // message in Codex's own reply form, which never interrupts the turn.
        const question = agent === "codex" && !dismissedFollowUps.has(id, requestId)
          ? (await codexLatest(id))?.followUps.find((entry) => entry.id === requestId) : undefined;
        if (!question) return c.json({ error: "This question is no longer available." }, 409);
        if (dismiss) dismissedFollowUps.add(id, question.id);
        else await codex.send(id, { text: followUpReply(question, text!), files: [], requestId: randomUUID() }, await codexMode(id));
        return c.json({ ok: true });
      } catch (error) { return c.json(error instanceof CodexUnconfirmed ? unconfirmed(error) : failed("The question could not be updated", error), 502); }
    });
    app.post(`${base}/approvals/:requestId`, async (c) => {
      const { decision } = await body(c), requestId = c.req.param("requestId");
      // A tool permission request that a Claude Code background session holds for this screen.
      if (c.req.param("agent") === "claude") {
        if (decision !== "approve" && decision !== "deny" && decision !== "always" || !CONVERSATION_ID.test(requestId))
          return c.json({ error: "Expected approve, always or deny." }, 400);
        const outcome = claudePermissions.answer(c.req.param("id")!, requestId, decision);
        if (outcome === "gone") return c.json({ error: "This approval is no longer waiting." }, 409);
        if (outcome === "no-rule") return c.json({ error: "Claude Code offered no rule to always allow." }, 409);
        return c.json({ ok: true });
      }
      if (decision !== "approve" && decision !== "deny") return c.json({ error: "Expected approve or deny." }, 400);
      if (c.req.param("agent") === "codex") {
        if (!CONVERSATION_ID.test(requestId) || codex.answer(c.req.param("id")!, requestId, decision) === "gone")
          return c.json({ error: "This approval is no longer waiting." }, 409);
        return c.json({ ok: true });
      }
      try { await hapi.answer(c.req.param("id")!, requestId, decision); return c.json({ ok: true }); }
      catch (error) { return c.json(failed("The answer was not sent", error), 502); }
    });
    // A Claude Code conversation's background session stops and its conversation stays.
    app.post(`${base}/stop`, async (c) => {
      try {
        const agent = c.req.param("agent"), id = c.req.param("id")!;
        if (agent === "claude") await claudeConversations.stop(id);
        else if (agent === "codex") await codex.stop(id);
        else await hapi.abort(id);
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
          || effort !== undefined && !claudeCode.EFFORT_LEVELS.includes(effort))
          return c.json({ error: "Choose a Claude Code model or effort level." }, 400);
        try {
          const result = await claudeConversations.setSetting(id, model !== undefined ? { model } : { effort: effort! });
          if (result.kind === "missing") return c.json({ error: "This conversation has no transcript here." }, 404);
          if (result.kind === "unavailable") return c.json({ error: result.reason }, 409);
          return c.json({ ok: true });
        } catch (error) { return staleClaim(c, "The setting was not changed", error) ?? c.json(failed("The setting was not changed", error), 502); }
      }
      try {
        const id = c.req.param("id")!;
        if (c.req.param("agent") === "codex") {
          if (settings.permissionMode !== undefined && !isCodexMode(settings.permissionMode)) return c.json({ error: "Not a Codex permission mode." }, 400);
          await codex.setSettings(id, settings, await codexMode(id));
        } else await hapi.setSettings(id, (await hapi.summary(id))?.metadata?.flavor ?? "claude", settings);
        return c.json({ ok: true });
      } catch (error) { return c.json(failed("The setting was not changed", error), 502); }
    });
  }

  // The Terminal dock: the user's login shell in the worktree the code pane shows, for the user on this screen only.
  // No operation or view context reaches these terminals. Opening one answers a stream of JSON lines: the terminal's
  // id, then its output, then why it closed. The shell lives as long as that response; keys and sizes find it by id.
  const terminals = new Map<string, Terminal>();
  const terminalSize = (cols: unknown, rows: unknown) =>
    [cols, rows].every((value) => Number.isInteger(value) && (value as number) >= 2 && (value as number) <= 1000)
      ? { cols: cols as number, rows: rows as number } : null;
  app.post("/api/workspaces/:targetId/terminal", async (c) => {
    const target = findWorkspace(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const { worktree, cols, rows } = await body(c), size = terminalSize(cols, rows);
    if (!size) return c.json({ error: "A terminal size is 2 to 1000 columns and rows." }, 400);
    let terminal: Terminal;
    try {
      const checked = await worktreeRoot(target, worktree);
      if ("refused" in checked) return c.json({ error: checked.refused }, checked.status);
      terminal = openTerminal(terminalLaunch, checked.root, size);
    } catch (error) { return c.json(failed("The terminal could not be opened", error), 502); }
    const terminalId = randomUUID();
    terminals.set(terminalId, terminal);
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      out.onAbort(() => terminal.close());
      const line = (value: object) => out.write(`${JSON.stringify(value)}\n`);
      let closed = "The terminal closed.";
      try {
        await line({ terminalId });
        for await (const output of terminal.output) await line({ output });
      } catch (error) { closed = `The terminal closed: ${(error as Error).message}.`; }
      finally { terminal.close(); terminals.delete(terminalId); }
      if (!out.aborted) await line({ closed });
    });
  });
  app.post("/api/terminals/:id/:action{input|resize}", async (c) => {
    const input = await body(c), terminal = terminals.get(c.req.param("id"));
    if (!terminal) return c.json({ error: "This terminal is closed." }, 404);
    if (c.req.param("action") === "input") {
      if (typeof input.data !== "string") return c.json({ error: "Keys are sent as text." }, 400);
      if (!terminal.write(input.data)) return c.json({ error: "The shell is not taking keys yet. These were not typed." }, 503);
    } else {
      const size = terminalSize(input.cols, input.rows);
      if (!size) return c.json({ error: "A terminal size is 2 to 1000 columns and rows." }, 400);
      terminal.resize(size);
    }
    return c.json({ ok: true });
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = loadSettings();
  readHapiSettings(settings.hapiSettingsFile); // fail at startup, not at the first Start
  const hapi = new Hapi(settings.hapiUrl, settings.hapiSettingsFile);
  // A staged file is needed until the turn that takes the message reads it; Codex's are kept as Claude Code's are.
  keepClaudeAttachmentsPruned(claudeAttachmentRoot(settings.dataDir));
  keepClaudeAttachmentsPruned(codexAttachmentRoot(settings.dataDir));
  // Claude Code's PermissionRequest hook connects here (docs/setup.md). Startup fails when it cannot listen.
  const claudePermissions = await listenForClaudePermissions(join(resolve(settings.dataDir), "claude-permissions", "hook.sock"), settings.claudePath);
  const app = createCodingApp({ ...settings, hapi, claudePermissions, store: new DraftStore(settings.dataDir), folders: new FolderStore(settings.dataDir),
    pins: new ConversationPins(settings.dataDir), names: new ConversationNames(settings.dataDir) });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port },
    (info) => console.log(`Coding sessions app listening on 127.0.0.1:${info.port}`));
}
