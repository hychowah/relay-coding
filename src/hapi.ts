import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { io } from "socket.io-client";
import { computePendingRequestKinds } from "../build/hapi-chat.js";
import { followUpQuestion, type SessionActivity } from "./conversation.ts";
import type { Agent } from "./config.ts";

/**
 * Reads only cliApiToken and machineId from hapi's settings file. Its other keys
 * and its text never appear in a message.
 */
export function readHapiSettings(file: string) {
  let settings: any;
  try { settings = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("hapi's settings file cannot be read as JSON."); }
  const pick = (key: string) => {
    const value = settings?.[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`hapi's settings file has no ${key}.`);
    return value.trim();
  };
  return { accessToken: pick("cliApiToken"), machineId: pick("machineId") };
}

/** Every reason is a phrase without a final full stop, safe to show the user: it never contains the access token. */
export type StartOutcome =
  | { kind: "refused"; reason: string; trustDirectory?: string } // nothing was created; the draft can be started again
  | { kind: "unknown"; reason: string } // a session may or may not exist
  | { kind: "unsent"; sessionId: string; reason: string } // created, but the request was not delivered
  | { kind: "started"; sessionId: string };

/** The list has request counts and kinds. A full session has the requests themselves. */
function activity(active: boolean, thinking: boolean, pending: number, kinds: string[]): SessionActivity {
  if (!active) return { status: "stopped" };
  if (pending) return { status: "waiting", ...(kinds.includes("input") && !kinds.includes("permission") ? { asking: true } : {}) };
  return { status: thinking ? "running" : "idle" };
}

export const sessionActivity = (session: any) => activity(session.active, session.thinking,
  Object.keys(session.agentState?.requests ?? {}).length, computePendingRequestKinds(session.agentState));

/** A hapi session as the screen lists it. Titles are untrusted text. */
export interface ListedSession extends SessionActivity {
  sessionId: string;
  replyRevision?: number;
  title: string;
  path: string; // the session's folder
  agent: string;
  active: boolean;
  lastUsedAt: number; // the user's last message, else creation, in milliseconds
  agentSessionId?: string; // its Claude Code or Codex conversation id
  archived: boolean;
  pinned: boolean; // shown above all projects
}

/** One session as hapi holds it: its raw summary (metadata, agent state, settings) and its latest messages. */
export interface SessionData extends MessagePage {
  session: any;
  nativeSessionId?: string; // current native conversation ID; unavailable before the agent initializes
  models?: CodexModel[]; // a running Codex session's models
}

export interface MessagePosition { at: number; seq: number }
interface MessagePage {
  messages: unknown[];
  replyRevision?: number;
  before: MessagePosition | null;
  epoch?: number;
  range?: { first: MessagePosition; last: MessagePosition };
}

/** A Codex model as hapi lists it: its reasoning efforts, and whether Codex uses it by default. */
export interface CodexModel { id: string; label: string; efforts: string[]; default: boolean }

export interface Settings { model?: string; effort?: string; permissionMode?: string }

export interface MessageFile { filename: string; mimeType: string; content: string; size: number }

export interface SessionEvent { type: string; sessionId: string; active?: boolean }

