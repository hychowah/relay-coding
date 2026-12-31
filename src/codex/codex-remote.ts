// Codex conversations that run on another device (docs/remote-devices.md). Codex's model traffic, sign-in, history
// and settings stay on this computer; only what Codex runs and reads in the conversation's folder goes to the device,
// through the device's own copy of Codex's executor (remote/worker.ts).
//
// Each device gets a private `codex app-server` of this app's own on standard input and output (codex-rpc.ts), never
// the shared one: Codex's shared app-server would offer an added environment to every client's conversations and
// keeps none across its restarts. The private one is started with CODEX_EXEC_SERVER_URL naming a WebSocket on this
// computer's loopback interface, at a path only it knows, which this module bridges to the device's executor over SSH.
// With that variable Codex has no environment on this computer at all, so nothing it runs can land here; every new
// conversation and every turn also names the device's environment explicitly. Whatever else of the user's Codex
// configuration would run or reach something of this computer's for the conversation (MCP servers, plugins, hooks,
// notify, apps, browser and computer use, a project's .codex settings) is switched off at its start and checked
// before every new, loaded and continued conversation: while any is on, nothing goes to the app-server. Codex reads a
// project's settings and records a project's trust from this computer's disk at the conversation's folder, so a device
// folder whose path is on this computer too, or lies in a project here, is refused.
//
// A conversation's device is recorded (store.ts) before its first message, and `createCodexes` sends every action on a
// conversation to its device's client and no other: one bound to a device that is not configured or not reachable is
// refused, never run here instead, and so is one whose rollout says it ran on a device this app has no record of.
// The page assistant's conversations go to their own client, which has no tools (codex-sealed.ts).
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { assistantFolder } from "../assistant-folder.ts";
import { agentEnvironment, userEnvironment } from "../config.ts";
import { LOCAL_DEVICE, placeKey, placeOf, UNKNOWN_DEVICE } from "../devices.ts";
import { RpcRefused, RpcUnavailable, type Handlers } from "../json-rpc.ts";
import type { RemoteWorkspaces } from "../remote/remote-workspace.ts";
import type { StreamLink } from "../remote/worker.ts";
import { DeviceBindings } from "../store.ts";
import { createCodex, type Codex, type CodexRuntime } from "./codex.ts";
import { ranPrivately } from "./codex-conversations.ts";
import { openSwitchedOff, reachOf, switchedOff } from "./codex-private.ts";
import { openPrivateCodex, type CodexChannel } from "./codex-rpc.ts";
import { createSealedCodex, type SealedCodex } from "./codex-sealed.ts";

const ENVIRONMENT = "remote"; // the id Codex gives the environment CODEX_EXEC_SERVER_URL names
const MESSAGE_LIMIT = 64 * 1024 * 1024; // bytes; the largest message Codex's executor protocol carries
const CONNECTIONS = 4; // executor connections one app-server may hold at once
const BEHIND = 4 * 1024 * 1024, CAUGHT_UP = 1024 * 1024; // bytes the bridge holds for Codex before it stops reading the device

const NO_FILES = "Files cannot be attached to a conversation on another device yet";

// Codex's features that run or reach something of this computer's (source-read in Codex 0.177.3): plugins (their MCP
// servers, hooks and skills), hooks from the user's settings, ChatGPT apps, MCP servers a skill installs, and browser and
// computer use. A device's app-server starts with each off, with notify (a program run after each turn) empty, and
// with each MCP server of the user's settings disabled by name (codex-private.ts).
const LOCAL_FEATURES = ["plugins", "hooks", "apps", "skill_mcp_dependency_install", "browser_use", "computer_use", "in_app_browser"];
const VETTED = new Set(["thread/start", "thread/resume", "turn/start"]);

/**
 * Why Codex would take a device's `folder` for one of this computer's, if it would. It reads a project's settings and
 * records a project's trust (the Git checkout around the folder, else the folder) from this computer's disk.
 */
async function hereToo(folder: string, markers: string[]) {
  // Anything there, or a path that could not be checked, counts.
  const present = (path: string) => lstat(path).then(() => true, (error) => error?.code !== "ENOENT" && error?.code !== "ENOTDIR");
  const refused = "so Codex would read its settings and trust from this computer's copy. It does not run there; use a folder on the device whose path is not on this computer";
  if (await present(folder)) return `This folder's path is on this computer too, ${refused}`;
  for (let dir = dirname(folder); ; dir = dirname(dir)) {
    for (const marker of markers) if (await present(join(dir, marker))) return `This folder's path lies in a project on this computer (${join(dir, marker)}), ${refused}`;
    if (dir === dirname(dir)) return undefined;
  }
}

