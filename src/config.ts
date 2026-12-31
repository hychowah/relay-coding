import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { TerminalLaunch } from "./terminal.ts";
import { LOCAL_DEVICE, parseDevices, type Device } from "./devices.ts";

/** The agents this app starts, sends to and stops, the one list the targets file, the Relay draft operation and added folders take them from. */
export const AGENTS = ["claude", "codex", "antigravity", "opencode"] as const;
export type Agent = typeof AGENTS[number];
const isAgent = (agent: unknown): agent is Agent => (AGENTS as readonly unknown[]).includes(agent);
export const agentNames: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
/** The agents that can hold a project's orchestrator role. OpenCode has no coding mailbox yet, through which the role is held. */
export type OrchestratorAgent = Exclude<Agent, "opencode">;
export const isOrchestratorAgent = (agent: unknown): agent is OrchestratorAgent => isAgent(agent) && agent !== "opencode";
/** A UUID in lower case: the app's own request, question and file ids, and three agents' conversation ids. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONVERSATION_IDS: Record<Agent, RegExp> = { claude: UUID, codex: UUID, antigravity: UUID, opencode: /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/ };
/** Whether `id` is a conversation id of `agent`, the only name of a conversation the screen may give and the one rule
    for it. An id is compared and kept exactly as written: OpenCode's are case-sensitive. */
export const isConversationId = (agent: Agent, id: unknown): id is string => typeof id === "string" && CONVERSATION_IDS[agent].test(id);
/** How a secret begins that this app keeps in a file of its own. A local read by the code browser's rules (`localFiles`)
    refuses any file that begins so, a copy or a link included, also in the coding mailbox, which does not know this app's data folder. */
export const PRIVATE_PREFIX = "coding-sessions-private-";
/** The longest question id a turn names, and so the longest question Not waiting takes. */
export const QUESTION_LENGTH = 200;

/** How starting a session ended. Every reason is a phrase without a final full stop, safe to show the user. */
export type StartOutcome =
  | { kind: "refused"; reason: string; trustDirectory?: string } // nothing was created; the draft can be started again
  | { kind: "unknown"; reason: string; short?: string } // a session may or may not exist; `short`: Claude Code's short id of one it named
  | { kind: "started"; conversationId: string };

/** An error's message as such a reason. */
export const phraseOf = (error: unknown) => (error as Error).message.replace(/\.$/, "");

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
  reportApps?: string[];
  startApps?: string[]; // other apps of the user's that may start sessions here and stop those (AGENTS.md)
  directory: string; // a path on its device
  agents: Agent[];
  permissionMode: string;
  device?: string; // one of the devices file's (devices.ts); absent or `local` for this computer
}

/**
 * The targets file. A target on another device names it (`device`); its folder is a path there, and its agents are
 * among those the device allows, none for a workspace only browsed. Every other target is on this computer, as before.
 */
export function parseTargets(value: unknown, devices: readonly Pick<Device, "id" | "agents">[] = []): Target[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("The targets file must be a non-empty JSON array.");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const where = `Target ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be an object.`);
    const { id, name, description, directory, agents, reportApps, startApps, permissionMode = "default", device = LOCAL_DEVICE, ...rest } = item;
    if (Object.keys(rest).length) throw new Error(`${where} has unknown fields: ${Object.keys(rest).join(", ")}.`);
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || ids.has(id))
      throw new Error(`${where} needs a unique lower-case id.`);
    ids.add(id);
    if (typeof name !== "string" || !name.trim() || typeof description !== "string")
      throw new Error(`${where} needs a name and a description.`);
    if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error(`${where} needs an absolute directory.`);
    const remote = device === LOCAL_DEVICE ? undefined : devices.find((entry) => entry.id === device);
    if (device !== LOCAL_DEVICE && !remote) throw new Error(`${where} names a device the devices file does not list.`);
    if (!Array.isArray(agents) || (agents.length === 0 && !remote) || !agents.every(isAgent) ||
      new Set(agents).size !== agents.length)
      throw new Error(`${where} needs agents chosen from ${new Intl.ListFormat("en", { type: "disjunction" }).format(AGENTS)}.`);
    if (remote && !agents.every((agent) => (remote.agents as readonly string[]).includes(agent)))
      throw new Error(`${where} names agents its device does not allow.`);
    if (typeof permissionMode !== "string" || !permissionMode.trim()) throw new Error(`${where} has an empty permissionMode.`);
    const listsApps = (apps: unknown) => apps === undefined
      || Array.isArray(apps) && apps.every((app) => typeof app === "string" && app.trim()) && !remote;
    if (!listsApps(reportApps)) throw new Error(`${where} needs reportApps to list app IDs for a local workspace.`);
    if (!listsApps(startApps)) throw new Error(`${where} needs startApps to list app names for a local workspace.`);
    return { id, name, description, directory, agents, permissionMode, ...(reportApps ? { reportApps } : {}), ...(startApps ? { startApps } : {}), ...(remote ? { device } : {}) };
  });
}

/** The environment Codex's, agy's and OpenCode's commands run with: the service's own, with the standalone installers' folder
    (`~/.local/bin`) added to PATH, which a service can leave off it. agy's and OpenCode's go through `userEnvironment` too. */
export const agentEnvironment = () =>
  ({ ...process.env, PATH: [process.env.PATH ?? "/usr/bin:/bin", join(homedir(), ".local", "bin")].join(delimiter) });