/** A shell hapi runs in a session's folder. */
export interface Terminal {
  /** The shell's output, in batches. It ends after close(), and throws hapi's reason, safe to show, when hapi ends the terminal. */
  output: AsyncIterable<string>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

const MESSAGES_SHOWN = 200; // hapi's largest page
const TERMINAL_BACKLOG = 1_000_000; // characters of unread output kept; older ones are dropped
const TERMINAL_OPEN_LIMIT = 30_000; // ms for hapi to open a terminal
const ATTACH_WAIT = 5_000; // ms to wait for hapi to mark a new attachment active

// hapi text shown to the user: short, and without the token in case it is echoed.
const shown = (accessToken: string, text: string) => text.replaceAll(accessToken, "[hidden]").slice(0, 300);

// hapi explains failures in {error} or {message}.
function explain(accessToken: string, body: any, status?: number) {
  const raw: string = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
  const clean = shown(accessToken, raw);
  return `hapi said "${clean || "nothing"}"${status ? ` with HTTP ${status}` : ""}`;
}

const field = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const id = (value: string) => encodeURIComponent(value);
const codexModelsOf = (body: any): CodexModel[] | undefined => Array.isArray(body?.models) ? body.models.map((model: any) => ({
  id: field(model?.id, 200), label: field(model?.displayName, 200) || field(model?.id, 200),
  efforts: Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts.filter((e: unknown) => typeof e === "string") : [],
  default: model?.isDefault === true })) : undefined;

/**
 * The conversation started outside hapi that a hapi session is attached to (hapi cli/src/claude/existing.ts and
 * cli/src/codex/shared/existing.ts), from the session's metadata; none for a session hapi started.
 */
export function outsideOf(metadata: any): { agent: Agent; id: string } | undefined {
  const id = metadata?.codexLiveAttachment ? metadata.codexSessionId
    : metadata?.claudeLiveAttachment || metadata?.nativeSessionConnectRequired ? metadata.claudeSessionId : undefined;
  return typeof id === "string" && id ? { agent: metadata.codexLiveAttachment ? "codex" : "claude", id } : undefined;
}

/** A running hapi attachment backed by the given native Claude Code conversation. */
export const isLiveClaudeAttachment = (session: any, id: string) =>
  session?.active === true && session.metadata?.claudeLiveAttachment === true && session.metadata.claudeSessionId === id;

export class Hapi {
  private readonly url: string;
  private readonly settingsFile: string;
  private signedIn?: Promise<{ accessToken: string; machineId: string; jwt: string }>;
  private readonly codexModels = new Map<string, SessionData["models"]>();

  constructor(url: string, settingsFile: string) {
    this.url = url;
    this.settingsFile = settingsFile;
  }

  /** Reads the settings file and signs in. The token goes only to this call. Its errors are phrases safe to show. */
  private async signIn() {
    let settings;
    try { settings = readHapiSettings(this.settingsFile); }
    catch (error) { throw new Error((error as Error).message.replace(/\.$/, "")); }
    const auth = await this.request("POST", "/api/auth", { accessToken: settings.accessToken });
    const body: any = await auth.json().catch(() => null);
    if (!auth.ok || typeof body?.token !== "string")
      throw new Error(`sign-in failed: ${explain(settings.accessToken, body, auth.status)}`);
    return { ...settings, jwt: body.token as string };
  }

  /** The cached sign-in. A failed sign-in is not kept. */
  private auth() {
    this.signedIn ??= this.signIn().catch((error) => { this.signedIn = undefined; throw error; });
    return this.signedIn;
  }

