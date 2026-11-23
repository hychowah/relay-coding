import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { io } from "socket.io-client";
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
  | { kind: "refused"; reason: string } // hapi created nothing; the draft can be started again
  | { kind: "unknown"; reason: string } // a session may or may not exist
  | { kind: "unsent"; sessionId: string; reason: string } // created, but the request was not delivered
  | { kind: "started"; sessionId: string };

/**
 * A session as the screen lists it. Titles are untrusted text. A conversation started outside hapi
 * (Claude Code or Codex in a terminal) has no hapi id until it is opened, so it carries `outside`,
 * or `unavailable` when hapi cannot open it.
 */
export interface ListedSession {
  sessionId: string; // hapi's id, or "" for a conversation hapi has not opened
  outside?: { agent: string; id: string }; // that conversation's own agent and id, for opening it
  unavailable?: string; // why hapi cannot open this conversation now
  title: string;
  path: string; // the session's folder
  agent: string;
  active: boolean;
  /**
   * hapi sessions: the user's last message, else creation. Conversations outside hapi: their transcript's last
   * write, or for a running one its start (hapi reports no more). Milliseconds.
   */
  lastUsedAt: number;
}

/** One session as hapi holds it: its raw summary (metadata, agent state, settings) and its latest messages. */
export interface SessionData {
  session: any;
  messages: unknown[];
  earlier: boolean; // hapi has older messages than these
  models?: CodexModel[]; // a running Codex session's models
}

/** A Codex model as hapi lists it: its reasoning efforts, and whether Codex uses it by default. */
export interface CodexModel { id: string; label: string; efforts: string[]; default: boolean }

export interface Settings { model?: string; effort?: string; permissionMode?: string }

export interface SessionEvent { type: string; sessionId: string; active?: boolean }

/** hapi's answer to a send into a live Claude Code terminal. */
const LIVE_STATUSES = ["sent", "queued", "terminal-required", "unconfirmed"] as const;
export type LiveStatus = typeof LIVE_STATUSES[number];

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
// hapi finds the conversations outside it by reading every transcript on the machine, which takes seconds, so
// a load shows the last scan and starts a new one in the background once that scan is this old (ms).
const OUTSIDE_FRESH = 30_000;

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

/** A conversation started outside hapi, as hapi's scan of this machine found it: only what the list shows. */
interface Conversation { id: string; agent: string; title: string; path: string; live: boolean; usedAt: number; hapiSessionId?: string }

export class Hapi {
  private readonly url: string;
  private readonly settingsFile: string;
  private signedIn?: Promise<{ accessToken: string; machineId: string; jwt: string }>;
  private readonly codexModels = new Map<string, SessionData["models"]>();
  // The last scan for conversations outside hapi that succeeded, and when it needs a new one. A failed scan
  // replaces neither; its reason, a phrase safe to show, shows until a scan succeeds.
  private outside?: { conversations: Conversation[]; warning?: string; staleAt: number };
  private outsideFailure?: string;
  private scanning?: Promise<void>;
  // The conversations the user opened from the screen ("agent:id" → hapi session id), so a scan that began
  // before an open still lists it once; and how many opens there have been, so such a scan is not kept fresh.
  private readonly opened = new Map<string, string>();
  private opens = 0;
  private readonly outsideListeners = new Set<() => void>();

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
   * The sessions that are not archived, most recently used first: hapi's own sessions and the
   * conversations hapi finds on this machine that were started outside it. Archived sessions are
   * closed (hapi sessionLifecycle.ts) and would crowd out the ones in use. hapi's own list is always
   * fresh; the conversations outside it come from the last good scan (see OUTSIDE_FRESH), waited for
   * only when there is none. Throws a phrase safe to show; `warning` says when some or all of the
   * conversations outside hapi could not be listed.
   */
  async sessions(): Promise<{ sessions: ListedSession[]; warning?: string }> {
    const [list, outside] = await Promise.all([
      // 500 is hapi's maximum. hapi's default order (pinned first, then last message) applies before that cap.
      this.json("GET", "/api/sessions?limit=500"),
      this.lastScan(),
    ]);
    if (!list.response.ok || !Array.isArray(list.body?.sessions))
      throw new Error(explain(list.auth.accessToken, list.body, list.response.status));

    const found = new Map<string, ListedSession>();
    for (const session of list.body.sessions) {
      if (typeof session?.id !== "string" || !session.id || session.metadata?.lifecycleState === "archived") continue;
      found.set(session.id, {
        sessionId: session.id, title: titleOf(session.metadata),
        path: field(session.metadata?.path, 1000), agent: field(session.metadata?.flavor, 40), active: session.active === true,
        // Last use as hapi's own list orders it: updatedAt also moves when hapi's runner reconnects.
        lastUsedAt: Number(session.lastUserMessageAt) || Number(session.createdAt) || 0,
      });
    }

    for (const { id: outsideId, agent, title, path, live, usedAt, hapiSessionId } of outside.conversations) {
      // One hapi already opened is listed once, as its hapi session; its use outside hapi counts too.
      // A linked session that hapi archived stays hidden.
      if (hapiSessionId !== undefined) {
        const linked = found.get(hapiSessionId);
        if (linked) {
          linked.lastUsedAt = Math.max(linked.lastUsedAt, usedAt);
          linked.active ||= live;
        }
        continue;
      }
      // hapi opens a Codex conversation only while the Codex app has it loaded (hapi
      // cli/src/codex/shared/attached.ts); it never resumes a stopped one itself.
      const reach = agent === "codex" && !live ? { unavailable: "Open it in Codex first; hapi opens a Codex conversation only while Codex has it loaded" }
        : { outside: { agent, id: outsideId } };
      found.set(`outside:${agent}:${outsideId}`, { sessionId: "", ...reach, title, path, agent, active: live, lastUsedAt: usedAt });
    }
    return { sessions: [...found.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt), ...(outside.warning ? { warning: outside.warning } : {}) };
  }

