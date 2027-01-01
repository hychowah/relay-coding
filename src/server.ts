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
import { ASSISTANT, assistantFolder } from "./assistant-folder.ts";
import type { AgentConversations } from "./agent-conversations.ts";
import { Unreadable } from "./agent-shared.ts";
import * as claudeCode from "./claude/claude.ts";
import { StaleClaim } from "./claude/claude-claims.ts";
import type { ResumeRule } from "./claude/claude-delivery.ts";
import { ATTACHMENT_LIMITS, isMedia, attachmentRoot as agentAttachmentRoot, keepAttachmentsPruned } from "./attachments.ts";
import { createClaudeConversations, PICKER_MODELS } from "./claude/claude-conversations.ts";
import { createCodex, sharedRuntime, TITLE_PROMPT, DEFAULT_MODE as CODEX_DEFAULT_MODE, isPermissionMode as isCodexMode, MODE_CHOICES as CODEX_MODE_CHOICES, PERMISSION_MODES as CODEX_MODES, type PermissionMode as CodexMode } from "./codex/codex.ts";
import { createCodexConversations, ranPrivately } from "./codex/codex-conversations.ts";
import { createCodexes, type Codexes } from "./codex/codex-remote.ts";
import { createAntigravityAcp, DEFAULT_MODE as AGY_DEFAULT_MODE, isMode as isAgyMode, MODE_CHOICES as AGY_MODE_CHOICES, MODES as AGY_MODES, type AntigravityAcp, type Mode as AgyMode, type SettingsChange as AgySettingsChange } from "./antigravity/antigravity-acp.ts";
import { createAntigravityConversations } from "./antigravity/antigravity-conversations.ts";
import { createOpencodeConversations } from "./opencode/opencode-conversations.ts";
import { AnotherApp, listenForDeliveries } from "./opencode/opencode-delivery.ts";
import { createOpencodeDrive, type OpencodeDrive } from "./opencode/opencode-drive.ts";
import { MODE_CHOICES as OPENCODE_MODE_CHOICES, MODES as OPENCODE_MODES, isMode as isOpencodeMode, type OpencodeMode } from "./opencode/opencode-modes.ts";
import { createOpencodeModels, type OpencodeModels } from "./opencode/opencode-models.ts";
import { createOpencodeServer, privateFiles as opencodePrivateFiles } from "./opencode/opencode-server.ts";
import { catalogOf, createAntigravityModels, type AgyCatalog, type AntigravityModels } from "./antigravity/antigravity-models.ts";
import { listenForClaudePermissions, type ClaudePermissions } from "./claude/claude-permissions.ts";
import { createFollow } from "./conversation-follow.ts";
import { RpcUnconfirmed } from "./json-rpc.ts";
import { agentNames, AGENTS, isConversationId, isAgent, loadSettings, phraseOf, QUESTION_LENGTH, UUID, type Agent, type CodexModel, type MessageFile, type SessionSettings, type StartOutcome, type Target } from "./config.ts";
import { draftSummary, relayRoutes } from "./relay.ts";
import { AntigravityKept, AntigravityRuns, AppStarts, AssistantStore, ClaudeAsked, CodexTitles, ConversationNames, ConversationPins, DismissedFollowUps, DismissedQuestions, ChangeRecords, DraftStore, FolderStore, ForYouChoices, GraphChoices, GraphHidden, GraphHideAfter, GraphPlaces, LastModels, MessageTries, OpencodeChoices, OpencodeQueued, OpencodeSends, OrchestratorStore, ProjectAsks, SessionCleanup, SettledQuestions, UsageLog, UnreadableRecord, VisitStore, unknownOutcome, type Draft } from "./store.ts";
import { FILE_BYTES as DESIGN_BYTES } from "./code-browser.ts";
import { addVersion, designName, discoverDesigns, history, parentId, readVersion, versionTitle } from "./design-versions.ts";
import { withSendLog } from "./send-log.ts";
import { openTerminal, type Terminal, type TerminalLaunch } from "./terminal.ts";
import { isSide, mailboxLog, roleSide, type Side } from "./mailbox-log.ts";
import { ASSISTANT_AGENTS, createAssistant, MINUTES } from "./assistant.ts";
import { createAssistantFacts } from "./assistant-facts.ts";
import { QUESTION } from "./assistant-talk.ts";
import { createDecisions, type Refusal } from "./decisions.ts";
import { createForYou } from "./for-you.ts";
import { createProjectAsks, SENDS, SETTLES, WHY_LENGTH, type AskPress, type AskRefusal, type AskStep, type Settle } from "./project-asks.ts";
import { createOrchestrators, OFFERS, TEXTS as ORCHESTRATOR_TEXTS, type Offer, type OrchestratorChoices, type Refusal as OrchestratorRefusal } from "./orchestrator.ts";
import { createReplyQuestions } from "./reply-questions.ts";
import { createVisits } from "./visits.ts";
import { createOneReceiver } from "./one-receiver.ts";
import { WHY_NOT, createSessionGraph, type Instead } from "./session-graph.ts";
import { asksIn } from "./session-asks.ts";
import { damageNote } from "./saved-record.ts";
import { canFinish, createSessionList, listed } from "./session-list.ts";
import { groupOf, hiddenIn, placeIn } from "./workspaces/places.ts";
import { createWorkspaces } from "./workspaces/workspaces.ts";
import { projectIn, treeOf, type Change, type Worktree } from "./workspaces/worktrees.ts";
import { localHost } from "./workspace-host.ts";
import type { ViewerType } from "./viewer-file.ts";
import { DeviceUnavailable, deviceOf, LOCAL_DEVICE, placeKey, placeOf as pathOf } from "./devices.ts";
import { createRemoteWorkspaces, type RemoteWorkspaces } from "./remote/remote-workspace.ts";
import { codexBuild } from "./remote/worker.ts";

// This file tells the agents it starts, sends to, stops and answers apart with switch statements over the agent, each
// ending in `default: return noCase(agent)`, which fails the type check for a new member of Agent, and with the
// MODES table below. The next line fails it once as well: decide each of those places for the new agent, then name it
// here. The line does nothing at run time.
(undefined as unknown as Exclude<Agent, "claude" | "codex" | "antigravity" | "opencode">) satisfies never;
// The end of each agent switch: an agent the switch has no case for fails the type check here.
function noCase(agent: never): never { throw new Error(`No case for agent ${String(agent)}.`); }

const screen = readScreenFiles();
// The fingerprint of this build: the screen's files and the server's own code. Open screens reload when it changes.
// A restart of the same build keeps its version.
const version = (() => {
  const hash = createHash("sha256").update(screen.version).update("\0");
  const serverFiles = readdirSync(new URL(".", import.meta.url), { encoding: "utf8", recursive: true }).filter((file) => file.endsWith(".ts")).sort();
  for (const file of [...serverFiles, "../package-lock.json"]) {
    hash.update(file).update("\0").update(readFileSync(new URL(file, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
})();

const BODY_BYTES = 256 * 1024;
const TIMER = 15_000; // ms
// A folder as the screen shows it: one in the home folder as `~/…`, any other in full.
function homeLabel(folder: string) {
  const home = homedir().replace(/\/+$/, "");
  if (!home) return folder;
  return folder === home ? "~" : folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
}
// Only the files get the larger allowance on starts and sends. This also bounds retained request IDs.
function oversized({ files: _, ...fields }: Record<string, unknown>) {
  return Buffer.byteLength(JSON.stringify(fields)) > BODY_BYTES;
}
const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: "The request is too large." }, 413) });
const designLimit = limit(6 * DESIGN_BYTES + BODY_BYTES); // JSON can escape each byte as six characters.
const screenLimit = limit(BODY_BYTES),
  messageLimit = limit(BODY_BYTES + 4 * Math.ceil(ATTACHMENT_LIMITS.messageBytes / 3) + ATTACHMENT_LIMITS.files * 1024);
// Even while a large request is in flight, let small sends through without a declared length.
const whileUploading = bodyLimit({ maxSize: ATTACHMENT_LIMITS.fileBytes,
  onError: (c) => c.json({ error: "Another large upload is in progress. Try again when it finishes." }, 429) });
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
// A reason is a phrase without a final full stop, as StartOutcome's (config.ts) are; only what answers the screen adds it.
const failure = (what: string, error: unknown) => `${what}: ${phraseOf(error)}`;
/** Why a choice of the user's was not saved: `what`, a sentence, or the damaged file that is in the way. */
const unsaved = (c: Context, what: string, error: unknown) => c.json({ error: error instanceof UnreadableRecord ? `${error.message}.` : what }, 500);
const failed = (what: string, error: unknown) => ({ error: `${failure(what, error)}.` });
// The agent may have taken the message (Codex keeps every copy; agy may yet type it), so the user checks before
// sending it again.
const unconfirmed = (agent: Agent, error: Error) =>
  `${agentNames[agent]} did not confirm the message (${error.message}). Check the conversation before sending it again`;
// The same for what is not a message: OpenCode may have taken an answer or a stop that nothing confirms.
const unsure = (what: string, error: unknown) => error instanceof RpcUnconfirmed
  ? { error: `OpenCode did not confirm it (${error.message}). Look at the conversation before you try again.` } : failed(what, error);
// Nothing started: the screen offers to clear the stale Claude Code record, and only the user's next press does.
const staleClaim = (c: Context, what: string, error: unknown) =>
  error instanceof StaleClaim ? c.json({ ...failed(what, error), staleClaim: true }, 409) : undefined;

export interface CodingAppOptions {
  hosts: string[];
  targets: Target[];
  parentOrigins: string[];
  store: DraftStore;
  names: ConversationNames;
  pins: ConversationPins;
  folders: FolderStore; // the folders the user added on the screen
  codexPath: string; // the Codex command, for account usage
  codex: Codexes; // Codex here and on each device, every conversation routed to where it runs (codex-remote.ts)
  claudePath: string; // the Claude Code command
  claudePermissions: ClaudePermissions; // tool permission requests Claude Code background sessions hold for the screen
  antigravityRoot: string; // agy's data folder, where its conversation list and transcripts are read
  opencodeRoot: string; // OpenCode's data folder, where only its database is read
  opencode: OpencodeDrive; // drives OpenCode conversations through this app's own `opencode serve`
  opencodeModels: OpencodeModels; // the models that server offers, as last read on the user's press
  antigravity: AntigravityAcp; // the `agy acp` processes that drive Antigravity conversations
  antigravityModels: AntigravityModels; // agy's model list, from `agy models`, and its account usage
  usageLog: UsageLog; // every good account usage reading, kept for good (usage-log.jsonl)
  dataDir: string;
  mailboxDir: string; // the coding mailbox's folder, only read, for the graph
  terminal: TerminalLaunch; // how the Terminal dock's shell starts
  remote: RemoteWorkspaces; // workspaces on other devices (docs/remote-devices.md); none without a devices file
}

