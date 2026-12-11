import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { TerminalLaunch } from "./terminal.ts";

export type Agent = "claude" | "codex" | "antigravity";
export const agentNames: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };
/** The agents this app starts, sends to and stops, the one list the targets file, the Relay draft operation, added
    folders and the action routes take them from. It only reads Antigravity's conversations so far. */
export const DRIVEN_AGENTS = ["claude", "codex"] as const satisfies readonly Agent[];
export type DrivenAgent = typeof DRIVEN_AGENTS[number];
export const isDriven = (agent: unknown): agent is DrivenAgent => (DRIVEN_AGENTS as readonly unknown[]).includes(agent);
/** The agents' conversation ids, the only names of a transcript the screen may give. */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The longest question id a turn names, and so the longest question Not waiting takes. */
export const QUESTION_LENGTH = 200;

/** How starting a session ended. Every reason is a phrase without a final full stop, safe to show the user. */
export type StartOutcome =
  | { kind: "refused"; reason: string; trustDirectory?: string } // nothing was created; the draft can be started again
  | { kind: "unknown"; reason: string } // a session may or may not exist
  | { kind: "started"; conversationId: string };

/** A session's model, reasoning effort and permission mode, as the screen chose them. */
export interface SessionSettings { model?: string; effort?: string; permissionMode?: string }

/** A file the user attached to a message on the screen, its content in base64. */
export interface MessageFile { filename: string; mimeType: string; content: string; size: number }

/** A Codex model the screen offers: its reasoning efforts, and whether Codex uses it by default. */
export interface CodexModel { id: string; label: string; efforts: string[]; default: boolean }

export interface Target {
  id: string;
  name: string;
  description: string;
  directory: string;
  agents: DrivenAgent[];
  permissionMode: string;
}

export function parseTargets(value: unknown): Target[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("The targets file must be a non-empty JSON array.");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const where = `Target ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be an object.`);
    const { id, name, description, directory, agents, permissionMode = "default", ...rest } = item;
    if (Object.keys(rest).length) throw new Error(`${where} has unknown fields: ${Object.keys(rest).join(", ")}.`);
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || ids.has(id))
      throw new Error(`${where} needs a unique lower-case id.`);
    ids.add(id);
    if (typeof name !== "string" || !name.trim() || typeof description !== "string")
      throw new Error(`${where} needs a name and a description.`);
    if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error(`${where} needs an absolute directory.`);
    if (!Array.isArray(agents) || agents.length === 0 || !agents.every(isDriven) ||
      new Set(agents).size !== agents.length)
      throw new Error(`${where} needs agents chosen from ${DRIVEN_AGENTS.join(" and ")}.`);
    if (typeof permissionMode !== "string" || !permissionMode.trim()) throw new Error(`${where} has an empty permissionMode.`);
    return { id, name, description, directory, agents, permissionMode };
  });
}

/** The environment Codex's and agy's commands run with: the service's own, with the standalone installers' folder
    (`~/.local/bin`) added to PATH, which a service can leave off it. Nothing else is set or removed. */
export const agentEnvironment = () =>
  ({ ...process.env, PATH: [process.env.PATH ?? "/usr/bin:/bin", join(homedir(), ".local", "bin")].join(delimiter) });

export function httpOrigin(value: string) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/")
    throw new Error("Expected an HTTP(S) origin without credentials or a path.");
  return url.origin;
}

export interface Settings {
  port: number;
  hosts: string[];
  parentOrigins: string[];
  targets: Target[];
  dataDir: string;
  claudePath: string;
  codexPath: string;
  terminal: TerminalLaunch;
}

// The variables loadSettings reads: this app's own, so the user's terminal does not inherit them. A new setting
// outside the CODING_ prefix goes in this list too.
const isAppSetting = (name: string) => name.startsWith("CODING_")
  || ["PORT", "RELAY_ALLOWED_ORIGINS", "CLAUDE_PATH", "CODEX_PATH"].includes(name);

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const port = Number(env.PORT ?? 3263);
  return {
    port,
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`,
      ...(env.CODING_BROWSER_URL ? [new URL(httpOrigin(env.CODING_BROWSER_URL)).host] : [])],
    parentOrigins: (env.RELAY_ALLOWED_ORIGINS ?? "http://127.0.0.1:3210,http://localhost:3210,http://127.0.0.1:3250,http://localhost:3250")
      .split(",").map((origin) => httpOrigin(origin.trim())),
    targets: parseTargets(JSON.parse(readFileSync(env.CODING_TARGETS_FILE ?? "targets.json", "utf8"))),
    dataDir: env.CODING_DATA_DIR ?? "data",
    codexPath: env.CODEX_PATH ?? "codex",
    claudePath: env.CLAUDE_PATH ?? "claude",
    terminal: {
      shell: env.SHELL || userInfo().shell || "/bin/sh",
      env: Object.fromEntries(Object.entries(env).flatMap(([name, value]) => value === undefined || isAppSetting(name) ? [] : [[name, value]])),
    },
  };
}