/** Whether a folder on this computer is gone, such as a worktree that was removed after its merge. One that cannot be looked at now is not. */
export const folderGone = (folder: string) => stat(folder).then((found) => !found.isDirectory(), (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR");
/** Before a command runs in a conversation's folder: without the folder, Node says that it did not find the command. */
export async function needFolder(folder: string) {
  if (await folderGone(folder)) throw new Error("the folder this session ran in no longer exists, so it cannot go on");
}

/**
 * The file and arguments that run a command which may start an agent's daemon (Claude Code's `claude --bg`, Codex's
 * `app-server daemon start`) or is one (`opencode serve`). A daemon stays in the control group it started in, and a restart of this app's service
 * stops every process in the service's. So where the user's systemd manager runs (its socket is in `env`'s runtime
 * folder), the command runs through `systemd-run --user --scope` in a scope of its own, which ends with the last process
 * in it. Elsewhere (no runtime folder, or no manager in it, as on macOS or under WSL without systemd) there is no
 * service to outlive, and the command runs as it is.
 */
export function inOwnScope(name: string, command: string, args: string[], env: Record<string, string | undefined> = process.env) {
  const runtime = env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !runtime || !existsSync(join(runtime, "systemd", "private"))) return { file: command, args };
  const unit = `coding-sessions-${name}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  return { file: "systemd-run", args: ["--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, "--", command, ...args] };
}

// The variables loadSettings reads: this app's own, so neither the user's terminal nor agy or OpenCode inherits them
// (`userEnvironment`). A new setting outside the CODING_ prefix goes in this list too.
const isAppSetting = (name: string) => name.startsWith("CODING_")
  || ["PORT", "RELAY_ALLOWED_ORIGINS", "CLAUDE_PATH", "CODEX_PATH", "AGY_PATH", "OPENCODE_PATH"].includes(name);
// Markers of whatever launched this server: an agent, a systemd service, a terminal multiplexer or `npm start`.
// A person's shell, or agy or OpenCode and the commands they run, must not inherit them: tools would take it for an agent's
// shell, talk to this service's systemd, or use this app's Node options, npm settings and node_modules/.bin
// commands. CODEX_HOME is the user's Codex folder, not a marker.
const LAUNCHER_MARKERS = ["CLAUDECODE", "INVOCATION_ID", "JOURNAL_STREAM", "MANAGERPID", "MANAGERPIDFDID", "MEMORY_PRESSURE_WATCH",
  "MEMORY_PRESSURE_WRITE", "SYSTEMD_EXEC_PID", "NOTIFY_SOCKET", "LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES", "WATCHDOG_USEC",
  "WATCHDOG_PID", "TMUX", "TMUX_PANE", "STY", "NODE_OPTIONS", "INIT_CWD", "NODE", "COLOR",
  "AGENT", "OPENCODE", "OPENCODE_PID"];
const isLauncherMarker = (name: string) => LAUNCHER_MARKERS.includes(name) || name.startsWith("npm_")
  || name.startsWith("CLAUDE_CODE_") || (name.startsWith("CODEX_") && name !== "CODEX_HOME");
// npm puts each node_modules/.bin above the app, and its own node-gyp folder, before the user's PATH.
const npmPath = (folder: string) => folder.endsWith("/node_modules/.bin") || folder.includes("/@npmcli/run-script/");

/**
 * `env` for a program that does the user's work, the user's shell, agy or OpenCode: without this app's own settings, the
 * markers of whatever launched this server, and npm's folders on PATH. Nothing else is set or removed.
 */
export function userEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(env).flatMap(([name, value]) =>
    value === undefined || isAppSetting(name) || isLauncherMarker(name) ? [] : [[name, value]]));
  if (kept.PATH) kept.PATH = kept.PATH.split(":").filter((folder) => !npmPath(folder)).join(":");
  return kept;
}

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
  devices: Device[]; // the other machines, from the devices file; none without one
  sshPath: string;
  dataDir: string;
  mailboxDir: string; // the coding mailbox's folder: read by mailbox-log.ts, and opencode-delivery.ts has its socket there
  claudePath: string;
  codexPath: string;
  agyPath: string;
  opencodePath: string;
  terminal: TerminalLaunch;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const port = Number(env.PORT ?? 3263);
  // The devices file is optional: without one, every target is on this computer.
  const devicesFile = env.CODING_DEVICES_FILE ?? "devices.json";
  const devices = env.CODING_DEVICES_FILE !== undefined || existsSync(devicesFile)
    ? parseDevices(JSON.parse(readFileSync(devicesFile, "utf8"))) : [];
  return {
    port,
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`,
      ...(env.CODING_BROWSER_URL ? [new URL(httpOrigin(env.CODING_BROWSER_URL)).host] : [])],
    parentOrigins: (env.RELAY_ALLOWED_ORIGINS ?? "http://127.0.0.1:3210,http://localhost:3210,http://127.0.0.1:3250,http://localhost:3250")
      .split(",").map((origin) => httpOrigin(origin.trim())),
    targets: parseTargets(JSON.parse(readFileSync(env.CODING_TARGETS_FILE ?? "targets.json", "utf8")), devices),
    devices,
    sshPath: env.CODING_SSH_PATH ?? "ssh",
    dataDir: env.CODING_DATA_DIR ?? "data",
    mailboxDir: env.CODING_MAILBOX_DIR ?? join(homedir(), ".local", "state", "coding-mailbox"),
    codexPath: env.CODEX_PATH ?? "codex",
    claudePath: env.CLAUDE_PATH ?? "claude",
    agyPath: env.AGY_PATH ?? "agy",
    opencodePath: env.OPENCODE_PATH ?? "opencode",
    terminal: {
      shell: env.SHELL || userInfo().shell || "/bin/sh",
      env: userEnvironment(env),
    },
  };
}
