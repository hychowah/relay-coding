// Codex conversations without tools, for the page assistant. They run only in a private `codex app-server` of this
// app's own, never the shared one, started with everything of the user's Codex settings that gives a conversation a tool
// switched off, and with no environment to run or edit in. Codex itself is then asked what is on, before a conversation
// starts or loads and before each message; any answer but "nothing" ends that app-server with nothing sent. It is kept
// between messages, and ends with a stop, which ends any turn with it.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readyAssistantFolder } from "../assistant-folder.ts";
import { agentEnvironment, userEnvironment, type StartOutcome } from "../config.ts";
import { RpcRefused, RpcUnavailable } from "../json-rpc.ts";
import { SealedCodexConversations } from "../store.ts";
import { createCodex, PERMISSION_MODES, type Codex, type CodexRuntime } from "./codex.ts";
import { openSwitchedOff, reachOf, switchedOff } from "./codex-private.ts";
import { openPrivateCodex, type CodexChannel } from "./codex-rpc.ts";

const run = promisify(execFile);
// Codex versions on which, in a live check, a conversation started and reloaded this way ran no tool when told to
// (docs/development.md). A newer one may have a tool this list does not know, so add one only after that check.
const SEALED_VERSIONS = new Set(["0.180.0"]);
const TOOL_FEATURES = ["shell_tool", "apps", "plugins", "hooks", "multi_agent", "multi_agent_v2", "image_generation", "view_image", "goals", "memories",
  "skill_mcp_dependency_install", "browser_use", "computer_use", "in_app_browser"];
