// The coding mailbox for OpenCode, as a plugin that the user adds to OpenCode's settings. OpenCode tells an MCP server
// nothing of the session that calls it, but gives a plugin's tool its id. So this starts the mailbox as every agent does,
// offers its tools, and passes each call on with that id beside the input, never in it.
//
// It runs inside OpenCode's own program, in every folder's sessions. It decides nothing but what only OpenCode knows:
// whether the user's rules allow the call, and whether a subagent makes it.
import { spawn, type ChildProcess } from "node:child_process";

interface Tool { name: string; description?: string; inputSchema: { properties?: Record<string, unknown> } }
interface Answer { content: { type: string; text?: string }[]; isError?: boolean }
/** What this uses of OpenCode's plugin interface (@opencode-ai/plugin at 1.18). */
interface OpenCode {
  directory: string;
  client: {
    session: { get(request: { path: { id: string } }): Promise<{ data?: { id: string; parentID?: string } }> };
    app: { log(request: { body: { service: string; level: "error"; message: string } }): Promise<unknown> };
  };
}
interface Call { sessionID: string; abort: AbortSignal; ask(request: { permission: string; patterns: string[]; always: string[]; metadata: object }): Promise<void> }

// Its server's password, its account's token and its sign-ins are for no other program.
const PRIVATE = ["OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_CONSOLE_TOKEN", "OPENCODE_AUTH_CONTENT"];
const START = 10_000; // ms; OpenCode loads the folder only after this
const GONE = "The coding mailbox stopped. It is not known whether it did what you asked";

/** One mailbox process and its MCP connection. Rejects when it does not start. */
async function connect([command, ...args]: string[], directory: string) {
  const env = { ...process.env };
  for (const name of PRIVATE) delete env[name];
  const child: ChildProcess = spawn(command!, args, { cwd: directory, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, { done: (result: any) => void; failed: (error: Error) => void }>();
  let last = 0, said = "", rest = "", ended = false;
  const end = (why: string) => { ended = true; for (const { failed } of waiting.values()) failed(new Error(why)); waiting.clear(); };
  child.on("error", (error) => end(error.message));
  child.on("close", () => end(GONE));
  child.stdin!.on("error", () => {}); // it ended, which `close` says
  child.stderr!.on("data", (part) => { said = (said + part).slice(-500); });
  // Only a line feed ends a message: node:readline would also cut one at U+2028, which a text may hold.
  child.stdout!.setEncoding("utf8").on("data", (part) => {
    const lines = (rest + part).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const asked = waiting.get(message?.id);
      waiting.delete(message?.id);
      if (message?.error) asked?.failed(new Error(message.error.message)); else asked?.done(message.result);
    }
  });
  const write = (message: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const ask = (method: string, params: object) => new Promise<any>((done, failed) => {
    if (ended) return failed(new Error(GONE));
    waiting.set(++last, { done, failed });
    write({ id: last, method, params });
  });
  // Not left to `close`: a program that this one started may hold the pipes open.
  const late = setTimeout(() => end("It did not answer within 10 seconds"), START);
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-plugin", version: "1" } });
    write({ method: "notifications/initialized" });
    const { tools } = await ask("tools/list", {}) as { tools: Tool[] };
    return { tools, ended: () => ended, close: () => { child.stdin!.end(); }, call: (name: string, input: object, session: string): Promise<Answer> =>
      ask("tools/call", { name, arguments: input, _meta: { "opencode/session_id": session } }) };
  } catch (error) {
    child.stdin!.end();
    child.kill();
    throw new Error(`${(error as Error).message}${said ? `: ${said.trim()}` : ""}`);
  } finally { clearTimeout(late); }
}

/** `command`: the program that runs the mailbox and its arguments, as in the README. The only export, because OpenCode takes each one for a plugin. */
export default async function codingMailbox({ client, directory }: OpenCode, options?: { command?: unknown }) {
  const command = options?.command;
  let link: ReturnType<typeof connect>;
  try {
    if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string")) throw new Error("its `command` option is missing");
    await (link = connect(command, directory));
  } catch (error) {
    // Not awaited: OpenCode answers only once its plugins are loaded. It goes on without these tools.
    void client.app.log({ body: { service: "coding-mailbox", level: "error", message: `The coding mailbox did not start, so its tools are missing: ${(error as Error).message}` } }).catch(() => {});
    return {};
  }
  const { tools } = await link, idOf = (name: string) => `coding-mailbox_${name}`, schemas = new Map(tools.map((tool) => [idOf(tool.name), tool.inputSchema]));

  async function run(name: string, input: object, { sessionID, abort, ask }: Call): Promise<string> {
    // OpenCode checks no rule for a plugin's tool by itself. Where the user's rules ask, they see what they would allow.
    await ask({ permission: idOf(name), patterns: ["*"], always: ["*"], metadata: { input } });
    const { data } = await client.session.get({ path: { id: sessionID } });
    if (data?.id !== sessionID) throw new Error("OpenCode did not say which session this is, so the mailbox was not asked");
    if (data.parentID) throw new Error("A subagent cannot use the coding mailbox. Give what you found to the session that started you");
    // One that ended is started again, once for all the calls that find it so.
    const before = link, had = await before.catch(() => undefined);
    if ((!had || had.ended()) && link === before) link = connect(command as string[], directory);
    const mailbox = await link;
    abort.throwIfAborted(); // the turn was stopped while this waited, so nothing goes out
    const { content, isError } = await mailbox.call(name, input, sessionID), text = content.map((part) => part.text ?? "").join("\n");
    if (isError) throw new Error(text);
    return text;
  }

  return {
    tool: Object.fromEntries(tools.map(({ name, description, inputSchema }) => [idOf(name), { description: description ?? "", args: inputSchema.properties ?? {}, execute: (input: object, call: Call) => run(name, input, call) }])),
    // OpenCode would mark every field as required. This is the mailbox's own schema again.
    "tool.definition": async ({ toolID }: { toolID: string }, output: { jsonSchema?: object }) => { if (schemas.has(toolID)) output.jsonSchema = schemas.get(toolID); },
    dispose: async () => { (await link.catch(() => undefined))?.close(); },
  };
}
