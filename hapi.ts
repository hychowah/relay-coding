import { readFileSync } from "node:fs";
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
  folder: string;
  agent: string;
  active: boolean;
  /**
   * hapi sessions: the user's last message, else creation. Conversations outside hapi: their transcript's last
   * write, or for a running one its start (hapi reports no more). Milliseconds.
   */
  lastUsedAt: number;
}

/** Sessions of one project folder, most recently used first. `project` is the folder's last name. */
export interface SessionGroup {
  project: string;
  sessions: ListedSession[];
}

export const LISTED_SESSIONS = 30;

// hapi text shown to the user: short, and without the token in case it is echoed.
const shown = (accessToken: string, text: string) => text.replaceAll(accessToken, "[hidden]").slice(0, 300);

// hapi explains failures in {error} or {message}.
function explain(accessToken: string, body: any, status?: number) {
  const raw: string = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
  const clean = shown(accessToken, raw);
  return `hapi said "${clean || "nothing"}"${status ? ` with HTTP ${status}` : ""}`;
}

const field = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
// Claude Code puts a repository's worktrees in <repository>/.claude/worktrees/<name>.
const projectOf = (path: string) => path.replace(/\/\.claude\/worktrees\/.*$/, "").replace(/\/+$/, "");

export class Hapi {
  private readonly url: string;
  private readonly settingsFile: string;

  constructor(url: string, settingsFile: string) {
    this.url = url;
    this.settingsFile = settingsFile;
  }

