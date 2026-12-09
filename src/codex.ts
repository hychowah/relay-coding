// Codex conversations, through Codex's shared app-server (codex-rpc.ts), as the Codex app and CLI use it. One connection,
// opened by the first user action that needs one and kept while it lasts. Only a user's action on the screen calls
// start, send, stop, setSettings or answer; reading a conversation reads its rollout (codex-transcript.ts) and calls none.
//
// A conversation this connection loaded or joined sends it its status, its turns and the approvals Codex asks of it.
// This module holds those approvals until the user answers one here, Codex says another client answered it, or the
// connection closes, and answers only accept or decline. It leaves every other request of Codex's unanswered (a
// question, a permission grant, an MCP elicitation), for the Codex app or CLI to answer, or for Codex's own timeout.
import { randomUUID } from "node:crypto";
import { discardAttachments, stageAttachments } from "./attachments.ts";
import type { Request } from "./blocks.ts";
import type { CodexModel, MessageFile, StartOutcome } from "./config.ts";
import { CodexRefused, CodexUnavailable, CodexUnconfirmed, connectCodex, spawnCodex, type CodexChannel, type RequestId } from "./codex-rpc.ts";
import type { RecordedPolicy } from "./codex-transcript.ts";
import type { SessionActivity } from "./transcripts.ts";

/** Codex's own approval policy, sandbox and approvals reviewer for a conversation, in the values Codex takes. */
export interface Policy {
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalsReviewer: "user" | "auto_review" | "guardian_subagent";
}