  private async request(method: string, path: string, body?: unknown, jwt?: string, signal?: AbortSignal) {
    try {
      return await fetch(this.url + path, { method, redirect: "error", signal,
        headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (error) {
      if (signal?.aborted && (error as Error).name === "AbortError") throw error;
      throw new Error("hapi did not answer");
    }
  }

  /** One signed-in call. When hapi no longer accepts the cached sign-in, signs in again once. */
  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal) {
    let auth = await this.auth();
    let response = await this.request(method, path, body, auth.jwt, signal);
    if (response.status === 401) {
      this.signedIn = undefined;
      auth = await this.auth();
      response = await this.request(method, path, body, auth.jwt, signal);
    }
    return { response, auth };
  }

  /** A JSON call. Longer than hapi's own 60-second spawn limit, so hapi answers first. */
  private async json(method: string, path: string, body?: unknown) {
    const { response, auth } = await this.call(method, path, body, AbortSignal.timeout(90_000));
    return { response, body: await response.json().catch(() => null) as any, auth };
  }

  /** A JSON call that throws hapi's reason, safe to show, unless hapi accepts. */
  private async expect(method: string, path: string, body?: unknown) {
    const result = await this.json(method, path, body);
    if (!result.response.ok) throw new Error(explain(result.auth.accessToken, result.body, result.response.status));
    return result.body;
  }

  /**
   * Creates an empty session, then sends the request: hapi refuses a prompt on the create call. A model or
   * effort left out gets hapi's own default for the agent; Codex's effort is its reasoning effort.
   */
  async start(directory: string, agent: Agent, permissionMode: string, text: string,
    { model, effort }: { model?: string; effort?: string } = {}): Promise<StartOutcome> {
    let machineId: string;
    try { ({ machineId } = await this.auth()); }
    catch (error) { return { kind: "refused", reason: (error as Error).message }; }

    let spawn;
    // hapi's own default when permissionMode is omitted can skip approvals, so always send it.
    try { spawn = await this.json("POST", `/api/machines/${id(machineId)}/spawn`, { directory, agent, permissionMode,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? agent === "codex" ? { modelReasoningEffort: effort } : { effort } : {}) }); }
    catch (error) { return { kind: "unknown", reason: (error as Error).message }; }
    const result = spawn.body, accessToken = spawn.auth.accessToken;
    if (!spawn.response.ok) return { kind: "refused", reason: explain(accessToken, result, spawn.response.status) };
    if (typeof result?.sessionId === "string" && result.sessionId) {
      const sessionId: string = result.sessionId;
      try {
        await this.send(sessionId, text);
        return { kind: "started", sessionId };
      } catch (error) {
        return { kind: "unsent", sessionId, reason: (error as Error).message };
      }
    }
    // hapi reports spawn failures as 200 {type:"error"}. childStarted:false means no process started
    // and hapi removed its placeholder; runner_upgrade_required is refused before any spawn. Any other
    // error may leave a session behind (hapi syncEngine.spawnSession keeps its placeholder).
    if (result?.type === "error" && (result.childStarted === false || result.code === "runner_upgrade_required"))
      return { kind: "refused", reason: explain(accessToken, result) };
    return { kind: "unknown", reason: result ? explain(accessToken, result) : "hapi's answer could not be read" };
  }

  /**
   * hapi's sessions, archived ones included. Its list's metadata names each one's conversation, but not whether hapi
   * started it (see outsideOf). Throws a phrase safe to show.
   */
  async sessions(): Promise<ListedSession[]> {
    // 500 is hapi's maximum. hapi's default order (pinned first, then last message) applies before that cap.
    const list = await this.json("GET", "/api/sessions?limit=500");
    if (!list.response.ok || !Array.isArray(list.body?.sessions))
      throw new Error(explain(list.auth.accessToken, list.body, list.response.status));
    return list.body.sessions.filter((session: any) => typeof session?.id === "string" && session.id).map((session: any) => ({
      ...activity(session.active, session.thinking, session.pendingRequestsCount, session.pendingRequestKinds ?? []),
      replyRevision: session.contentRevision, sessionId: session.id, title: titleOf(session.metadata),
      path: field(session.metadata?.path, 1000), agent: field(session.metadata?.flavor, 40), active: session.active === true,
      // Last use as hapi's own list orders it: updatedAt also moves when hapi's runner reconnects.
      lastUsedAt: Number(session.lastUserMessageAt) || Number(session.createdAt) || 0,
      ...(field(session.metadata?.agentSessionId, 200) ? { agentSessionId: field(session.metadata.agentSessionId, 200) } : {}),
      pinned: session.globalPinned === true,
      // Archived sessions are closed (hapi sessionLifecycle.ts) and would crowd out the ones in use.
      archived: session.metadata?.lifecycleState === "archived" }));
  }

  /** One session's summary as hapi holds it (metadata, agent state, settings), without messages. Throws a phrase safe to show. */
  async summary(sessionId: string): Promise<any> {
    return (await this.expect("GET", `/api/sessions/${id(sessionId)}`))?.session;
  }

  /** One session with its latest messages. Throws a phrase safe to show. */
  async session(sessionId: string): Promise<SessionData> {
    const [session, page] = await Promise.all([
      this.summary(sessionId),
      this.messages(sessionId),
    ]);
    const models = await this.models(sessionId, session);
    const meta = session?.metadata;
    const nativeId = meta?.flavor === "claude" ? meta.claudeSessionId : meta?.flavor === "codex" ? meta.codexSessionId : undefined;
    return { session, ...page, ...(typeof nativeId === "string" && nativeId.trim() ? { nativeSessionId: nativeId } : {}),
      ...(models ? { models } : {}) };
  }

  /** A bounded message page in hub order. The cursor also accounts for rows hidden by hapi. */
  async messages(sessionId: string, before?: MessagePosition): Promise<MessagePage> {
    const cursor = before ? `&beforeAt=${before.at}&beforeSeq=${before.seq}` : "";
    const result = await this.expect("GET", `/api/sessions/${id(sessionId)}/messages?limit=${MESSAGES_SHOWN}${cursor}`);
    if (!Array.isArray(result?.messages)) throw new Error("hapi returned an unreadable message page");
    const { hasMore, nextBeforeAt, nextBeforeSeq, snapshotHeadAt, snapshotHeadSeq, readThroughRevision, epoch } = result.page ?? {};
    const position = (at: unknown, seq: unknown): MessagePosition | null =>
      typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0
        ? { at, seq } : null;
    const first = position(nextBeforeAt, nextBeforeSeq);
    const last = before ? null : position(snapshotHeadAt, snapshotHeadSeq);
    const next = hasMore === true && first && (!before || first.at < before.at || (first.at === before.at && first.seq < before.seq))
      ? first : null;
    if (before && hasMore === true && next === null) throw new Error("hapi did not advance the history cursor");
    return { messages: result.messages, replyRevision: readThroughRevision, before: next, epoch, ...(first && last ? { range: { first, last } } : {}) };
  }

  /** A running Codex session's models: hapi lists them only while it runs, and they do not change during the run. */
  async models(sessionId: string, session: any): Promise<CodexModel[] | undefined> {
    let models = this.codexModels.get(sessionId);
    if (!models && session?.active && session.metadata?.flavor === "codex") {
      const listed = await this.json("GET", `/api/sessions/${id(sessionId)}/codex-models`).catch(() => null);
      models = listed?.response.ok ? codexModelsOf(listed.body) : undefined;
      if (models) this.codexModels.set(sessionId, models);
    }
    return models;
  }

  /** The Codex models a new session on this machine may use; none when hapi cannot list them. */
  async machineCodexModels(): Promise<CodexModel[]> {
    try {
      const { machineId } = await this.auth();
      const listed = await this.json("GET", `/api/machines/${id(machineId)}/codex-models`);
      return (listed.response.ok && codexModelsOf(listed.body)) || [];
    } catch { return []; }
  }

  async pin(sessionId: string, pinned: boolean) {
    await this.expect("PUT", `/api/sessions/${id(sessionId)}/pin`, { mode: pinned ? "global" : "none" });
  }

  async rename(sessionId: string, title: string) {
    await this.expect("PATCH", `/api/sessions/${id(sessionId)}`, { name: title });
  }

  /** Sends exactly this text. hapi refuses an inactive session. */
  async send(sessionId: string, text: string, file?: MessageFile) {
    const base = `/api/sessions/${id(sessionId)}`;
    if (!file) {
      await this.expect("POST", `${base}/messages`, { text });
      return;
    }
    const { filename, mimeType, content, size } = file;
    const upload = await this.json("POST", `${base}/upload`, { filename, mimeType, content });
    if (!upload.response.ok || upload.body?.success !== true || typeof upload.body.path !== "string" || !upload.body.path)
      throw new Error("hapi could not upload the file");
    const path: string = upload.body.path;
    const attachments = [{ id: randomUUID(), filename, mimeType, size, path }];
    const sent = await this.json("POST", `${base}/messages`, { text, attachments }).catch(() => null);
    // Keep the upload when the message might have reached the agent.
    if (!sent || sent.response.status >= 500)
      throw new Error("hapi did not confirm delivery. Check the conversation before sending again");
    if (!sent.response.ok) {
      await this.json("POST", `${base}/upload/delete`, { path }).catch(() => {});
      throw new Error(explain(sent.auth.accessToken, sent.body, sent.response.status));
    }
  }

  /**
   * Starts a stopped session again with this permission mode, and returns its hapi id, which can be a new
   * one (hapi syncEngine.resumeSession merges the old session into it). The mode is always sent:
   * otherwise hapi uses the session's last one.
   */
  async resume(sessionId: string, permissionMode: string): Promise<string> {
    const resumed = await this.expect("POST", `/api/sessions/${id(sessionId)}/resume`, { permissionMode });
    return typeof resumed?.sessionId === "string" && resumed.sessionId ? resumed.sessionId : sessionId;
  }

  /** Answers a permission request. One already answered or gone (404 or 409) counts as done. */
  async answer(sessionId: string, requestId: string, decision: "approve" | "deny") {
    const { response, body, auth } = await this.json("POST", `/api/sessions/${id(sessionId)}/permissions/${id(requestId)}/${decision}`, {});
    if (!response.ok && response.status !== 404 && response.status !== 409) throw new Error(explain(auth.accessToken, body, response.status));
  }

  /** Hapi dismisses an optional question on deny. Free text uses its user_note format. */
  async answerFollowUp(sessionId: string, requestId: string, text?: string): Promise<boolean> {
    const session = await this.summary(sessionId);
    const request = session?.agentState?.requests?.[requestId];
    const question = followUpQuestion(requestId, request?.tool, request?.arguments);
    if (!session?.active || !question) return false;
    const value = question.options.some((option) => option.label === text) ? text : `user_note: ${text}`;
    const decision = text === undefined ? "deny" : "approve";
    const payload = text === undefined ? {} : { answers: { [question.id]: { answers: [value] } } };
    const { response, body, auth } = await this.json("POST", `/api/sessions/${id(sessionId)}/permissions/${id(requestId)}/${decision}`, payload);
    if (response.status === 404 || response.status === 409) return false;
    if (!response.ok) throw new Error(explain(auth.accessToken, body, response.status));
    return true;
  }

  async abort(sessionId: string) {
    await this.expect("POST", `/api/sessions/${id(sessionId)}/abort`, {});
  }

  /** Changes the model, effort or permission mode. Claude Code's effort and Codex's reasoning effort are separate hapi calls. */
  async setSettings(sessionId: string, agent: string, settings: Settings) {
    const path = `/api/sessions/${id(sessionId)}`;
    if (settings.model !== undefined) await this.expect("POST", `${path}/model`, { model: settings.model });
    if (settings.effort !== undefined) await (agent === "codex"
      ? this.expect("POST", `${path}/model-reasoning-effort`, { modelReasoningEffort: settings.effort })
      : this.expect("POST", `${path}/effort`, { effort: settings.effort }));
    if (settings.permissionMode !== undefined) await this.expect("POST", `${path}/permission-mode`, { mode: settings.permissionMode });
  }

  /** A just-woken worker may be listed before the native picker can read its prompt. */
  async setNativeClaudeSetting(sessionId: string, settings: Settings, justWoke: boolean) {
    const setting = settings.model !== undefined ? "model" : "effort";
    const path = `/api/sessions/${id(sessionId)}/${setting}`, deadline = Date.now() + 4_000;
    for (;;) {
      const { response, body, auth } = await this.json("POST", path, { [setting]: settings[setting] });
      if (response.ok) return;
      // The live picker gives this refusal before typing anything. Never repeat an unconfirmed operation.
      if (!justWoke || Date.now() >= deadline || response.status !== 409
        || body?.error !== "Finish the terminal prompt or draft before changing settings.")
        throw new Error(explain(auth.accessToken, body, response.status));
      await new Promise((done) => setTimeout(done, 250));
    }
  }

  /**
   * The sessions that change, from hapi's event stream, until it ends or `signal` aborts: hapi's event type
   * and, when the event says it, whether the session now runs. hapi repeats session-updated for every
   * active session every few seconds, so `active` tells a real change from a repeat.
   */
  async *events(signal: AbortSignal): AsyncGenerator<SessionEvent> {
    const { response, auth } = await this.call("GET", "/api/events?all=true", undefined, signal);
    if (!response.ok || !response.body) throw new Error(explain(auth.accessToken, await response.json().catch(() => null), response.status));
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          let event: any;
          try { event = JSON.parse(line.slice(5)); } catch { continue; }
          if (typeof event?.sessionId !== "string" || !event.sessionId) continue;
          const active = event.type === "session-ended" ? false : event.data?.active;
          yield { type: String(event.type), sessionId: event.sessionId, ...(typeof active === "boolean" ? { active } : {}) };
        }
      }
    }
  }

  /**
   * Opens a shell in the session's folder through hapi's terminal socket. hapi opens one only while the
   * session's CLI is connected and refuses with its reason otherwise. Throws a phrase safe to show.
   */
  async openTerminal(sessionId: string, cols: number, rows: number): Promise<Terminal> {
    // A fresh sign-in, which lasts 4 hours in hapi: the socket keeps the one it connected with.
    this.signedIn = undefined;
    const auth = await this.auth();
    const terminalId = randomUUID();
    // No reconnection: hapi would replay the terminal's whole scrollback to the new socket. Websocket only, as hapi's CLI.
    const socket = io(`${this.url}/terminal`, { path: "/socket.io/", transports: ["websocket"], reconnection: false,
      auth: { token: auth.jwt } });
    let pending = "", ended = false, reason = "", opened = false, wake = () => {};
    let ready!: () => void, refuse!: (error: Error) => void;
    const open = new Promise<void>((resolve, reject) => { ready = resolve; refuse = reject; });
    // Ends the terminal once and tells hapi to close it. `why` is hapi's reason, or empty when this app closes it.
    const end = (why: string) => {
      if (ended) return;
      ended = true;
      reason = why;
      if (socket.connected) {
        socket.emit("terminal:close", { terminalId });
        // socket.io ignores an event that arrives with the disconnect, and hapi would keep the shell until it idles out.
        setTimeout(() => socket.disconnect(), 1000);
      } else socket.disconnect();
      wake();
      if (!opened) refuse(new Error(why));
    };
    const ours = (payload: any) => payload?.terminalId === terminalId;
    socket.on("connect", () => socket.emit("terminal:create", { sessionId, terminalId, cols, rows }));
    socket.on("connect_error", (error) => end(`hapi's terminal did not connect: ${shown(auth.accessToken, error.message)}`));
    socket.on("terminal:ready", (payload) => { if (ours(payload)) { opened = true; ready(); } });
    socket.on("terminal:output", (payload) => {
      if (!ours(payload) || typeof payload.data !== "string") return;
      pending += payload.data;
      if (pending.length > TERMINAL_BACKLOG) pending = pending.slice(-TERMINAL_BACKLOG);
      wake();
    });
    socket.on("terminal:exit", (payload) => {
      if (ours(payload)) end(`the shell exited${typeof payload.code === "number" ? ` with code ${payload.code}` : ""}`);
    });
    socket.on("terminal:error", (payload) => { if (ours(payload)) end(explain(auth.accessToken, payload)); });
    socket.on("disconnect", (why) => end(`hapi's terminal connection closed (${why})`));

    const timer = setTimeout(() => end("hapi did not open the terminal in time"), TERMINAL_OPEN_LIMIT);
    try { await open; } finally { clearTimeout(timer); }

    async function* output() {
      while (true) {
        if (pending) { const batch = pending; pending = ""; yield batch; }
        else if (ended) { if (reason) throw new Error(reason); return; }
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    }
    return {
      output: output(),
      write: (data) => { if (!ended) socket.emit("terminal:write", { terminalId, data }); },
      resize: (cols, rows) => { if (!ended) socket.emit("terminal:resize", { terminalId, cols, rows }); },
      close: () => end(""),
    };
  }

  /**
   * Opens hapi's attachment to an outside conversation and polls for an active summary.
   * Always returns the attachment ID after a successful open. This starts no agent or conversation.
   */
  async attach(agent: Agent, conversationId: string): Promise<{ sessionId: string; session?: any }> {
    const { machineId } = await this.auth();
    const opened = await this.expect("POST", "/api/existing-sessions/open", { machineId, flavor: agent, sessionId: conversationId });
    if (typeof opened?.sessionId !== "string" || !opened.sessionId) throw new Error("hapi's answer could not be read");
    const { sessionId } = opened;
    for (const end = Date.now() + ATTACH_WAIT; Date.now() < end;) {
      const session = await this.summary(sessionId).catch(() => null);
      if (session?.active) return { sessionId, session };
      await new Promise((done) => setTimeout(done, 250));
    }
    return { sessionId };
  }
}

/** hapi's own title order: name, then summary, then the prompt title. */
export const titleOf = (metadata: any) =>
  field(metadata?.name, 200) || field(metadata?.summary?.text, 200) || field(metadata?.promptTitle, 200);
