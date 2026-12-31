// The plugin in Node, with a pretend OpenCode around it and the real mailbox process on a temporary mailbox. That
// OpenCode's own program loads it is not tested here.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { opencodeId } from "../../../tests/fixture.ts";
import codingMailbox, * as plugin from "../src/opencode-plugin.ts";
import { mailboxSessions } from "./mailbox-sessions.ts";

const top = opencodeId("ses", 1), child = opencodeId("ses", 2), server = fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url));

async function opencode(t: TestContext) {
  const world = await mailboxSessions(t), { root, mail } = world, logged: string[] = [], asked: string[] = [], inputs: object[] = [], allows = { yes: true, first: () => {} };
  const environment = ["env", `HOME=${root}`, `TMPDIR=${root}`, `CLAUDE_CONFIG_DIR=${join(root, "claude")}`, `CLAUDE_PATH=${join(root, "claude-command")}`];
  const start = async (command: unknown = [...environment, process.execPath, server, mail, "opencode", "claude"], directory = root) => {
    const hooks = await codingMailbox({ directory, client: {
      session: { get: async ({ path: { id } }) => id === top ? { data: { id } } : id === child ? { data: { id, parentID: top } } : {} },
      app: { log: async ({ body }) => { logged.push(body.message); } },
    } }, { command });
    t.after(() => hooks.dispose?.());
    return hooks;
  };
  const call = async (hooks: Awaited<ReturnType<typeof start>>, name: string, input: object = {}, sessionID = top, abort = new AbortController().signal) =>
    JSON.parse(await hooks.tool![`coding-mailbox_${name}`]!.execute(input, { sessionID, abort, ask: async ({ permission, metadata }) => { asked.push(permission); inputs.push(metadata); allows.first(); if (!allows.yes) throw new Error("Denied"); } }));
  return { ...world, logged, asked, inputs, allows, environment, start, call };
}

test("an OpenCode session sends, asks, shows a file and says what it does, as itself", async t => {
  const { root, session, rows, asked, start, call, daemon } = await opencode(t), hooks = await start(), peer = await session(root);
  assert.deepEqual(Object.keys(plugin), ["default"]);
  const sent = await call(hooks, "send_to_session", { provider: "claude", sessionId: peer.id, body: "Please check this.", kind: "request" });
  assert.deepEqual([sent.status, sent.senderProvider, sent.sender, daemon.requests.length], ["accepted", "opencode", top, 1]);
  assert.match(daemon.requests[0].text, new RegExp(`^Sent by OpenCode session ${top}\n`));
  assert.deepEqual(rows("SELECT sender FROM session_messages WHERE id = ?", sent.messageId), [{ sender: `opencode:${top}` }]);
  assert.deepEqual(await call(hooks, "post_status", { purpose: "Checks the map", now: "Reading" }), { session: `opencode:${top}` });
  const { questionId } = await call(hooks, "ask_user", { question: "Which map?", choices: ["North", "South"] });
  assert.deepEqual(await call(hooks, "close_question", { questionId }), { questionId, closed: true });
  assert.deepEqual((await call(hooks, "read_open_messages")).messages, []);
  // OpenCode checks nothing for a plugin's tool, so each call asks it first, by the tool's name.
  assert.deepEqual(asked, ["send_to_session", "post_status", "ask_user", "close_question", "read_open_messages"].map(name => `coding-mailbox_${name}`));
});

test("a session shows a file of its worktree", async t => {
  const { repository, start, call } = await opencode(t), { folder } = repository("atlas"), hooks = await start(undefined, folder);
  writeFileSync(join(folder, "notes.md"), "# Notes\n");
  assert.ok((await call(hooks, "show_file", { path: join(folder, "notes.md"), title: "Notes" })).fileId);
});

test("a session takes the orchestrator role with what waits for the next one, and passes it on", async t => {
  const { repository, session, rows, start, call } = await opencode(t), { folder } = repository("atlas"), hooks = await start(undefined, folder), lead = await session(folder);
  await lead.call("claim_orchestrator", { repository: folder });
  const { messageId } = await lead.call("release_orchestrator", { handover: "The map is next." });
  await assert.rejects(call(hooks, "claim_orchestrator", { repository: folder }, child), /subagent cannot use/);
  await call(hooks, "claim_orchestrator", { repository: folder });
  assert.deepEqual(rows("SELECT session FROM orchestrators").map((row) => ({ ...row })), [{ session: `opencode:${top}` }]);
  assert.deepEqual((await call(hooks, "read_open_messages")).messages.map(({ id, body }: any) => [id, body]), [[messageId, "The map is next."]]);
  await assert.rejects(lead.call("claim_orchestrator", { repository: folder }), /is the orchestrator of/);
  await call(hooks, "release_orchestrator", { handover: "The key is next." });
  await lead.call("claim_orchestrator", { repository: folder });
  assert.ok((await lead.call("read_open_messages")).messages.some(({ body }: any) => body === "The key is next."));
});

