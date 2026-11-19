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

export class Hapi {
  private readonly url: string;
  private readonly settingsFile: string;

  constructor(url: string, settingsFile: string) {
    this.url = url;
    this.settingsFile = settingsFile;
  }

  private async post(path: string, body: unknown, jwt?: string) {
    try {
      // Longer than hapi's own 60-second spawn limit, so hapi answers first.
      const response = await fetch(this.url + path, { method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: { "Content-Type": "application/json", ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
        body: JSON.stringify(body) });
      return { response, body: await response.json().catch(() => null) };
    } catch {
      throw new Error("hapi did not answer");
    }
  }

  /** Signs in, creates an empty session, then sends the request: hapi refuses a prompt on the create call. */
  async start(directory: string, agent: Agent, permissionMode: string, text: string): Promise<StartOutcome> {
    let accessToken: string, machineId: string;
    try { ({ accessToken, machineId } = readHapiSettings(this.settingsFile)); }
    catch (error) { return { kind: "refused", reason: (error as Error).message.replace(/\.$/, "") }; }
    // hapi explains failures in {error} or {message}. Keep it short and remove the token in case it is echoed.
    const explain = (body: any, status?: number) => {
      const raw: string = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
      const clean = raw.replaceAll(accessToken, "[hidden]").slice(0, 300);
      return `hapi said "${clean || "nothing"}"${status ? ` with HTTP ${status}` : ""}`;
    };

    let jwt: string;
    try {
      const auth = await this.post("/api/auth", { accessToken });
      if (!auth.response.ok || typeof auth.body?.token !== "string")
        return { kind: "refused", reason: `sign-in failed: ${explain(auth.body, auth.response.status)}` };
      jwt = auth.body.token;
    } catch (error) {
      return { kind: "refused", reason: (error as Error).message };
    }

    let spawn;
    // hapi's own default when permissionMode is omitted can skip approvals, so always send it.
    try { spawn = await this.post(`/api/machines/${encodeURIComponent(machineId)}/spawn`, { directory, agent, permissionMode }, jwt); }
    catch (error) { return { kind: "unknown", reason: (error as Error).message }; }
    const result = spawn.body;
    if (!spawn.response.ok) return { kind: "refused", reason: explain(result, spawn.response.status) };
    if (typeof result?.sessionId === "string" && result.sessionId) {
      const sessionId: string = result.sessionId;
      try {
        const sent = await this.post(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text }, jwt);
        return sent.response.ok ? { kind: "started", sessionId }
          : { kind: "unsent", sessionId, reason: explain(sent.body, sent.response.status) };
      } catch (error) {
        return { kind: "unsent", sessionId, reason: (error as Error).message };
      }
    }
    // hapi reports spawn failures as 200 {type:"error"}. childStarted:false means no process started
    // and hapi removed its placeholder; runner_upgrade_required is refused before any spawn. Any other
    // error may leave a session behind (hapi syncEngine.spawnSession keeps its placeholder).
    if (result?.type === "error" && (result.childStarted === false || result.code === "runner_upgrade_required"))
      return { kind: "refused", reason: explain(result) };
    return { kind: "unknown", reason: result ? explain(result) : "hapi's answer could not be read" };
  }
}