async function localReach(rpc: CodexChannel, folder?: string) {
  const { servers, others, markers, projects } = await reachOf(rpc, LOCAL_FEATURES, folder);
  return { servers, markers, others: projects.length ? [...others, "a project's .codex settings on this computer"] : others };
}
const reachMessage = (servers: string[], others: string[]) => "Codex's settings on this computer would run " +
  [...(servers.length ? [`MCP server ${servers.join(", ")}`] : []), ...others].join(" and ") + " for this conversation, so it does not run on the device";
const UNBOUND = "Codex ran this conversation on another device, and this app has no record of which. It is not run on this computer instead";

/** Every Codex conversation's client: this computer's, or the one of the device the conversation runs on. */
export interface Codexes extends Codex {
  /**
   * Starts a new conversation in `folder`, a place key (devices.ts): on this computer through its client, on a
   * device through that device's. A device the devices file does not list is refused.
   */
  start: Codex["start"];
  /**
   * A conversation's folder as a place key: on the device it is recorded to run on; on a device no one can name when
   * its rollout says it ran on one (`onDevice`) and it has no record; else this computer's.
   */
  place(id: string, folder: string, onDevice: boolean): string;
  /** Starts a conversation without tools for the page assistant (codex-sealed.ts), which every later action keeps so. */
  startSealed: SealedCodex["start"];
  endSealed: SealedCodex["end"];
  unfitSealed: SealedCodex["unfit"];
}

export interface CodexesOptions {
  /** This computer's client, over Codex's shared app-server. */
  local: Codex;
  /** The `codex` command each device's private app-server runs, of the version its worker matches. */
  codexPath: string;
  /** This app's data folder, which keeps the device each conversation runs on. */
  dataDir: string;
  remote: RemoteWorkspaces;
  /** Codex's home folder; its environments.toml would replace the device's executor, so none may exist. */
  codexHome?: string;
}

