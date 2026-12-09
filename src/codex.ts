// Codex conversations, through Codex's shared app-server (codex-rpc.ts), as the Codex app and CLI use it. One connection,
// opened by the first user action that needs one and kept while it lasts. Only a user's action on the screen calls
// start, send, stop, setSettings or answer; reading a conversation reads its rollout (codex-transcript.ts) and calls none.
//
// A conversation this connection loaded or joined sends it its status, its turns and the approvals Codex asks of it.
// This module holds those approvals until the user answers one here, Codex says another client answered it, or the
// connection closes, and answers only accept or decline. It leaves every other request of Codex's unanswered (a
// question, a permission grant, an MCP elicitation), for the Codex app or CLI to answer, or for Codex's own timeout.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { Request } from "./blocks.ts";
import { cliControl } from "./cli-control.ts";
import type { CodexModel, MessageFile, SessionSettings, StartOutcome } from "./config.ts";
import { CodexRefused, CodexUnavailable, CodexUnconfirmed, codexEnvironment, connectCodex, type CodexChannel, type RequestId } from "./codex-rpc.ts";
import type { SessionActivity } from "./transcripts.ts";

/** Where a Codex message's files are kept, one private folder per message, as `claude-attachments/` is for Claude Code. */
export const codexAttachmentRoot = (dataDir: string) => resolve(dataDir, "codex-attachments");

