// What this app's own private app-servers (a device's in codex-remote.ts, the page assistant's in codex-sealed.ts) share: starting one with what the user's Codex
// settings would run on this computer switched off, and asking Codex what is still on.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CodexChannel } from "./codex-rpc.ts";

const MCP_NAME = /^[A-Za-z0-9_:@/.-]+$/; // the names Codex starts an MCP server under; each is written as a TOML key

/** The arguments an app-server starts with so that `features` are off, `notify` (a program run after each turn) is empty,
    and each of `servers` is disabled by name, the only way Codex offers. Codex resolves features through the active
    profile and older names too, so `reachOf` asks it for the features as it resolved them. */
export const switchedOff = (servers: string[], features: string[]) => [...features.flatMap((feature) => ["-c", `features.${feature}=false`]), "-c", "notify=[]",
  ...(servers.length ? ["-c", `mcp_servers={${servers.map((name) => `"${name}"={enabled=false}`).join(",")}}`] : [])];

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const UNEXPECTED = "Codex's settings did not come in the form this app knows";

/**
 * What Codex, as configured now and seen from `folder`, would run or reach on this computer for a conversation there:
 * the MCP servers it would start and anything else, each of the features `off` that is on included, by name; the markers
 * by which it finds a project here; its settings; and those of each project's `.codex` folder it reads here. An answer
 * not in the form Codex 0.177.3 gives throws. `config/read` and `experimentalFeature/list` start nothing.
 */
export async function reachOf(rpc: CodexChannel, off: string[], folder?: string) {
  const answer: any = await rpc.request("config/read", { includeLayers: true, ...(folder ? { cwd: folder } : {}) });
  const config = answer?.config, mcp = config?.mcp_servers ?? {}, markers = config?.project_root_markers ?? [];
  if (!isTable(config) || !Array.isArray(answer.layers) || !isTable(mcp) || !Array.isArray(markers) || markers.some((marker) => typeof marker !== "string"))
    throw new Error(UNEXPECTED);
  const servers = Object.entries(mcp).flatMap(([name, server]) => isTable(server) && server.enabled === false ? [] : [name]), others: string[] = [];
  // Features as Codex resolved them, its profile and older names included, without a project's settings (refused below).
  const features = new Map<string, unknown>();
  for (let cursor: string | undefined, page = 0; page === 0 || cursor; page++) {
    const listed: any = await rpc.request("experimentalFeature/list", cursor ? { cursor } : {});
    if (!Array.isArray(listed?.data) || page >= 20) throw new Error(UNEXPECTED);
    for (const feature of listed.data) features.set(feature?.name, feature?.enabled);
    cursor = typeof listed.nextCursor === "string" ? listed.nextCursor : undefined;
  }
  for (const feature of off) if (features.get(feature) !== false) others.push(`its ${feature} feature`);
  if (Array.isArray(config.notify) ? config.notify.length : config.notify != null) others.push("its notify program");
  const projects = answer.layers.filter((layer: any) => layer?.name?.type === "project" && !(layer.disabledReason ?? layer.disabled_reason)).map((layer: any) => layer.config);
  return { servers, others, markers: [".git", ...markers as string[]], config, projects };
}

/**
 * The MCP servers the user's own settings file names, read without Codex, so an app-server starts with them
 * disabled; Codex's own answer, checked after, names any this misses (a managed setting, an unusual way of writing).
 */
async function settingsServers(codexHome: string) {
  const text = await readFile(join(codexHome, "config.toml"), "utf8").catch(() => "");
  const names = [...text.matchAll(/^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"([^"\\\n]+)"|'([^'\n]+)'|([A-Za-z0-9_-]+))[ \t]*[.\]]/gm)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  return [...new Set(names)].filter((name) => MCP_NAME.test(name));
}

/**
 * Opens an app-server with the user's MCP servers disabled, and answers what it still would reach, which the caller
 * judges. `open` starts one with the servers in `disabled` off, and `reach` asks it. The names come from this start's own
 * reading: one the user removed since would stop Codex loading its settings.
 */
export async function openSwitchedOff<Reach extends { servers: string[] }>(disabled: Set<string>, codexHome: string, open: () => Promise<CodexChannel>,
  reach: (rpc: CodexChannel) => Promise<Reach>): Promise<{ rpc: CodexChannel; reach: Reach }> {
  disabled.clear();
  // The user's settings file names their servers, so the first app-server starts with them disabled.
  for (const name of await settingsServers(codexHome)) disabled.add(name);
  const opened = async () => {
    const rpc = await open();
    return { rpc, reach: await reach(rpc).catch((error) => { rpc.close(); throw error; }) };
  };
  const first = await opened(), unnamed = first.reach.servers.filter((name) => !disabled.has(name));
  // Codex names every server once it runs: one this start did not disable means one more start.
  if (!unnamed.length || !unnamed.every((name) => MCP_NAME.test(name))) return first;
  first.rpc.close();
  for (const name of unnamed) disabled.add(name);
  return opened();
}