export function createCodingApp({ hosts, targets, parentOrigins, store, folders, names, pins, claudePath, claudePermissions, codexPath, codex, antigravityRoot, opencodeRoot, opencode, opencodeModels,
  antigravity, antigravityModels, usageLog, dataDir, mailboxDir, terminal: terminalLaunch, remote }: CodingAppOptions) {
  const app = new Hono();
  // The machine a workspace's folders are on (workspace-host.ts): this computer, or the device its target names, which
  // the targets file was checked to list (config.ts). Every workspace read asks it; nothing falls back to here.
  const here = localHost(() => [claudeCode.daemonControlKeyPath(), ...opencodePrivateFiles(dataDir)]);
  const hostOf = (target: Target) => target.device ? remote.host(target.device)! : here;
  // A device that cannot be reached answers with its own reason and how it stands now.
  const unreachable = (error: unknown) => error instanceof DeviceUnavailable ? { error: `${error.message}.`, device: remote.view(error.device) } : undefined;
  const attachmentRoot = agentAttachmentRoot(dataDir, "claude"), assistantDir = assistantFolder(dataDir);
  // Drafts and Relay operations use only the configured targets; the screen's workspaces add the user's folders.
  const findTarget = (id: string) => targets.find((target) => target.id === id);
  const workspaces = createWorkspaces({ targets, folders, hostOf });
  // Each target's real folder, so adding it through a symlink or a trailing slash answers the target itself.
  const realFolders = targets.map((target) => {
    try { return { directory: realpathSync(target.directory), target }; }
    catch { return { directory: resolve(target.directory), target }; }
  });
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

  // A workspace on another device with no agent allowed is only browsed, so the Relay agent is not offered it.
  app.route("/_relay", relayRoutes(targets.filter((target) => target.agents.length), store));

  // Only the Relay route may let a checked parent frame the screen.
  function screenPage(c: Context, parent?: string) {
    // xterm draws its colours and cell sizes with <style> elements it writes, so inline styles are allowed.
    // A srcdoc inherits this policy. The frame script comes with a tighter one before parsing any workspace bytes.
    c.header("Content-Security-Policy", `default-src 'none'; script-src 'self' '${screen.frameScriptHash}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; ` +
      `img-src 'self' blob: data:; frame-ancestors ${parent ?? "'none'"}; base-uri 'none'; form-action 'none'`);
    return c.html(html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content"><title>Coding sessions</title>
<meta name="app-version" content="${version}">
<meta name="app-hosts" content="${hosts.join(" ")}">
${raw(screen.head)}</head><body><div id="root"></div></body></html>`);
  }
  app.get("/", (c) => screenPage(c));
  app.get("/_relay/view", (c) => {
    const parent = c.req.query("parentOrigin");
    if (!parent || !parentOrigins.includes(parent) || !c.req.query("token")) return c.text("This Relay parent is not configured.", 403);
    return screenPage(c, parent);
  });
  // A file's name carries a hash of its contents, so the browser keeps it for good.
  app.get("/view/:file{.+}", (c) => {
    const file = screen.file(c.req.param("file"), /\bgzip\b/.test(c.req.header("Accept-Encoding") ?? ""));
    if (!file) return c.notFound();
    return c.body(file.body, 200, { "Content-Type": file.type, "Cache-Control": "public, max-age=31536000, immutable",
      // A worker takes its policy from its own file, not from the page: pdf.js's reads files that agents made.
      "Content-Security-Policy": "default-src 'none'; script-src 'self'",
      Vary: "Accept-Encoding", ...(file.gzip ? { "Content-Encoding": "gzip" } : {}) });
  });

  let largeUpload = false;
  // The screen's own API, used by its same-origin fetches and by the user's own programs on this computer, such as
  // the apps `startApps` lists. Other sites already get no cross-origin access; this is a second check for browsers
  // that send Sec-Fetch-Site. Writes take JSON only, which a cross-site form or simple request cannot send.
  app.use("/api/*", async (c, next) => {
    const site = c.req.header("Sec-Fetch-Site");
    if (site !== undefined && site !== "same-origin") return c.json({ error: "Only this app's own screen can use this." }, 403);
    if (c.req.method !== "GET" && c.req.header("Content-Type")?.split(";")[0] !== "application/json")
      return c.json({ error: "Expected application/json." }, 403);
    if (c.req.method === "POST" && /^\/api\/workspaces\/[^/]+\/designs$/.test(c.req.path)) return designLimit(c, next);
    // + and messages take files. An OpenCode session takes none, and its route says so.
    const acceptsFile = c.req.method === "POST" && (c.req.path === "/api/sessions" || /^\/api\/conversations\/[^/]+\/[^/]+\/messages$/.test(c.req.path));
    if (!acceptsFile) return screenLimit(c, next);
    // JSON parsing briefly needs several copies. Reserve before buffering, including for chunked bodies.
    const length = Number(c.req.header("Content-Length"));
    if (!c.req.header("Transfer-Encoding") && length <= ATTACHMENT_LIMITS.fileBytes) return messageLimit(c, next);
    if (largeUpload) return whileUploading(c, next);
    largeUpload = true;
    try { return await messageLimit(c, next); }
    finally { largeUpload = false; }
  });
  // JSON answers only: event streams and the terminal's output must reach the page as they are written. Its answers
  // carry no secret, and cross-site requests are refused above, so compression reveals nothing.
  app.use("/api/*", compress({ encoding: "gzip", contentTypeFilter: /^application\/json/ }));
  app.use("/api/*", async (c, next) => {
    await next();
    if (c.req.method !== "GET") sessionList.changed();
  });
  app.get("/api/version", (c) => c.json({ version }));
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    // Read once without keeping the unparsed text in Hono's body cache through delivery.
    const value = await c.req.raw.json().catch(() => null);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  };

  // Each agent's permission modes: which names are its own, its default, the choices the screen offers, and which of
  // its own modes skip approvals.
  const labelled = (table: Record<string, { label: string }>) => Object.entries(table).map(([id, { label }]) => ({ id, label }));
  const skipping = (table: Record<string, { skipsPermissions: boolean }>) => (mode: string) => table[mode]?.skipsPermissions ?? true; // a saved name may be none of these by now
  const MODES = {
    claude: { is: claudeCode.isPermissionMode, default: claudeCode.DEFAULT_MODE, choices: labelled(claudeCode.PERMISSION_MODES), skipsApprovals: skipping(claudeCode.PERMISSION_MODES) },
    codex: { is: isCodexMode, default: CODEX_DEFAULT_MODE, choices: CODEX_MODE_CHOICES, skipsApprovals: skipping(CODEX_MODES) },
    antigravity: { is: isAgyMode, default: AGY_DEFAULT_MODE, choices: AGY_MODE_CHOICES, skipsApprovals: skipping(AGY_MODES) },
    opencode: { is: isOpencodeMode, default: "own-rules", choices: OPENCODE_MODE_CHOICES, skipsApprovals: skipping(OPENCODE_MODES) },
  } satisfies Record<Agent, { is: (mode: unknown) => boolean; default: string; choices: { id: string; label: string; note?: string }[]; skipsApprovals: (mode: string) => boolean }>;
  // A session's mode from its target. Each agent always gets one of its own modes, else its default.
  const modeOf = (target: Target, agent: Agent): string => MODES[agent].is(target.permissionMode) ? target.permissionMode : MODES[agent].default;
  // What the screen shows the user.
  const view = (draft: Draft) => {
    const target = findTarget(draft.targetId);
    return { ...draftSummary(draft, target?.name), agentName: agentNames[draft.agent], request: draft.request,
      permissionMode: target ? modeOf(target, draft.agent) : "",
      ...(draft.conversationId ? { conversation: { agent: draft.agent, id: draft.conversationId } } : {}) };
  };
  app.use("/api/drafts/*", async (c, next) => {
    if (store.unreadable) return c.json({ error: `${store.unreadable}.` }, 502);
    await next();
  });
  app.get("/api/drafts/:id", (c) => {
    const draft = store.get(c.req.param("id"));
    return draft ? c.json(view(draft)) : c.json({ error: "This request no longer exists." }, 404);
  });

  const codexTitles = new CodexTitles(dataDir);

  // The one start path, for a draft's Start and for a new session from "+". Claude Code starts its own background
  // session with the text, always in an explicit permission mode; Codex's shared app-server creates the conversation
  // in the chosen mode, then gets the text; a new `agy acp` process creates one in the chosen mode, then gets the text;
  // this app's OpenCode server creates one in the chosen mode, then gets the text.
  // Files from "+" go with the first message as each agent's send stages them.
  async function start(target: Target, agent: Agent, directory: string, text: string,
    choice: SessionSettings & { name?: string; acceptedDirectory?: string; suggestTitle?: boolean } = {}, files: MessageFile[] = []) {
    const permissionMode = choice.permissionMode ?? modeOf(target, agent);
    let outcome: StartOutcome;
    switch (agent) {
      case "claude": outcome = await claudeCode.start(claudePath, directory, text, { ...choice, permissionMode,
        ...(files.length ? { attachments: { root: attachmentRoot, files } } : {}) }); break;
      case "codex": outcome = await codex.start(directory, text, { model: choice.model, effort: choice.effort, permissionMode: permissionMode as CodexMode, files,
        onTitle: choice.suggestTitle ? (id, title) => codexTitles.set("codex", id, title) : undefined }); break;
      case "antigravity": outcome = await antigravity.start(directory, text, { mode: permissionMode as AgyMode, model: choice.model, files }); break;
      case "opencode": outcome = await opencode.start(directory, text, permissionMode as OpencodeMode, choice.model ? { model: choice.model, effort: choice.effort } : undefined); break;
      default: return noCase(agent);
    }
    if (outcome.kind === "refused") return { ...outcome, reason: `The session was not created: ${outcome.reason}` };
    if (outcome.kind === "unknown") return { kind: outcome.kind,
      reason: `${agentNames[agent]}'s answer was unclear (${outcome.reason}), so ${unknownOutcome}` };
    return { kind: outcome.kind, conversationId: outcome.conversationId };
  }
  // Text the user typed on the screen: the body limit bounds it, so only blank text is refused.
  const typed = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  // agy runs a message that starts with / as one of its commands, so no such text is sent to Antigravity.
  const AGY_COMMAND = "Type Antigravity's commands in agy itself";
  const agyCommand = (agent: Agent, text: string) => agent === "antigravity" && text.trimStart().startsWith("/");
  const NO_FILES = "OpenCode sessions take no files here yet.";
  // agy's list as it is now, split into models and their efforts (antigravity-models.ts): a model is one of its models,
  // an effort one of that model's, and what is sent to agy is always one of agy's own entries.
  // `choice`: the agent does not have what was chosen; `unread`: its list, which would say, could not be read.
  type Refused = { refused: string; why: "choice" | "unread" };
  const refusedChoice = (c: Context, { refused, why }: Refused) => c.json({ error: `${refused}.` }, why === "choice" ? 400 : 502);
  // OpenCode's models as the user last loaded them. The folder's own list is asked right before anything is sent there.
  const NOT_OFFERED = "Not in OpenCode's model list as it was last loaded. Load the models again";
  const opencodeModel = (id: string | undefined, effort?: string) => opencodeModels.kept()?.models.find((model) => model.id === id && (effort === undefined || model.efforts.includes(effort)));
  async function agyCatalog(): Promise<AgyCatalog | Refused> {
    try { return catalogOf(await antigravityModels.list()); }
    catch { return { refused: "Antigravity's models could not be listed", why: "unread" }; }
  }
  // A name the user typed on the screen: this app's title for a session, or Claude Code's name for a new one, which
  // other Claude Code sessions use to reach it. One trimmed line of 1 to 200 characters without control characters.
  const singleLineName = (value: unknown) => {
    const name = typeof value === "string" ? value.trim() : "";
    return name && name.length <= 200 && !/\p{Cc}/u.test(name) ? name : undefined;
  };
  const nameRule = "Enter a single-line name of up to 200 characters.";
  // The settings the screen chose, or undefined when one given is not non-blank text; each agent's route checks the values.
  const chosen = (input: Record<string, unknown>, keys: (keyof SessionSettings)[]) => {
    const settings: SessionSettings = {};
    for (const key of keys) {
      if (input[key] === undefined) continue;
      if (!typed(input[key])) return undefined;
      settings[key] = input[key] as string;
    }
    return settings;
  };

  // A new session's settings as the screen names them, checked but for what only its agent's own list can say.
  function chosenFor(agent: Agent, input: Record<string, unknown>): SessionSettings | Refused {
    const choice = chosen(input, ["model", "effort", "permissionMode"]);
    if (!choice) return { refused: "Not a model, effort or permission mode", why: "choice" };
    if (choice.permissionMode !== undefined && !MODES[agent].is(choice.permissionMode))
      return { refused: `Not one of ${agentNames[agent]}'s permission modes`, why: "choice" };
    return choice;
  }
  // Those settings as the agent's start takes them now.
  async function asSent(agent: Agent, choice: SessionSettings): Promise<SessionSettings | Refused> {
    switch (agent) {
      case "claude": case "codex": return choice; // each takes the model and effort its own start checks, and a default mode
      case "antigravity": {
        // The screen always sends one; without it, the target's mode would apply, Always proceed included.
        if (choice.permissionMode === undefined) return { refused: "Choose an Antigravity permission mode", why: "choice" };
        if (choice.model === undefined)
          return choice.effort === undefined ? choice : { refused: "Choose an Antigravity model for this effort", why: "choice" };
        // agy's entry for the model and effort (`choose`). A new conversation has no recorded entry, so a model alone takes
        // the first effort agy lists for it.
        const catalog = await agyCatalog();
        if ("refused" in catalog) return catalog;
        const pick = catalog.choose(choice);
        return "refused" in pick ? { refused: pick.refused, why: "choice" } : { ...choice, model: pick.entry, effort: undefined };
      }
      case "opencode":
        if (choice.permissionMode === undefined) return { refused: "Choose an OpenCode permission mode", why: "choice" };
        if (choice.model === undefined) return choice.effort === undefined ? choice : { refused: "Choose an OpenCode model for this effort", why: "choice" };
        return opencodeModel(choice.model, choice.effort) ? choice : { refused: NOT_OFFERED, why: "choice" };
      default: return noCase(agent);
    }
  }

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
    if (agyCommand(draft.agent, request)) return c.json({ error: `${AGY_COMMAND}.`, draft: view(draft) }, 400);
    const target = findTarget(draft.targetId);
    if (!target) return c.json({ error: "This repository is no longer configured.", draft: view(draft) }, 409);
    const accepted = input.trustDirectory;
    if (accepted !== undefined && (draft.agent !== "claude" || typeof accepted !== "string" || !isAbsolute(accepted)))
      return c.json({ error: "Invalid trust directory." }, 400);
    store.update(draft, { status: "starting", request });
    // A draft starts in its repository's own folder, on its device.
    const result = await start(target, draft.agent, placeKey(deviceOf(target), target.directory), request, { name: draft.title, acceptedDirectory: accepted });
    if (result.kind === "refused") {
      // Nothing was created, so the draft is ready to start again.
      store.update(draft, { status: "draft" });
      return c.json({ error: `${result.reason}. You can press Start again.`, trustDirectory: result.trustDirectory, draft: view(draft) }, 502);
    }
    if (result.kind === "started") store.update(draft, { status: "started", startedAt: new Date().toISOString(), conversationId: result.conversationId });
    else store.update(draft, { status: "failed", reason: `${result.reason}.` });
    return c.json({ draft: view(draft) });
  });

  // A new session from "+" uses the chosen worktree and settings. A confirmed start is what the form opens with next.
  // With `caller`, another app of the user's starts it: only in a workspace whose `startApps` lists that app, and never
  // in a mode that skips approvals. Its start leaves the form's choice alone and is recorded, for its stop.
  const lastModels = new LastModels(dataDir), appStarts = new AppStarts(dataDir);
  app.post("/api/sessions", async (c) => {
    const input = await body(c);
    if (oversized(input)) return c.json({ error: "The request is too large." }, 413);
    const target = typeof input.targetId === "string" ? workspaces.find(input.targetId) : undefined;
    if (!target) return c.json({ error: "Unknown workspace." }, 400);
    const agent = input.agent as Agent;
    if (!target.agents.includes(agent)) return c.json({ error: `${target.name} allows ${target.agents.join(" or ")}.` }, 400);
    const text = typed(input.text);
    if (!text) return c.json({ error: "The request is empty." }, 400);
    if (agyCommand(agent, text)) return c.json({ error: `${AGY_COMMAND}.` }, 400);
    // The request's files, checked as a message's are. None goes to another device yet.
    let files: MessageFile[] = [];
    if (input.files !== undefined) {
      const parsed = message(c, input);
      if (parsed instanceof Response) return parsed;
      files = parsed.files;
      if (agent === "opencode" && files.length) return c.json({ error: NO_FILES }, 400);
    }
    // Only the local Codex + form shows this second request. Never forward browser text as a model instruction.
    if (input.titlePrompt !== undefined && (agent !== "codex" || deviceOf(target) !== LOCAL_DEVICE || input.titlePrompt !== TITLE_PROMPT))
      return c.json({ error: "Invalid title request." }, 400);
    // Claude Code takes a name only at its start.
    const name = input.name === undefined ? undefined : singleLineName(input.name);
    if (input.name !== undefined && agent !== "claude") return c.json({ error: "Only a Claude Code session takes a name here." }, 400);
    if (input.name !== undefined && !name) return c.json({ error: nameRule }, 400);
    const shown = chosenFor(agent, input); // as the form names them, before agy's own entry replaces them
    if ("refused" in shown) return refusedChoice(c, shown);
    const caller = input.caller;
    if (caller !== undefined) {
      if (typeof caller !== "string" || !target.startApps?.includes(caller))
        return c.json({ error: `${target.name} does not list this app in startApps.` }, 400);
      if (shown.permissionMode === undefined) return c.json({ error: "An app must choose a permission mode." }, 400);
      if (MODES[agent].skipsApprovals(shown.permissionMode))
        return c.json({ error: "An app cannot start a session in a mode that skips approvals." }, 400);
      // Trust is the user's own approval on the screen; the title request belongs to the + form that shows it.
      if (input.trustDirectory !== undefined || input.titlePrompt !== undefined)
        return c.json({ error: "Only this app's own screen can trust a folder or ask for a title." }, 400);
      if (appStarts.unreadable) return c.json({ error: `${appStarts.unreadable}. Nothing was started.` }, 500); // that app could not stop it
    }
    const choice = await asSent(agent, shown);
    if ("refused" in choice) return refusedChoice(c, choice);
    let opened: Awaited<ReturnType<typeof workspaces.openable>>;
    try { opened = await workspaces.openable(target, input.worktree); }
    catch (error) { return c.json(unreachable(error) ?? failed("The worktrees could not be listed", error), 502); }
    if (!opened) return c.json({ error: "Not a worktree of this workspace." }, 400);
    const accepted = input.trustDirectory;
    if (accepted !== undefined && (agent !== "claude" || typeof accepted !== "string" || !isAbsolute(accepted)))
      return c.json({ error: "Invalid trust directory." }, 400);
    const result = await start(target, agent, opened.folder, text,
      { ...(agent === "claude" ? { permissionMode: claudeCode.DEFAULT_MODE } : {}), ...choice, name, acceptedDirectory: accepted, suggestTitle: input.titlePrompt !== undefined }, files);
    if (result.kind === "started") {
      if (caller === undefined) lastModels.set(agent, shown);
      else {
        // The session runs, so a failed save must not answer an error: the app would start the same thing again.
        try { appStarts.set(agent, result.conversationId, caller); }
        catch { console.warn("An app's session started but could not be recorded, so that app cannot stop it."); }
      }
      return c.json({ agent, id: result.conversationId });
    }
    return c.json({ error: `${result.reason}.`, ...(result.kind === "unknown" ? { uncertain: true } : {}), trustDirectory: result.kind === "refused" ? result.trustDirectory : undefined }, 502);
  });

  const dismissed = new DismissedQuestions(dataDir), dismissedFollowUps = new DismissedFollowUps(dataDir), graphChoices = new GraphChoices(dataDir), cleanup = new SessionCleanup(dataDir);
  const replyQuestions = createReplyQuestions({ dismissed, cleanup, closed: graphChoices, pins });
  const claudeConversations = createClaudeConversations(claudePath, attachmentRoot, replyQuestions, new ClaudeAsked(dataDir), claudePermissions, assistantDir, (id) => reopen("claude", id));
  // The workspace's own Codex mode, which a conversation whose rollout records no settings loads in.
  const codexConversations = createCodexConversations(codex, dismissedFollowUps, dismissed, replyQuestions, async (folder) => {
    const mode = await workspaces.permissionModeFor(folder);
    return isCodexMode(mode) ? mode : undefined;
  }, codex.place, codexTitles);
  // The workspace's own mode, as its target records it; the driver's `next` decides what a conversation with no
  // recorded mode sends in.
  const antigravityConversations = createAntigravityConversations(antigravityRoot, antigravity, antigravityModels, replyQuestions, workspaces.permissionModeFor);
  const opencodeConversations = createOpencodeConversations(opencodeRoot, opencode, opencodeModels, replyQuestions, new OpencodeQueued(dataDir));
  // Each agent's own conversations: the only place that picks an agent's listing, snapshot, history or watch.
  const agents = { claude: claudeConversations, codex: codexConversations,
    antigravity: antigravityConversations, opencode: opencodeConversations } satisfies Record<Agent, AgentConversations>;

  // The workspace menu shows each folder under its name, a folder in the home folder as `~/…`; the screen alone sees it.
  const entry = (target: Target) => {
    const device = target.device ? remote.view(target.device) : undefined;
    return { id: target.id, name: target.name, folderLabel: device ? `${device.name} · ${target.directory}` : homeLabel(target.directory), agents: target.agents,
      ...(workspaces.isAdded(target) ? { added: true } : {}), ...(device ? { device: { id: device.id, name: device.name } } : {}) };
  };
  // The report picker needs the project root and settings, without reading sessions or contacting devices.
  app.get("/api/report-workspaces", (c) => c.json({ workspaces: workspaces.visible().filter((target) => !target.device && target.agents.length)
    .map((target) => ({ ...entry(target), folder: realFolders.find((item) => item.target === target)?.directory ?? target.directory,
      permissionMode: target.permissionMode, reportApps: target.reportApps })) }));
  app.get("/api/workspaces", (c) => c.json({ workspaces: workspaces.visible().map(entry) }));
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
    const matches = realFolders.filter((entry) => entry.directory === directory);
    const target = (matches.find((entry) => !folders.visible(entry.target.id)) ?? matches.at(-1))?.target;
    try {
      if (target) folders.setVisible(target.id, true);
      return c.json({ workspace: entry(target ?? folders.add(directory, workspaces.all().map((target) => target.name))) });
    } catch (error) { return unsaved(c, "The workspace could not be added.", error); }
  });
  app.post("/api/workspaces/:id/remove", (c) => {
    const target = workspaces.find(c.req.param("id"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    try {
      if (workspaces.isAdded(target)) folders.remove(target.id);
      else folders.setVisible(target.id, false);
    } catch (error) { return unsaved(c, "The workspace could not be removed.", error); }
    return c.json({ ok: true });
  });
  app.post("/api/session-cleanup", async (c) => {
    const { days } = await body(c);
    if (days !== null && (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1))
      return c.json({ error: "Enter a whole number of days greater than zero." }, 400);
    try { cleanup.setDays(days); }
    catch (error) { return unsaved(c, "The cleanup setting could not be saved.", error); }
    return c.json({ ok: true });
  });
  // Apart from `warning`, which says that what the listing shows is not certain.
  const unreadableFiles = () => { const unreadable = damageNote(dataDir); return unreadable ? { unreadable } : {}; };
  app.get("/api/workspaces/:targetId", async (c) => {
    const target = workspaces.find(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const host = hostOf(target), rowsOnly = c.req.query("sessions") === "only";
    const device = () => host.device ? { device: remote.view(host.device) } : {};
    try {
      // A sidebar status refresh never connects to a device.
      const { trees, sessionFolders } = await workspaces.listNow(target, rowsOnly);
      const branches = new Map(sessionFolders.map((folder) =>
        [folder, treeOf(trees, folder)?.branch || lastName(treeOf(trees, folder)?.folder ?? folder)]));
      // The page assistant's sessions show in the workspace that holds this app's data folder.
      const around = trees.filter(({ folder }) => assistantDir.startsWith(`${folder}/`)).sort((a, b) => b.folder.length - a.folder.length)[0];
      if (around) branches.set(assistantDir, around.branch || lastName(around.folder));
      const sessionRows = async () => {
        const { rows, finished, days, activity, workspaceOrder, warning } = await sessionList.sidebar((folder) => branches.has(folder));
        // `branch` only for a worktree on a branch: a mention's reference names no folder (mentions.js).
        const branchOf = (folder: string) => treeOf(trees, folder)?.branch;
        const inTree = (row: typeof rows[number]) => ({ ...listed(row), worktree: branches.get(row.folder), worktreeFolder: (row.assistant ? around : treeOf(trees, row.folder))?.folder ?? row.folder,
          ...(branchOf(row.folder) ? { branch: branchOf(row.folder) } : {}) });
        return { sessions: rows.map(inTree), ...(finished.length ? { finished: finished.map(inTree) } : {}),
          ...(days ? { cleanupDays: days } : {}), activity, workspaceOrder,
          ...(warning ? { warning } : {}), ...unreadableFiles() };
      };
      // A sidebar status refresh needs the session rows only, without counting git changes.
      if (rowsOnly) return c.json(await sessionRows());
      // Each worktree's uncommitted work. One that git cannot read shows no counts rather than hiding the workspace.
      const sum = (list: Change[], key: "added" | "removed") => list.reduce((total, change) => total + change[key], 0);
      const [listing, changed, counts] = await Promise.all([sessionRows(),
        Promise.all(trees.map((tree) => host.lastChange(tree.folder))),
        Promise.all(trees.map((tree) => host.changes(tree.folder)
          .then((list) => ({ files: list.length, added: sum(list, "added"), removed: sum(list, "removed") }), () => ({}))))]);
      return c.json({ name: target.name, folder: target.directory, agents: target.agents, permissionMode: target.permissionMode, ...device(),
        worktrees: trees.map(({ folder, branch }, index) => ({ folder, branch, lastChangeAt: changed[index], ...counts[index] })), ...listing });
    } catch (error) {
      return c.json({ ...(unreachable(error) ?? failed("The workspace could not be listed", error)), ...device() }, 502);
    }
  });
  // A worktree's uncommitted changes, or one changed file's diff. The worktree is checked against a fresh
  // `git worktree list` and the file against that worktree's current changes; git runs only on what passes.
  app.get("/api/workspaces/:targetId/worktrees/:what{changes|file}", async (c) => {
    const target = workspaces.find(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const folder = c.req.query("worktree"), host = hostOf(target);
    try {
      if (!folder || !(await workspaces.openable(target, folder))?.git) return c.json({ error: "Not a worktree of this workspace." }, 400);
      const list = await host.changes(folder);
      if (c.req.param("what") === "changes") return c.json({ changes: list });
      const change = list.find((entry) => entry.file === c.req.query("file"));
      if (!change) return c.json({ error: "This file has no uncommitted changes." }, 404);
      const diff = await host.fileDiff(folder, change);
      return diff ? c.json({ diff }) : c.json({ error: "This file is not available in the code browser." }, 403);
    } catch (error) { return c.json(unreachable(error) ?? failed("The changes could not be read", error), 502); }
  });
  // A code pane's root: one of the workspace's folders by a fresh worktree listing (an added folder outside git is
  // its own), and still that real folder, not a symbolic link. Code browsing and the terminal open only in one.
  // Throws when git or the file system cannot answer. On another device the same holds there, checked by its worker.
  async function worktreeRoot(target: Target, folder: unknown) {
    const opened = await workspaces.openable(target, folder), host = hostOf(target);
    if (!opened) return { refused: "Not a worktree of this workspace.", status: 400 as const };
    if (!await host.isRoot(opened.folder)) return { refused: "The workspace folder has moved or become a symbolic link.", status: 404 as const };
    return { root: opened.folder, git: opened.git, host };
  }
  // HTML snapshots are submitted by the screen. Only the checked worktree and generated version id
  // determine where a save goes. The design name is a label, never a write path.
  app.on(["GET", "POST"], "/api/workspaces/:targetId/designs", async (c) => {
    const target = workspaces.find(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const saving = c.req.method === "POST";
    const { file, title, parent, source } = saving ? await body(c) : c.req.query();
    const version = c.req.query("version");
    if ((saving || file !== undefined || version !== undefined) && !designName(file))
      return c.json({ error: "Choose a relative HTML file name." }, 400);
    if (version !== undefined && (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))))
      return c.json({ error: "Invalid design version." }, 400);
    try {
      const checked = await worktreeRoot(target, c.req.query("worktree"));
      if ("refused" in checked) return c.json({ error: checked.refused }, checked.status);
      const { host, root } = checked;
      if (saving) {
        if (!host.saveVersion) return c.json({ error: "This worktree supports preview only." }, 403);
        if (typeof file !== "string" || !versionTitle(title) || !parentId(parent)
          || typeof source !== "string" || !source.trim() || /[\0\ud800-\udfff]/u.test(source))
          return c.json({ error: "Use a version name of 1–100 characters, a valid parent and nonempty HTML." }, 400);
        if (Buffer.byteLength(source) > DESIGN_BYTES) return c.json({ error: "A saved version must fit in 512 KiB." }, 413);
        const saved = await addVersion(host, root, { file, parent, title: title.trim() }, source);
        if (saved.busy) return c.json({ error: "Another save is in progress." }, 409);
        if (saved.full) return c.json({ error: "The design archive is full (up to 500 versions per worktree)." }, 409);
        return saved.version ? c.json(saved, 201)
          : c.json({ error: "The tree changed. Choose a parent to save your draft.", versions: saved.versions }, 409);
      }
      const { versions: all } = await history(host, root);
      if (typeof file !== "string") {
        const designs = new Map<string, { file: string; count: number; latest?: number }>();
        for (const { file, id, missing } of all) {
          const design = designs.get(file);
          designs.set(file, { file, count: (design?.count ?? 0) + 1, latest: missing ? design?.latest : id });
        }
        return c.json({ designs: [...designs.values()], writable: !!host.saveVersion });
      }
      const versions = all.filter((v) => v.file === file);
      if (version === undefined) return c.json({ versions, writable: !!host.saveVersion });
      if (!versions.some((v) => !v.missing && v.id === Number(version))) return c.json({ error: "Unknown design version." }, 404);
      const { text, unavailable } = await readVersion(host, root, Number(version));
      return text !== undefined ? c.json({ source: text }) : c.json({ error: unavailable }, 404);
    } catch (error) {
      return c.json(unreachable(error) ?? { error: "Design history is unavailable. Check .design and its permissions." }, 502);
    }
  });
  // File browsing is screen-only. Its paths come from the screen's own lists, and a conversation's file (below) from a
  // link in a reply; both are normalized relative names, checked here and nowhere else before the read's own rules.
  const relativePath = (path: string) => path.length <= 4096 && !isAbsolute(path) && !/[\x00-\x1f\\]/.test(path)
    && path.split("/").every((part) => part && ![".", "..", ".git"].includes(part.toLowerCase()));
  app.get("/api/workspaces/:targetId/browser/:what{directory|text|search|designs}", async (c) => {
    const target = workspaces.find(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    try {
      const checked = await worktreeRoot(target, c.req.query("worktree")), what = c.req.param("what");
      if ("refused" in checked) return c.json({ error: checked.refused }, checked.status);
      const { root, host } = checked;
      if (what === "designs") {
        const watch = c.req.query("watch");
        // An invalid tab gets its own refusal from /text without hiding the other designs.
        return c.json(await discoverDesigns(host, root, designName(watch) ? watch : undefined));
      }
      if (what === "search") {
        const query = c.req.query("q") ?? "", mode = c.req.query("mode");
        if (!query.trim() || query.length > 200 || /[\x00-\x1f]/.test(query) || !["names", "text"].includes(mode ?? ""))
          return c.json({ error: "Search needs 1–200 characters and a names or text scope." }, 400);
        return c.json(await host.search(root, query, mode as "names" | "text", checked.git));
      }
      const path = c.req.query("path") ?? "";
      if (path ? !relativePath(path) : what === "text") return c.json({ error: "Not a relative file or folder in this worktree." }, 400);
      if (what === "directory") return c.json(await host.directory(root, path));
      const preview = c.req.query("preview") === "1";
      if (preview && !designName(path)) return c.json({ error: "Choose a working HTML file to preview." }, 400);
      return c.json(await host.fileText(root, path, preview ? "preview" : undefined));
    } catch (error) {
      const down = unreachable(error);
      return down ? c.json(down, 502) : c.json({ error: "This path is unavailable. It may have moved or be a symbolic link." }, 404);
    }
  });
  // Recent sessions in all projects, grouped by project folder. A worktree session belongs to its
  // repository's project. Groups keep the order of their most recent session. An app can start many short sessions, so its
  // ended ones stay in their workspace's list and leave the places here to the user's own.
  app.get("/api/sessions", async (c) => {
    try {
      const { rows, finished, days, activity, workspaceOrder, warning } = await sessionList.sidebar(undefined, (agent, id) => appStarts.get(agent, id) !== undefined);
      // Each row's visible workspace and branch, from the worktrees last listed, for a mention's reference (mentions.js).
      const spaces = await workspaces.listed();
      const groups = new Map<string, { project: string; sessions: (ReturnType<typeof listed> & { targetId?: string; branch?: string })[] }>();
      for (const row of rows) {
        const place = placeIn(spaces, row.folder), project = groupOf(spaces, row.folder);
        if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
        groups.get(project)!.sessions.push({ ...listed(row),
          ...(place ? { targetId: place.target.id, ...(place.branch ? { branch: place.branch } : {}) } : {}) });
      }
      return c.json({ groups: [...groups.values()], ...(finished.length ? { finished: finished.map(listed) } : {}),
        ...(days ? { cleanupDays: days } : {}), activity, workspaceOrder, ...(warning ? { warning } : {}), ...unreadableFiles() });
    }
    catch (error) { return c.json(failed("The sessions could not be listed", error), 502); }
  });
  // Both sidebar views use the same worktree listing for the activity badges and the menu order.
  const sessionList = createSessionList(agents, pins, names, cleanup, async (folders) => {
    await workspaces.relistFor(folders);
    return (await workspaces.listed()).map(({ target, sessionFolders }) => ({ id: target.id, folders: sessionFolders }));
  }, assistantDir);
  const sideOf = ({ agent, id }: { agent: Agent; id: string }): Side => `${agent}:${id}`;
  const conversationOf = (side: string) => { const [agent, id] = side.split(":"); return { agent: agent as Agent, id }; };
  // The graph of all running projects (session-graph.ts), over the same conversations and the coding mailbox, which
  // this app only reads: what the user answered, dismissed or put off is kept here.
  const isDecision = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 5_000;
  const mailbox = mailboxLog(mailboxDir), hideAfter = new GraphHideAfter(dataDir), graphHidden = new GraphHidden(dataDir), graphPlaces = new GraphPlaces(dataDir);
  const inQueue = ({ agent, id }: { agent: Agent; id: string }, requestId: string) => {
    // A halted queue keeps its entries and never sends them, so a message in one is not on its way.
    const queue = agent === "antigravity" ? antigravity.live(id)?.messageQueue : undefined;
    return !!queue && !queue.error && queue.queued.some((entry) => entry.requestId === requestId);
  };
  const oneReceiver = createOneReceiver(new MessageTries(dataDir));
  const settled = new SettledQuestions(dataDir), questions = createDecisions({ mailbox, settled, queued: inQueue });
  // Bringing another project into a change (project-asks.ts), by messages through the same route as the user's others.
  const asks = createProjectAsks({ store: new ProjectAsks(dataDir), mailbox, projects: async () => (await workspaces.places()).projects, queued: (side, requestId) => inQueue(conversationOf(side), requestId),
    // Antigravity and OpenCode decide by the request whether its first try may still arrive.
    sameRequest: (side) => ["antigravity", "opencode"].includes(conversationOf(side).agent) });
  const graph = createSessionGraph({ listing: sessionList.all, mailbox, records: new ChangeRecords(dataDir), choices: graphChoices, questions, asks, hideAfter, hidden: graphHidden, placed: graphPlaces, found: async () => forYou.unanswered((await assistant.notes()).found),
    places: workspaces.places, takeovers: () => orchestrators.underWay(), absence: () => visits.absence() });
  const setNotWaiting = ({ agent, id }: { agent: Agent; id: string }, asked: string) => { dismissed.set(agent, id, asked); void orchestrators.check(); };
  /** The same once another session got the answer, which stands whether or not this can be saved. */
  const setAsideAfter: typeof setNotWaiting = (conversation, asked) => { try { setNotWaiting(conversation, asked); } catch { console.warn("That an answered reply no longer waits could not be saved."); } };
  // The user's one list of what needs them (for-you.ts), with the graph the screen draws.
  const choices = new ForYouChoices(dataDir), forYou = createForYou({ graph: graph.read, read: ({ agent, id }) => agents[agent].read(id), mailbox, decisions: questions, store: choices,
    undelivered: () => opencodeConversations.undelivered().map(({ id, title, queued, ...rest }) => ({ ...rest, session: sideOf({ agent: "opencode", id }), title: names.get("opencode", id) ?? title,
      queued: queued.map(({ messageId, from, text }) => ({ requestId: messageId, from: from as Side, text })) })),
    notWaiting: setNotWaiting, answered: setAsideAfter,
    dismissFollowUp: async ({ id }, requestId) => { await codexConversations.answerFollowUp(id, requestId, { dismiss: true }); }, dismissAsk: (press) => asks.settle(press, "dismiss"),
    notes: () => assistant.notes(), settle: (matters) => assistant.settle(matters) });
  // Whether the user is here, by the update streams that visible pages hold open, and what they missed (visits.ts).
  // The assistant's own chat, or an earlier one, is not where they left off.
  let noted = Promise.resolve(); // in the order the user went to them
  const isAssistants = async ({ agent, id }: { agent: Agent; id: string }) => agent === "claude" ? claudeConversations.isAssistant(id) : agent === "codex" && await ranPrivately(id) === "assistant";
  const userAt = (conversation: { agent: Agent; id: string }) =>
    noted = noted.then(async () => { if (!await isAssistants(conversation).catch(() => false)) visits.at(conversation); }).catch(() => {});
  const assistantWatchers = new Set<() => void>(); // each update stream's
  const visits = createVisits({ store: new VisitStore(dataDir), look: ({ agent, id }) => agents[agent].now(id), happened: graph.happened });
  app.get("/api/graph", async (c) => {
    try { return c.json(await forYou.read()); }
    catch (error) { return c.json(failed("The graph could not be read", error), 502); }
  });
  app.post("/api/graph/hide-after", async (c) => {
    const { hours } = await body(c);
    if (!GraphHideAfter.valid(hours)) return c.json({ error: `Enter a whole number of hours from 1 to ${GraphHideAfter.MOST}.` }, 400);
    try { hideAfter.set(hours); }
    catch (error) { return unsaved(c, "The setting could not be saved.", error); }
    return c.json({ ok: true });
  });
  // One project a call, so two screens or two quick presses never undo each other.
  app.post("/api/graph/hidden", async (c) => {
    const { project, hidden } = await body(c);
    if (!GraphHidden.valid(project) || typeof hidden !== "boolean") return c.json({ error: "Choose a workspace, and whether to hide it." }, 400);
    try { graphHidden.set(project, hidden); }
    catch (error) { return unsaved(c, "The setting could not be saved.", error); }
    return c.json({ ok: true });
  });
  // Where the user put a project. It is kept also while something there holds it on the graph, and counts after that.
  app.post("/api/graph/place", async (c) => {
    const { project, place } = await body(c);
    if (!GraphHidden.valid(project) || (place !== "up" && place !== "down")) return c.json({ error: "Choose a workspace, and whether it goes up or down." }, 400);
    try { graphPlaces.set(project, place); }
    catch (error) { return unsaved(c, "Where you put it could not be saved.", error); }
    return c.json({ ok: true });
  });
  // The recap of an absence opens by itself on one page only, the first one that has room for it.
  app.post("/api/graph/away", async (c) => {
    const { id } = await body(c);
    if (typeof id !== "string") return c.json({ error: "Not an absence." }, 400);
    return c.json({ open: visits.claim(id) });
  });
  // The list alone, for the number on the switch beside the sidebar, which asks apart so that no listing waits for it.
  app.get("/api/graph/waiting", async (c) => {
    try {
      return c.json((await forYou.read()).forYou);
    } catch (error) { return c.json(failed("The graph could not be read", error), 502); }
  });
  app.get("/api/graph/messages", (c) => {
    const sides = [...new Set(c.req.queries("side"))];
    if (sides.length < 2 || sides.length > 4 || !sides.every(isSide)) return c.json({ error: "Not two to four sessions." }, 400);
    const found = mailbox.between(sides);
    return "unavailable" in found ? c.json({ error: found.unavailable }, 502) : c.json(found);
  });
  const notAnswered = (c: Context, how: Refusal | "moved") => c.json({ error: {
    moved: "Who can get this answer has changed. Look at the card again, then answer.",
    settled: "You already answered or dismissed this.", gone: "This no longer waits for you.",
    answering: "Your answer to this is on its way.", unreadable: settled.unreadable ? `${settled.unreadable}. Nothing was sent.` : "The coding mailbox could not be read just now. Try again." }[how] }, how === "unreadable" ? 502 : 409);
  app.post("/api/for-you/tell", async (c) => {
    const { on } = await body(c);
    if (typeof on !== "boolean") return c.json({ error: "Choose whether new decisions show on the graph." }, 400);
    try { choices.tell(on); } catch (error) { return unsaved(c, "The setting could not be saved.", error); }
    return c.json({ ok: true });
  });
  // For you: the user puts a decision off, to the end of the list, or takes it off. Neither sends anything.
  app.post("/api/for-you/:action{later|dismiss}", async (c) => {
    const { id } = await body(c);
    if (!isDecision(id)) return c.json({ error: "Not a decision." }, 400);
    try {
      const refused = await (c.req.param("action") === "later" ? forYou.later(id) : forYou.dismiss(id));
      return !refused ? c.json({ ok: true }) : "ask" in refused ? askRefused(c, refused.ask) : notAnswered(c, refused.refused);
    } catch (error) { return unsaved(c, "The choice could not be saved.", error); }
  });

  // A file for the screen's viewer, which alone decides how the bytes are drawn: never an answer a browser would show as a
  // page of this origin, whatever asks for it.
  const fileAnswer = (c: Context, { type, bytes }: { type: ViewerType; bytes: Buffer }) => c.body(bytes as Buffer<ArrayBuffer>, 200, { "Content-Type": "application/octet-stream",
    "Content-Length": String(bytes.length), "Content-Disposition": "attachment", "Content-Security-Policy": "default-src 'none'; sandbox", "X-File-Type": type });
  // A file a session showed the user, by the id its card has. Never a path.
  app.get("/api/files/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Not a file." }, 400);
    const found = await mailbox.fileBytes(id);
    if ("unavailable" in found) return c.json({ error: found.unavailable }, 502);
    if ("gone" in found) return c.json({ error: "This file is no longer kept." }, 404);
    return fileAnswer(c, found);
  });

  // agy's usage has its own kept reading in `accountUsage`: at most one run a minute, a failed read included, and no
  // answer waits for it.
  const usage = accountUsage({ claude: () => claudeCode.weeklyUsage(claudePath), codex: () => codexWeeklyUsage(codexPath),
    antigravity: () => antigravityModels.usage() }, usageLog);
  app.get("/api/usage", async (c) => c.json(await usage.read()));

  // The + form's choices. A Codex model lists its own efforts; the top-level efforts are for the machine's default model.
  // Antigravity's are agy's entries split into models, each with its own efforts; none when agy cannot list them, so
  // + still starts in agy's own model. `last` is the model and effort of the agent's last start from the form.
  app.get("/api/choices/:agent{claude|codex|antigravity|opencode}", async (c) => {
    const agent = c.req.param("agent") as Agent;
    const common = { attachmentLimits: ATTACHMENT_LIMITS, last: lastModels.get(agent),
      permissionModes: MODES[agent].choices.map((mode) => ({ ...mode, ...(MODES[agent].skipsApprovals(mode.id) ? { skipsApprovals: true } : {}) })) };
    switch (agent) {
      case "claude": return c.json({ models: claudeCode.MODEL_CHOICES, efforts: claudeCode.EFFORT_LEVELS, permissionMode: MODES.claude.default, ...common });
      case "codex": {
        let models: CodexModel[];
        try { models = await codex.models(); }
        catch (error) { return c.json(failed("Codex's models could not be listed", error), 502); }
        return c.json({ models: models.map(({ id, label, efforts }) => ({ id, label, efforts })),
          efforts: (models.find((model) => model.default) ?? models[0])?.efforts ?? [], titlePrompt: TITLE_PROMPT, ...common });
      }
      case "antigravity": {
        const models = await antigravityModels.list().catch(() => []);
        return c.json({ models: catalogOf(models).models, efforts: [], permissionMode: MODES.antigravity.default, ...common });
      }
      // The models as last read, which starts nothing. It takes no files, so it has no limits for them.
      case "opencode": return c.json({ models: opencodeModels.kept()?.models ?? [], modelsAt: opencodeModels.kept()?.at, modelsOld: opencodeModels.kept()?.old, efforts: [], permissionMode: MODES.opencode.default, permissionModes: common.permissionModes, last: common.last });
      default: return noCase(agent);
    }
  });
  // The user's press on Load models. It starts this app's OpenCode server, again when that is at rest.
  app.post("/api/choices/opencode/models", async (c) => {
    try { const { at, models, old } = await opencodeModels.read(); return c.json({ models, modelsAt: at, modelsOld: old }); }
    catch (error) { return c.json(failed("OpenCode's models could not be listed", error), 502); }
  });

  const cursorNumber = (value = "") => /^(?:0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
  const transcriptCursor = (before: number | null) => before === null ? null : String(before);
  // A conversation's snapshot: its row, page and cursor as its agent in the agents table reads them, with what this
  // app knows of it.
  const CONVERSATION = "/api/conversations/:agent/:id";
  const isConversation = (agent: unknown, id: unknown) => typeof agent === "string" && Object.hasOwn(agentNames, agent)
    && isConversationId(agent as Agent, id);
  for (const path of [CONVERSATION, `${CONVERSATION}/*`]) app.use(path, async (c, next) => {
    if (!isConversation(c.req.param("agent"), c.req.param("id"))) return c.json({ error: "Not a conversation." }, 404);
    await next();
  });
  app.get(CONVERSATION, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id");
    let opened;
    try { opened = await agents[agent].read(id); }
    catch (error) {
      // Agent state that exists but cannot be read now is not an absent conversation.
      if (error instanceof Unreadable) return c.json({ error: error.message }, 502);
      throw error;
    }
    if (!opened) return c.json({ error: "This conversation has no transcript here." }, 404);
    const { listed, page } = opened, instead = await graph.insteadOf({ agent, id }, listed);
    // What its latest reply asks, which the line above an answer names to whoever gets it instead.
    const about = instead?.to && asksIn(opened, agentNames[agent]).asks.find(({ kind }) => kind === "reply")?.text;
    const place = placeIn(await workspaces.listed(), listed.folder), where = pathOf(listed.folder), files = mailbox.files(`${agent}:${id}`);
    // The agent's own fields first, so one named like a field below does not replace it.
    return c.json({ session: { ...page.own, ...page.waits,
      replyRevision: listed.replyRevision, conversation: { agent, id }, title: names.get(agent, id) || (listed.folder === assistantDir ? ASSISTANT : listed.title) || lastName(listed.folder),
      agent, agentName: agentNames[agent], ...(agent === "opencode" ? {} : { attachmentLimits: ATTACHMENT_LIMITS }),
      folder: where.folder, ...(where.device !== LOCAL_DEVICE ? { device: remote.view(where.device) } : {}), branch: place?.branch || "", ...(place ? { worktree: place.worktree, targetId: place.target.id, ...(place.hasGit === false ? { hasGit: false } : {}) } : {}),
      startedAt: listed.startedAt, status: listed.activity.status, ...(listed.activity.asking ? { asking: true } : {}), ...(listed.activity.held ? { held: true } : {}),
      ...(listed.activity.asked ? { asked: listed.activity.asked } : {}),
      ...(page.turnStartedAt ? { turnStartedAt: page.turnStartedAt } : {}), ...(page.contextUsed !== undefined ? { contextUsed: page.contextUsed } : {}),
      ...(page.cannotSend ? { cannotSend: page.cannotSend } : {}), ...(instead ? { instead: { ...instead, ...(about ? { about } : {}) } } : {}), model: page.model, effort: page.effort, permissionMode: page.permissionMode, choices: page.choices,
    }, blocks: page.blocks, before: transcriptCursor(opened.before), ...("unavailable" in files ? files.missing ? { files: [] } : { filesUnavailable: true } : { files }) });
  });

  app.get(`${CONVERSATION}/history`, async (c) => {
    const before = cursorNumber(c.req.query("before"));
    if (!(before > 0)) return c.json({ error: "Invalid history cursor." }, 400);
    const agent = c.req.param("agent") as Agent;
    try {
      const page = await agents[agent].history(c.req.param("id"), before);
      if (!page) return c.json({ error: "This conversation has no history at that position." }, 404);
      return c.json({ blocks: page.blocks, before: transcriptCursor(page.before) });
    } catch (error) {
      return c.json({ error: error instanceof Unreadable ? error.message : "Earlier messages could not be read from the transcript." }, 502);
    }
  });
  // A file that a reply links to, read when the user presses the link. The conversation decides the root, as a code
  // pane's (`worktreeRoot`); the page sends only a path under it. No refusal names a path.
  app.get(`${CONVERSATION}/file`, async (c) => {
    const path = c.req.query("path") ?? "";
    if (!relativePath(path)) return c.json({ error: "This is not a file in the session's folder." }, 400);
    try {
      const opened = await agents[c.req.param("agent") as Agent].read(c.req.param("id"));
      if (!opened) return c.json({ error: "This conversation has no transcript here." }, 404);
      const place = placeIn(await workspaces.listed(), opened.listed.folder);
      if (!place) return c.json({ error: "This session's folder is not in a workspace that shows." }, 404);
      const read = hostOf(place.target).viewerFile;
      if (!read) return c.json({ error: "Files on another device cannot be opened from a reply." }, 404);
      const checked = await worktreeRoot(place.target, place.worktree);
      if ("refused" in checked) return c.json({ error: checked.refused }, checked.status);
      const file = await read(checked.root, path)
        .catch(() => ({ refused: "There is no file here to open. It may have moved, or its path may go through a symbolic link." }));
      return "refused" in file ? c.json({ error: file.refused }, 404) : fileAnswer(c, file);
    } catch (error) {
      return c.json(error instanceof Unreadable ? { error: error.message } : failed("The file could not be opened", error), 502);
    }
  });
  // A resume may leave no transcript entry, and an accepted message may take time to appear.
  // Failure to update the sidebar must never turn a successful delivery into a failed send.
  function reopen(agent: Agent, id: string) {
    if (cleanup.days === null && cleanup.choice(agent, id)?.finishedAtByte === undefined) return;
    try { cleanup.set(agent, id); }
    catch { console.warn("The session reopened but its sidebar status could not be saved."); }
  }
  // The user's Resume: a stopped Claude Code conversation runs again without a prompt, so other agents' and later
  // messages can reach it. A conversation Claude Code lists as running is left as it is. `clearStaleClaim`: the
  // user's second press, after the screen offered to clear a stale record.
  app.post(`${CONVERSATION}/resume`, async (c) => {
    if (c.req.param("agent") !== "claude") return c.json({ error: "Only a Claude Code conversation resumes here." }, 400);
    const { clearStaleClaim } = await body(c);
    if (clearStaleClaim !== undefined && clearStaleClaim !== true) return c.json({ error: "Expected a confirmation." }, 400);
    try {
      const result = await claudeConversations.resume(c.req.param("id")!, clearStaleClaim === true);
      if (result.kind === "missing") return c.json({ error: "This conversation has no transcript here." }, 404);
      return c.json({ ok: true });
    } catch (error) {
      return staleClaim(c, "The conversation was not resumed", error) ?? c.json(failed("The conversation was not resumed", error), 502);
    }
  });
  // One update stream per shown screen, so HTTP/1.1's six connections per host stay free for the screens' requests.
  // It opens with {type: "ready", streamId}, then carries `conversation-changed` for the conversation the screen
  // follows, `graph-changed` after the mailbox or the page assistant changed, for a screen that shows the graph, and `away` with the id of an
  // absence whose recap no screen has opened yet. A screen reads again what it shows on `ready` (unless its first reads are still being answered).
  type Followed = { agent: Agent; id: string };
  const updateStreams = new Map<string, (conversation: Followed | undefined, graph: boolean) => Promise<unknown>>();
  const watch = ({ agent, id }: Followed, onChange: () => void) => agents[agent].watch(id, onChange);
  app.get("/api/events", (c) => streamSSE(c, async (stream) => {
    const streamId = randomUUID();
    const send = (event: object) => stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {});
    // The followed conversation refreshes when its watch starts, when its transcript changes, when its Claude Code
    // job's saved model or effort changes, and when what this app holds for it live changes: a tool permission request
    // held for the screen, Codex's status and approvals, or a generated Codex title saved here.
    const following = createFollow(watch, () => { void send({ type: "conversation-changed" }); });
    // Several messages at once are one change.
    let pending: NodeJS.Timeout | undefined, showsGraph = false;
    const graphChanged = () => { pending ??= setTimeout(() => { pending = undefined; void send({ type: "graph-changed" }); }, 250); };
    const watching = createFollow<true>((_, onChange) => mailbox.watch(onChange), graphChanged);
    const assistantChanged = () => { if (showsGraph) graphChanged(); };
    assistantWatchers.add(assistantChanged);
    // The stream stays open until the screen closes it. A comment line every 25 seconds makes a screen that left
    // without closing it fail a write, which closes it, and keeps a proxy's idle timeout from cutting a quiet stream.
    const closed = new Promise<void>((done) => stream.onAbort(done));
    const alive = setInterval(() => { void stream.write(": keep-alive\n\n").catch(() => {}); }, 25_000);
    updateStreams.set(streamId, (conversation, graph) => {
      const changed = graph !== showsGraph;
      showsGraph = graph;
      return Promise.all([following.follow(conversation), changed ? watching.follow(graph || undefined) : undefined]);
    });
    let left = () => {};
    try {
      await send({ type: "ready", streamId });
      left = visits.opened((id) => { void send({ type: "away", id }); });
      await closed;
    } finally {
      left();
      assistantWatchers.delete(assistantChanged);
      clearInterval(alive);
      updateStreams.delete(streamId);
      await Promise.all([following.close(), watching.close()]);
      clearTimeout(pending);
    }
  }));
  // The conversation, {agent, id}, whose changes the screen's update stream carries from now on; without one, none.
  // `graph: true` adds the graph's.
  app.post("/api/events/:streamId/follow", async (c) => {
    const follow = updateStreams.get(c.req.param("streamId"));
    if (!follow) return c.json({ error: "This update stream has closed." }, 404);
    const { agent, id, graph } = await body(c);
    if (graph !== undefined && typeof graph !== "boolean") return c.json({ error: "Expected whether the graph shows." }, 400);
    if ((agent !== undefined || id !== undefined) && !isConversation(agent, id)) return c.json({ error: "Not a conversation." }, 400);
    if (agent !== undefined) await userAt({ agent: agent as Agent, id: id as string });
    await follow(agent === undefined ? undefined : { agent: agent as Agent, id: id as string }, graph === true);
    return c.json({ ok: true });
  });

  // The screen supplies bytes and names. The agent adapter supplies the paths.
  function message(c: Context, input: Record<string, unknown>): Response | { text: string; files: MessageFile[] } {
    const text = typed(input.text);
    // A page from before 8 December 2026 sends one `file`, and would otherwise send its caption without it. Such a page
    // does not reload by itself while it holds a file. Keep this: the user asked for the warning on 2026-12-31.
    if (input.file !== undefined)
      return c.json({ error: "This page is out of date, and nothing was sent. Reload the page, then write your message and attach the file again." }, 400);
    if (input.files === undefined || (Array.isArray(input.files) && !input.files.length))
      return text ? { text, files: [] } : c.json({ error: "The message is empty." }, 400);
    if (input.text !== undefined && typeof input.text !== "string") return c.json({ error: "The caption must be text." }, 400);
    if (!Array.isArray(input.files) || input.files.length > ATTACHMENT_LIMITS.files)
      return c.json({ error: `Attach up to ${ATTACHMENT_LIMITS.files} files.` }, 400);
    const files: MessageFile[] = [];
    let total = 0, media = 0;
    for (const file of input.files) {
      const { filename, mimeType, content } = (file ?? {}) as Partial<MessageFile>;
      if (typeof filename !== "string" || !filename.trim() || filename.length > 255 || /[\/\\\x00-\x1f\x7f]/.test(filename)
        || filename === "." || filename === ".." || typeof mimeType !== "string" || mimeType.length > 255
        || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mimeType))
        return c.json({ error: "Invalid attachment name or file type." }, 400);
      const size = typeof content === "string" ? Buffer.byteLength(content, "base64") : 0;
      total += size;
      if (size > ATTACHMENT_LIMITS.documentBytes || total > ATTACHMENT_LIMITS.messageBytes)
        return c.json({ error: "Attach documents of 32 MiB or less, 100 MiB in all including media." }, 413);
      if (isMedia(mimeType)) {
        media += size;
        if (size > ATTACHMENT_LIMITS.fileBytes || media > ATTACHMENT_LIMITS.mediaBytes)
          return c.json({ error: "Attach images, audio and video of 8 MiB or less, 32 MiB in all." }, 413);
      }
      if (typeof content !== "string" || !content.length || content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content))
        return c.json({ error: "A file is empty or its contents are invalid." }, 400);
      files.push({ filename, mimeType, content, size });
    }
    return { text: text ?? "", files };
  }

  /** How a send ended. `refused`: the conversation has nothing of it. `unconfirmed`: it may have it, so it is not sent again unasked.
      `why` names the refusals the user can act on: the question was answered already, or a stale record is in the way. */
  type Delivery = { kind: "sent"; answer: object } | { kind: "queued" }
    | { kind: "refused" | "unconfirmed"; reason: string; why?: "question-closed" | "stale-claim" | "cannot-continue" };
  type Outgoing = { text: string; files: MessageFile[]; requestId: string; answerTo?: string; resume?: ResumeRule; clearStaleClaim?: boolean; wanted?: () => boolean }; // `wanted`: false right before it is written sends nothing
  // Sends a checked message to its conversation. `delivered` is called once the agent has it, which for Antigravity can
  // be after the answer to this request: for one that waits in its queue, or that agy confirms late.
  async function deliverTo(agent: Agent, id: string, message: Outgoing, delivered: () => void = () => {}): Promise<Delivery> {
    const { text, files, requestId } = message;
    // Codex, agy and OpenCode say whether they took a message, which is never sent twice: an unclear one asks the user to check
    // first, and every failure keeps the draft.
    const confirmed = (method: "codex" | "antigravity" | "opencode", send: () => Promise<void | "queued">) => withSendLog(id, async (receipt): Promise<Delivery> => {
      try {
        receipt.method = method;
        receipt.resultingSessionId = id;
        receipt.outcome = "unconfirmed";
        if (await send() === "queued") {
          receipt.outcome = "queued";
          return { kind: "queued" };
        }
        receipt.outcome = "sent";
        delivered();
        if (method !== "antigravity") reopen(agent, id);
        return { kind: "sent", answer: {} };
      } catch (error) {
        if (error instanceof RpcUnconfirmed) return { kind: "unconfirmed", reason: unconfirmed(agent, error) };
        receipt.outcome = "refused";
        return { kind: "refused", reason: failure(files.length ? "Attachment send failed" : "The message was not sent", error) };
      }
    });
    switch (agent) {
      case "codex":
        return confirmed("codex", () => codexConversations.send(id, { text, files, requestId, wanted: message.wanted }));
      case "antigravity":
        return confirmed("antigravity", () => antigravityConversations.send(id, { text, files, requestId, onSent: () => reopen(agent, id), onDelivered: delivered }));
      case "opencode":
        return confirmed("opencode", () => opencodeConversations.send(id, { text, requestId }));
      case "claude":
        try {
          const result = await claudeConversations.send(id, requestId, message);
          if (result.kind === "accepted") { delivered(); return { kind: "sent", answer: result.delivery }; }
          return result.kind === "unconfirmed" ? { kind: "unconfirmed", reason: result.reason } : { kind: "refused", reason: result.reason, why: "question-closed" };
        } catch (error) {
          return { kind: "refused", reason: failure("The message was not sent", error), ...(error instanceof StaleClaim ? { why: "stale-claim" } : error instanceof claudeCode.CannotContinue ? { why: "cannot-continue" } : {}) };
        }
      default: return noCase(agent);
    }
  }
  // The fields of a send only its agent takes, checked; or why the send is refused.
  function sendOptions(agent: Agent, text: string, files: MessageFile[], input: Record<string, unknown>): Pick<Outgoing, "answerTo" | "resume" | "clearStaleClaim"> | { refused: string } {
    const { answerTo, resume, clearStaleClaim } = input;
    switch (agent) {
      case "codex": return {};
      case "antigravity":
        if (answerTo !== undefined || resume !== undefined || clearStaleClaim !== undefined)
          return { refused: "Antigravity messages cannot answer a question or request a resume." };
        return agyCommand(agent, text) ? { refused: `${AGY_COMMAND}.` } : {};
      case "opencode":
        if (answerTo !== undefined || resume !== undefined || clearStaleClaim !== undefined)
          return { refused: "OpenCode messages cannot answer a question or request a resume." };
        return files.length ? { refused: NO_FILES } : {};
      case "claude":
        if (answerTo !== undefined && (typeof answerTo !== "string" || !/^[0-9a-f]{64}$/.test(answerTo))) return { refused: "Invalid question." };
        if (files.length && answerTo) return { refused: "Send attachments as a follow-up to Claude Code." };
        // Resume and send: only the user's send to a stopped conversation, never as a reply to a question.
        if (resume !== undefined && (resume !== true || answerTo !== undefined)) return { refused: "Resume only to send a new message." };
        if (clearStaleClaim !== undefined && (clearStaleClaim !== true || resume !== true)) return { refused: "Clear a stale record only to resume." };
        // Claude Code takes commands only in a terminal; its daemon skips them.
        if (/^[/!]/.test(text.trimStart())) return { refused: "Type commands in its terminal." };
        return { answerTo, resume: resume ? "first" : "never", clearStaleClaim: clearStaleClaim === true };
      default: return noCase(agent);
    }
  }
  app.post(`${CONVERSATION}/messages`, async (c) => {
    const input = await body(c), id = c.req.param("id")!, requestId = input.requestId;
    if (oversized(input)) return c.json({ error: "The request is too large." }, 413);
    const parsed = message(c, input);
    if (parsed instanceof Response) return parsed;
    const { text, files } = parsed;
    if (typeof requestId !== "string") return c.json({ error: "Expected a requestId." }, 400);
    const agent = c.req.param("agent") as Agent;
    const options = sendOptions(agent, text, files, input);
    if ("refused" in options) return c.json({ error: options.refused }, 400);
    // The session the words are for, where that cannot get them and this one, its project's orchestrator, does.
    const { meantFor } = input, to = { agent, id };
    if (meantFor !== undefined && (!isSide(meantFor) || !meantFor.includes(":") || meantFor.startsWith("orchestrator:") || input.answerTo !== undefined)) return c.json({ error: "Not a session." }, 400);
    // The reply of that session which the words answer, as the message box showed it. Only the other session's getting them settles it.
    const { asked } = input;
    if (asked !== undefined && (typeof asked !== "string" || !asked || asked.length > QUESTION_LENGTH || meantFor === undefined || input.decision !== undefined || input.projectAsk !== undefined)) return c.json({ error: "Invalid question." }, 400);
    const meant = meantFor === undefined ? to : conversationOf(meantFor as Side);
    // An answer to a reply is the same decision here and on its card in For you (`reply`, for-you.ts).
    const decided = asked === undefined ? input.decision : `${sideOf(meant)}:${asked}`;
    // Only this app's record says that another session got the answer to a reply, so without it a second one could go, to either.
    const toReply = asked !== undefined || typeof decided === "string" && decided.startsWith(`${sideOf(meant)}:`) && !decided.startsWith(`${sideOf(meant)}:stopped:`);
    if (toReply && dismissed.unreadable) return c.json({ error: `${dismissed.unreadable}. Nothing was sent.` }, 502);
    const words = { meant: sideOf(meant), to: sideOf(to), text, ...(isDecision(decided) ? { decision: decided } : {}) };
    let instead: Instead | undefined;
    const send = async (request: string, delivered: () => void = () => {}): Promise<Delivery> => {
      const deliver = (there: () => void) => deliverTo(agent, id, { text, files, requestId: request, ...options }, there);
      if (input.projectAsk !== undefined) return deliver(delivered); // the ask keeps what may have arrived (project-asks.ts)
      const sent = await oneReceiver.send(words, request, (over) => deliver(() => { over(); delivered(); }));
      switch (sent) {
        case "elsewhere": return { kind: "refused", why: "question-closed", reason: "An earlier try may have reached another session, so this did not go to a second one. Look in the chats first" };
        case "unsaved": return { kind: "refused", reason: "The app could not save its record of this message, so nothing was sent" };
        case "unreadable": return { kind: "refused", reason: "The app could not read its record of messages that may have arrived, so nothing was sent. Repair or remove message-tries.json in this app’s data folder, then send again" };
        default: return sent;
      }
    };
    // Who gets the words is decided again at the send. For a decision in For you its list says it (forYou.answer).
    // An answer to a session's own form is only for that session, which refuses it itself when nothing runs it.
    if (input.answerTo === undefined && (input.decision === undefined || String(input.decision).startsWith("asked:"))) {
      const found = await agents[meant.agent].read(meant.id).catch(() => undefined);
      instead = found && await graph.insteadOf(meant, found.listed);
      const gets = instead ? instead.to?.conversation : meant;
      if (gets?.agent !== agent || gets.id !== id) return c.json({ error: meantFor === undefined ? `This session cannot get messages now, because ${WHY_NOT[instead?.why ?? "folder-gone"]}. Nothing was sent.`
        : "Who can get this message has changed. Nothing was sent. Look at it again, then send." }, 409);
    }
    // `more`: what the answer also says, whatever became of the message.
    const answer = async (sent: Delivery, more: object = {}) => {
      if (sent.kind === "sent" || sent.kind === "queued") await userAt(meant);
      if (sent.kind === "sent") return c.json({ ...sent.answer, ...more });
      if (sent.kind === "queued") return c.json({ status: "queued", ...more });
      return c.json({ error: `${sent.reason}.`, ...(sent.why === "stale-claim" ? { staleClaim: true } : {}), ...(sent.kind === "unconfirmed" ? { unconfirmed: true } : {}), ...more }, sent.why && sent.why !== "cannot-continue" ? 409 : 502);
    };
    const decision = input.decision;
    if (input.projectAsk !== undefined) {
      const { step, ...press } = askPress(input.projectAsk, `${meant.agent}:${meant.id}`) ?? {};
      if (!step || !SENDS.includes(step as AskStep) || files.length || decision !== undefined || input.answerTo !== undefined) return c.json({ error: "Invalid ask of another project." }, 400);
      const pressed = await asks.press(press as AskPress, step as AskStep, `${agent}:${id}`, send, !!instead);
      return "refused" in pressed ? askRefused(c, pressed) : answer(pressed.sent, { ask: pressed.ask });
    }
    if (decision === undefined) return answer(await send(requestId, asked === undefined ? undefined : () => setAsideAfter(meant, asked)));
    // The user's answer to a decision in For you: a message as any other, which goes only while the decision still stands.
    if (!isDecision(decision) || input.answerTo !== undefined) return c.json({ error: "Not a decision." }, 400);
    // Or the message the page assistant wrote for this session, as the user left it.
    if (decision.startsWith("asked:")) {
      const offered = await assistant.sendMessage(decision.slice("asked:".length), meant, async () => { const sent = await send(requestId); return { sent, ...(sent.kind === "refused" ? {} : { how: sent.kind === "unconfirmed" ? "unknown" as const : "sent" as const }) }; }, instead?.to?.title);
      return "refused" in offered ? c.json({ error: "This message was sent or discarded already, or its session changed." }, 409) : answer(offered.sent);
    }
    const answered = await forYou.answer(decision, meant, requestId, (delivered) => send(requestId, delivered), to);
    return "refused" in answered ? notAnswered(c, answered.refused) : answer(answered.sent);
  });
  const askRefused = (c: Context, { refused, why, askedBefore }: AskRefusal) => c.json({ error: refused, ...(askedBefore !== undefined ? { askedBefore } : {}) }, why === "unreadable" ? 502 : why === "unsaved" ? 500 : 409);
  /** The press on an ask of another project that a request holds, with its `step`, if it has the form of one. The message
      to that project's orchestrator goes to another conversation than the asking one, so it names that (`session`). */
  function askPress(value: unknown, to: string): (AskPress & { step?: unknown }) | undefined {
    if (!value || typeof value !== "object") return;
    const { id, rev, step, session = to, own } = value as Record<string, any>;
    if (typeof id !== "string" || !/^[0-9a-f-]{36,64}$/.test(id) || !Number.isSafeInteger(rev) || !isSide(session) || session.startsWith("orchestrator:")) return;
    if (own === undefined) return { id, rev, step, session };
    const why = typed(own?.why)?.trim();
    if (!UUID.test(id) || typeof own.project !== "string" || !why || why.length > WHY_LENGTH) return;
    return { id, rev, step, session, own: { project: own.project, why } };
  }
  // What the message box can ask of other projects, read when the user opens it; and what they say of an ask without a
  // message: that one of unknown outcome arrived or did not, or that the ask is over.
  app.get(`${CONVERSATION}/asks`, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id")!;
    try {
      const found = await agents[agent].read(id);
      if (!found) return c.json({ error: "This conversation has no transcript here." }, 404);
      const choices = await graph.askChoices(`${agent}:${id}`, found.listed.folder);
      return "unavailable" in choices ? c.json({ error: choices.unavailable }, 502) : c.json(choices);
    } catch (error) { return c.json(failed("The projects could not be read", error), 502); }
  });
  app.post(`${CONVERSATION}/asks`, async (c) => {
    const { action, ...input } = await body(c), press = askPress({ ...input, session: undefined }, `${c.req.param("agent")}:${c.req.param("id")}`);
    if (!press || press.own || !SETTLES.includes(action as Settle)) return c.json({ error: "Invalid ask of another project." }, 400);
    const refused = await asks.settle(press, action as Settle);
    return refused ? askRefused(c, refused) : c.json({ ok: true });
  });
  // The user's choice for a halted session in the graph: `later`, off their list until the next day, or `closed`, off
  // the graph. It changes nothing in the session. `replyRevision` is the reply they saw, so a newer one ends it.
  app.post(`${CONVERSATION}/graph`, async (c) => {
    const { choice, replyRevision } = await body(c);
    if ((choice !== "later" && choice !== "closed") || !Number.isSafeInteger(replyRevision) || (replyRevision as number) < 0)
      return c.json({ error: "Expected later or closed, and the session’s last reply." }, 400);
    try { graphChoices.set(c.req.param("agent") as Agent, c.req.param("id")!, { choice, at: Date.now(), replyRevision: replyRevision as number }); }
    catch (error) { return unsaved(c, "The choice could not be saved.", error); }
    return c.json({ ok: true });
  });
  // Not waiting: the user says what a conversation asked, as its sidebar row or header showed it (`asked`), no longer
  // needs them. `asks` (agent-shared.ts) compares it with what the conversation asks at each read, so a stale one sets
  // nothing aside and a new question waits again.
  app.post(`${CONVERSATION}/not-waiting`, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id")!, { asked } = await body(c);
    if (typeof asked !== "string" || !asked || asked.length > QUESTION_LENGTH) return c.json({ error: "Invalid question." }, 400);
    try { dismissed.set(agent, id, asked); }
    catch (error) { return unsaved(c, "The choice could not be saved.", error); }
    void orchestrators.check(); // a handover may have waited for the answer
    return c.json({ ok: true });
  });
  app.post(`${CONVERSATION}/finish`, async (c) => {
    const agent = c.req.param("agent") as Agent, id = c.req.param("id")!;
    const { finished, lastUsedAt, questions: about = [] } = await body(c);
    if (typeof finished !== "boolean" || typeof lastUsedAt !== "number" || !Number.isFinite(lastUsedAt))
      return c.json({ error: "Expected a finish choice and the session’s last write time." }, 400);
    // The session's open mailbox questions the user finishes it without answering, which would keep it in the graph.
    if (!Array.isArray(about) || about.length > 100 || !about.every((question) => typeof question === "string" && UUID.test(question)))
      return c.json({ error: "Not the session’s questions." }, 400);
    // Taking a finish back starts with its questions, also when the session wrote since, which ended the finish by itself.
    if (!finished) try { questions.putBack(about); } catch (error) { return unsaved(c, "The questions could not be put back.", error); }
    const { candidates, warning } = await agents[agent].candidates();
    if (warning) return c.json({ error: warning }, 502);
    const candidate = candidates.find((entry) => entry.id === id);
    const current = await candidate?.look(() => true);
    if (!current) return c.json({ error: "This session could not be found." }, 404);
    if (current.row.lastWriteAt !== lastUsedAt || !canFinish(current.row.activity) || !current.messages)
      return c.json({ error: "The session changed or is busy. Check the session and try again." }, 409);
    try {
      // Both or neither: a session finished with its question open stays in the graph.
      const kept = finished && questions.setAside(about, { agent, id });
      if (kept) return notAnswered(c, kept.refused);
      try { cleanup.set(agent, id, finished ? current.messages.end : undefined); }
      catch (error) { if (finished) questions.putBack(about); throw error; }
    } catch (error) { return unsaved(c, "The session’s finish status could not be saved.", error); }
    return c.json({ ok: true });
  });
  app.post(`${CONVERSATION}/pin`, async (c) => {
    const { pinned } = await body(c);
    if (typeof pinned !== "boolean") return c.json({ error: "Expected a pin state." }, 400);
    try { pins.set(c.req.param("agent") as Agent, c.req.param("id")!, pinned); }
    catch (error) { return unsaved(c, "The conversation pin could not be saved.", error); }
    return c.json({ ok: true });
  });
  app.post(`${CONVERSATION}/rename`, async (c) => {
    const title = singleLineName((await body(c)).title);
    if (!title) return c.json({ error: nameRule }, 400);
    try { names.set(c.req.param("agent") as Agent, c.req.param("id")!, title); }
    catch (error) { return unsaved(c, "The conversation name could not be saved.", error); }
    return c.json({ ok: true });
  });
  // Identifiers and this app's own phrases only: what became of the user's answer to a request agy holds open, since
  // an answer agy never got leaves nothing else behind.
  const logAgyAnswer = (conversationId: string, answer: string, outcome: "done" | "gone" | { refused: string } | { unreadable: string }) =>
    console.info(JSON.stringify({ event: "antigravity-answer", at: new Date().toISOString(), conversationId, answer,
      outcome: typeof outcome === "string" ? outcome : "refused" in outcome ? `refused: ${outcome.refused}` : "unreadable" }));
  app.post(`${CONVERSATION}/questions/:requestId`, async (c) => {
    const agent = c.req.param("agent") as Agent;
    if (agent === "claude") return c.json({ error: "A Claude Code conversation asks no follow-up questions." }, 400);
    const input = await body(c), text = typed(input.text);
    const dismiss = input.dismiss === true && input.text === undefined;
    const id = c.req.param("id")!, requestId = c.req.param("requestId");
    if (!dismiss && (!text || input.dismiss !== undefined)) {
      if (agent === "antigravity") logAgyAnswer(id, "reply", { refused: "no reply or dismiss" });
      return c.json({ error: "Enter a reply or dismiss the question." }, 400);
    }
    const gone = () => c.json({ error: "This question is no longer available." }, 409);
    switch (agent) {
      case "codex":
        try {
          // A Codex follow-up question still open in its rollout. Dismissing it only sets it aside here; a reply is a
          // message in Codex's own reply form, which never interrupts the turn.
          const answered = await codexConversations.answerFollowUp(id, requestId, dismiss ? { dismiss: true } : { text: text! });
          return answered === "done" ? c.json({ ok: true }) : gone();
        } catch (error) { return c.json(error instanceof RpcUnconfirmed ? { error: `${unconfirmed(agent, error)}.` } : failed("The question could not be updated", error), 502); }
      case "antigravity": {
        // A question agy asks this app's process: the user's reply, or Dismiss, which declines it.
        const answered = UUID.test(requestId) ? antigravity.reply(id, requestId, dismiss ? { decline: true } : { text: text! }) : "gone";
        logAgyAnswer(id, dismiss ? "decline" : "reply", answered);
        if (answered === "gone") return gone();
        return answered === "done" ? c.json({ ok: true }) : c.json({ error: `${answered.refused}.` }, 409);
      }
      // A question OpenCode asks through this app's server. Dismiss declines it, with the others it came with.
      case "opencode":
        try {
          const answered = await opencode.reply(id, requestId, dismiss ? { decline: true } : { text: text! });
          return answered === "done" ? c.json({ ok: true }) : answered === "gone" ? gone() : c.json({ error: `${answered.refused}.` }, 409);
        } catch (error) { return c.json(unsure("The question could not be updated", error), 502); }
      default: return noCase(agent);
    }
  });
  app.post(`${CONVERSATION}/approvals/:requestId`, async (c) => {
    const { decision } = await body(c), requestId = c.req.param("requestId"), id = c.req.param("id")!;
    const agent = c.req.param("agent") as Agent;
    // Approve or Deny of a request this app holds for the agent, which `answer` finds by its id.
    type Outcome = "done" | "gone" | { unreadable: string };
    const held = async (answer: (decision: "approve" | "deny") => Outcome | Promise<Outcome>) => {
      if (decision !== "approve" && decision !== "deny") return c.json({ error: "Expected approve or deny." }, 400);
      const outcome = await answer(decision);
      if (outcome === "gone") return c.json({ error: "This approval is no longer waiting." }, 409);
      if (outcome !== "done") return c.json({ error: `This approval can only be denied here: ${outcome.unreadable}` }, 409);
      return c.json({ ok: true });
    };
    switch (agent) {
      // A tool permission request that a Claude Code background session holds for this screen.
      case "claude": {
        if (decision !== "approve" && decision !== "deny" && decision !== "always" || !UUID.test(requestId))
          return c.json({ error: "Expected approve, always or deny." }, 400);
        const outcome = claudePermissions.answer(id, requestId, decision);
        if (outcome === "gone") return c.json({ error: "This approval is no longer waiting." }, 409);
        if (outcome === "no-rule") return c.json({ error: "Claude Code offered no rule to always allow." }, 409);
        claudeCode.forgetList();
        return c.json({ ok: true });
      }
      // An approval Codex asked this app's connection, or agy asked this app's process, under an id of this app's.
      case "codex": return held((decision) => UUID.test(requestId) ? codex.answer(id, requestId, decision) : "gone");
      case "antigravity": return held((decision) => {
        if (!UUID.test(requestId)) return "gone";
        const outcome = antigravity.answer(id, requestId, decision);
        logAgyAnswer(id, decision, outcome);
        return outcome;
      });
      // One OpenCode asks through this app's server, under OpenCode's own id.
      case "opencode":
        try { return await held((decision) => opencode.answer(id, requestId, decision)); }
        catch (error) { return c.json(unsure("The approval could not be answered", error), 502); }
      default: return noCase(agent);
    }
  });
  app.post(`${CONVERSATION}/withdraw`, async (c) => {
    const { requestId } = await body(c);
    const agent = c.req.param("agent"), id = c.req.param("id")!;
    if ((agent !== "antigravity" && agent !== "opencode") || typeof requestId !== "string")
      return c.json({ error: "Expected the ID of a message that waits in Antigravity or OpenCode." }, 400);
    if (agent === "opencode") {
      try { return opencodeConversations.queue.remove(id, requestId) ? c.json({ ok: true }) : c.json({ error: "This message is on its way, or no longer waits." }, 409); }
      catch (error) { return c.json(failed("The message could not be removed", error), 500); }
    }
    const taken = antigravity.withdraw(id, requestId);
    if (taken === "unwritten") oneReceiver.withdrawn(sideOf({ agent: "antigravity", id }), requestId);
    return taken ? c.json({ ok: true }) : c.json({ error: "This message is no longer waiting." }, 409);
  });
  // The messages other sessions sent to an OpenCode conversation wait until the user lets them go on, or go on.
  app.post(`${CONVERSATION}/queue`, async (c) => {
    const { hold } = await body(c), id = c.req.param("id")!;
    if (c.req.param("agent") !== "opencode" || typeof hold !== "boolean") return c.json({ error: "Choose whether the messages to an OpenCode session wait." }, 400);
    try { if (hold) opencodeConversations.queue.hold(id); else opencodeConversations.queue.goOn(id); }
    catch (error) { return c.json(failed("The choice could not be saved", error), 500); }
    return c.json({ ok: true });
  });
  // A conversation's run stops (a Claude Code background session, Codex's turn, or the turn this app's agy process
  // runs) and the conversation stays.
  async function stopSession(agent: Agent, id: string): Promise<void> {
    switch (agent) {
      case "claude": await claudeConversations.stop(id); return;
      case "codex": return codex.stop(id);
      case "antigravity": return antigravity.stop(id);
      case "opencode": {
        let unheld: unknown;
        try { opencodeConversations.queue.hold(id); } catch (error) { unheld = error; } // else the next message would start a turn at once
        if (await opencode.stop(id) === "idle") throw new Error("nothing that this app started runs in it");
        if (unheld) throw new Error("it was stopped, but the messages that wait for it could not be held and may start it again");
        return;
      }
      default: return noCase(agent);
    }
  }
  // With `caller`, another app of the user's stops one it started, while a target
  // still lists that app.
  app.post(`${CONVERSATION}/stop`, async (c) => {
    const { caller } = await body(c), agent = c.req.param("agent") as Agent, id = c.req.param("id")!;
    if (caller !== undefined) {
      if (typeof caller !== "string" || !targets.some((target) => target.startApps?.includes(caller)))
        return c.json({ error: "No workspace lists this app in startApps." }, 400);
      if (appStarts.unreadable) return c.json({ error: `${appStarts.unreadable}. Nothing was stopped.` }, 500);
      if (appStarts.get(agent, id) !== caller) return c.json({ error: "This app did not start this session." }, 400);
    }
    try { await stopSession(agent, id); return c.json({ ok: true }); }
    catch (error) { return c.json((agent === "opencode" ? unsure : failed)("The session was not stopped", error), 502); }
  });
  app.post(`${CONVERSATION}/settings`, async (c) => {
    const input = await body(c);
    const agent = c.req.param("agent") as Agent, id = c.req.param("id")!;
    // Antigravity only: a model of null means this app stops choosing one, and agy keeps the conversation's current
    // model. It is taken here, before the shared check, which takes text only, and it skips agy's list: it is the way
    // out when agy refuses the recorded model and cannot list its models.
    const ownModel = agent === "antigravity" && input.model === null;
    // OpenCode only: an effort of null is the model's default.
    const ownEffort = agent === "opencode" && input.effort === null;
    const settings = chosen({ ...input, ...(ownModel ? { model: undefined } : {}), ...(ownEffort ? { effort: undefined } : {}) }, ["model", "effort", "permissionMode"]);
    if (!settings) return c.json({ error: "Not a model, effort or permission mode." }, 400);
    switch (agent) {
      case "claude": {
        const { model, effort, permissionMode } = settings;
        if (permissionMode !== undefined || (model === undefined) === (effort === undefined)
          || model !== undefined && !PICKER_MODELS.some((option) => option.id === model)
          || effort !== undefined && !claudeCode.EFFORT_LEVELS.includes(effort))
          return c.json({ error: "Choose a Claude Code model or effort level." }, 400);
        try {
          const result = await claudeConversations.setSetting(id, model !== undefined ? { model } : { effort: effort! });
          if (result.kind === "missing") return c.json({ error: "This conversation has no transcript here." }, 404);
          if (result.kind === "unavailable") return c.json({ error: result.reason }, 409);
          return c.json({ ok: true });
        } catch (error) { return staleClaim(c, "The setting was not changed", error) ?? c.json(failed("The setting was not changed", error), 502); }
      }
      case "codex":
        if (settings.permissionMode !== undefined && !isCodexMode(settings.permissionMode)) return c.json({ error: "Not one of Codex's permission modes." }, 400);
        try {
          await codexConversations.setSettings(id, { ...settings, permissionMode: settings.permissionMode as CodexMode | undefined });
          return c.json({ ok: true });
        } catch (error) { return c.json(failed("The setting was not changed", error), 502); }
      case "antigravity": {
        // One change at a time: a model from agy's list, null (stop choosing; never checked against the list), an effort
        // of the recorded model, or one of agy's modes. A model or effort becomes one of agy's entries.
        const { effort, permissionMode } = settings, model = ownModel ? null : settings.model;
        if ([model, effort, permissionMode].filter((value) => value !== undefined).length !== 1)
          return c.json({ error: "Choose an Antigravity model, effort or permission mode." }, 400);
        if (permissionMode !== undefined && !isAgyMode(permissionMode)) return c.json({ error: "Not one of Antigravity's permission modes." }, 400);
        let change: AgySettingsChange = permissionMode !== undefined ? { mode: permissionMode as AgyMode } : { model: null };
        if (typeof model === "string" || effort !== undefined) {
          const catalog = await agyCatalog();
          if ("refused" in catalog) return refusedChoice(c, catalog);
          if (antigravity.unreadable) return c.json(failed("The setting was not changed", new Error(antigravity.unreadable)), 409);
          // agy's entry for the model or effort (`choose`), worked out from the entry the next prompt runs with now.
          const recorded = antigravity.next(id).model, pick = catalog.choose({ model: settings.model, effort }, recorded);
          if ("refused" in pick) return c.json({ error: `${pick.refused}.` }, 400);
          change = { model: pick.entry, over: recorded };
        }
        try {
          const result = await antigravityConversations.setSettings(id, change);
          if (result === "missing") return c.json({ error: "This conversation has no transcript here." }, 404);
          // A refused change: a flip of Always proceed while a turn runs or a request is held, or a model changed meanwhile.
          if (result !== "done") return c.json(failed("The setting was not changed", new Error(result.refused)), 409);
          return c.json({ ok: true });
        } catch (error) {
          // A record that could not be saved.
          return c.json(failed("The setting was not changed", error), 502);
        }
      }
      case "opencode": {
        const { model, effort, permissionMode } = settings;
        if ([model, ownEffort ? null : effort, permissionMode].filter((value) => value !== undefined).length !== 1)
          return c.json({ error: "Choose an OpenCode model, effort or permission mode." }, 400);
        if (permissionMode !== undefined && !isOpencodeMode(permissionMode)) return c.json({ error: "Not one of OpenCode's permission modes." }, 400);
        try {
          const next = opencode.next(id);
          if (!next) return c.json({ error: "This conversation has no transcript here." }, 404);
          if ((model ?? effort) !== undefined && !opencodeModel(model ?? next.model, effort)) return c.json({ error: `${NOT_OFFERED}.` }, 400);
          // A new model keeps the effort when it has it.
          const result = opencodeConversations.setSettings(id, permissionMode !== undefined ? { mode: permissionMode }
            : model !== undefined ? { model, effort: next.effort !== undefined && opencodeModel(model, next.effort) ? next.effort : undefined } : { effort });
          if (result === "missing") return c.json({ error: "This conversation has no transcript here." }, 404);
          if (result !== "done") return c.json(failed("The setting was not changed", new Error(result.refused)), 409);
          return c.json({ ok: true });
        } catch (error) { return c.json(failed("The setting was not changed", error), 502); }
      }
      default: return noCase(agent);
    }
  });

  // An orchestrator's saved choices as its start takes them now. They are used hours later and without the form, so what
  // the agent's own list or levels do not have is refused here, for all of them. Claude Code's model is any name, as in +;
  // Codex's list, when it cannot be read, refuses nothing.
  async function asSaved(agent: Agent, choice: SessionSettings): Promise<SessionSettings | Refused> {
    const { model, effort } = choice;
    if (agent === "claude" && effort !== undefined && !claudeCode.EFFORT_LEVELS.includes(effort)) return { refused: "Not one of Claude Code's effort levels", why: "choice" };
    if (agent === "codex" && (model !== undefined || effort !== undefined)) {
      const models = await codex.models().catch((): CodexModel[] => []), chosen = model === undefined ? models.find((entry) => entry.default) ?? models[0] : models.find(({ id }) => id === model);
      if (models.length && !chosen) return { refused: "Not one of Codex's models", why: "choice" };
      if (chosen && effort !== undefined && !chosen.efforts.includes(effort)) return { refused: "Not one of this Codex model's efforts", why: "choice" };
    }
    return asSent(agent, choice);
  }

  // The orchestrators this app starts and hands over (orchestrator.ts), by the same starts, sends and stops as the
  // screen's. A project is a Git repository on this computer that a workspace of the menu lists (`projectIn`).
  const orchestrators = createOrchestrators({ store: new OrchestratorStore(dataDir), mailbox,
    reviewing: graph.hasReview,
    async defaults(project) {
      const target = (await workspaces.orchestratorSpace(project))?.target, agent = target?.agents[0];
      return target && agent && { agent, permissionMode: modeOf(target, agent), message: ORCHESTRATOR_TEXTS.message };
    },
    skipsApprovals: ({ agent, permissionMode }) => MODES[agent].skipsApprovals(permissionMode),
    sessions: {
      look(side) {
        const { agent, id } = conversationOf(side);
        return agents[agent].now(id);
      },
      async prepare(project, folder, { agent, message: _, ...choice }) {
        const target = (await workspaces.orchestratorSpace(project))?.target;
        if (!target?.agents.includes(agent)) return { refused: target ? `${target.name} allows ${target.agents.join(" or ")}` : "No workspace here lists this project" };
        if (!MODES[agent].is(choice.permissionMode)) return { refused: `The saved permission mode is not one of ${agentNames[agent]}'s` };
        let trees: Worktree[];
        try { ({ trees } = await workspaces.listNow(target)); } catch { return { refused: "The worktrees could not be listed" }; }
        const main = trees[0]?.folder;
        if (!main || projectIn(trees) !== project) return { refused: "Git does not list this project's main worktree" };
        const sent = await asSaved(agent, choice);
        if ("refused" in sent) return { refused: sent.refused };
        const place = trees.some((tree) => tree.folder === folder) ? folder! : main;
        // The old session gives the role up only for one that can take it.
        const refused = agent === "opencode" ? await opencode.cannotLead(place, sent.permissionMode as OpencodeMode, sent.model ? { model: sent.model, effort: sent.effort } : undefined) : undefined;
        if (refused) return { refused };
        return { start: (text, trustDirectory) => start(target, agent, place, text, { ...sent, acceptedDirectory: agent === "claude" ? trustDirectory : undefined })
          .catch((error) => ({ kind: "unknown" as const, reason: phraseOf(error) })) };
      },
      async tell(side, text) {
        const { agent, id } = conversationOf(side), sent = await deliverTo(agent, id, { text, files: [], requestId: randomUUID(), resume: "if-stopped" });
        if (sent.kind === "sent") return { kind: "sent" };
        if (sent.kind === "queued") return { kind: "unconfirmed", reason: "The message waits in the session’s queue, which a restart of this app clears" };
        return { kind: sent.kind, reason: sent.why === "stale-claim" ? `${sent.reason}. Open the session and resume it, then try again` : sent.reason };
      },
      async stop(side) {
        const { agent, id } = conversationOf(side);
        await stopSession(agent, id);
      },
      async stopIdle(side) {
        const { agent, id } = conversationOf(side);
        switch (agent) {
          case "claude": return claudeConversations.stop(id, true);
          case "codex": case "antigravity": case "opencode": return "working"; // their stop ends a turn and nothing else
          default: return noCase(agent);
        }
      },
    } });
  const orchestratorRefused = (c: Context, { refused, why }: OrchestratorRefusal) => c.json({ error: refused }, why === "stale" ? 409 : 502);
  // The choices the user gives a project's orchestrators, checked but for what only the agent's own list can say.
  function orchestratorChoices(target: Target, input: Record<string, unknown>): OrchestratorChoices | Refused {
    const { agent } = input, message = typed(input.message);
    if (!isAgent(agent) || !target.agents.includes(agent)) return { refused: `An orchestrator of ${target.name} runs in ${target.agents.join(" or ")}`, why: "choice" };
    if (!message) return { refused: "The start message is empty", why: "choice" };
    if (agyCommand(agent, message)) return { refused: AGY_COMMAND, why: "choice" };
    const choice = chosenFor(agent, input);
    if ("refused" in choice) return choice;
    if ([choice.model, choice.effort].some((value) => value !== undefined && value.length > 200)) return { refused: "Not a model, effort or permission mode", why: "choice" };
    // Always explicit: a start hours later runs in the mode the user saw, whatever the workspace's has become.
    return { agent, ...choice, permissionMode: choice.permissionMode ?? modeOf(target, agent), message };
  }
  app.get("/api/orchestrators", async (c) => {
    const project = c.req.query("project");
    if (project === undefined) return c.json({ error: "Not a project" }, 400);
    const space = await workspaces.orchestratorSpace(project);
    const { choices, ...state } = await orchestrators.read(project);
    return c.json({ ...state, texts: ORCHESTRATOR_TEXTS, ...(orchestrators.unavailable ? { unavailable: orchestrators.unavailable } : {}),
      // Without a workspace there is nothing to start in.
      ...(space && choices ? { choices, skipsApprovals: MODES[choices.agent].skipsApprovals(choices.permissionMode),
        permissionLabel: MODES[choices.agent].choices.find(({ id }) => id === choices.permissionMode)?.label ?? choices.permissionMode,
        workspace: { ...entry(space.target), folder: space.trees[0]!.folder, permissionMode: space.target.permissionMode, worktrees: [] } } : {}) });
  });
  app.post("/api/orchestrators/:action{start|settings|handover}", async (c) => {
    const input = await body(c), { project, trustDirectory } = input, action = c.req.param("action");
    if (typeof project !== "string") return c.json({ error: "Not a project." }, 400);
    // What is saved can be turned off, and a handover under way pressed on, also once no workspace lists the project.
    const listedOnly = !orchestrators.knows(project) || !(action === "handover" ? input.session === undefined : action === "settings" && input.auto === false);
    const space = listedOnly ? await workspaces.orchestratorSpace(project) : undefined;
    if (listedOnly && !space) return c.json({ error: "Not a Git project on this computer that a workspace lists." }, 400);
    if (trustDirectory !== undefined && (typeof trustDirectory !== "string" || !isAbsolute(trustDirectory))) return c.json({ error: "Invalid trust directory." }, 400);
    if (action === "handover") {
      const { session, id, rev, action: press, permissionMode } = input;
      if (permissionMode !== undefined && typeof permissionMode !== "string") return c.json({ error: "Not a permission mode." }, 400);
      if (session !== undefined) {
        if (!isSide(session) || session.startsWith("orchestrator:") || id !== undefined) return c.json({ error: "Not a session." }, 400);
        const begun = await orchestrators.handOver(project, session, permissionMode);
        return "refused" in begun ? orchestratorRefused(c, begun) : c.json(begun);
      }
      if (typeof id !== "string" || !Number.isSafeInteger(rev) || !OFFERS.includes(press as Offer)) return c.json({ error: "Not a press on a handover." }, 400);
      const done = await orchestrators.press(project, { id, rev: rev as number, action: press as Offer, trustDirectory, permissionMode });
      return "refused" in done ? orchestratorRefused(c, done) : c.json(done);
    }
    if (action === "settings" && input.auto !== undefined) {
      if (typeof input.auto !== "boolean") return c.json({ error: "Expected whether to hand over automatically." }, 400);
      try {
        const kept = orchestrators.automatic(project, input.auto);
        return kept ? orchestratorRefused(c, kept) : c.json({ ok: true });
      } catch (error) { return unsaved(c, "The setting could not be saved.", error); }
    }
    const choices = orchestratorChoices(space!.target, input);
    if ("refused" in choices) return refusedChoice(c, choices);
    // A choice the agent does not have is refused now, not once the old session gave up the role. When its list cannot be
    // read, only the start can tell.
    const known = await asSaved(choices.agent, choices);
    if ("refused" in known && known.why === "choice") return refusedChoice(c, known);
    if (action === "settings") {
      try {
        const kept = orchestrators.choose(project, choices);
        return kept ? orchestratorRefused(c, kept) : c.json({ ok: true });
      } catch (error) { return unsaved(c, "The choices could not be saved.", error); }
    }
    const started = await orchestrators.start(project, choices, trustDirectory);
    if ("refused" in started) return orchestratorRefused(c, started);
    if (started.kind === "started") return c.json({ agent: choices.agent, id: started.conversationId });
    return c.json({ error: `${started.reason}.`, ...(started.kind === "unknown" ? { uncertain: true } : { trustDirectory: started.trustDirectory }) }, 502);
  });

  // The page assistant (assistant.ts), one session without tools, by its agents' own starts and the sends and stops of the
  // screen's. Off until the user turns it on; only the screen's routes below change it, and the server's timer runs it.
  const readFacts = createAssistantFacts({ known: forYou.known, mailbox, read: ({ agent, id }) => agents[agent].read(id) });
  const assistant = createAssistant({ store: new AssistantStore(dataDir), look: readFacts, hidden: async () => {
    if (graphHidden.unreadable) throw new Error(graphHidden.unreadable);
    return new Set([...hiddenIn(graphHidden.projects, await workspaces.places())].map(roleSide));
  }, hiddenMark: () => graphHidden.projects, changed: () => { for (const tell of assistantWatchers) tell(); }, sessions: {
    async start({ agent, model, effort }, text, wanted, acceptedDirectory) {
      const choice = { model, effort, wanted };
      switch (agent) {
        case "claude": return claudeConversations.startAssistant(text, { ...choice, acceptedDirectory });
        case "codex": return codex.startSealed(text, choice);
        default: return noCase(agent);
      }
    },
    async tell({ agent, id }, text, wanted) {
      const sent = await deliverTo(agent, id, { text, files: [], requestId: randomUUID(), resume: "if-stopped", wanted });
      if (sent.kind === "sent") return { kind: "sent" };
      if (sent.kind === "queued") return { kind: "unconfirmed", reason: "it waits in a queue" };
      return { kind: sent.kind, reason: sent.reason, ...(sent.why === "stale-claim" || sent.why === "cannot-continue" ? { lost: true } : {}) };
    },
    stop: ({ agent, id }) => stopSession(agent, id),
    async end(what) { await codex.endSealed(); await claudeConversations.stopAssistants(what); },
    unfit: (agent) => agent === "claude" ? claudeConversations.unfitAssistant() : codex.unfitSealed(),
    async look({ agent, id }) {
      const now = await agents[agent].now(id);
      if (!now) return;
      // Codex runs it only in this app's own process, so without one an open turn in its rollout is over.
      const live = agent === "codex" ? codex.live(id) : undefined;
      return { turn: agent === "codex" ? !!live && live.status !== "idle" : now.runs === "turn", contextUsed: now.contextUsed };
    },
    async reply({ agent, id }, check) {
      const blocks = (await agents[agent].read(id))?.page.blocks ?? [], from = blocks.findLastIndex((block) => block.kind === "user" && block.text.includes(check));
      if (from < 0) return { arrived: false };
      const next = blocks.findIndex((block, index) => index > from && block.kind === "user"), after = blocks.slice(from + 1, next < 0 ? undefined : next);
      // A Claude Code reply that names a command's tag reads as a note; one that names the check is its answer.
      const text = (after.findLast((block) => block.kind === "agent") ?? after.findLast((block) => block.kind === "note" && !!block.text?.includes(check)) as { text?: string } | undefined)?.text;
      return { arrived: true, ...(text !== undefined ? { text } : {}) };
    },
  } });
  // The user looks at a question's answer as it comes, so for a few minutes it is looked for more often than the timer does.
  let following = false;
  async function followQuestion() {
    if (following) return;
    following = true;
    for (const until = Date.now() + 4 * 60_000; assistant.asking && Date.now() < until;) {
      await assistant.check();
      await new Promise<void>((done) => { setTimeout(done, 2_000).unref(); });
    }
    following = false;
  }
  app.get("/api/assistant", async (c) => {
    return c.json({ ...await assistant.view(), agents: ASSISTANT_AGENTS, ...(assistant.unavailable ? { unavailable: assistant.unavailable } : {}) });
  });
  app.post("/api/assistant/:action{on|pause|settings|check|ask|discard}", async (c) => {
    const input = await body(c), action = c.req.param("action");
    if (assistant.unavailable) return c.json({ error: assistant.unavailable }, 409);
    try {
      switch (action) {
        case "on": {
          const { trustDirectory } = input;
          if (trustDirectory !== undefined && (typeof trustDirectory !== "string" || !isAbsolute(trustDirectory) || assistant.settings.agent !== "claude")) return c.json({ error: "Invalid trust directory." }, 400);
          await assistant.on(trustDirectory);
          return c.json({ ok: true }); // how a start ended is in what the screen reads next
        }
        case "pause": await assistant.pause(); return c.json({ ok: true });
        // The same check the timer sends, now.
        case "check": {
          if (!assistant.isOn) return c.json({ error: "The assistant is paused." }, 409);
          const how = await assistant.checkNow();
          return how === "running" ? c.json({ error: "A check runs already." }, 409) : c.json({ ok: true, ...(how ? { how } : {}) });
        }
        case "ask": {
          const question = typed(input.question)?.trim(), { about } = input;
          if (!question || question.length > QUESTION) return c.json({ error: `Ask in 1 to ${QUESTION} characters.` }, 400);
          const project = about === undefined ? undefined : (await forYou.known()).graph.projects.find(({ orchestrator, sessions }) => [orchestrator, ...sessions].some((one) => one?.key === about && !one.kept)); // it reads none that is only kept
          if (about !== undefined && !project) return c.json({ error: "That session is not on the graph now." }, 409);
          const not = assistant.ask(question, project && { key: about as Side, project: project.key });
          if (not) return c.json({ error: not === "off" ? "The assistant is paused." : "It answers one question at a time." }, 409);
          followQuestion();
          return c.json({ ok: true });
        }
        case "discard": return typeof input.id === "string" && assistant.dropMessage(input.id) ? c.json({ ok: true }) : c.json({ error: "This message was sent or discarded already." }, 409);
        default: {
          const { minutes } = input, agent = ASSISTANT_AGENTS.find((known) => known === input.agent);
          if (!agent) return c.json({ error: "The assistant runs on Claude Code or Codex." }, 400);
          if (!Number.isSafeInteger(minutes) || (minutes as number) < 1 || (minutes as number) > MINUTES.most) return c.json({ error: `Enter a whole number of minutes from 1 to ${MINUTES.most}.` }, 400);
          const choice = chosenFor(agent, { model: input.model, effort: input.effort });
          if ("refused" in choice) return refusedChoice(c, choice);
          const known = await asSaved(agent, choice);
          if ("refused" in known) return refusedChoice(c, known);
          assistant.set({ agent, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}), minutes: minutes as number });
          return c.json({ ok: true });
        }
      }
    } catch { return c.json({ error: action === "pause" ? "The assistant is paused, but that could not be saved, so it may go on after a restart of this app." : "This could not be saved." }, 500); }
  });

  // The Terminal dock: the user's login shell in the worktree the code pane shows, for the user on this screen only.
  // No operation or view context reaches these terminals. Opening one answers a stream of JSON lines: the terminal's
  // id, then its output, then why it closed. The shell lives as long as that response; keys and sizes find it by id.
  const terminals = new Map<string, Terminal>();
  const terminalSize = (cols: unknown, rows: unknown) =>
    [cols, rows].every((value) => Number.isInteger(value) && (value as number) >= 2 && (value as number) <= 1000)
      ? { cols: cols as number, rows: rows as number } : null;
  app.post("/api/workspaces/:targetId/terminal", async (c) => {
    const target = workspaces.find(c.req.param("targetId"));
    if (!target) return c.json({ error: "Unknown workspace." }, 404);
    const { worktree, cols, rows } = await body(c), size = terminalSize(cols, rows);
    if (!size) return c.json({ error: "A terminal size is 2 to 1000 columns and rows." }, 400);
    // The user's terminal is a shell on this computer; one on another device is not built yet.
    if (!hostOf(target).terminal) return c.json({ error: "The terminal is not available for workspaces on another device yet." }, 400);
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
  // The reads at server start: agy's model list and usage, each only when due, as a page would start them. They answer
  // nothing and touch no conversation; one that fails or hangs changes only what is kept.
  // From then on the timer moves the orchestrators' handovers on, runs the page assistant's checks and notes the user's visits, with or without a screen (`check`).
  const check = async () => { await Promise.all([orchestrators.check(), visits.check(), assistant.check()]); };
  return Object.assign(app, { check, opencodeMail: { take: opencodeConversations.queue.take, begin: opencodeConversations.queue.begin },
    warm() { antigravityModels.kept(); usage.start(); void check(); setInterval(() => { void check(); }, TIMER).unref(); } });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = loadSettings();
  // A staged file is needed until the turn that takes the message reads it.
  for (const agent of AGENTS) keepAttachmentsPruned(agentAttachmentRoot(settings.dataDir, agent));
  // Claude Code's PermissionRequest hook connects here (docs/setup.md). Startup fails when it cannot listen.
  const claudePermissions = await listenForClaudePermissions(join(resolve(settings.dataDir), "claude-permissions", "hook.sock"), settings.claudePath);
  // Antigravity keeps its conversations here and names no variable to move it.
  const antigravityRoot = join(homedir(), ".gemini", "antigravity-cli");
  // OpenCode keeps its data in the user's XDG data folder.
  const opencodeRoot = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");
  // Its `opencode serve` starts only for the user's start or send on the screen, or a start by an app `startApps` lists. One that
  // still runs from before a restart is found again now, so the driver must listen from the same turn on.
  const opencodeServer = createOpencodeServer({ command: settings.opencodePath, dataDir: settings.dataDir });
  const opencode = createOpencodeDrive({ root: opencodeRoot, sends: new OpencodeSends(settings.dataDir), choices: new OpencodeChoices(settings.dataDir), server: opencodeServer });
  const opencodeModels = createOpencodeModels({ server: opencodeServer, dataDir: settings.dataDir });
  // A process starts only on a user's start or send on the screen, or a start by an app `startApps` lists.
  const antigravity = createAntigravityAcp({ command: settings.agyPath, root: antigravityRoot,
    attachmentRoot: agentAttachmentRoot(settings.dataDir, "antigravity"), runs: new AntigravityRuns(settings.dataDir) });
  // Runs `agy models` at start and for the + form, a settings change and a page's choices, at most once every ten
  // minutes, and keeps the last good list in the data folder.
  const antigravityModels = createAntigravityModels({ command: settings.agyPath, kept: new AntigravityKept(settings.dataDir) });
  // Workspaces on other devices, each reached through its worker; nothing connects until the user opens one.
  const remote = createRemoteWorkspaces(settings.devices, { sshPath: settings.sshPath,
    build: () => codexBuild(settings.codexPath, join(resolve(settings.dataDir), "workers")) });
  // Codex here through its shared app-server, and on other devices through a private app-server per device, each
  // conversation routed to where it runs.
  const codex = createCodexes({ local: createCodex(settings.codexPath, sharedRuntime(settings.codexPath, agentAttachmentRoot(settings.dataDir, "codex"))),
    codexPath: settings.codexPath, dataDir: settings.dataDir, remote });
  const app = createCodingApp({ ...settings, codex, claudePermissions, antigravityRoot, opencodeRoot, opencode, opencodeModels, antigravity, antigravityModels, remote,
    usageLog: new UsageLog(settings.dataDir),
    store: new DraftStore(settings.dataDir), folders: new FolderStore(settings.dataDir),
    pins: new ConversationPins(settings.dataDir), names: new ConversationNames(settings.dataDir) });
  // The mailbox's messages to OpenCode sessions. Without this the app still runs, and the mailbox says that they fail. What
  // waits goes on then too, but not while another app runs, which may have the same data folder and send the same messages.
  const { take, begin } = app.opencodeMail;
  await listenForDeliveries(resolve(settings.mailboxDir), take).then(begin, (error) => {
    console.warn(`Other sessions cannot write to OpenCode sessions now: ${(error as Error).message}.`);
    if (!(error instanceof AnotherApp)) begin();
  });
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port },
    (info) => { console.log(`Coding sessions app listening on 127.0.0.1:${info.port}`); app.warm(); });
}