  /** The last good scan's conversations at once, starting a new scan when it is old; waits only when there is none. */
  private async lastScan() {
    if (!this.outside || Date.now() >= this.outside.staleAt) {
      const scan = this.scanOutside();
      if (!this.outside) await scan;
    }
    const failure = this.outsideFailure && (this.outside
      ? `Sessions started outside hapi could not be refreshed: ${this.outsideFailure}. Showing the last list.`
      : `Sessions started outside hapi could not be listed: ${this.outsideFailure}.`);
    return { conversations: this.outside?.conversations ?? [], warning: failure || this.outside?.warning };
  }

  /** Scans for the conversations outside hapi, unless a scan is running already. Never rejects. */
  scanOutside(): Promise<void> {
    return this.scanning ??= this.scan().finally(() => { this.scanning = undefined; });
  }

  /** Calls `listener` when a scan finds that the conversations outside hapi changed. Returns its removal. */
  onOutsideChange(listener: () => void) {
    this.outsideListeners.add(listener);
    return () => { this.outsideListeners.delete(listener); };
  }

  private async scan() {
    const opens = this.opens;
    try {
      const { machineId } = await this.auth();
      const { response, body, auth } = await this.json("GET", `/api/existing-sessions?machineId=${id(machineId)}`);
      if (!response.ok || !Array.isArray(body?.sessions)) throw new Error(explain(auth.accessToken, body, response.status));
      const conversations: Conversation[] = body.sessions.map((conversation: any) => {
        const outsideId = field(conversation?.id, 200), agent = field(conversation?.flavor, 40);
        const hapiSessionId = typeof conversation?.hapiSessionId === "string" ? conversation.hapiSessionId : this.opened.get(`${agent}:${outsideId}`);
        return { id: outsideId, agent, title: field(conversation?.title, 200), path: field(conversation?.cwd, 1000),
          live: conversation?.live === true, usedAt: Number(conversation?.modifiedAt) || 0, ...(hapiSessionId !== undefined ? { hapiSessionId } : {}) };
      }).filter((conversation: Conversation) => conversation.id);
      // hapi still answers when one agent's conversations cannot be listed, and says why in warnings.
      const partial = (Array.isArray(body.warnings) ? body.warnings : [])
        .filter((text: unknown) => typeof text === "string" && text.trim()).slice(0, 5)
        .map((text: string) => shown(auth.accessToken, text.trim()).replace(/\.$/, ""));
      const before = this.outside;
      // A list made before an open may miss its change, so the next load scans again.
      this.outside = { conversations, staleAt: this.opens === opens ? Date.now() + OUTSIDE_FRESH : 0,
        ...(partial.length ? { warning: `Some sessions started outside hapi could not be listed: ${partial.join("; ")}.` } : {}) };
      this.outsideFailure = undefined;
      if (before && JSON.stringify(before.conversations) !== JSON.stringify(conversations))
        for (const listener of this.outsideListeners) listener();
    } catch (error) {
      this.outsideFailure = (error as Error).message;
    }
  }

