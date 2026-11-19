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

/** A session as the screen lists it. Titles are untrusted text. */
export interface ListedSession {
  sessionId: string;
  title: string;
  folder: string;
  agent: string;
  active: boolean;
  /** When the user last sent a message, or when the session was created; milliseconds. */
  lastUsedAt: number;
}

/** Sessions of one project folder, most recently used first. `project` is the folder's last name. */
export interface SessionGroup {
  project: string;
  sessions: ListedSession[];
}

export const LISTED_SESSIONS = 30;

// hapi explains failures in {error} or {message}. Keep it short and remove the token in case it is echoed.
function explain(accessToken: string, body: any, status?: number) {
  const raw: string = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
  const clean = raw.replaceAll(accessToken, "[hidden]").slice(0, 300);
  return `hapi said "${clean || "nothing"}"${status ? ` with HTTP ${status}` : ""}`;
}

const field = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";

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
   * the screen shows. Archived sessions are closed (hapi sessionLifecycle.ts) and would crowd out the
   * ones in use. Throws a phrase safe to show.
   */
  async sessions(): Promise<SessionGroup[]> {
    const { accessToken, jwt } = await this.signIn();
    // 500 is hapi's maximum. hapi's default order (pinned first, then last message) applies before that cap.
    const list = await this.request("GET", "/api/sessions?limit=500", undefined, jwt);
    if (!list.response.ok || !Array.isArray(list.body?.sessions))
      throw new Error(explain(accessToken, list.body, list.response.status));
    const groups = new Map<string, SessionGroup>();
    list.body.sessions
      .filter((session: any) => typeof session?.id === "string" && session.id && session.metadata?.lifecycleState !== "archived")
      // Last use as hapi's own list orders it: updatedAt also moves when hapi's runner reconnects.
      .map((session: any) => ({ session, lastUsedAt: Number(session.lastUserMessageAt) || Number(session.createdAt) || 0 }))
      .sort((a: any, b: any) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, LISTED_SESSIONS)
      .forEach(({ session, lastUsedAt }: any) => {
        const meta = session.metadata ?? {};
        const path = field(meta.path, 1000);
        // A worktree session belongs to its repository's project, as in hapi's own list.
        const project = (field(meta.worktree?.basePath, 1000) || path).replace(/\/+$/, "");
        if (!groups.has(project)) groups.set(project, { project: lastName(project), sessions: [] });
        groups.get(project)!.sessions.push({
          sessionId: session.id,
          // hapi's own title order: name, then summary, then the prompt title.
          title: field(meta.name, 200) || field(meta.summary?.text, 200) || field(meta.promptTitle, 200),
          folder: lastName(path),
          agent: field(meta.flavor, 40),
          active: session.active === true,
          lastUsedAt,
        });
      });
    // Groups keep the order of their most recent session.
    return [...groups.values()];
  }
}