// Not features: other agents, web search, and the instructions of the project the folder may lie in.
const SETTINGS = ["-c", "agents.enabled=false", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"];
const NOT_WANTED = "It was paused before anything was sent";
const { approvalPolicy, sandbox } = PERMISSION_MODES["read-only"].policy;

export interface SealedCodex extends Pick<Codex, "send" | "answer" | "live" | "watch"> {
  // `wanted`, on a start and a send, is asked right before anything is written; false refuses it. Only these take it.
  /** Whether the conversation is one of these, by the record made before its first message. */
  has(id: string): boolean;
  /** Why nobody knows which conversations are these, a phrase: the record is damaged. None is started then. */
  readonly unreadable: string | undefined;
  start(text: string, choice: { model?: string; effort?: string; wanted: () => boolean }): Promise<StartOutcome>;
  /** Ends the conversation's turn, if it has one, and the app-server. */
  stop(id: string): Promise<void>;
  /** The version that keeps Codex from running without tools here, or none when it could not be read; nothing when it is one that was checked. Starts no app-server. */
  unfit(): Promise<{ version?: string } | undefined>;
  /** Ends the app-server, whatever runs there. */
  end(): Promise<void>;
  close(): void;
}

export function createSealedCodex({ codexPath, folder, dataDir, codexHome }: { codexPath: string; folder: string; dataDir: string; codexHome: string }): SealedCodex {
  const kept = new SealedCodexConversations(dataDir), disabled = new Set<string>();
  let running: CodexChannel | undefined;
  // What says whether a send, by its request id, or the one start under way ("") is still wanted.
  const wanting = new Map<string, () => boolean>();

  /** What a conversation here would still have, by Codex's own answers. */
  async function reach(rpc: CodexChannel) {
    const { servers, others, config, projects } = await reachOf(rpc, TOOL_FEATURES, folder);
    if (config.web_search !== "disabled") others.push("web search");
    if ((config.agents as { enabled?: unknown } | undefined)?.enabled !== false) others.push("other agents");
    // An empty `.codex` folder gives nothing.
    if (projects.some((settings: unknown) => !settings || typeof settings !== "object" || Object.keys(settings).length)) others.push("the settings of a project's .codex folder");
    return { servers, others };
  }
  const refusal = ({ servers, others }: { servers: string[]; others: string[] }) => servers.length || others.length
    ? `Codex did not confirm that this session has no tools. Still on: ${[...servers.map((name) => `MCP server ${name}`), ...others].join(", ")}` : undefined;
  /** The MCP servers that give the loaded conversation a tool. */
  async function serversWithTools(rpc: CodexChannel, threadId: string) {
    const names: string[] = [];
    for (let cursor: string | undefined, page = 0; page === 0 || cursor; page++) {
      const listed: any = await rpc.request("mcpServerStatus/list", { threadId, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(listed?.data) || page >= 20) throw new Error("Codex's list of MCP servers did not come in the form this app knows");
      for (const server of listed.data) if (!server?.tools || typeof server.tools !== "object" || Object.keys(server.tools).length) names.push(String(server?.name));
      cursor = typeof listed.nextCursor === "string" ? listed.nextCursor : undefined;
    }
    return names;
  }

  const sealed = (rpc: CodexChannel): CodexChannel => ({
    ...rpc,
    async request(method, params: any) {
      if (method !== "thread/start" && method !== "thread/resume" && method !== "turn/start") return rpc.request(method, params);
      let reason: string | undefined;
      try { reason = refusal(await reach(rpc)) ?? (method === "turn/start" ? refusal({ servers: await serversWithTools(rpc, params.threadId), others: [] }) : undefined); }
      catch (error) { reason = `Codex could not say whether this session has tools: ${(error as Error).message}`; }
      if (wanting.get(method === "turn/start" ? params.clientUserMessageId ?? "" : "")?.() === false) reason ??= NOT_WANTED;
      if (reason) { rpc.close(); await rpc.closed; throw new RpcRefused(reason); } // closed, so the next one opens anew
      return rpc.request(method, method === "turn/start" ? { ...params, environments: [] } : { ...params, cwd: folder, approvalPolicy, sandbox, ...(method === "thread/start" ? { environments: [] } : {}) });
    },
  });

  const versionNow = () => run(codexPath, ["--version"], { env: agentEnvironment(), timeout: 5_000, maxBuffer: 4096 })
    .then(({ stdout }) => /^codex-cli (\d{1,4}\.\d{1,4}\.\d{1,6})$/.exec(stdout.trim())?.[1], () => undefined);

  const runtime: CodexRuntime = {
    async connect(handlers, start) {
      if (!start) throw new RpcUnavailable("The assistant's Codex does not run now");
      const version = await versionNow();
      if (!version || !SEALED_VERSIONS.has(version))
        throw new RpcUnavailable(version ? `Codex is not confirmed to run without tools here: Not yet checked with Codex ${version}` : "Codex's version could not be read, so it is not confirmed to run without tools");
      // Its environment has no CODEX_ variable but CODEX_HOME, one of which could name an environment to run in.
      const { rpc, reach: found } = await openSwitchedOff(disabled, codexHome, () => openPrivateCodex(codexPath, [...switchedOff([...disabled], TOOL_FEATURES), ...SETTINGS],
        userEnvironment(agentEnvironment()), folder, handlers), reach);
      const reason = refusal(found);
      if (reason) { rpc.close(); throw new RpcUnavailable(reason); }
      running = rpc;
      void rpc.closed.then(() => { if (running === rpc) running = undefined; });
      return sealed(rpc);
    },
    ready: async () => {},
    thread: () => ({}),
    bind: (id) => kept.set("codex", id, folder),
    turn: () => ({}),
    stage: async () => { throw new RpcUnavailable("The assistant takes no files"); },
  };
  const codex = createCodex(codexPath, runtime);
  /** Ends the app-server, and with it whatever runs there. */
  async function end() {
    const open = running;
    open?.close();
    await open?.closed;
  }
  return {
    has: (id) => kept.get("codex", id) !== undefined,
    get unreadable() { return kept.unreadable; },
    async start(text, { wanted, ...choice }) {
      if (kept.unreadable) return { kind: "refused", reason: kept.unreadable };
      try { readyAssistantFolder(folder); } catch (error) { return { kind: "refused", reason: (error as Error).message }; }
      wanting.set("", wanted);
      try { return await codex.start(folder, text, { ...choice, permissionMode: "read-only" }); } finally { wanting.delete(""); }
    },
    // The mode is set on every load, whatever its rollout says.
    async send(id, { wanted, ...message }) {
      if (wanted) wanting.set(message.requestId, wanted);
      try { await codex.send(id, message, async () => PERMISSION_MODES["read-only"].policy); } finally { wanting.delete(message.requestId); }
    },
    async stop(id) {
      if (running) await codex.stop(id).catch(() => {}); // the end of the app-server ends the turn all the same
      await end();
    },
    async unfit() { const version = await versionNow(); return version && SEALED_VERSIONS.has(version) ? undefined : { version }; },
    end,
    answer: codex.answer, live: codex.live, watch: codex.watch, close: codex.close,
  };
}
