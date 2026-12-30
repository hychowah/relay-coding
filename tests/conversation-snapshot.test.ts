// The whole `session` object of a conversation's snapshot (GET /api/conversations/:agent/:id), for each agent and
// state, compared as a value, so that a key added, dropped or changed fails. Against the stand-in `claude` command,
// its hook socket and the stand-in Codex daemon only.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { at, claudeAgents, claudeLines, codexLines, gitTarget, permissionRequest, runPermissionHook, said, setup, transcript, inFolder } from "./fixture.ts";

const ATTACHMENT_LIMITS = { files: 10, fileBytes: 8 * 1024 * 1024, documentBytes: 32 * 1024 * 1024,
  mediaBytes: 32 * 1024 * 1024, messageBytes: 100 * 1024 * 1024 };
const CLAUDE_CHOICES = { models: [{ id: "default", label: "Default" }, ...["opus", "fable", "sonnet", "haiku"].map((id) => ({ id, label: id }))],
  efforts: ["low", "medium", "high", "xhigh", "max"], permissionModes: [] };
// The models setup() gives the stand-in's model list.
const CODEX_MODELS = [{ id: "gpt-5-mini", label: "GPT-5 Mini" }, { id: "gpt-5-codex", label: "GPT-5 Codex" }];
const CODEX_MODES = [{ id: "default", label: "Default" }, { id: "read-only", label: "Read Only" }, { id: "autoReview", label: "Auto" },
  { id: "yolo", label: "Yolo (full access)" }];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AT_PROMPT = { status: "blocked", settingsUnavailable: "Finish the Claude Code prompt before changing model or effort.", prompt: { reason: "permission prompt" } };

/** The reply revision of a transcript whose latest reply is `lines[index]`: the byte after the start of its line. */
const replyAt = (lines: object[], index: number) => Buffer.byteLength(lines.slice(0, index).map((line) => JSON.stringify(line) + "\n").join("")) + 1;
const ended = { timestamp: at(4), type: "event_msg", payload: { type: "task_complete" } };