  private async request(method: string, path: string, body?: unknown, jwt?: string) {
    try {
      // Longer than hapi's own 60-second spawn limit, so hapi answers first.
      const response = await fetch(this.url + path, { method, redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { response, body: await response.json().catch(() => null) };
    } catch {
      throw new Error("hapi did not answer");
    }
  }

  /** Signs in once for one Start or one listing. Its errors are phrases safe to show. */
  private async signIn() {
    let settings;
    try { settings = readHapiSettings(this.settingsFile); }
    catch (error) { throw new Error((error as Error).message.replace(/\.$/, "")); }
    const auth = await this.request("POST", "/api/auth", { accessToken: settings.accessToken });
    if (!auth.response.ok || typeof auth.body?.token !== "string")
      throw new Error(`sign-in failed: ${explain(settings.accessToken, auth.body, auth.response.status)}`);
    return { ...settings, jwt: auth.body.token as string };
  }

  /** Signs in, creates an empty session, then sends the request: hapi refuses a prompt on the create call. */
  async start(directory: string, agent: Agent, permissionMode: string, text: string): Promise<StartOutcome> {
    let accessToken: string, machineId: string, jwt: string;
    try { ({ accessToken, machineId, jwt } = await this.signIn()); }
    catch (error) { return { kind: "refused", reason: (error as Error).message }; }

    let spawn;
    // hapi's own default when permissionMode is omitted can skip approvals, so always send it.
    try { spawn = await this.request("POST", `/api/machines/${encodeURIComponent(machineId)}/spawn`, { directory, agent, permissionMode }, jwt); }
    catch (error) { return { kind: "unknown", reason: (error as Error).message }; }
    const result = spawn.body;
    if (!spawn.response.ok) return { kind: "refused", reason: explain(accessToken, result, spawn.response.status) };
    if (typeof result?.sessionId === "string" && result.sessionId) {
      const sessionId: string = result.sessionId;
      try {
        const sent = await this.request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text }, jwt);
        return sent.response.ok ? { kind: "started", sessionId }
          : { kind: "unsent", sessionId, reason: explain(accessToken, sent.body, sent.response.status) };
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
   * The most recently used sessions that are not archived, grouped by project folder, with only what
   * the screen shows: hapi's own sessions and the conversations hapi finds on this machine that were
   * started outside it. Archived sessions are closed (hapi sessionLifecycle.ts) and would crowd out
   * the ones in use. Throws a phrase safe to show; `warning` says when only hapi's own were listed.
   */
  async sessions(): Promise<{ groups: SessionGroup[]; warning?: string }> {
    const { accessToken, machineId, jwt } = await this.signIn();
    const [list, outside] = await Promise.all([
      // 500 is hapi's maximum. hapi's default order (pinned first, then last message) applies before that cap.
      this.request("GET", "/api/sessions?limit=500", undefined, jwt),
      this.request("GET", `/api/existing-sessions?machineId=${encodeURIComponent(machineId)}`, undefined, jwt)
        .catch((error: Error) => error),
    ]);
    if (!list.response.ok || !Array.isArray(list.body?.sessions))
      throw new Error(explain(accessToken, list.body, list.response.status));

    const found = new Map<string, { session: ListedSession; path: string }>();
    for (const session of list.body.sessions) {
      if (typeof session?.id !== "string" || !session.id || session.metadata?.lifecycleState === "archived") continue;
      const meta = session.metadata ?? {};
      const path = field(meta.path, 1000);
      found.set(session.id, { path: field(meta.worktree?.basePath, 1000) || path, session: {
        sessionId: session.id,
        // hapi's own title order: name, then summary, then the prompt title.
        title: field(meta.name, 200) || field(meta.summary?.text, 200) || field(meta.promptTitle, 200),
        folder: lastName(path),
        agent: field(meta.flavor, 40),
        active: session.active === true,
        // Last use as hapi's own list orders it: updatedAt also moves when hapi's runner reconnects.
        lastUsedAt: Number(session.lastUserMessageAt) || Number(session.createdAt) || 0,
      } });
    }

    let warning: string | undefined, conversations: any[] = [];
    if (outside instanceof Error || !outside.response.ok || !Array.isArray(outside.body?.sessions))
      warning = `Sessions started outside hapi could not be listed: ${outside instanceof Error ? outside.message
        : explain(accessToken, outside.body, outside.response.status)}.`;
    else {
      conversations = outside.body.sessions;
      // hapi still answers when one agent's conversations cannot be listed, and says why in warnings.
      const partial = (Array.isArray(outside.body.warnings) ? outside.body.warnings : [])
        .filter((text: unknown) => typeof text === "string" && text.trim()).slice(0, 5)
        .map((text: string) => shown(accessToken, text.trim()).replace(/\.$/, ""));
      if (partial.length) warning = `Some sessions started outside hapi could not be listed: ${partial.join("; ")}.`;
    }
    for (const conversation of conversations) {
      const id = field(conversation?.id, 200);
      if (!id) continue;
      const usedAt = Number(conversation.modifiedAt) || 0;
      // One hapi already opened is listed once, as its hapi session; its use outside hapi counts too.
      // A linked session that hapi archived stays hidden.
      if (typeof conversation.hapiSessionId === "string") {
        const linked = found.get(conversation.hapiSessionId)?.session;
        if (linked) {
          linked.lastUsedAt = Math.max(linked.lastUsedAt, usedAt);
          linked.active ||= conversation.live === true;
        }
        continue;
      }
      const agent = field(conversation.flavor, 40);
      const path = field(conversation.cwd, 1000);
      const live = conversation.live === true;
      // hapi opens a Codex conversation only while the Codex app has it loaded (hapi
      // cli/src/codex/shared/attached.ts); it never resumes a stopped one itself.
      const reach = agent === "codex" && !live ? { unavailable: "Open it in Codex first; hapi opens a Codex conversation only while Codex has it loaded" }
        : { outside: { agent, id } };
      found.set(`outside:${agent}:${id}`, { path, session: { sessionId: "", ...reach,
        title: field(conversation.title, 200), folder: lastName(path), agent, active: live, lastUsedAt: usedAt } });
    }

    const groups = new Map<string, SessionGroup>();
    for (const { session, path } of [...found.values()].sort((a, b) => b.session.lastUsedAt - a.session.lastUsedAt).slice(0, LISTED_SESSIONS)) {
      // A worktree session belongs to its repository's project, as in hapi's own list.
      const project = projectOf(path);
      if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
      groups.get(project)!.sessions.push(session);
    }
    // Groups keep the order of their most recent session.
    return { groups: [...groups.values()], ...(warning ? { warning } : {}) };
  }

  /**
   * Opens a conversation started outside hapi and returns its hapi session id. For Claude Code, hapi
   * attaches to a background conversation, or shows any other one's saved history read-only without
   * starting it; it does not write the transcript or signal the original (hapi cli/src/claude/existing.ts).
   * A Codex conversation opens only while the Codex app has it loaded, which the list marks.
   * Throws a phrase safe to show.
   */
  async openOutside(agent: string, id: string): Promise<string> {
    const { accessToken, machineId, jwt } = await this.signIn();
    const opened = await this.request("POST", "/api/existing-sessions/open", { machineId, flavor: agent, sessionId: id }, jwt);
    if (!opened.response.ok || typeof opened.body?.sessionId !== "string" || !opened.body.sessionId)
      throw new Error(explain(accessToken, opened.body, opened.response.status));
    return opened.body.sessionId;
  }
}
