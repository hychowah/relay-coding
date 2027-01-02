// What the graph says that a session asks, beside what the same session's own page shows, for each agent: the graph reads the
// words alone (`words`, agent-conversations.ts) and the page reads everything. Against the stand-ins only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentNames, type Agent } from "../src/config.ts";
import { asksIn } from "../src/session-asks.ts";
import { HOLD } from "./agy-stand-in.ts";
import { agyLines, agyStep, antigravityStore, claudeAgents, claudeLines, codexItem, codexLines, gitTarget, inFolder, opencodeId, opencodeStore, permissionRequest, runPermissionHook, setup, transcript } from "./fixture.ts";

const ASKS = "Done so far. Shall I also change the old links?", ago = 60_000;

async function opened(t: TestContext) {
  t.mock.method(console, "info", () => {}); // the sends' records
  const app = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex", "antigravity", "opencode"] }]), repo = join(app.dir, "repo");
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const json = async (path: string) => { const answer = await app.request(path); assert.equal(answer.status, 200); return answer.json(); };
  /** What the graph lists for a session, and what its page says that it asks. */
  const both = async (agent: Agent, id: string) => {
    const listed = (await json("/api/graph")).forYou.decisions.filter(({ session }: any) => session === `${agent}:${id}`);
    const { session, blocks } = await json(`/api/conversations/${agent}/${id}`), { status, asking, asked, held, replyRevision, prompt, permissionRequest, messageQueue } = session;
    const page = asksIn({ listed: { replyRevision, activity: { status, asking, asked, held } }, page: { blocks, waits: { prompt, permissionRequest, messageQueue } } } as any, agentNames[agent]).asks;
    return { graph: listed.map(({ kind, requestId, asked, says }: any) => ({ id: requestId ?? asked, kind, says })), page: page.map(({ id, kind, text }) => ({ id, kind, says: text })) };
  };
  /** The same from both, and of this kind: waits until the session asks. */
  const same = async (agent: Agent, id: string, kind: string) => {
    for (let tries = 0; ; tries++) {
      const { graph, page } = await both(agent, id);
      if (graph[0]?.kind !== kind && tries < 200) { await new Promise((done) => setTimeout(done, 20)); continue; }
      assert.deepEqual(graph, page);
      return assert.deepEqual(graph.map(({ kind }: any) => kind), [kind]);
    }
  };
  /** Times that the graph started a program only to ask for its models. */
  const modelReads = async () => {
    const count = () => app.agyModels.spawns.length + app.codex.commands().filter((line) => line === "app-server").length, before = count();
    await json("/api/graph");
    await new Promise((done) => setTimeout(done, 50));
    return count() - before;
  };
  return { ...app, repo, json, same, modelReads };
}

test("the graph has what a Claude Code session's page asks: its reply's question, and a tool permission it waits for", async (t) => {
  const { dir, repo, json, same, permissionSocket, post } = await opened(t), reply = randomUUID(), held = randomUUID();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // past an earlier read of Claude Code's list
  const lines = inFolder(claudeLines, repo);
  transcript(dir, "claude", reply, [...lines.slice(0, -1), { ...lines.at(-1)!, message: { role: "assistant", content: [{ type: "text", text: ASKS }] } }], Date.now() - ago);
  transcript(dir, "claude", held, lines, Date.now() - ago);
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: held.slice(0, 8), sessionId: held, pid: process.pid, status: "waiting", state: "blocked", waitingFor: "permission prompt" }]));
  await same("claude", reply, "reply");
  const hook = runPermissionHook(permissionSocket, permissionRequest(held));
  await same("claude", held, "approval");
  const { permissionRequest: { requestId } } = (await json(`/api/conversations/claude/${held}`)).session;
  assert.equal((await post(`/api/conversations/claude/${held}/approvals/${requestId}`, { decision: "deny" })).status, 200);
  await hook.done;
});