export function createCodexes({ local, codexPath, dataDir, remote, codexHome = process.env.CODEX_HOME || join(homedir(), ".codex") }: CodexesOptions): Codexes {
  const bindings = new DeviceBindings(dataDir);
  // An empty folder of this app's own for the devices' app-servers, outside any project (this app's data folder may be in
  // one), so none reads a project's settings from where it runs. Made again at each start if it is gone (a temporary
  // folder is cleaned), and used only while it is a folder of the user's alone.
  const emptyFolder = () => {
    const folder = join(process.env.XDG_RUNTIME_DIR || tmpdir(), `relay-coding-codex-${process.getuid!()}`);
    try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = lstatSync(folder);
    if (!info.isDirectory() || info.uid !== process.getuid!() || info.mode & 0o077)
      throw new RpcUnavailable(`${folder} is not a folder of this user's alone, so Codex for devices does not start in it`);
    return folder;
  };
  const sealed = createSealedCodex({ codexPath, folder: assistantFolder(dataDir), dataDir, codexHome });
  const clients = new Map<string, Codex>(), bridges = new Map<string, Promise<Bridge>>();

  function deviceRuntime(device: string): CodexRuntime | undefined {
    const worker = remote.worker(device), name = remote.device(device)?.name ?? device;
    if (!worker) return undefined;
    const bridge = () => {
      const opening = bridges.get(device) ?? serveExecutor(() => worker.executor());
      bridges.set(device, opening);
      opening.catch(() => { if (bridges.get(device) === opening) bridges.delete(device); });
      return opening;
    };
    const environments = (folder: string) => ({ environments: [{ environmentId: ENVIRONMENT, cwd: folder }] });
    // The user's MCP servers this device's app-server starts with disabled, by the names their settings file and Codex give.
    const disabled = new Set<string>();
    // This app-server's conversations in a turn now, from Codex's own notifications (and a turn it started and has not
    // yet reported), and its checked requests under way, each of which may be about to start one: ending the app-server
    // would end their turns, which only the user's Stop does.
    const running = new Set<string>(), reports = new Map<string, number>();
    let vetting = 0;
    const open = async (handlers: Handlers, url: string) => {
      running.clear();
      reports.clear();
      // The user's environment as their own programs get it (config.ts): without this app's settings, its launcher's
      // markers or any CODEX_ variable but CODEX_HOME, one of which could point the executor elsewhere
      // (CODEX_EXEC_SERVER_*) or record another originator (CODEX_INTERNAL_ORIGINATOR_OVERRIDE).
      return openPrivateCodex(codexPath, switchedOff([...disabled], LOCAL_FEATURES), { ...userEnvironment(agentEnvironment()), CODEX_EXEC_SERVER_URL: url },
        emptyFolder(), {
          onNotification(method, params) {
            if (method === "thread/status/changed" && typeof params?.threadId === "string") {
              reports.set(params.threadId, (reports.get(params.threadId) ?? 0) + 1);
              params.status?.type === "active" ? running.add(params.threadId) : running.delete(params.threadId);
            }
            handlers.onNotification(method, params);
          },
          onRequest: (id, method, params) => handlers.onRequest(id, method, params),
        }, true);
    };
    // Every request that starts, loads or continues a conversation is checked first, against the conversation's folder;
    // nothing of it is written until the check passes, so a check that fails refuses it. A server added to the user's
    // own settings since the start, or settings Codex can no longer read (a server disabled at the start and removed
    // since), end this app-server once nothing of it may be in a turn, so the next action starts one from the settings
    // as they are then. A project's settings and a folder that is on this computer too stay refused.
    const vetted = (rpc: CodexChannel): CodexChannel => ({
      ...rpc,
      async request(method, params: any) {
        if (!VETTED.has(method)) return rpc.request(method, params);
        vetting++;
        try {
          const bound = method === "thread/start" ? params?.cwd : bindings.get(params?.threadId)?.folder;
          const folder = typeof bound === "string" ? bound : undefined;
          let refusal = "", restart = false;
          try {
            const { servers, others, markers } = await localReach(rpc, folder);
            const copy = folder && await hereToo(folder, markers);
            if (copy) refusal = copy;
            else if (servers.length || others.length) {
              refusal = reachMessage(servers, others);
              const own = servers.length ? await localReach(rpc).then((found) => found.servers, () => undefined) : [];
              restart = !own || own.some((name) => !disabled.has(name));
            }
          } catch (error) {
            refusal = `Codex's settings for this conversation could not be checked: ${(error as Error).message}`;
            restart = true;
          }
          if (!refusal) {
            const thread = params?.threadId, before = reports.get(thread);
            const answer = await rpc.request(method, params);
            // A turn Codex started and has not reported yet is in a turn until Codex says otherwise.
            if (method === "turn/start" && typeof thread === "string" && reports.get(thread) === before) running.add(thread);
            return answer;
          }
          const idle = running.size === 0 && vetting === 1;
          // Closed before the answer, so the next action finds no connection and starts a new app-server.
          if (restart && idle) { rpc.close(); await rpc.closed; }
          throw new RpcRefused(refusal + (!restart ? "" : idle ? ". Your next action starts Codex there again"
            : ". Codex there starts again at your next action once no conversation on the device is running"));
        } finally { vetting--; }
      },
    });
    return {
      async connect(handlers, start) {
        if (!start) throw new RpcUnavailable(`Codex does not run anything on ${name} now`);
        // Codex reads environments.toml in place of CODEX_EXEC_SERVER_URL; with one, its executor could be anywhere.
        if (existsSync(join(codexHome, "environments.toml")))
          throw new RpcUnavailable("Codex's environments.toml would decide where this conversation runs. Remove it to use Codex on another device");
        const { url } = await bridge();
        const { rpc, reach: { servers, others } } = await openSwitchedOff(disabled, codexHome, () => open(handlers, url), localReach);
        if (servers.length || others.length) {
          rpc.close();
          throw new RpcUnavailable(reachMessage(servers, others));
        }
        return vetted(rpc);
      },
      // The user's action, which reaches the device first, lets the bridge try the device's executor again.
      async ready() {
        await worker.channel();
        (await bridges.get(device)?.catch(() => undefined))?.allow();
      },
      thread: environments,
      bind: (id, folder) => bindings.bind(id, { device, folder }),
      turn(id) {
        // Only conversations recorded to this device reach its client.
        const bound = bindings.get(id);
        if (bound?.device !== device) throw new RpcUnavailable("This conversation does not run on this device");
        return environments(bound.folder);
      },
      stage: async () => { throw new RpcUnavailable(NO_FILES); },
    };
  }

  /** The device's client; undefined for a device the devices file does not list, or whose agents leave Codex out. */
  function deviceClient(device: string) {
    if (!remote.device(device)?.agents.includes("codex")) return undefined;
    const known = clients.get(device);
    if (known) return known;
    const runtime = deviceRuntime(device);
    if (!runtime) return undefined;
    const made = createCodex(codexPath, runtime);
    clients.set(device, made);
    return made;
  }

  // Where a conversation runs, decided here only: the assistant's own app-server for one of its conversations, the device
  // it is recorded to run on, else this computer. One recorded to a device that is no longer configured, or no longer
  // allows Codex, is refused.
  function recorded(id: string): Pick<Codex, "send" | "stop" | "answer" | "live" | "watch"> {
    if (sealed.has(id)) return sealed;
    const bound = bindings.get(id);
    if (!bound) return local;
    const codex = deviceClient(bound.device);
    if (!codex) throw new RpcUnavailable("This conversation's device is no longer configured for Codex");
    return codex;
  }
  // An action that may load a conversation also refuses one of a private app-server with no record of it here, which
  // Codex's shared app-server would run on this computer.
  async function placed(id: string) {
    const codex = recorded(id);
    const own = codex === local ? await ranPrivately(id) : undefined, unread = own === "assistant" ? sealed.unreadable : own && bindings.unreadable;
    if (unread) throw new RpcUnavailable(`${unread}. Nothing was sent`);
    if (own) throw new RpcUnavailable(own === "assistant" ? "This is an assistant conversation this app has no record of, so it is not opened with tools" : UNBOUND);
    return codex;
  }
  // Answers, status and watches only touch what a client's own connection holds, and no client has joined a
  // conversation it could not run, so these need no rollout read.
  const held = (id: string) => { try { return recorded(id); } catch { return undefined; } };

  return {
    models: () => local.models(),
    async start(folder, text, settings) {
      const where = placeOf(folder);
      if (where.device === LOCAL_DEVICE) return local.start(folder, text, settings);
      const codex = deviceClient(where.device);
      if (!codex) return { kind: "refused", reason: "this device is not configured for Codex" };
      if (bindings.unreadable) return { kind: "refused", reason: bindings.unreadable };
      return codex.start(where.folder, text, settings);
    },
    send: async (id, message, policy) => (await placed(id)).send(id, message, policy),
    stop: async (id) => (await placed(id)).stop(id),
    startSealed: sealed.start,
    endSealed: sealed.end,
    unfitSealed: sealed.unfit,
    async setSettings(id, settings, policy) {
      const codex = await placed(id);
      if (!("setSettings" in codex)) throw new RpcUnavailable("The assistant's settings are in You");
      return (codex as Codex).setSettings(id, settings, policy);
    },
    answer: (id, requestId, decision) => held(id)?.answer(id, requestId, decision) ?? "gone",
    live: (id) => held(id)?.live(id),
    watch: (id, onChange) => held(id)?.watch(id, onChange) ?? (() => {}),
    place(id, folder, onDevice) {
      const bound = bindings.get(id);
      return bound ? placeKey(bound.device, folder) : onDevice ? placeKey(UNKNOWN_DEVICE, folder) : folder;
    },
    close() {
      local.close();
      sealed.close();
      for (const codex of clients.values()) codex.close();
      for (const bridge of bridges.values()) void bridge.then((open) => open.close(), () => {});
    },
  };
}