/** The permission modes this app offers for Codex, each one of Codex's policies. */
export const PERMISSION_MODES = {
  default: { label: "Default", policy: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" } },
  "read-only": { label: "Read Only", policy: { approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" } },
  autoReview: { label: "Auto", policy: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" } },
  yolo: { label: "Yolo (full access)", policy: { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" } },
} as const satisfies Record<string, { label: string; policy: Policy }>;
export type PermissionMode = keyof typeof PERMISSION_MODES;
export const isPermissionMode = (mode: unknown): mode is PermissionMode => typeof mode === "string" && Object.hasOwn(PERMISSION_MODES, mode);

/** The mode this app names `policy` by, or null for a policy it has no name for. */
export function modeNamed(policy: Policy): PermissionMode | null {
  const found = Object.entries(PERMISSION_MODES).find(([, mode]) => mode.policy.approvalPolicy === policy.approvalPolicy
    && mode.policy.sandbox === policy.sandbox && mode.policy.approvalsReviewer === policy.approvalsReviewer);
  return found ? found[0] as PermissionMode : null;
}

const APPROVAL_POLICIES = new Set(["untrusted", "on-request", "never"]), SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const REVIEWERS = new Set(["user", "auto_review", "guardian_subagent"]);

/**
 * A rollout's recorded policy as Codex takes it back, unchanged. Throws CodexUnavailable, with the reason, for one this
 * app cannot pass on as recorded: loading it any other way could give Codex more than it last had.
 */
export function recordedPolicy({ approval, sandbox, reviewer = "user" }: RecordedPolicy): Policy {
  if (typeof approval !== "string" || !APPROVAL_POLICIES.has(approval))
    throw new CodexUnavailable("This app cannot load this conversation with the approval rules Codex last recorded for it. Choose a permission mode for it first");
  if (sandbox === null || !SANDBOXES.has(sandbox))
    throw new CodexUnavailable("This app cannot tell which sandbox Codex last gave this conversation. Choose a permission mode for it first");
  if (typeof reviewer !== "string" || !REVIEWERS.has(reviewer))
    throw new CodexUnavailable("This app cannot load this conversation with the approvals reviewer Codex last recorded for it. Choose a permission mode for it first");
  return { approvalPolicy: approval, sandbox, approvalsReviewer: reviewer } as Policy;
}

/** What this connection knows of a conversation now: its activity, its turn's start, and the approvals it holds by call id. */
export interface CodexLive extends SessionActivity { turnStartedAt?: number; requests: Map<string, Request> }

/** The policy a conversation loads in, asked for only when Codex has to load it; it may throw CodexUnavailable. */
export type LoadPolicy = () => Promise<Policy>;

export interface Codex {
  /**
   * The models Codex offers, from a short-lived app-server of its own (the shared one is not started for this). Only
   * the first call waits for a listing (about a second when Codex has none on disk, 0.2 s after); later calls answer
   * the last good list at once and read a new one in the background when it is ten minutes old.
   */
  models(): Promise<CodexModel[]>;
  /** A new conversation in `folder` with the user's first message. Its id is Codex's thread id. */
  start(folder: string, text: string, settings: { model?: string; effort?: string; permissionMode: PermissionMode }): Promise<StartOutcome>;
  /**
   * The user's message, once: Codex keeps every copy it gets, so nothing here sends it again. A conversation no Codex
   * program has loaded loads in `policy()`; a loaded one keeps its own settings. Throws CodexUnconfirmed only when
   * Codex gave no answer to the message itself, which it may have taken; any other failure means nothing was sent.
   */
  send(id: string, message: { text: string; files: MessageFile[]; requestId: string }, policy: LoadPolicy): Promise<void>;
  /**
   * Interrupts the conversation's turn in progress, if it has one. Throws CodexUnavailable when Codex's shared server
   * does not have it loaded: then any turn it runs is in a Codex program of its own, which only that program stops.
   */
  stop(id: string): Promise<void>;
  /**
   * Changes the conversation's model, effort or permission mode for its next turns. One no Codex program has loaded
   * loads first: in the chosen mode, else in `policy()`.
   */
  setSettings(id: string, settings: { model?: string; effort?: string; permissionMode?: PermissionMode }, policy: LoadPolicy): Promise<void>;
  /** Answers an approval this connection holds for the conversation; "gone" when it holds none by that id. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone";
  /** What this connection knows of a conversation, or nothing when it has not heard of it since it opened. */
  live(id: string): CodexLive | undefined;
  /** Calls `onChange` when what `live(id)` answers may have changed. Returns the function that stops it. */
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}

export { CodexUnavailable, CodexUnconfirmed };

// A conversation open in a Codex program that does not use the shared app-server, such as `codex` started on its own.
const ACTIVE_WRITER = "Codex has this conversation open in another Codex program. Use it there, or close it there first";
const MODELS_KEPT = 10 * 60_000; // ms
// Codex's sandbox modes as thread/settings/update takes them.
const SANDBOX_POLICIES = { "read-only": { type: "readOnly" }, "workspace-write": { type: "workspaceWrite" }, "danger-full-access": { type: "dangerFullAccess" } };

// `changes` are each file change item's changes, by item id, from its item/started and patchUpdated notifications.
interface Thread { status?: SessionActivity; turnStartedAt?: number; held: Map<string, Held>; changes: Map<string, unknown[]> }
interface Held { nativeId: RequestId; callId: string; method: string; params: any; request: Request }

export function createCodex(codexPath: string, attachmentRoot: string): Codex {
  let connection: Promise<CodexChannel> | undefined;
  let closing = false;
  const threads = new Map<string, Thread>(), joined = new Set<string>(), listeners = new Map<string, Set<() => void>>();
  const thread = (id: string) => threads.get(id) ?? threads.set(id, { held: new Map(), changes: new Map() }).get(id)!;
  const changed = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };

  function onNotification(method: string, params: any) {
    const id = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!id) return;
    if (method === "thread/status/changed") thread(id).status = activityOf(params.status);
    else if (method === "turn/started") thread(id).turnStartedAt = startOf(params.turn);
    else if (method === "item/started" || method === "item/completed" || method === "item/fileChange/patchUpdated") {
      const item = method === "item/fileChange/patchUpdated" ? { type: "fileChange", id: params.itemId, changes: params.changes } : params.item;
      if (item?.type !== "fileChange" || typeof item.id !== "string") return;
      const known = thread(id);
      if (method === "item/completed" || !Array.isArray(item.changes)) known.changes.delete(item.id);
      else known.changes.set(item.id, item.changes);
      // A held request shows the changes Codex now names, under a new id, so an answer to what was shown before is refused.
      const entry = [...known.held].find(([, held]) => held.callId === item.id && held.method === "item/fileChange/requestApproval");
      if (!entry || method === "item/completed") return;
      known.held.delete(entry[0]);
      hold(id, entry[1].nativeId, entry[1].method, entry[1].params);
    }
    else if (method === "serverRequest/resolved") {
      const held = thread(id).held;
      for (const [requestId, entry] of held) if (entry.nativeId === params.requestId) held.delete(requestId);
    } else if (method === "thread/closed") { threads.delete(id); joined.delete(id); }
    else if (method !== "turn/completed" && method !== "thread/settings/updated") return;
    changed(id);
  }

  function onRequest(nativeId: RequestId, method: string, params: any) {
    if (typeof params?.threadId !== "string" || typeof params.itemId !== "string") return;
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval") return;
    hold(params.threadId, nativeId, method, params);
  }

  function hold(id: string, nativeId: RequestId, method: string, params: any) {
    const requestId = randomUUID(), known = thread(id);
    known.held.set(requestId, { nativeId, callId: params.itemId, method, params,
      request: { requestId, state: "pending", ...asks(method, params, known.changes.get(params.itemId)), at: Number(params.startedAtMs) || Date.now() } });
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

  /** Joins the conversation, so this connection hears of it, loading it in `policy()` when no Codex program has it loaded. */
  async function joinThread(rpc: CodexChannel, id: string, policy: LoadPolicy) {
    if (joined.has(id)) return;
    const params = await loaded(rpc, id) ? { threadId: id, excludeTurns: true } : { threadId: id, excludeTurns: true, ...await policy() };
    const answer: any = await rpc.request("thread/resume", params).catch((error) => { throw refusedAs(error); });
    joined.add(id);
    const status = activityOf(answer?.thread?.status);
    if (status) thread(id).status = status;
  }

  // One message's input: its staged files' paths before the text, and each image also as an image.
  async function input(text: string, files: MessageFile[]) {
    if (!files.length) return { parts: [{ type: "text", text, text_elements: [] }] };
    const staged = await stageAttachments(attachmentRoot, files).catch((error) => { throw new CodexUnavailable(error.message); });
    const lines = staged.files.map(({ filename, path }) => `Attached file ${JSON.stringify(filename)} at ${JSON.stringify(path)}`);
    const images = staged.files.filter((file) => file.mimeType.startsWith("image/")).map(({ path }) => ({ type: "localImage", path }));
    return { directory: staged.directory, parts: [{ type: "text", text: lines.join("\n") + (text ? `\n\n${text}` : ""), text_elements: [] }, ...images] };
  }

  // Every snapshot shows the model list. `listing` is the one being read, `kept` the last good one and when it was read.
  let listing: Promise<CodexModel[]> | undefined, kept: { at: number; models: CodexModel[] } | undefined;
  async function listModels() {
    const rpc = await spawnCodex(codexPath);
    try {
      const models: CodexModel[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await rpc.request("model/list", { cursor, limit: 100 });
        if (!Array.isArray(page?.data)) throw new CodexUnavailable("Codex did not list its models");
        for (const model of page.data) {
          if (model?.hidden || typeof model?.model !== "string") continue;
          const efforts = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.map((effort: any) => effort?.reasoningEffort).filter((effort: unknown) => typeof effort === "string") : [];
          models.push({ id: model.model, label: typeof model.displayName === "string" && model.displayName ? model.displayName : model.model, efforts, default: model.isDefault === true });
        }
        cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
      } while (cursor);
      return models;
    } finally { rpc.close(); }
  }

  return {
    models() {
      if (!listing && (!kept || Date.now() - kept.at > MODELS_KEPT)) {
        const reading = listing = listModels();
        reading.then((models) => { kept = { at: Date.now(), models }; }, () => {}).finally(() => { if (listing === reading) listing = undefined; });
      }
      return kept ? Promise.resolve(kept.models) : listing!;
    },

    async start(folder, text, { model, effort, permissionMode }) {
      let rpc: CodexChannel, id: string;
      try {
        rpc = await channel(true);
        const answer: any = await rpc.request("thread/start", { cwd: folder, ...(model ? { model } : {}), ...PERMISSION_MODES[permissionMode].policy });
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

    async send(id, { text, files, requestId }, policy) {
      let rpc: CodexChannel, message: Awaited<ReturnType<typeof input>>;
      try {
        rpc = await channel(true);
        await joinThread(rpc, id, policy);
        message = await input(text, files);
      } catch (error) {
        // Nothing of the message has been written yet, however the step before it ended.
        throw error instanceof CodexUnconfirmed ? new CodexUnavailable(error.message) : error;
      }
      try {
        await rpc.request("turn/start", { threadId: id, clientUserMessageId: requestId, input: message.parts });
      } catch (error) {
        if (message.directory && !(error instanceof CodexUnconfirmed)) await discardAttachments(message.directory);
        throw refusedAs(error);
      }
    },

    async stop(id) {
      const rpc = await channel(false);
      if (!await loaded(rpc, id)) throw new CodexUnavailable(ACTIVE_WRITER);
      const turns: any = await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc" });
      const turn = turns?.data?.[0];
      if (turn?.status === "inProgress" && typeof turn.id === "string") await rpc.request("turn/interrupt", { threadId: id, turnId: turn.id });
    },

    async setSettings(id, { model, effort, permissionMode }, policy) {
      const chosen = permissionMode ? PERMISSION_MODES[permissionMode].policy : undefined;
      const rpc = await channel(true);
      await joinThread(rpc, id, chosen ? async () => chosen : policy);
      await rpc.request("thread/settings/update", { threadId: id, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
        ...(chosen ? { approvalPolicy: chosen.approvalPolicy, sandboxPolicy: SANDBOX_POLICIES[chosen.sandbox], approvalsReviewer: chosen.approvalsReviewer } : {}) });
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

/**
 * What an approval request asks, as the step the screen shows it as (blocks.ts shows it whole or offers no Approve): a
 * plain command as the command it runs; plain file changes as Codex's patch, from the changes its item named. A request
 * that asks for more (network access, extra permissions, input to a running terminal, a moved file, a writable root)
 * is shown as everything it asks, with the changes its item named.
 */
function asks(method: string, params: any, changes: unknown[] | undefined): Pick<Request, "tool" | "input"> {
  const { threadId, turnId, itemId, startedAtMs, approvalId, availableDecisions, environmentId, commandActions,
    proposedExecpolicyAmendment, proposedNetworkPolicyAmendments, ...rest } = params;
  // A plain answer never adopts a proposed rule, so the proposals are not what it approves.
  const asked = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null && value !== undefined));
  if (method === "item/commandExecution/requestApproval") {
    const { command, cwd, reason, kind = "command", ...more } = asked;
    return kind === "command" && typeof command === "string" && !Object.keys(more).length ? { tool: "shell_command", input: { command, ...(cwd ? { cwd } : {}) } }
      : { tool: "commandExecution", input: asked };
  }
  const { reason, ...more } = asked;
  // Changes this connection never heard of are not shown, so the request cannot be approved here (blocks.ts).
  if (!changes) return { tool: "CodexPatch", input: more };
  const patch = changes.every(plain) ? Object.fromEntries(changes.map(({ path, kind, diff }: any) =>
    [path, kind.type === "update" ? { type: "update", unified_diff: diff } : { type: kind.type, content: diff }])) : undefined;
  return patch && !Object.keys(more).length ? { tool: "CodexPatch", input: { changes: patch } } : { tool: "fileChange", input: { ...asked, changes } };
}

// A change Codex's patch shows whole: a file added, deleted, or changed where it is.
const plain = (change: any) => typeof change?.path === "string" && typeof change.diff === "string"
  && (["add", "delete"].includes(change.kind?.type) || change.kind?.type === "update" && !change.kind.move_path);

// Codex reports a turn's start in seconds.
const startOf = (turn: any) => typeof turn?.startedAt === "number" ? turn.startedAt * 1000 : Date.now();