/** Reads until `done` holds, at most five seconds, and answers the last read. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  for (let tries = 0; ; tries++) {
    const value = await read();
    if (done(value) || tries >= 250) return value;
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

test("a Claude Code snapshot's whole session in each state its list, its job and its hook give it", async (t) => {
  const { request, post, dir, permissionSocket } = await setup(t, (dir) => [gitTarget(dir)]);
  // Claude Code's list and version are each read once and kept; only the version step below moves the clock.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const repo = join(dir, "repo"), jobs = join(dir, "claude", "jobs");
  const id = { idle: "c1000001-0000-4000-8000-000000000001", busy: "c1000002-0000-4000-8000-000000000002",
    prompt: "c1000003-0000-4000-8000-000000000003", terminal: "c1000004-0000-4000-8000-000000000004",
    saved: "c1000005-0000-4000-8000-000000000005", lastUsed: "c1000006-0000-4000-8000-000000000006",
    named: "c1000007-0000-4000-8000-000000000007", namesake: "c1000008-0000-4000-8000-000000000008",
    asking: "c1000009-0000-4000-8000-000000000009", held: "c100000a-0000-4000-8000-00000000000a" };
  const lines = claudeLines.map((line) => ({ ...line, cwd: repo }));
  // The latest reply names its model and the context it used: 10,000 cached and 40,000 new tokens of 200,000.
  const lastUsedLines = [...lines, { ...said("a2", 5, "assistant", [], { message: { role: "assistant", model: "claude-sonnet-4-6",
    content: [{ type: "text", text: "Done." }], usage: { input_tokens: 40_000, output_tokens: 10, cache_read_input_tokens: 10_000, context_window: 200_000 } } }), cwd: repo }];
  for (const conversation of Object.values(id)) if (conversation !== id.namesake)
    transcript(dir, "claude", conversation, conversation === id.lastUsed ? lastUsedLines : lines);
  // Saved background jobs: one stopped, its choice saved and pinned to keep running; one now in its terminal.
  const job = (conversation: string, fields: object) => {
    mkdirSync(join(jobs, conversation.slice(0, 8)), { recursive: true });
    writeFileSync(join(jobs, conversation.slice(0, 8), "state.json"), JSON.stringify({ sessionId: conversation, template: "bg", ...fields }));
  };
  job(id.saved, { respawnFlags: ["--model=opus", "--effort=high"] });
  job(id.terminal, { respawnFlags: ["--model=haiku"] });
  writeFileSync(join(jobs, "pins.json"), JSON.stringify([id.saved.slice(0, 8)]));
  const worker = (sessionId: string, fields: object = {}) => ({ kind: "background", id: sessionId.slice(0, 8), sessionId, pid: process.pid,
    status: "idle", state: "done", ...fields });
  const atPrompt = { status: "waiting", state: "blocked", waitingFor: "permission prompt" };
  writeFileSync(claudeAgents.list, JSON.stringify([worker(id.idle), worker(id.busy, { status: "busy", state: "working" }), worker(id.prompt, atPrompt),
    worker(id.terminal, { kind: "interactive" }), worker(id.named, { name: "orchestrator-a" }),
    worker(id.namesake, { name: "orchestrator-a", status: "busy", state: "working" }), worker(id.asking, { state: "blocked" }), worker(id.held, atPrompt)]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));

  const snapshot = async (conversation: string) => (await (await request(`/api/conversations/claude/${conversation}`)).json()).session;
  const session = (conversation: string, fields: object = {}, shown = lines) => ({ replyRevision: replyAt(shown, shown.length - 1),
    conversation: { agent: "claude", id: conversation }, title: "Login fix", agent: "claude", agentName: "Claude Code", attachmentLimits: ATTACHMENT_LIMITS,
    model: null, effort: null, claudeSettings: { model: null, effort: null }, permissionMode: null, folder: repo, branch: "main", worktree: repo,
    targetId: "repo", choices: CLAUDE_CHOICES, status: "idle", startedAt: Date.parse(at(1)), settingsUnavailable: "", ...fields });

  assert.deepEqual(await snapshot(id.idle), session(id.idle));
  assert.deepEqual(await snapshot(id.busy), session(id.busy, { status: "running", settingsUnavailable: "Wait for Claude Code to finish its turn." }));
  assert.deepEqual(await snapshot(id.prompt), session(id.prompt, AT_PROMPT));
  // In its terminal: only the terminal takes its input, and its job's saved choice is not read, though its pin state is.
  assert.deepEqual(await snapshot(id.terminal), session(id.terminal, { cannotSend: "To type here, run /bg in its terminal.", keepRunningWhenIdle: false }));
  assert.deepEqual(await snapshot(id.saved), session(id.saved, { status: "stopped", claudeSettings: { model: "opus", effort: "high" }, keepRunningWhenIdle: true }));
  assert.deepEqual(await snapshot(id.lastUsed), session(id.lastUsed, { status: "stopped",
    claudeSettings: { model: null, effort: null, lastUsed: { model: "claude-sonnet-4-6" } }, contextUsed: 0.25 }, lastUsedLines));
  // Its listed name is its title too, and the other running session under that name is its namesake.
  assert.deepEqual(await snapshot(id.named), session(id.named, { title: "orchestrator-a", claudeName: "orchestrator-a",
    namesakes: [{ id: id.namesake, status: "running", terminal: false }] }));
  // Idle, its last reply asks the user: Not waiting would set aside that reply, by its position.
  assert.deepEqual(await snapshot(id.asking), session(id.asking, { asking: true, asked: `reply:${replyAt(lines, lines.length - 1)}` }));

  // A tool permission request its background worker holds for the screen. Its id is new for each request.
  const hook = runPermissionHook(permissionSocket, permissionRequest(id.held));
  const held = await until(() => snapshot(id.held), (shown) => shown.permissionRequest !== undefined);
  const { requestId } = held.permissionRequest;
  assert.match(requestId, UUID);
  assert.deepEqual({ ...held, permissionRequest: { ...held.permissionRequest, requestId: "(new for each request)" } }, session(id.held, { ...AT_PROMPT,
    permissionRequest: { requestId: "(new for each request)", tool: "Bash", input: JSON.stringify(permissionRequest(id.held).tool_input, null, 2),
      always: ["Allow access to /srv/example/notes for this session", "Switch to acceptEdits mode for this session"] } }));
  assert.equal((await post(`/api/conversations/claude/${id.held}/approvals/${requestId}`, { decision: "deny" })).status, 200);
  await hook.done;

  // On a Claude Code version whose job formats were not read, the saved choice is not read and the pin shows why it is off.
  const version = claudeAgents.list + ".version";
  writeFileSync(version, "2.1.999 (Claude Code)");
  t.after(() => rmSync(version, { force: true }));
  t.mock.timers.tick(61_000); // past the version read, kept for a minute
  assert.deepEqual(await snapshot(id.saved), session(id.saved, { status: "stopped", keepRunningUnavailable: "Not yet checked with Claude Code 2.1.999." }));
});

const codexSession = (conversation: string, lines: object[], fields: object = {}) => ({ replyRevision: replyAt(lines, 5),
  conversation: { agent: "codex", id: conversation }, title: "Add a test.", agent: "codex", agentName: "Codex", attachmentLimits: ATTACHMENT_LIMITS,
  model: null, effort: null, permissionMode: null, folder: "/srv/example/notes", branch: "",
  choices: { models: CODEX_MODELS, efforts: [], permissionModes: CODEX_MODES }, status: "idle", startedAt: Date.parse(at(1)), ...fields });

test("a Codex snapshot's whole session, whether this app's connection follows the conversation or not", async (t) => {
  const { request, post, codex, dir } = await setup(t);
  t.mock.method(console, "info", () => {}); // the sends' records
  const added = join(dir, "added");
  mkdirSync(added);
  const addedId = (await (await post("/api/workspaces", { folder: added })).json()).workspace.id;
  const id = { settled: "c2000001-0000-4000-8000-000000000001", running: "c2000002-0000-4000-8000-000000000002",
    followed: "c2000003-0000-4000-8000-000000000003", approval: "c2000004-0000-4000-8000-000000000004",
    followUps: "c2000005-0000-4000-8000-000000000005", question: "c2000006-0000-4000-8000-000000000006" };
  const quiet = Date.now() - 60 * 60_000;
  const snapshot = async (conversation: string) => (await (await request(`/api/conversations/codex/${conversation}`)).json());
  const send = async (conversation: string) =>
    assert.equal((await post(`/api/conversations/codex/${conversation}/messages`, { text: "Go on.", requestId: conversation })).status, 200);

  // Not followed, its turn over, in an added folder outside git: the settings, context use and name its rollout and
  // Codex's index record.
  const settled = [...codexLines(id.settled).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: added } } : line),
    { timestamp: at(4), type: "turn_context", payload: { model: "gpt-5-codex", effort: "low", approval_policy: "never", approvals_reviewer: "user",
      sandbox_policy: { type: "read-only" } } },
    { timestamp: at(4), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 64_000, output_tokens: 10 }, model_context_window: 128_000 } } },
    ended];
  transcript(dir, "codex", id.settled, settled, quiet);
  writeFileSync(join(dir, "codex", "session_index.jsonl"), JSON.stringify({ id: id.settled, thread_name: "Indexed name", updated_at: "2026-01-01T00:00:10Z" }) + "\n");
  assert.deepEqual((await snapshot(id.settled)).session, codexSession(id.settled, settled, { title: "Indexed name", model: "gpt-5-codex", effort: "low",
    permissionMode: "read-only", folder: added, worktree: added, targetId: addedId, hasGit: false,
    choices: { models: CODEX_MODELS, efforts: ["low", "high"], permissionModes: CODEX_MODES }, contextUsed: 0.5 }));

  // Not followed, just written in an open turn: it runs, from its rollout's turn start.
  const running = codexLines(id.running);
  transcript(dir, "codex", id.running, running);
  assert.deepEqual((await snapshot(id.running)).session, codexSession(id.running, running, { status: "running", turnStartedAt: Date.parse(at(2)) }));

  // Followed: Codex's own status and turn start, though the rollout's turn has ended and it is quiet.
  const followed = [...inFolder(codexLines(id.followed), dir), ended];
  transcript(dir, "codex", id.followed, followed, quiet);
  await send(id.followed);
  assert.deepEqual((await snapshot(id.followed)).session, codexSession(id.followed, followed, { folder: dir }));
  codex.notify("turn/started", { threadId: id.followed, turn: { id: "turn-2", startedAt: 1_767_225_660 } });
  codex.notify("thread/status/changed", { threadId: id.followed, status: { type: "active", activeFlags: [] } });
  const working = await until(async () => (await snapshot(id.followed)).session, (session) => session.status === "running");
  assert.deepEqual(working, codexSession(id.followed, followed, { folder: dir, status: "running", turnStartedAt: 1_767_225_660_000 }));

  // Followed, with an approval Codex asked this connection on its step. Its id is new for each request.
  const approval = [...inFolder(codexLines(id.approval), dir), { timestamp: at(5), type: "response_item",
    payload: { type: "function_call", call_id: "call-run", name: "shell_command", arguments: JSON.stringify({ command: "rm -r build" }) } }];
  transcript(dir, "codex", id.approval, approval, quiet);
  await send(id.approval);
  codex.ask("item/commandExecution/requestApproval", { threadId: id.approval, turnId: "turn-2", itemId: "call-run", startedAtMs: 7, command: "rm -r build" });
  codex.notify("thread/status/changed", { threadId: id.approval, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  const asked = await until(() => snapshot(id.approval), ({ session, blocks }) => session.status === "waiting" && blocks.some((block: any) => block.approval));
  const step = asked.blocks.find((block: any) => block.approval);
  assert.match(step.approval.requestId, UUID);
  step.approval.requestId = "(new for each request)";
  assert.deepEqual(asked.session, codexSession(id.approval, approval, { folder: dir, status: "waiting" }));
  const longer = dir.length - "/srv/example/notes".length; // an id is a place in the rollout
  assert.deepEqual(asked.blocks, [{ kind: "user", id: String(475 + longer), at: Date.parse(at(2)), text: "Add a test." },
    { kind: "agent", id: String(872 + longer), at: Date.parse(at(3)), text: "Added it." },
    { kind: "step", id: "call-run", at: Date.parse(at(5)), title: "Run", detail: "rm -r build", state: "running",
      approval: { requestId: "(new for each request)", state: "pending", asks: "rm -r build" } }]);

  // Not followed, with follow-up questions still open: it waits for the user, and offers nothing to set aside.
  const followUps = [...codexLines(id.followUps), { timestamp: at(5), type: "event_msg", payload: { type: "item_completed",
    item: { type: "AgentMessage", id: "m1", delivery: "async", questions: [{ title: "Which action?", options: ["Keep working"] }, { title: "Rename it?" }] } } },
    { ...ended, timestamp: at(5) }];
  transcript(dir, "codex", id.followUps, followUps, quiet);
  const open = await snapshot(id.followUps);
  assert.deepEqual(open.session, codexSession(id.followUps, followUps, { instead: { why: "folder-gone" }, status: "waiting", asking: true }));
  const questionStep = (index: number, text: string, options: { label: string }[]) => {
    const asking = JSON.stringify(["request_user_input_async", "m1", index]);
    return { kind: "step", id: asking, at: Date.parse(at(5)), title: "Question", detail: text, state: "pending",
      approval: { requestId: asking, state: "pending", followUp: { id: asking, text, options } } };
  };
  assert.deepEqual(open.blocks, [{ kind: "user", id: "475", at: Date.parse(at(2)), text: "Add a test." },
    { kind: "agent", id: "872", at: Date.parse(at(3)), text: "Added it." },
    questionStep(0, "Which action?", [{ label: "Keep working" }]), questionStep(1, "Rename it?", [])]);

  // Not followed, asking a question: it waits, and offers the question to set aside; set aside, it is idle.
  const question = [...codexLines(id.question), { timestamp: at(5), type: "response_item",
    payload: { type: "function_call", name: "request_user_input", call_id: "ask-1", arguments: "{}" } }];
  transcript(dir, "codex", id.question, question, quiet);
  assert.deepEqual((await snapshot(id.question)).session, codexSession(id.question, question, { status: "waiting", asking: true, asked: "ask-1" }));
  assert.equal((await post(`/api/conversations/codex/${id.question}/not-waiting`, { asked: "ask-1" })).status, 200);
  assert.deepEqual((await snapshot(id.question)).session, codexSession(id.question, question));
});

test("a Codex snapshot offers its question to set aside only when nothing else asks, and a running turn's follow-ups do not make it wait", async (t) => {
  const { request, post, codex, dir } = await setup(t);
  t.mock.method(console, "info", () => {}); // the send's record
  const added = join(dir, "added");
  mkdirSync(added);
  const addedId = (await (await post("/api/workspaces", { folder: added })).json()).workspace.id;
  const id = { followed: "c2000008-0000-4000-8000-000000000008", both: "c2000009-0000-4000-8000-000000000009",
    working: "c200000a-0000-4000-8000-00000000000a" };
  const quiet = Date.now() - 60 * 60_000;
  const snapshot = async (conversation: string) => (await (await request(`/api/conversations/codex/${conversation}`)).json()).session;
  const asks = (call: string) => ({ timestamp: at(5), type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: call, arguments: "{}" } });
  const followUps = { timestamp: at(5), type: "event_msg", payload: { type: "item_completed",
    item: { type: "AgentMessage", id: "m1", delivery: "async", questions: [{ title: "Which action?", options: ["Keep working"] }] } } };

  // Followed, and Codex says it waits on the user's input, while its rollout holds an unanswered question: Codex's own
  // status shows, and nothing is offered to set aside.
  const followed = [...inFolder(codexLines(id.followed), dir), asks("ask-1")];
  transcript(dir, "codex", id.followed, followed, quiet);
  assert.equal((await post(`/api/conversations/codex/${id.followed}/messages`, { text: "Go on.", requestId: id.followed })).status, 200);
  codex.notify("thread/status/changed", { threadId: id.followed, status: { type: "active", activeFlags: ["waitingOnUserInput"] } });
  const waiting = await until(() => snapshot(id.followed), (session) => session.status === "waiting");
  assert.deepEqual(waiting, codexSession(id.followed, followed, { folder: dir, status: "waiting", asking: true }));

  // Not followed, an unanswered question and open follow-up questions together: it waits and asks, and offers nothing
  // to set aside.
  const both = [...codexLines(id.both), asks("ask-2"), followUps];
  transcript(dir, "codex", id.both, both, quiet);
  assert.deepEqual(await snapshot(id.both), codexSession(id.both, both, { status: "waiting", asking: true }));

  // Not followed, open follow-up questions in a turn that still runs (written five minutes ago): it runs, and does not
  // ask, in its snapshot and its row.
  const written = Math.floor(Date.now() / 1000) * 1000 - 5 * 60_000;
  const working = [...codexLines(id.working).map((line) => line.type === "session_meta" ? { ...line, payload: { ...line.payload, cwd: added } } : line), followUps];
  transcript(dir, "codex", id.working, working, written);
  assert.deepEqual(await snapshot(id.working), codexSession(id.working, working, { status: "running", turnStartedAt: Date.parse(at(2)),
    folder: added, worktree: added, targetId: addedId, hasGit: false }));
  const row = (await (await request(`/api/workspaces/${addedId}?sessions=only`)).json()).sessions.find((row: any) => row.conversation.id === id.working);
  assert.deepEqual(row, { conversation: { agent: "codex", id: id.working }, title: "Add a test.", folder: "added", agentName: "Codex", active: true,
    lastUsedAt: written, status: "running", replyRevision: replyAt(working, 5), worktree: "added", worktreeFolder: added });
});

test("a Codex snapshot whose model list Codex cannot give offers no models", async (t) => {
  const { request, codex, dir } = await setup(t);
  // The stand-in's model/list answers with data that is not a list.
  codex.setModels("not a list" as unknown as object[]);
  const id = "c2000007-0000-4000-8000-000000000007", lines = [...codexLines(id), ended];
  transcript(dir, "codex", id, lines);
  assert.deepEqual((await (await request(`/api/conversations/codex/${id}`)).json()).session,
    codexSession(id, lines, { instead: { why: "folder-gone" }, choices: { models: [], efforts: [], permissionModes: CODEX_MODES } }));
});