interface Bridge {
  url: string;
  /** Lets connections reach the device again after a link to it failed. */
  allow(): void;
  close(): void;
}

/**
 * A WebSocket on this computer's loopback interface, at a random path, that joins each connection Codex's app-server
 * opens to a new link to the device's executor (`open`), one message each way per line. A request with an Origin
 * header (a browser's) or another path is refused. Once a link could not be opened, or ended before the executor said
 * anything, every connection is refused until `allow`, so Codex reconnecting does not reach the device again and
 * again. While Codex is behind in reading, the device's link is not read.
 */
async function serveExecutor(open: () => Promise<StreamLink>): Promise<Bridge> {
  const secret = randomBytes(32).toString("hex");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: `/${secret}`, maxPayload: MESSAGE_LIMIT, perMessageDeflate: false,
    verifyClient: ({ origin }: { origin?: string }) => !origin });
  await new Promise<void>((listening, failed) => { server.once("listening", listening); server.once("error", failed); });
  let refused = false;
  server.on("connection", (socket) => {
    if (refused) return socket.close(1011);
    if (server.clients.size > CONNECTIONS) return socket.close(1013);
    const waiting: string[] = [];
    let link: StreamLink | undefined, heard = false, held = false;
    socket.on("message", (data) => { const text = String(data); if (link) link.send(text); else waiting.push(text); });
    // A link held for a slow reader is let go first, or its output never ends and it never closes.
    socket.on("close", () => { link?.resume(); link?.close(); });
    socket.on("error", () => socket.terminate());
    open().then((opened) => {
      if (socket.readyState !== WebSocket.OPEN) return opened.close();
      link = opened;
      for (const text of waiting.splice(0)) opened.send(text);
      opened.onText((line) => {
        heard = true;
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send(line, () => { if (held && socket.bufferedAmount < CAUGHT_UP) { held = false; opened.resume(); } });
        if (!held && socket.bufferedAmount > BEHIND) { held = true; opened.pause(); }
      });
      // A link that ended on its own before the executor said anything did not reach it.
      void opened.closed.then(() => { if (socket.readyState === WebSocket.OPEN) refused ||= !heard; socket.close(); });
    }, () => { refused = true; socket.close(1011); });
  });
  const { port } = server.address() as { port: number };
  return { url: `ws://127.0.0.1:${port}/${secret}`, allow: () => { refused = false; },
    close: () => { for (const socket of server.clients) socket.terminate(); server.close(); } };
}