test("the user's rules get the whole input to ask about", async t => {
  const { inputs, start, call } = await opencode(t), hooks = await start(), status = { purpose: "Checks the map" };
  await call(hooks, "post_status", status);
  assert.deepEqual(inputs, [{ input: status }]);
});

test("a call that is not allowed, of a subagent, of a session nobody knows or that names a session itself reaches nobody", async t => {
  const { rows, allows, start, call } = await opencode(t), hooks = await start(), status = { purpose: "Checks" };
  await assert.rejects(call(hooks, "post_status", status, child), /subagent cannot use/);
  await assert.rejects(call(hooks, "post_status", status, opencodeId("ses", 3)), /did not say which session/);
  await assert.rejects(call(hooks, "post_status", { ...status, session: `opencode:${child}` }), /[Uu]nrecognized key/);
  allows.yes = false;
  await assert.rejects(call(hooks, "post_status", status), /Denied/);
  assert.deepEqual(rows("SELECT session FROM session_statuses"), []);
});

test("a call whose turn was stopped while it waited for the user sends nothing", async t => {
  const { root, session, allows, start, call, daemon } = await opencode(t), hooks = await start(), peer = await session(root), turn = new AbortController();
  allows.first = () => turn.abort();
  await assert.rejects(call(hooks, "send_to_session", { provider: "claude", sessionId: peer.id, body: "Too late." }, top, turn.signal), /abort/i);
  assert.equal(daemon.requests.length, 0);
});

test("a text with a line separator in it comes back whole", async t => {
  const { start, call } = await opencode(t);
  const hooks = await start([process.execPath, "-e", `const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const { id, method, params } = JSON.parse(line); if (id) { console.log("null"); say(id, method === "tools/list" ? { tools: [{ name: "echo", inputSchema: {} }] } : { content: [{ type: "text", text: JSON.stringify("a\u2028b") }] }); } });`]);
  assert.equal(await call(hooks, "echo"), "a\u2028b");
});

test("the model gets the mailbox's own schema, with its optional fields optional", async t => {
  const { start } = await opencode(t), hooks = await start(), output: { jsonSchema?: any } = {}, other = {};
  await hooks["tool.definition"]!({ toolID: "coding-mailbox_send_to_session" }, output);
  assert.deepEqual([output.jsonSchema.required.sort(), "inReplyTo" in output.jsonSchema.properties], [["body", "sessionId"], true]);
  await hooks["tool.definition"]!({ toolID: "bash" }, other);
  assert.deepEqual(other, {});
});

test("the mailbox gets no password or token of OpenCode's, ends with it, and is started again when it ended", async t => {
  const { root, environment, mail, start, call } = await opencode(t), seen = join(root, "seen");
  for (const name of ["OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_CONSOLE_TOKEN", "OPENCODE_AUTH_CONTENT"]) { process.env[name] = "synthetic"; t.after(() => { delete process.env[name]; }); }
  const hooks = await start([...environment, "sh", "-c", `echo "$$ $(env | cut -d= -f1 | tr '\\n' ' ')" >> '${seen}'; exec "$@"`, "sh", process.execPath, server, mail, "opencode", "claude"]);
  const starts = () => readFileSync(seen, "utf8").trim().split("\n"), pid = (line: string) => Number(line.split(" ")[0]), runs = (line: string) => existsSync(`/proc/${pid(line)}`) || (() => { try { process.kill(pid(line), 0); return true; } catch { return false; } })();
  const ends = async (line: string) => { for (let i = 0; i < 200 && runs(line); i++) await delay(20); return !runs(line); };
  assert.doesNotMatch(starts()[0]!, /OPENCODE_(?:SERVER_|CONSOLE|AUTH)/);
  process.kill(pid(starts()[0]!));
  assert.ok(await ends(starts()[0]!));
  await Promise.all(["Checks", "Checks more"].map(purpose => call(hooks, "post_status", { purpose })));
  assert.equal(starts().length, 2, "once for both calls");
  await hooks.dispose!();
  assert.ok(await ends(starts()[1]!));
});

test("a program that starts and never answers does not keep OpenCode from loading", { timeout: 20_000 }, async t => {
  const { start, logged } = await opencode(t);
  // The shell ends when it is told to, and what it started keeps the pipes open.
  assert.deepEqual(await start(["sh", "-c", "sleep 15; true"]), {});
  assert.match(logged[0]!, /did not answer within 10 seconds/);
});

test("a mailbox that does not start leaves OpenCode without its tools, and OpenCode's log says why", async t => {
  const { start, logged } = await opencode(t);
  for (const command of [null, [], ["/nowhere/node"], ["sh", "-c", "echo No mailbox folder >&2; exit 1"]]) assert.deepEqual(await start(command), {});
  assert.equal(logged.length, 4);
  assert.match(logged[0]!, /did not start, so its tools are missing: its `command` option is missing/);
  assert.match(logged[2]!, /ENOENT/);
  assert.match(logged[3]!, /No mailbox folder/);
});