/** The permission modes this app offers for Codex, each Codex's own approval policy, sandbox and reviewer. */
export const PERMISSION_MODES = {
  default: { label: "Default", approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "user" },
  "read-only": { label: "Read Only", approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: { type: "readOnly" }, approvalsReviewer: "user" },
  autoReview: { label: "Auto", approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "auto_review" },
  yolo: { label: "Yolo (full access)", approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" },
} as const;
export type PermissionMode = keyof typeof PERMISSION_MODES;
export const isPermissionMode = (mode: unknown): mode is PermissionMode => typeof mode === "string" && Object.hasOwn(PERMISSION_MODES, mode);

/** What this connection knows of a conversation now: its activity, its turn's start, and the approvals it holds by call id. */
export interface CodexLive extends SessionActivity { turnStartedAt?: number; requests: Map<string, Request> }

export interface Codex {
  /**
   * The models Codex offers, from a short-lived app-server of its own (the shared one is not started for this),
   * kept for ten minutes.
   */
  models(): Promise<CodexModel[]>;
  /** A new conversation in `folder` with the user's first message. Its id is Codex's thread id. */
  start(folder: string, text: string, settings: { model?: string; effort?: string; permissionMode: PermissionMode }): Promise<StartOutcome>;
  /**
   * The user's message, once. Codex does not drop a repeated message, so nothing here sends it again. A conversation
   * no Codex program has loaded loads in `permissionMode`; a loaded one keeps its own settings.
   */
  send(id: string, message: { text: string; files: MessageFile[]; requestId: string }, permissionMode: PermissionMode): Promise<void>;
  /**
   * Interrupts the conversation's turn in progress, if it has one. Throws CodexUnavailable when Codex's shared server
   * does not have it loaded: then any turn it runs is in a Codex program of its own, which only that program stops.
   */
  stop(id: string): Promise<void>;
  /**
   * Changes the conversation's model, effort or permission mode for its next turns. One no Codex program has loaded
   * loads first, as for a send, in the chosen mode or else `current`.
   */
  setSettings(id: string, settings: SessionSettings, current: PermissionMode): Promise<void>;
  /** Answers an approval this connection holds for the conversation; "gone" when it holds none by that id. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone";
  /** What this connection knows of a conversation, or nothing when it has not heard of it since it opened. */
  live(id: string): CodexLive | undefined;
  /** Calls `onChange` when what `live(id)` answers may have changed. Returns the function that stops it. */
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}

// Codex may have taken a message it did not confirm; it keeps every copy, so the screen asks the user to check first.
export { CodexUnconfirmed };

// A conversation open in a Codex program that does not use the shared app-server, such as `codex` started on its own.
const ACTIVE_WRITER = "Codex has this conversation open in another Codex program. Use it there, or close it there first";
const MODELS_KEPT = 10 * 60_000; // ms
const APPROVALS = new Map([["item/commandExecution/requestApproval", "exec_command"], ["item/fileChange/requestApproval", "apply_patch"]]);

interface Thread { status?: SessionActivity; turnStartedAt?: number; held: Map<string, Held> }
interface Held { nativeId: RequestId; callId: string; request: Request }

export function createCodex(codexPath: string, attachmentRoot: string): Codex {
  let connection: Promise<CodexChannel> | undefined;
  let closing = false;
  const threads = new Map<string, Thread>(), joined = new Set<string>(), listeners = new Map<string, Set<() => void>>();
  const thread = (id: string) => threads.get(id) ?? threads.set(id, { held: new Map() }).get(id)!;
  const changed = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };

  function onNotification(method: string, params: any) {
    const id = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!id) return;
    if (method === "thread/status/changed") thread(id).status = activityOf(params.status);
    else if (method === "turn/started") thread(id).turnStartedAt = startOf(params.turn);
    else if (method === "serverRequest/resolved") {
      const held = thread(id).held;
      for (const [requestId, entry] of held) if (entry.nativeId === params.requestId) held.delete(requestId);
    } else if (method === "thread/closed") { threads.delete(id); joined.delete(id); }
    else if (method !== "turn/completed" && method !== "thread/settings/updated") return;
    changed(id);
  }

  function onRequest(nativeId: RequestId, method: string, params: any) {
    const tool = APPROVALS.get(method), id = params?.threadId, callId = params?.itemId;
    if (!tool || typeof id !== "string" || typeof callId !== "string") return;
    const requestId = randomUUID();
    const input = method === "item/commandExecution/requestApproval"
      ? { cmd: typeof params.command === "string" ? params.command : "", ...(typeof params.reason === "string" ? { justification: params.reason } : {}) }
      : { ...(typeof params.reason === "string" ? { reason: params.reason } : {}) };
    thread(id).held.set(requestId, { nativeId, callId, request: { requestId, state: "pending", tool, input, at: Number(params.startedAtMs) || Date.now() } });
    changed(id);
  }

  /** The shared connection, opened with the daemon started when `start` and it is not running. */
  function channel(start: boolean) {
    if (closing) return Promise.reject(new CodexUnavailable("Codex is closing"));
    const opening = connection ??= connectCodex(codexPath, { onNotification, onRequest }, { start }).then((opened) => {
      void opened.closed.then(() => {
        if (connection !== opening) return;
        connection = undefined;
        const known = [...threads.keys()];
        threads.clear();
        joined.clear();
        for (const id of known) changed(id);
      });
      return opened;
    }, (error) => { connection = undefined; throw error; });
    return opening;
  }

  const refusedAs = (error: unknown) =>
    error instanceof CodexRefused && /active writer/i.test(error.message) ? new CodexRefused(ACTIVE_WRITER, error.code) : error;

  async function loaded(rpc: CodexChannel, id: string) {
    let cursor: string | null = null;
    do {
      const page: { data?: unknown[]; nextCursor?: string | null } = await rpc.request("thread/loaded/list", { cursor, limit: 200 });
      if (page.data?.includes(id)) return true;
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return false;
  }

  /** Joins the conversation, so this connection hears of it, loading it in `mode` when no Codex program has it loaded. */
  async function joinThread(rpc: CodexChannel, id: string, mode: PermissionMode) {
    if (joined.has(id)) return;
    const { approvalPolicy, sandbox, approvalsReviewer } = PERMISSION_MODES[mode];
    const params = await loaded(rpc, id) ? { threadId: id, excludeTurns: true } : { threadId: id, excludeTurns: true, approvalPolicy, sandbox, approvalsReviewer };
    const answer: any = await rpc.request("thread/resume", params).catch((error) => { throw refusedAs(error); });
    joined.add(id);
    const status = activityOf(answer?.thread?.status);
    if (status) thread(id).status = status;
  }

  // One message's files, in a private folder of their own: images go to Codex as images, every file by its path.
  async function input(text: string, files: MessageFile[]) {
    if (!files.length) return [{ type: "text", text, text_elements: [] }];
    let directory: string | undefined;
    try {
      await mkdir(attachmentRoot, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(attachmentRoot, "file-"));
      const parts: object[] = [], lines: string[] = [];
      for (const [index, file] of files.entries()) {
        const extension = extname(file.filename);
        const path = join(directory, `attachment${index ? `-${index + 1}` : ""}${/^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : ""}`);
        await writeFile(path, Buffer.from(file.content, "base64"), { mode: 0o600, flag: "wx" });
        lines.push(`Attached file ${JSON.stringify(file.filename)} at ${JSON.stringify(path)}`);
        if (file.mimeType.startsWith("image/")) parts.push({ type: "localImage", path });
      }
      return [{ type: "text", text: lines.join("\n") + (text ? `\n\n${text}` : ""), text_elements: [] }, ...parts];
    } catch {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw new CodexUnavailable("The attachments could not be saved. Your draft is still here");
    }
  }

  // Every snapshot shows the model list, so one listing serves for MODELS_KEPT; one that failed is not kept.
  let listing: { at: number; models: Promise<CodexModel[]> } | undefined;
  async function listModels() {
    const models: CodexModel[] = [];
    const read = await cliControl(codexPath, ["app-server"], homedir(), {
      id: 0, method: "initialize", params: { clientInfo: { name: "relay_coding_sessions", version: "1" } },
    }, (message, send) => {
      const page = (cursor: string | null) => send({ id: models.length + 1, method: "model/list", params: { cursor, limit: 100 } });
      if (message?.id === 0) {
        if (!message.result) return false;
        send({ method: "initialized" });
        page(null);
        return;
      }
      if (typeof message?.id !== "number" || message.id === 0) return;
      if (!Array.isArray(message.result?.data)) return false;
      for (const model of message.result.data) {
        if (model?.hidden || typeof model?.model !== "string") continue;
        const efforts = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.map((effort: any) => effort?.reasoningEffort).filter((effort: unknown) => typeof effort === "string") : [];
        models.push({ id: model.model, label: typeof model.displayName === "string" && model.displayName ? model.displayName : model.model, efforts, default: model.isDefault === true });
      }
      if (typeof message.result.nextCursor === "string" && message.result.nextCursor) { page(message.result.nextCursor); return; }
      return true;
    }, codexEnvironment());
    if (!read) throw new CodexUnavailable("Codex did not list its models");
    return models;
  }

  return {
    models() {
      if (!listing || Date.now() - listing.at > MODELS_KEPT) {
        const kept = { at: Date.now(), models: listModels() };
        listing = kept;
        kept.models.catch(() => { if (listing === kept) listing = undefined; });
      }
      return listing.models;
    },

    async start(folder, text, { model, effort, permissionMode }) {
      let rpc: CodexChannel, id: string;
      const { approvalPolicy, sandbox, approvalsReviewer } = PERMISSION_MODES[permissionMode];
      try {
        rpc = await channel(true);
        const answer: any = await rpc.request("thread/start", { cwd: folder, ...(model ? { model } : {}), approvalPolicy, sandbox, approvalsReviewer });
        if (typeof answer?.thread?.id !== "string") return { kind: "unknown", reason: "Codex did not name the new conversation" };
        id = answer.thread.id;
      } catch (error) {
        return error instanceof CodexUnconfirmed ? { kind: "unknown", reason: error.message } : { kind: "refused", reason: (error as Error).message };
      }
      // Codex writes nothing of a conversation until its first turn, so a refused first message leaves nothing behind.
      joined.add(id);
      try {
        await rpc.request("turn/start", { threadId: id, input: [{ type: "text", text, text_elements: [] }], ...(effort ? { effort } : {}) });
      } catch (error) {
        return error instanceof CodexRefused ? { kind: "refused", reason: error.message } : { kind: "unknown", reason: (error as Error).message };
      }
      return { kind: "started", sessionId: id };
    },

    async send(id, { text, files, requestId }, permissionMode) {
      const rpc = await channel(true);
      await joinThread(rpc, id, permissionMode);
      const parts = await input(text, files);
      await rpc.request("turn/start", { threadId: id, clientUserMessageId: requestId, input: parts }).catch((error) => { throw refusedAs(error); });
    },

    async stop(id) {
      const rpc = await channel(false);
      if (!await loaded(rpc, id)) throw new CodexUnavailable(ACTIVE_WRITER);
      const turns: any = await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc" });
      const turn = turns?.data?.[0];
      if (turn?.status === "inProgress" && typeof turn.id === "string") await rpc.request("turn/interrupt", { threadId: id, turnId: turn.id });
    },

    async setSettings(id, { model, effort, permissionMode }, current) {
      const rpc = await channel(true);
      await joinThread(rpc, id, (permissionMode as PermissionMode | undefined) ?? current);
      const mode = permissionMode ? PERMISSION_MODES[permissionMode as PermissionMode] : undefined;
      await rpc.request("thread/settings/update", { threadId: id, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
        ...(mode ? { approvalPolicy: mode.approvalPolicy, sandboxPolicy: mode.sandboxPolicy, approvalsReviewer: mode.approvalsReviewer } : {}) });
    },

    answer(id, requestId, decision) {
      const held = threads.get(id)?.held, entry = held?.get(requestId);
      const open = connection;
      if (!held || !entry || !open) return "gone";
      held.delete(requestId);
      void open.then((rpc) => rpc.respond(entry.nativeId, { decision: decision === "approve" ? "accept" : "decline" }), () => {});
      changed(id);
      return "done";
    },

    live(id) {
      const known = threads.get(id);
      if (!known?.status) return;
      const requests = new Map([...known.held.values()].map(({ callId, request }) => [callId, request]));
      return { ...known.status, ...(known.status.status === "running" && known.turnStartedAt ? { turnStartedAt: known.turnStartedAt } : {}), requests };
    },

    watch(id, onChange) {
      const set = listeners.get(id) ?? listeners.set(id, new Set()).get(id)!;
      set.add(onChange);
      return () => { set.delete(onChange); if (!set.size) listeners.delete(id); };
    },

    close() {
      closing = true;
      void connection?.then((rpc) => rpc.close(), () => {});
    },
  };
}

// Codex's thread status as the screen's activity; nothing for a thread no Codex program has loaded.
function activityOf(status: any): SessionActivity | undefined {
  if (status?.type === "idle" || status?.type === "systemError") return { status: "idle" };
  if (status?.type !== "active") return;
  const flags: unknown[] = Array.isArray(status.activeFlags) ? status.activeFlags : [];
  if (flags.includes("waitingOnUserInput")) return { status: "waiting", asking: true };
  return { status: flags.includes("waitingOnApproval") ? "waiting" : "running" };
}

// Codex reports a turn's start in seconds.
const startOf = (turn: any) => typeof turn?.startedAt === "number" ? turn.startedAt * 1000 : Date.now();
