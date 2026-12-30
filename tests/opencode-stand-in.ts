// A stand-in `opencode` command: `--version`, and `serve` as a process of its own, as the app starts it. The server asks for
// the password from its environment as OpenCode does, answers the routes the app calls from a state the test sets (`put`),
// sends events (`event`), and writes down every start and request. It stores no message: nothing in it opens a database.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StandInState { status?: object; permission?: object[]; question?: object[]; agent?: object[]; tools?: string[]; directory?: string; refuse?: Record<string, [number, object]> }
export interface SeenRequest { method: string; path: string; folder?: string; body?: any }
export interface SeenStart { args: string[]; cwd: string; entries: string[]; pid: number; env: Record<string, string> }

export function standInOpencode(t: { after: (fn: () => unknown) => void }, dir: string) {
  const log = (name: string) => join(dir, `opencode-${name}.log`), config = join(dir, "opencode-stand-in.json"), command = join(dir, "opencode-stand-in");
  const behave = (how: { version?: string; serve?: "ends" | "silent" | "open" }) => writeFileSync(config, JSON.stringify({ version: "1.18.32", ...how }));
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
let state = {}; const streams = new Set();
require("node:http").createServer(async (request, response) => {
  let text = ""; for await (const chunk of request) text += chunk;
  const body = text ? JSON.parse(text) : undefined, path = request.url;
  const answer = (value, code = 200) => { response.writeHead(code, { "content-type": "application/json" }); response.end(value === undefined ? "" : JSON.stringify(value)); };
  if (path === "/stand-in/put") { state = { ...state, ...body }; return answer(true); }
  if (path === "/stand-in/event") { for (const stream of streams) stream.write("event: message\\ndata: " + JSON.stringify(body) + "\\n\\n"); return answer(streams.size); }
  if (path === "/stand-in/cut") { for (const stream of streams) stream.end(); streams.clear(); return answer(true); }
  if (how.serve !== "open" && request.headers.authorization !== right) return answer(undefined, 401);
  const folder = request.headers["x-opencode-directory"];
  note(${JSON.stringify(log("requests"))}, { method: request.method, path, ...(folder ? { folder: decodeURIComponent(folder) } : {}), ...(body ? { body } : {}) });
  const refused = state.refuse?.[path];
  if (refused) return answer(refused[1], refused[0]);
  if (path === "/global/health") return answer({ healthy: true, version: how.version });
  if (path === "/global/event") { response.writeHead(200, { "content-type": "text/event-stream" }); streams.add(response); response.write("data: " + JSON.stringify({ payload: { type: "server.connected", properties: {} } }) + "\\n\\n"); response.on("close", () => streams.delete(response)); return; }
  if (path === "/global/dispose") return answer(true);
  if (path === "/session/status") return answer(state.status ?? {});
  if (path === "/permission" || path === "/question") return answer(state[path.slice(1)] ?? []);
  if (path === "/agent") return answer(state.agent ?? []);
  if (path === "/experimental/tool/ids") return answer(state.tools ?? []);
  if (path === "/session") return answer({ id: "ses_00000000000100000000000000", directory: state.directory ?? decodeURIComponent(folder) });
  if (path.endsWith("/prompt_async")) { response.writeHead(204); return response.end(); }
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
