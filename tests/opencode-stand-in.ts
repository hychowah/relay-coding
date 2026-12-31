// A stand-in `opencode` command: `--version`, and `serve` as a process of its own, as the app starts it. The server asks for
// the password from its environment as OpenCode does, answers the routes the app calls from a state the test sets (`put`),
// sends events (`event`), and writes down every start and request. Given a synthetic store's folder, it keeps sessions and
// messages there as OpenCode does: the session's real folder, a message first and its text after it, both after its answer,
// and the model and effort of each message, which become the session's, and its `tools`, which replace the session's rules.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `prompt`: what becomes of the next messages: stored (the default), refused by an event (with `after`, the error was another turn's and the message is stored later), never
    stored, or the server ends first. `rulesAfter`: the ms between a message and its `tools`, in which the session does not say that it works. `keepsRules`: a message's `tools` no longer replace the session's. `providers`: the answer about the models, whole, a text as it is; without it, none this app knows. `mute`: the path whose next request gets no answer. */
export interface StandInState { prompt?: "never" | "ends" | { fails: string; name?: string; after?: number } | { after: number }; status?: object; permission?: object[]; question?: object[]; agent?: object[]; tools?: string[]; directory?: string; mute?: string; keepsRules?: boolean; rulesAfter?: number; providers?: unknown; refuse?: Record<string, [number, object]> }
export interface SeenRequest { method: string; path: string; folder?: string; loads?: string; body?: any }
export interface SeenStart { args: string[]; cwd: string; entries: string[]; pid: number; env: Record<string, string> }