  /** One session's summary as hapi holds it (metadata, agent state, settings), without messages. Throws a phrase safe to show. */
  async summary(sessionId: string): Promise<any> {
    return (await this.expect("GET", `/api/sessions/${id(sessionId)}`))?.session;
  }

  /** One session with its latest messages. Throws a phrase safe to show. */
  async session(sessionId: string): Promise<SessionData> {
    const [session, page] = await Promise.all([
      this.summary(sessionId),
      this.expect("GET", `/api/sessions/${id(sessionId)}/messages?limit=${MESSAGES_SHOWN}`),
    ]);
    let models = this.codexModels.get(sessionId);
    // hapi lists a Codex session's models only while it runs; they do not change during the run.
    if (!models && session?.active && session.metadata?.flavor === "codex") {
      const listed = await this.json("GET", `/api/sessions/${id(sessionId)}/codex-models`).catch(() => null);
      models = listed?.response.ok ? codexModelsOf(listed.body) : undefined;
      if (models) this.codexModels.set(sessionId, models);
    }
    return { session, messages: Array.isArray(page?.messages) ? page.messages : [], earlier: page?.page?.hasMore === true, ...(models ? { models } : {}) };
  }

  /** The Codex models a new session on this machine may use; none when hapi cannot list them. */
  async machineCodexModels(): Promise<CodexModel[]> {
    try {
      const { machineId } = await this.auth();
      const listed = await this.json("GET", `/api/machines/${id(machineId)}/codex-models`);
      return (listed.response.ok && codexModelsOf(listed.body)) || [];
    } catch { return []; }
  }

  /** Sends exactly this text. hapi refuses an inactive session. */
  async send(sessionId: string, text: string) {
    await this.expect("POST", `/api/sessions/${id(sessionId)}/messages`, { text });
  }

  /**
   * Types this text into the live Claude Code terminal of a conversation hapi attached to (its metadata has
   * `claudeLiveAttachment`), where hapi refuses `send`. hapi refuses a stopped one: `resume` attaches to it
   * again. hapi checks the text, and types one `requestId` at most once, so a retry of an unconfirmed send
   * reuses it. Throws hapi's refusal, safe to show; an answer lost after the call went out is "unconfirmed",
   * since hapi may have typed the text.
   */
  async sendLive(sessionId: string, requestId: string, text: string): Promise<LiveStatus> {
    const { accessToken } = await this.auth(); // a failed sign-in sends nothing
    let response;
    // hapi web's own limit for this call.
    try { ({ response } = await this.call("POST", `/api/sessions/${id(sessionId)}/claude-input`, { requestId, text }, AbortSignal.timeout(35_000))); }
    catch { return "unconfirmed"; }
    const body: any = await response.json().catch(() => null);
    if (!response.ok) throw new Error(explain(accessToken, body, response.status));
    return LIVE_STATUSES.includes(body?.status) ? body.status : "unconfirmed";
  }

  /**
   * Starts a stopped session again with this permission mode, and returns its hapi id, which can be a new
   * one (hapi syncEngine.resumeSession merges the old session into it). The mode is always sent:
   * otherwise hapi uses the session's last one. A stopped live terminal attachment is attached to again
   * instead, through hapi's open call, which ignores the mode.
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
   * Opens a conversation started outside hapi and returns its hapi session id. For Claude Code, hapi
   * attaches to a background conversation, or shows any other one's saved history read-only without
   * starting it; it does not write the transcript or signal the original (hapi cli/src/claude/existing.ts).
   * A Codex conversation opens only while the Codex app has it loaded, which the list marks.
   * Throws a phrase safe to show.
   */
  async openOutside(agent: string, conversationId: string): Promise<string> {
    const { machineId } = await this.auth();
    const opened = await this.expect("POST", "/api/existing-sessions/open", { machineId, flavor: agent, sessionId: conversationId });
    if (typeof opened?.sessionId !== "string" || !opened.sessionId) throw new Error("hapi's answer could not be read");
    // It is a hapi session now: list it once, as that session, and scan again at the next load.
    this.opened.set(`${agent}:${conversationId}`, opened.sessionId);
    this.opens++;
    if (this.outside) {
      const entry = this.outside.conversations.find((conversation) => conversation.agent === agent && conversation.id === conversationId);
      if (entry) entry.hapiSessionId = opened.sessionId;
      this.outside.staleAt = 0;
    }
    return opened.sessionId;
  }
}

/** hapi's own title order: name, then summary, then the prompt title. */
export const titleOf = (metadata: any) =>
  field(metadata?.name, 200) || field(metadata?.summary?.text, 200) || field(metadata?.promptTitle, 200);