test("the graph has what a Codex session's page asks: its reply's question, a follow-up and an approval, and asks for no models", async (t) => {
  const { dir, repo, same, modelReads, post, codex } = await opened(t), reply = randomUUID(), followUp = randomUUID(), approval = randomUUID();
  const lines = (id: string) => inFolder(codexLines(id), repo), ended = { timestamp: codexItem(5, "Plan", "").timestamp, type: "event_msg", payload: { type: "task_complete" } };
  transcript(dir, "codex", reply, [...lines(reply), codexItem(4, "AgentMessage", ASKS), ended], Date.now() - 2 * ago);
  transcript(dir, "codex", followUp, [...lines(followUp), { ...ended, payload: { type: "item_completed", item: { type: "AgentMessage", id: "m1", delivery: "async", questions: [{ title: "Which action?", options: ["Keep working"] }] } } }, ended], Date.now() - 2 * ago);
  assert.equal(await modelReads(), 0);
  await same("codex", reply, "reply");
  await same("codex", followUp, "follow-up");
  transcript(dir, "codex", approval, [...lines(approval), { ...ended, type: "response_item", payload: { type: "function_call", call_id: "call-run", name: "shell_command", arguments: JSON.stringify({ command: "rm -r build" }) } }], Date.now() - 2 * ago);
  assert.equal((await post(`/api/conversations/codex/${approval}/messages`, { text: "Go on.", requestId: approval })).status, 200);
  codex.ask("item/commandExecution/requestApproval", { threadId: approval, turnId: "turn-2", itemId: "call-run", startedAtMs: 7, command: "rm -r build" });
  codex.notify("thread/status/changed", { threadId: approval, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  await same("codex", approval, "approval");
});

test("the graph has what an Antigravity session's page asks: its reply's question and an approval, and asks for no models", async (t) => {
  const { dir, repo, same, modelReads, post, agy, antigravity } = await opened(t), store = antigravityStore(join(dir, "antigravity")), reply = randomUUID();
  store.conversation(reply, { title: "Links", workspace: repo });
  store.steps(reply, [...agyLines().slice(0, -1), agyStep(3, 4, "PLANNER_RESPONSE", { model: "gemini-model", content: ASKS })], Date.now() - ago);
  assert.equal(await modelReads(), 0);
  await same("antigravity", reply, "reply");
  agy.answers["session/new"] = (params) => { const id = randomUUID(); store.conversation(id, { workspace: params.cwd }); return { sessionId: id }; };
  const started = await post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo, text: "Run ls.", permissionMode: "default" }), answer = await started.json(), { id } = answer;
  assert.equal(started.status, 200, JSON.stringify(answer));
  for (const end = Date.now() + 2_000; antigravity.live(id)?.preparing || antigravity.live(id)?.turnStartedAt;) { assert.ok(Date.now() < end); await new Promise((done) => setTimeout(done, 10)); }
  agy.answers["session/prompt"] = (params) => { store.typed(params.sessionId, params.prompt[0].text); return HOLD; };
  assert.equal((await post(`/api/conversations/antigravity/${id}/messages`, { text: "And once more.", requestId: randomUUID() })).status, 200);
  agy.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "call-1", title: "ls", kind: "execute", rawInput: { CommandLine: "ls", Cwd: repo } },
    options: [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
  await same("antigravity", id, "approval");
});

test("the graph has what an OpenCode session's page asks: its reply's question and an approval", async (t) => {
  const { dir, repo, same, post, opencode } = await opened(t), store = opencodeStore(join(dir, "opencode")), reply = opencodeId("ses", 1), at = Date.now() - ago;
  store.session(reply, { folder: repo, at });
  store.prompt(reply, 1, at, "Go.");
  store.answer(reply, 2, at + 1, [{ type: "text", text: ASKS }]);
  await same("opencode", reply, "reply");
  const started = await post("/api/sessions", { targetId: "repo", agent: "opencode", worktree: repo, permissionMode: "own-rules", text: "First." }), { id } = await started.json();
  assert.equal(started.status, 200);
  await opencode.put({ status: { [id]: { type: "busy" } }, permission: [{ id: "per_1", sessionID: id, permission: "bash", patterns: ["npm test"], metadata: {}, always: [] }] });
  await opencode.event(repo, "session.status");
  await same("opencode", id, "approval");
});
