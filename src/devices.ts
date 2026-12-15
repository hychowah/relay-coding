// The machines a workspace can live on. `local` is this computer, which every target is on unless it names another
// device; the others come only from the devices file, each reached through the user's own OpenSSH by the alias it
// names (docs/remote-devices.md). A folder on another device is named everywhere as `<device>:<path>`, its place key,
// so it can never equal a folder here (always absolute, starting with `/`) or the same path on another device.
import type { DrivenAgent } from "./config.ts";

export const LOCAL_DEVICE = "local";
/** The device of a conversation that ran on another device this app has no record of: no device id can be it. */
export const UNKNOWN_DEVICE = "?";

/** The agents that may run for a workspace on another device. Only Codex: Claude Code and Antigravity have no remote
    route yet, so a devices file that names them is refused. */
export const REMOTE_AGENTS = ["codex"] as const satisfies readonly DrivenAgent[];
export type RemoteAgent = typeof REMOTE_AGENTS[number];

/** Another machine, from the devices file. `agents`: the agents allowed to run there (none: browsing only). */
export interface Device { id: string; name: string; ssh: string; agents: RemoteAgent[] }

// An OpenSSH destination: an alias from ~/.ssh/config or user@host, never an option, and no host part that reads as one.
const SSH_DESTINATION = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]|@(?=[A-Za-z0-9_])){0,252}$/;

export function parseDevices(value: unknown): Device[] {
  if (!Array.isArray(value)) throw new Error("The devices file must be a JSON array.");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const where = `Device ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be an object.`);
    const { id, name, ssh, agents = [], ...rest } = item;
    if (Object.keys(rest).length) throw new Error(`${where} has unknown fields: ${Object.keys(rest).join(", ")}.`);
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || id === LOCAL_DEVICE || ids.has(id))
      throw new Error(`${where} needs a unique lower-case id other than "${LOCAL_DEVICE}".`);
    ids.add(id);
    if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error(`${where} needs a name.`);
    if (typeof ssh !== "string" || !SSH_DESTINATION.test(ssh)) throw new Error(`${where} needs an SSH alias or user@host.`);
    if (!Array.isArray(agents) || new Set(agents).size !== agents.length) throw new Error(`${where} has an invalid agents list.`);
    for (const agent of agents) {
      if (!(REMOTE_AGENTS as readonly unknown[]).includes(agent))
        throw new Error(`${where}: only ${REMOTE_AGENTS.join(", ")} can run on another device yet, not ${JSON.stringify(agent)}.`);
    }
    return { id, name: name.trim(), ssh, agents };
  });
}

/**
 * A read or action on another device that cannot run because the device cannot be reached now: its message is the
 * reason, a phrase safe to show without a full stop. Every layer passes it through unchanged, so the screen shows why,
 * and nothing runs on this computer instead.
 */
export class DeviceUnavailable extends Error {
  readonly device: string;
  constructor(device: string, reason: string) { super(reason); this.device = device; }
}

/** The error a failed read throws: a device's own reason when it cannot be reached, else `phrase`. */
export const readFailure = (error: unknown, phrase: string) => error instanceof DeviceUnavailable ? error : new Error(phrase);

/** The device a target is on. */
export const deviceOf = (target: { device?: string }) => target.device ?? LOCAL_DEVICE;

/** The name a folder has in this app: itself on this computer, `<device>:<path>` on another device. */
export const placeKey = (device: string, folder: string) => device === LOCAL_DEVICE ? folder : `${device}:${folder}`;

/** A place key's device and folder. */
export function placeOf(key: string): { device: string; folder: string } {
  if (key.startsWith("/")) return { device: LOCAL_DEVICE, folder: key };
  const at = key.indexOf(":");
  return at > 0 ? { device: key.slice(0, at), folder: key.slice(at + 1) } : { device: LOCAL_DEVICE, folder: key };
}
