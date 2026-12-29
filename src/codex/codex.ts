// Codex conversations, through an app-server (codex-rpc.ts) as the Codex app and CLI use it: Codex's shared one on this
// computer (`sharedRuntime`), or a device's own (codex-remote.ts). One connection, opened by the first user action that
// needs one and kept while it lasts. Only a user's action on the screen, or a start or stop by an app they allowed
// (`startApps`), calls start, send, stop, setSettings or answer; reading a conversation reads its rollout
// (codex-transcript.ts) and calls none.
//
// A conversation this connection loaded or joined sends it its status, its turns and the approvals Codex asks of it.
// This module holds those approvals until the user answers one here, Codex says another client answered it, or the
// connection closes, and answers only accept or decline. It leaves every other request of Codex's unanswered (a
// question, a permission grant, an MCP elicitation), for the Codex app or CLI to answer, or for Codex's own timeout.
import { randomUUID } from "node:crypto";
import { discardAttachments, stageAttachments, type Staged } from "../attachments.ts";
import { ASKS_UNSTATED, cardOf, CHANGES_UNSHOWN, type Asks, type Request } from "../blocks.ts";
import type { CodexModel, MessageFile, StartOutcome } from "../config.ts";
import { connectCodex, spawnCodex, type CodexChannel } from "./codex-rpc.ts";
import type { Handlers } from "../json-rpc.ts";
import type { RecordedPolicy } from "./codex-transcript.ts";
import { fromPatch, fromStrings, type Diff } from "../diff.ts";
import type { SessionActivity } from "../agent-conversations.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed, type RequestId } from "../json-rpc.ts";

/** Codex's own approval policy, sandbox and approvals reviewer for a conversation, in the values Codex takes. */
export interface Policy {
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalsReviewer: "user" | "auto_review" | "guardian_subagent";
}