export function standInOpencode(t: { after: (fn: () => unknown) => void }, dir: string, store = "") {
  const log = (name: string) => join(dir, `opencode-${name}.log`), config = join(dir, "opencode-stand-in.json"), command = join(dir, "opencode-stand-in");
  const behave = (how: { version?: string; serve?: "ends" | "silent" | "open"; dispose?: "ends" | "fails"; providers?: unknown; tools?: string[]; agent?: object[] }) => writeFileSync(config, JSON.stringify({ version: "1.18.32", ...how }));
  behave({});
  writeFileSync(command, `#!/usr/bin/env node
const { appendFileSync, readdirSync, readFileSync } = require("node:fs");
const note = (file, value) => appendFileSync(file, JSON.stringify(value) + "\\n");
const how = JSON.parse(readFileSync(${JSON.stringify(config)}, "utf8")), args = process.argv.slice(2);
note(${JSON.stringify(log("starts"))}, { args, cwd: process.cwd(), entries: readdirSync("."), pid: process.pid, env: process.env });
if (args[0] === "--version") { console.log(how.version); process.exit(0); }
if (how.serve === "ends") { console.error("Error: listen EADDRINUSE"); process.exit(1); }
const port = Number(args.find((arg) => arg.startsWith("--port=")).slice(7)), password = process.env.OPENCODE_SERVER_PASSWORD;
const right = "Basic " + Buffer.from(process.env.OPENCODE_SERVER_USERNAME + ":" + password).toString("base64");
let state = { providers: how.providers, tools: how.tools, agent: how.agent }, made = 0; const streams = new Set();
const say = (directory, type, properties) => { for (const stream of streams) stream.write("event: message\\ndata: " + JSON.stringify({ directory, payload: { type, properties } }) + "\\n\\n"); };
const inStore = (run) => { const { DatabaseSync } = require("node:sqlite"), database = new DatabaseSync(require("node:path").join(${JSON.stringify(store)}, "opencode.db"), { timeout: 2000 }); try { return run(database); } finally { database.close(); } };
require("node:http").createServer(async (request, response) => {
  let text = ""; for await (const chunk of request) text += chunk;
  const body = text ? JSON.parse(text) : undefined, path = request.url;
  const answer = (value, code = 200) => { response.writeHead(code, { "content-type": "application/json" }); response.end(value === undefined ? "" : JSON.stringify(value)); };
  if (path === "/stand-in/put") { state = { ...state, ...body }; return answer(true); }
  if (path === "/stand-in/event") { for (const stream of streams) stream.write("event: message\\ndata: " + JSON.stringify(body) + "\\n\\n"); return answer(streams.size); }
  if (path === "/stand-in/cut") { for (const stream of streams) stream.end(); streams.clear(); return answer(true); }
  if (how.serve !== "open" && request.headers.authorization !== right) return answer(undefined, 401);
  const folder = request.headers["x-opencode-directory"], [, session, action] = /^\\/session\\/(ses_\\w+)(?:\\/(\\w+))?$/.exec(path) ?? [];
  const row = session && ${JSON.stringify(!!store)} ? inStore((database) => database.prepare("SELECT directory, permission, model FROM session WHERE id = ?").get(session)) : undefined;
  const kept = row?.directory;
  note(${JSON.stringify(log("requests"))}, { method: request.method, path, ...(folder ? { folder: decodeURIComponent(folder) } : {}), ...(kept ? { loads: kept } : {}), ...(body ? { body } : {}) });
  const refused = state.refuse?.[path];
  if (refused) return answer(refused[1], refused[0]);
  if (path === "/global/health") return answer({ healthy: true, version: how.version });
  if (path === "/global/event") { response.writeHead(200, { "content-type": "text/event-stream" }); streams.add(response); response.write("data: " + JSON.stringify({ payload: { type: "server.connected", properties: {} } }) + "\\n\\n"); response.on("close", () => streams.delete(response)); return; }
  if (path === "/global/dispose") { if (how.dispose === "fails") return answer({ name: "UnknownError" }, 500); if (how.dispose !== "ends") return answer(true);
    // An answer without a length ends when the process does.
    response.useChunkedEncodingByDefault = false; response.writeHead(200, { connection: "close" }); return response.write("true", () => process.exit(0)); }
  if (path === state.mute) { const { mute: _, ...rest } = state; state = rest; return response.destroy(); }
  if (path === "/session/status") return answer(state.status ?? {});
  if (path === "/permission" || path === "/question") return answer(state[path.slice(1)] ?? []);
  if (path === "/agent") return answer(state.agent ?? []);
  if (path === "/config/providers" && state.providers) return typeof state.providers === "string" ? response.end(state.providers) : answer(state.providers);
  if (path === "/experimental/tool/ids") return answer(state.tools ?? []);
  if (path === "/session") {
    const id = "ses_" + String(++made).padStart(12, "0") + "0".repeat(14), directory = state.directory ?? require("node:fs").realpathSync(decodeURIComponent(folder));
    if (${JSON.stringify(!!store)}) inStore((database) => database.prepare("INSERT INTO session (id, project_id, slug, version, directory, title, agent, metadata, permission, time_created, time_updated) VALUES (?, 'project', 'slug', '1.18.32', ?, '', ?, ?, ?, ?, ?)")
      .run(id, directory, body.agent, body.metadata ? JSON.stringify(body.metadata) : null, body.permission ? JSON.stringify(body.permission) : null, Date.now(), Date.now()));
    return answer({ id, directory });
  }
  if (action === "prompt_async") {
    const fate = state.prompt, write = (table, id, more, data) => inStore((database) => database.prepare(table).run(id, ...more, Date.now(), Date.now(), JSON.stringify(data)));
    if (fate === "ends") { response.destroy(); process.exit(0); }
    response.writeHead(204); response.end();
    if (fate?.fails) { say(kept, "session.error", { sessionID: session, error: { name: fate.name ?? "UnknownError", data: { message: fate.fails } } }); if (!fate.after) return; }
    if (fate === "never" || !kept) return;
    if (fate?.after) await new Promise((done) => setTimeout(done, fate.after));
    // The message's own, else the agent's from the user's settings, else the session's; an effort only from the first two.
    const own = JSON.parse(row.model ?? "null"), agent = (state.agent ?? []).find(({ name }) => name === body.agent);
    const model = body.model ?? agent?.model ?? (own ? { providerID: own.providerID, modelID: own.id } : { providerID: "example", modelID: "default-model" }), variant = body.variant ?? (agent?.model?.modelID === model.modelID ? agent.variant : undefined);
    inStore((database) => database.prepare("UPDATE session SET agent = ?, model = ? WHERE id = ?").run(body.agent, JSON.stringify({ id: model.modelID, providerID: model.providerID, variant: variant ?? "default" }), session));
    write("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)", body.messageID, [session], { role: "user", agent: body.agent, model: { ...model, variant } });
    write("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)", "prt_" + body.messageID.slice(4), [body.messageID, session], body.parts[0]);
    if (body.tools && state.rulesAfter) await new Promise((done) => setTimeout(done, state.rulesAfter));
    if (body.tools && !state.keepsRules) inStore((database) => database.prepare("UPDATE session SET permission = ? WHERE id = ?").run(JSON.stringify(Object.entries(body.tools).map(([permission, on]) => ({ permission, action: on ? "allow" : "deny", pattern: "*" }))), session));
    return say(kept, "session.status", { sessionID: session, status: { type: "idle" } });
  }
  if (action === "abort") {
    // Without an event, as OpenCode drops a stopped turn's requests.
    const { [session]: _, ...status } = state.status ?? {}, others = (list = []) => list.filter(({ sessionID }) => sessionID !== session);
    state = { ...state, status, permission: others(state.permission), question: others(state.question) };
    return answer(true);
  }
  if (row && request.method === "DELETE") { inStore((database) => database.prepare("DELETE FROM session WHERE id = ?").run(session)); return answer(true); }
  if (row && request.method === "PATCH") {
    if (body.metadata) inStore((database) => database.prepare("UPDATE session SET metadata = ? WHERE id = ?").run(JSON.stringify(body.metadata), session));
    inStore((database) => database.prepare("UPDATE session SET permission = ? WHERE id = ?").run(JSON.stringify([...JSON.parse(row.permission ?? "[]"), ...body.permission.map(({ permission, pattern, action }) => ({ action, pattern, permission }))]), session));
    return answer(true);
  }
  const [, list, asked] = /^\\/(permission|question)\\/(\\w+)\\/re/.exec(path) ?? [];
  if (list) {
    const found = (state[list] ?? []).find(({ id }) => id === asked);
    if (!found) return answer({ message: "not found" }, 404);
    // A refused approval takes the session's others with it.
    state = { ...state, [list]: state[list].filter(({ id, sessionID }) => id !== asked && !(body?.reply === "reject" && sessionID === found.sessionID)) };
    answer(true);
    return say(decodeURIComponent(folder), list + ".replied", { sessionID: found.sessionID, requestID: asked });
  }
  answer(true);
}).listen(port, "127.0.0.1", () => { if (how.serve !== "silent") console.log("opencode server listening on http://127.0.0.1:" + port); })
  .on("error", (error) => { console.error(error.message); process.exit(1); });
`);
  chmodSync(command, 0o755);
  const lines = <T>(name: string): T[] => existsSync(log(name)) ? readFileSync(log(name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const starts = () => lines<SeenStart>("starts").filter(({ args }) => args[0] === "serve"), requests = () => lines<SeenRequest>("requests");
  const port = () => starts().at(-1)!.args.find((arg) => arg.startsWith("--port="))!.slice(7);
  const tell = async (what: string, body: object = {}) => (await fetch(`http://127.0.0.1:${port()}/stand-in/${what}`, { method: "POST", body: JSON.stringify(body) })).json();
  t.after(() => { for (const { pid } of starts()) try { process.kill(pid, "SIGKILL"); } catch { /* it ended */ } });
  return { command, behave, starts, requests, runs: () => lines<SeenStart>("starts"), put: (state: StandInState) => tell("put", state), event: (directory: string, type: string, properties: object = {}) => tell("event", { directory, payload: { type, properties } }), cut: () => tell("cut") };
}