/** The permission modes this app offers for Codex, each one of Codex's policies, and whether it skips approvals. */
export const PERMISSION_MODES = {
  default: { label: "Default", skipsPermissions: false, policy: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" } },
  "read-only": { label: "Read Only", skipsPermissions: false, policy: { approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" } },
  autoReview: { label: "Auto", skipsPermissions: false, policy: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" } },
  yolo: { label: "Yolo (full access)", skipsPermissions: true, policy: { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" } },
} as const satisfies Record<string, { label: string; skipsPermissions: boolean; policy: Policy }>;
export type PermissionMode = keyof typeof PERMISSION_MODES;
export const isPermissionMode = (mode: unknown): mode is PermissionMode => typeof mode === "string" && Object.hasOwn(PERMISSION_MODES, mode);
export const DEFAULT_MODE: PermissionMode = "default";
/** The modes as the screen's choices, each with the name it shows. */
export const MODE_CHOICES = Object.entries(PERMISSION_MODES).map(([id, { label }]) => ({ id, label }));

// The mode this app names `policy` by, or null for a policy it has no name for.
function modeNamed(policy: Policy): PermissionMode | null {
  const found = Object.entries(PERMISSION_MODES).find(([, mode]) => mode.policy.approvalPolicy === policy.approvalPolicy
    && mode.policy.sandbox === policy.sandbox && mode.policy.approvalsReviewer === policy.approvalsReviewer);
  return found ? found[0] as PermissionMode : null;
}

const APPROVAL_POLICIES = new Set(["untrusted", "on-request", "never"]), SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const REVIEWERS = new Set(["user", "auto_review", "guardian_subagent"]);

/**
 * What a rollout's recorded policy means here: the policy to load the conversation in, never looser than recorded, or
 * why this app cannot pass it on (`refused`); and the mode to name it by, only when the record states exactly that
 * mode. A sandbox policy goes back as its type, and a disabled permission profile is full access. Codex takes only the
 * type on load, so a policy's network access, writable roots and /tmp exclusions come from Codex's own configuration
 * then (docs/using.md), and a policy that sets one is named no mode; one with any other field set is refused. A
 * managed profile that reads the whole file system loads read-only, the strictest sandbox it allows, and is named no
 * mode, because Codex may let it write. Any other sandbox is refused.
 */
export function fromRecord({ approval, reviewer = "user", sandbox }: RecordedPolicy): { load: Policy; named: PermissionMode | null } | { refused: string; named: null } {
  const refused = (reason: string) => ({ refused: `${reason} Choose a permission mode for it first`, named: null });
  if (typeof approval !== "string" || !APPROVAL_POLICIES.has(approval))
    return refused("This app cannot load this conversation with the approval rules Codex last recorded for it.");
  if (typeof reviewer !== "string" || !REVIEWERS.has(reviewer))
    return refused("This app cannot load this conversation with the approvals reviewer Codex last recorded for it.");
  const set = sandbox && "policy" in sandbox ? Object.keys(sandbox.options).filter((key) => !unset(sandbox.options[key])) : [];
  if (set.some((key) => !SANDBOX_OPTIONS.has(key))) return refused("This app cannot load this conversation with the sandbox Codex last recorded for it.");
  const exact = !sandbox ? undefined : "policy" in sandbox ? (SANDBOXES.has(sandbox.policy ?? "") ? sandbox.policy : undefined)
    : sandbox.profile === "disabled" ? "danger-full-access" : undefined;
  const strictest = !exact && sandbox && "profile" in sandbox && sandbox.profile === "managed" && sandbox.readsAll ? "read-only" : undefined;
  if (!exact && !strictest) return refused("This app cannot tell which sandbox Codex last gave this conversation.");
  const load = { approvalPolicy: approval, sandbox: exact ?? strictest, approvalsReviewer: reviewer } as Policy;
  return { load, named: exact && !set.length ? modeNamed(load) : null };
}

// A sandbox policy's options that Codex's configuration gives on load; any other set field is refused.
const SANDBOX_OPTIONS = new Set(["network_access", "writable_roots", "exclude_tmpdir_env_var", "exclude_slash_tmp"]);
const unset = (value: unknown) => value === undefined || value === null || value === false || Array.isArray(value) && !value.length;

/** What this connection knows of a conversation now: its activity, its turn's start, and the approvals it holds by call id. */
export interface CodexLive extends SessionActivity { turnStartedAt?: number; requests: Map<string, Request> }

/** The policy a conversation loads in, asked for only when Codex has to load it; it may throw RpcUnavailable. */
export type LoadPolicy = () => Promise<Policy>;

/** The + form shows this exact request before Start. It goes only to a temporary copy of the first turn. */
export const TITLE_PROMPT = "Return only a short title for the task in the user’s language. Omit file paths.";

type OnTitle = (id: string, title: string) => void;

export interface Codex {
  /**
   * The models Codex offers, from a short-lived app-server of its own (the shared one is not started for this). Only
   * the first call waits for a listing (about a second when Codex has none on disk, 0.2 s after); later calls answer
   * the last good list at once and read a new one in the background when it is ten minutes old.
   */
  models(): Promise<CodexModel[]>;
  /** A new conversation in `folder` with the user's first message. Its id is Codex's thread id.
   * With onTitle, ask once for a title in the background. A missing title never affects Start. */
  start(folder: string, text: string, settings: { model?: string; effort?: string; permissionMode: PermissionMode; files?: MessageFile[]; onTitle?: OnTitle }): Promise<StartOutcome>;
  /**
   * The user's message, once: Codex keeps every copy it gets, so nothing here sends it again. A conversation no Codex
   * program has loaded loads in `policy()`; a loaded one keeps its own settings. Throws RpcUnconfirmed only when
   * Codex gave no answer to the message itself, which it may have taken; any other failure means nothing was sent.
   */
  send(id: string, message: { text: string; files: MessageFile[]; requestId: string; wanted?: () => boolean }, policy: LoadPolicy): Promise<void>;
  /**
   * Interrupts the conversation's turn in progress, if it has one. Throws RpcUnavailable when Codex's shared server
   * does not have it loaded: then any turn it runs is in a Codex program of its own, which only that program stops.
   */
  stop(id: string): Promise<void>;
  /**
   * Changes the conversation's model, effort or permission mode for its next turns. One no Codex program has loaded
   * loads first: in the chosen mode, else in `policy()`.
   */
  setSettings(id: string, settings: { model?: string; effort?: string; permissionMode?: PermissionMode }, policy: LoadPolicy): Promise<void>;
  /**
   * Answers an approval this connection holds for the conversation; "gone" when it holds none by that id. An approval
   * with no card, or whose card could not show what it asks, is not approved here: the answer is its reason, and the request stays held.
   */
  answer(id: string, requestId: string, decision: "approve" | "deny"): "done" | "gone" | { unreadable: string };
  /** What this connection knows of a conversation, or nothing when it has not heard of it since it opened. */
  live(id: string): CodexLive | undefined;
  /** Calls `onChange` when `live(id)` may have changed or a generated title was saved. Returns the function that stops it. */
  watch(id: string, onChange: () => void): () => void;
  close(): void;
}

// A conversation open in a Codex program that does not use the shared app-server, such as `codex` started on its own.
const ACTIVE_WRITER = "Codex has this conversation open in another Codex program. Use it there, or close it there first";
const MODELS_KEPT = 10 * 60_000; // ms
// Codex's sandbox modes as thread/settings/update takes them.
const SANDBOX_POLICIES = { "read-only": { type: "readOnly" }, "workspace-write": { type: "workspaceWrite" }, "danger-full-access": { type: "dangerFullAccess" } };

// `changes` are each file change item's changes, by item id, from its item/started and patchUpdated notifications.
interface Thread {
  status?: SessionActivity;
  turnStartedAt?: number;
  held: Map<string, Held>;
  changes: Map<string, unknown[]>;
  firstUser?: (turnId: string) => void;
}
interface Held { nativeId: RequestId; callId: string; method: string; params: any; request: Request }

/**
 * Where a Codex client's conversations run: the app-server it talks to, what each new conversation and each turn name
 * beside Codex's own parameters, and how a message's files reach Codex. `sharedRuntime` is Codex's shared app-server
 * on this computer; codex-remote.ts gives each device one of its own.
 */
export interface CodexRuntime {
  /** Opens the app-server's channel; without `start`, only one already running, else RpcUnavailable. */
  connect(handlers: Handlers, start: boolean): Promise<CodexChannel>;
  /** Settles once what the turns run on answers; throws RpcUnavailable, with the reason, when it cannot be reached. */
  ready(): Promise<void>;
  /** What thread/start names for a new conversation in `folder`. */
  thread(folder: string): object;
  /** Records a new conversation before its first message; throws when it cannot, and the conversation gets none. */
  bind(id: string, folder: string): void;
  /** What every turn/start of conversation `id` names beside its input. */
  turn(id: string): object;
  /** Stages a message's files where Codex reads them; throws RpcUnavailable, with why, when they cannot go. */
  stage(files: MessageFile[]): Promise<Staged>;
}

/** Codex's shared app-server, started on a user's action or a start by an app they allowed; files are staged under `attachmentRoot`. */
export function sharedRuntime(codexPath: string, attachmentRoot: string): CodexRuntime {
  return {
    connect: (handlers, start) => connectCodex(codexPath, handlers, { start }),
    ready: async () => {},
    thread: () => ({}),
    bind() {},
    turn: () => ({}),
    stage: (files) => stageAttachments(attachmentRoot, files).catch((error) => { throw new RpcUnavailable(error.message); }),
  };
}

/** A Codex client over `runtime`. `codexPath` also lists the models, from a short-lived app-server of its own. */
export function createCodex(codexPath: string, runtime: CodexRuntime): Codex {
  let connection: Promise<CodexChannel> | undefined;
  let closing = false;
  const threads = new Map<string, Thread>(), joined = new Set<string>(), listeners = new Map<string, Set<() => void>>();
  const thread = (id: string) => threads.get(id) ?? threads.set(id, { held: new Map(), changes: new Map() }).get(id)!;
  const changed = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };

  function onNotification(method: string, params: any) {
    const id = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!id) return;
    if (method === "item/completed" && params.item?.type === "userMessage") {
      const known = threads.get(id);
      known?.firstUser?.(params.turnId);
      if (known) delete known.firstUser;
      return;
    }
    if (method === "turn/completed") {
      const known = threads.get(id);
      if (known) delete known.firstUser;
    } else if (method === "thread/status/changed") thread(id).status = activityOf(params.status);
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
    else if (method !== "thread/settings/updated") return;
    changed(id);
  }

  function onRequest(nativeId: RequestId, method: string, params: any) {
    if (typeof params?.threadId !== "string" || typeof params.itemId !== "string") return;
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval") return;
    hold(params.threadId, nativeId, method, params);
  }

  // Holds a request with what it asks and, decided once here, whether the screen can show it whole and so approve it.
  function hold(id: string, nativeId: RequestId, method: string, params: any) {
    const requestId = randomUUID(), known = thread(id), asked = asks(method, params, known.changes.get(params.itemId));
    known.held.set(requestId, { nativeId, callId: params.itemId, method, params,
      request: { requestId, state: "pending", at: Number(params.startedAtMs) || Date.now(), asks: asked, card: cardOf(asked) } });
    changed(id);
  }

  /** The connection, opened with the app-server started when `start` and it is not running. */
  function channel(start: boolean) {
    if (closing) return Promise.reject(new RpcUnavailable("Codex is closing"));
    const opening = connection ??= runtime.connect({ onNotification, onRequest }, start).then((opened) => {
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

  /** Joins the conversation, so this connection hears of it, loading it in `policy()` when no Codex program has it loaded. */
  async function joinThread(rpc: CodexChannel, id: string, policy: LoadPolicy) {
    if (joined.has(id)) return;
    const answer = await resumeThread(rpc, id, await loaded(rpc, id) ? undefined : await policy());
    joined.add(id);
    const status = activityOf(answer?.thread?.status);
    if (status) thread(id).status = status;
  }

  // One message's input: its staged files' paths before the text, and each image also as an image.
  async function input(text: string, files: MessageFile[]) {
    if (!files.length) return { parts: [{ type: "text", text, text_elements: [] }] };
    const staged = await runtime.stage(files);
    const lines = staged.files.map(({ filename, path }) => `Attached file ${JSON.stringify(filename)} at ${JSON.stringify(path)}`);
    const images = staged.files.filter((file) => file.mimeType.startsWith("image/")).map(({ path }) => ({ type: "localImage", path }));
    return { directory: staged.directory, parts: [{ type: "text", text: lines.join("\n") + (text ? `\n\n${text}` : ""), text_elements: [] }, ...images] };
  }

  // A turn/start acknowledgement can precede the user item in the snapshot. Wait for both, in either
  // order, without delaying Start or asking another connection. A sample never writes a chat message.
  async function suggestTitle(rpc: CodexChannel, id: string, turn: string, user: Promise<string>, save: OnTitle) {
    if (await user !== turn || closing) return;
    const sample = await rpc.request("thread/sample", { threadId: id, expectedTurnId: turn, allowInProgressTurn: true,
      prompt: TITLE_PROMPT, disableMcp: true, effort: "low" });
    const title = typeof sample?.text === "string" ? sample.text.trim() : "";
    if (closing || sample?.sourceTurnId !== turn || !title || title.length > 80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) return;
    save(id, title);
    changed(id);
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
        if (!Array.isArray(page?.data)) throw new RpcUnavailable("Codex did not list its models");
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

    async start(folder, text, { model, effort, permissionMode, files = [], onTitle }) {
      let rpc: CodexChannel, id: string, message: Awaited<ReturnType<typeof input>>;
      try { message = await input(text, files); }
      catch (error) { return { kind: "refused", reason: (error as Error).message }; }
      // Files staged for a conversation that was not created, or a first message Codex refused, are not read.
      const discard = async () => { if (message.directory) await discardAttachments(message.directory); };
      try {
        await runtime.ready();
        rpc = await channel(true);
        const answer: any = await rpc.request("thread/start", { cwd: folder, ...runtime.thread(folder), ...(model ? { model } : {}), ...PERMISSION_MODES[permissionMode].policy });
        if (typeof answer?.thread?.id !== "string") return { kind: "unknown", reason: "Codex did not name the new conversation" };
        id = answer.thread.id;
        // Where the conversation runs is recorded before its first message, or it gets none.
        runtime.bind(id, folder);
      } catch (error) {
        if (error instanceof RpcUnconfirmed) return { kind: "unknown", reason: error.message };
        await discard();
        return { kind: "refused", reason: (error as Error).message };
      }
      // Codex writes nothing of a conversation until its first turn, so a refused first message leaves nothing behind.
      joined.add(id);
      const known = thread(id);
      const first = onTitle && new Promise<string>((resolve) => { known.firstUser = resolve; });
      try {
        const result = await rpc.request("turn/start", { threadId: id, input: message.parts, ...runtime.turn(id), ...(effort ? { effort } : {}) });
        const turn = result?.turn?.id;
        if (first && onTitle && typeof turn === "string" && turn)
          void suggestTitle(rpc, id, turn, first, onTitle).catch(() => {}); // Unsupported or failed: keep the prompt excerpt.
        else delete known.firstUser;
      } catch (error) {
        delete known.firstUser;
        if (!(error instanceof RpcRefused)) return { kind: "unknown", reason: (error as Error).message };
        await discard();
        return { kind: "refused", reason: error.message };
      }
      return { kind: "started", conversationId: id };
    },

    async send(id, { text, files, requestId }, policy) {
      let rpc: CodexChannel, message: Awaited<ReturnType<typeof input>>, turn: object;
      try {
        turn = runtime.turn(id);
        await runtime.ready();
        rpc = await channel(true);
        await joinThread(rpc, id, policy);
        message = await input(text, files);
      } catch (error) {
        // Nothing of the message has been written yet, however the step before it ended.
        throw error instanceof RpcUnconfirmed ? new RpcUnavailable(error.message) : error;
      }
      try {
        await rpc.request("turn/start", { threadId: id, clientUserMessageId: requestId, input: message.parts, ...turn });
      } catch (error) {
        if (message.directory && !(error instanceof RpcUnconfirmed)) await discardAttachments(message.directory);
        throw refusedAs(error);
      }
    },

    async stop(id) {
      const rpc = await channel(false);
      if (!await loaded(rpc, id)) throw new RpcUnavailable(ACTIVE_WRITER);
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
      const card = entry.request.card;
      if (decision === "approve" && (!card || "unreadable" in card)) return { unreadable: card?.unreadable ?? ASKS_UNSTATED };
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

const refusedAs = (error: unknown) =>
  error instanceof RpcRefused && /active writer/i.test(error.message) ? new RpcRefused(ACTIVE_WRITER, error.code) : error;

/** Whether a Codex program has the conversation loaded on Codex's shared app-server. */
async function loaded(rpc: CodexChannel, id: string) {
  let cursor: string | null = null;
  do {
    const page: { data?: unknown[]; nextCursor?: string | null } = await rpc.request("thread/loaded/list", { cursor, limit: 200 });
    if (page.data?.includes(id)) return true;
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return false;
}

/** `thread/resume`: joins a loaded conversation as it is, or loads one in `policy`. Answers Codex's answer. */
function resumeThread(rpc: CodexChannel, id: string, policy: Policy | undefined): Promise<any> {
  return rpc.request("thread/resume", { threadId: id, excludeTurns: true, ...policy }).catch((error) => { throw refusedAs(error); });
}

/**
 * One text message on a connection the caller opened and closes, for the coding mailbox: a conversation a Codex
 * program has loaded takes it as it is, with its own settings, and this connection does not join it; one no Codex
 * program has loaded is loaded first in `policy()`, only when the caller gives one. Answers the id of the turn it
 * started. As `send`: RpcUnconfirmed only when Codex gave no clear answer to the message itself, which it may have
 * taken (it keeps every copy, so it is never sent again); any other failure means nothing was sent.
 */
export async function sendOnce(rpc: CodexChannel, id: string, { text, messageId }: { text: string; messageId: string },
  policy: LoadPolicy | undefined): Promise<string> {
  try {
    if (!await loaded(rpc, id)) {
      if (!policy) throw new RpcUnavailable("No Codex program has this conversation loaded, and live-only delivery was requested");
      const answer = await resumeThread(rpc, id, await policy());
      if (answer?.thread?.id !== id) throw new RpcUnavailable("Codex did not confirm the requested session");
    }
  } catch (error) {
    // Nothing of the message has been written yet, however the step before it ended.
    throw error instanceof RpcUnconfirmed ? new RpcUnavailable(error.message) : error;
  }
  const answer: any = await rpc.request("turn/start", { threadId: id, clientUserMessageId: messageId, input: [{ type: "text", text, text_elements: [] }] })
    .catch((error) => { throw refusedAs(error); });
  if (typeof answer?.turn?.id !== "string") throw new RpcUnconfirmed("Codex did not name the turn it started");
  return answer.turn.id;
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
 * What an approval request asks: a plain command as itself, with its folder; plain file changes as their diffs, from
 * the changes its item named. A request that asks for more (network access, extra permissions, input to a running
 * terminal, a moved file, a writable root) is everything it asks, with the changes its item named. A file change
 * whose changes this connection never heard of is not known here.
 */
function asks(method: string, params: any, changes: unknown[] | undefined): Asks {
  const { threadId, turnId, itemId, startedAtMs, approvalId, availableDecisions, environmentId, commandActions,
    proposedExecpolicyAmendment, proposedNetworkPolicyAmendments, ...rest } = params;
  // A plain answer never adopts a proposed rule, so the proposals are not what it approves.
  const asked = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null && value !== undefined));
  if (method === "item/commandExecution/requestApproval") {
    const { command, cwd, reason, kind = "command", ...more } = asked;
    return kind === "command" && typeof command === "string" && !Object.keys(more).length ? { command, ...(typeof cwd === "string" && cwd ? { folder: cwd } : {}) }
      : { input: asked };
  }
  const { reason, ...more } = asked;
  if (!changes) return { unknown: CHANGES_UNSHOWN };
  const diffs = changes.every(plain) && !Object.keys(more).length ? diffsOf(changes) : undefined;
  return diffs ? { diffs } : { input: { ...asked, changes } };
}

// A change shown whole as a diff: a file added, deleted, or changed where it is.
const plain = (change: any) => typeof change?.path === "string" && typeof change.diff === "string"
  && (["add", "delete"].includes(change.kind?.type) || change.kind?.type === "update" && !change.kind.move_path);

// Codex's changes as diffs: an added or deleted file's diff is its content. Nothing when one cannot be read.
function diffsOf(changes: any[]): Diff[] | undefined {
  try {
    return changes.flatMap(({ path, kind, diff }) => kind.type === "add" ? [fromStrings(path, "", diff)] : kind.type === "delete" ? [fromStrings(path, diff, "")]
      : fromPatch(diff).map((parsed) => ({ ...parsed, file: path })));
  } catch { return undefined; }
}

// Codex reports a turn's start in seconds.
const startOf = (turn: any) => typeof turn?.startedAt === "number" ? turn.startedAt * 1000 : Date.now();
