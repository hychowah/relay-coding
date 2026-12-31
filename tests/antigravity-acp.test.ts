// Antigravity conversations driven through `agy acp`, against the stand-in `agy` (tests/agy-stand-in.ts) and the
// synthetic agy store only (tests/fixture.ts `antigravityStore`); no real agy runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAntigravityAcp, MODES, type Mode, type Waits } from "../src/antigravity/antigravity-acp.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import { AntigravityRuns } from "../src/store.ts";
import { HOLD, standInAgy, StandInError } from "./agy-stand-in.ts";
import { agyLines, antigravityStore } from "./fixture.ts";

const ID = "a9200001-0000-4000-8000-000000000001", OTHER = "a9200002-0000-4000-8000-000000000002";
const WAITS: Waits = { confirm: 400, stop: 300, idle: 300 };

async function setUp(t: { after: (fn: () => unknown) => void }, waits = WAITS) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-acp-")));
  const root = join(dir, "antigravity"), store = antigravityStore(root), folder = join(dir, "work"), data = join(dir, "data");
  mkdirSync(folder);
  const agy = await standInAgy(t, dir, store);
  const runs = new AntigravityRuns(data);
  const acp = createAntigravityAcp({ command: agy.command, attachmentRoot: join(data, "antigravity-attachments"), root, runs, waits });
  // Every process ends, and the app has seen it end, before the folder goes.
  t.after(async () => {
    acp.close();
    await Promise.all(agy.spawns.map((spawn) => spawn.exited));
    await pause(100);
    rmSync(dir, { recursive: true, force: true });
  });
  // A conversation agy already has, in its list and with a transcript.
  const existing = (id: string) => { store.conversation(id, { workspace: folder }); store.steps(id, agyLines()); };
  const place = (workspaceMode?: string) => async () => async () => ({ folder, workspaceMode });
  const prompts = () => agy.sent("session/prompt").length;
  // A send is confirmed by its typed step before agy answers its prompt, and its turn runs until then.
  const turnEnded = (id: string) => until(() => !acp.live(id)?.turnStartedAt, "the turn to end");
  return { dir, data, root, store, folder, agy, runs, acp, existing, place, prompts, turnEnded };
}

/** Waits until `ready()` holds, for at most two seconds. */
async function until(ready: () => unknown, what = "the condition") {
  for (const end = Date.now() + 2_000; !ready();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("a start runs agy acp in its folder and mode, without this app's settings: the flag only for Always proceed, set_mode before the prompt, the mode recorded", async (t) => {
  const { agy, acp, runs, folder } = await setUp(t);
  const settings = { PORT: "4000", CODING_DATA_DIR: "/srv/app-data", INVOCATION_ID: "unit", SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22", KEPT: "yes" };
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const mode of Object.keys(MODES) as Mode[]) {
    const outcome = await acp.start(folder, `Hello in ${mode}`, { mode });
    assert.equal(outcome.kind, "started");
    const id = (outcome as { conversationId: string }).conversationId, spawn = agy.spawns.at(-1)!;
    assert.deepEqual(spawn.argv, mode === "always-proceed" ? ["acp", "--dangerously-skip-permissions"] : ["acp"]);
    assert.equal(spawn.cwd, folder);
    assert.ok(spawn.env.PATH!.endsWith(`:${join(homedir(), ".local", "bin")}`));
    // This app's own settings and its launcher's markers stay out; agy's sign-in sees the service's environment as it is.
    assert.deepEqual([spawn.env.PORT, spawn.env.CODING_DATA_DIR, spawn.env.INVOCATION_ID], [null, null, null]);
    assert.deepEqual([spawn.env.SSH_CONNECTION, spawn.env.KEPT, spawn.env.GEMINI_FORCE_FILE_STORAGE], [settings.SSH_CONNECTION, "yes", null]);
    const calls = agy.calls.filter((call) => call.spawn === spawn);
    assert.deepEqual(calls.map((call) => call.method), ["initialize", "session/new", "session/set_mode", "session/prompt"]);
    assert.deepEqual(calls[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } });
    assert.deepEqual(calls[1].params, { cwd: folder, mcpServers: [] });
    assert.deepEqual(calls[2].params, { sessionId: id, modeId: MODES[mode].modeId });
    assert.deepEqual(calls[3].params, { sessionId: id, prompt: [{ type: "text", text: `Hello in ${mode}` }] });
    assert.equal(acp.next(id, "plan").mode, mode);
    assert.equal(runs.get(id)?.mode, mode);
  }
});

test("a start is refused when agy refuses the flag, is too old or refuses the message, and unknown when it names no conversation", async (t) => {
  const { agy, acp, folder } = await setUp(t);
  const initialize = agy.answers.initialize;
  agy.answers.initialize = (params, spawn) => { if (spawn.argv.includes("--dangerously-skip-permissions")) throw "exit"; return initialize(params, spawn); };
  assert.deepEqual(await acp.start(folder, "Go", { mode: "always-proceed" }), { kind: "refused", reason: "Antigravity did not start" });
  assert.equal(agy.sent("session/new").length, 0);

  agy.answers.initialize = () => ({ protocolVersion: 1, agentInfo: { version: "1.5.10-beta" } });
  assert.deepEqual(await acp.start(folder, "Go", { mode: "default" }),
    { kind: "refused", reason: "Antigravity 1.5.10-beta is older than 1.5.10, the first version this app drives" });
  agy.answers.initialize = () => ({ protocolVersion: 1 });
  assert.deepEqual(await acp.start(folder, "Go", { mode: "default" }), { kind: "refused", reason: "This app could not read Antigravity's version" });
  agy.answers.initialize = initialize;

  agy.answers["session/new"] = () => ({ sessionId: "agy-conv-1" });
  assert.deepEqual(await acp.start(folder, "Go", { mode: "default" }), { kind: "unknown", reason: "Antigravity did not name the new conversation" });
  delete agy.answers["session/new"];
  agy.answers["session/new"] = () => ({ sessionId: ID });
  agy.answers["session/prompt"] = () => { throw new StandInError("bad prompt"); };
  assert.deepEqual(await acp.start(folder, "Go", { mode: "default" }), { kind: "refused", reason: "bad prompt" });
  // agy has the conversation but not the message: its process ends.
  await until(() => agy.spawns.every((spawn) => !agy.running(spawn)), "every process to end");
});

test("a start or send whose run record cannot be saved is refused and ends its process", async (t) => {
  const { agy, acp, runs, folder, existing, place } = await setUp(t);
  const unsaved = "This app could not save its record of this conversation's run";
  const setMode = runs.setMode;
  runs.setMode = () => { throw new Error("the disk is full"); };
  assert.deepEqual(await acp.start(folder, "Go", { mode: "default" }), { kind: "refused", reason: unsaved });
  await until(() => !agy.running(agy.spawns[0]), "the process to end");
  runs.setMode = setMode;

  existing(ID);
  runs.started = () => { throw new Error("the disk is full"); };
  await assert.rejects(acp.send(ID, { text: "Go", requestId: "r1" }, place()), (error) => error instanceof RpcUnavailable && error.message === unsaved);
  await until(() => !agy.running(agy.spawns[1]), "the process to end");
  assert.equal(agy.sent("session/resume").length, 0);
  assert.equal(agy.sent("session/prompt").length, 0);
});

test("the next send's mode is the recorded one, else the workspace's agy mode other than Always proceed, else Default; its model the recorded one, else none", async (t) => {
  const { acp, runs } = await setUp(t);
  assert.equal(acp.next(ID, "plan").mode, "plan");
  assert.equal(acp.next(ID, "accept-edits").mode, "accept-edits");
  assert.equal(acp.next(ID, "always-proceed").mode, "default");
  assert.equal(acp.next(ID, "acceptEdits").mode, "default");
  assert.equal(acp.next(ID).mode, "default");
  runs.setMode(ID, "always-proceed");
  assert.deepEqual(acp.next(ID, "plan"), { mode: "always-proceed" });
  runs.setModel(ID, "gemini-3.7-flash-high");
  assert.deepEqual(acp.next(ID, "plan"), { mode: "always-proceed", model: "gemini-3.7-flash-high" });
});

test("a send uses the running process, resumes one that ended in the recorded mode, and a first send never runs in Always proceed", async (t) => {
  const { agy, acp, folder, existing, place, runs, turnEnded } = await setUp(t);
  const started = await acp.start(folder, "One", { mode: "plan" }) as { conversationId: string };
  const id = started.conversationId;
  await turnEnded(id);
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  assert.equal(agy.spawns.length, 1);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "plan" });

  await agy.exit();
  await until(() => runs.get(id)?.processSince === undefined, "the run mark to clear");
  await acp.send(id, { text: "Three", requestId: "r2" }, place());
  assert.equal(agy.spawns.length, 2);
  assert.deepEqual(agy.calls.filter((call) => call.spawn === agy.spawns[1]).map((call) => call.method),
    ["initialize", "session/resume", "session/set_mode", "session/prompt"]);
  assert.deepEqual(agy.sent("session/resume"), [{ sessionId: id, cwd: folder, mcpServers: [] }]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "plan" });

  // Without the conversation's folder no process starts, and it says why.
  await agy.exit();
  await until(() => runs.get(id)?.processSince === undefined, "the run mark to clear");
  const runsNow = agy.spawns.length;
  await assert.rejects(acp.send(id, { text: "Gone", requestId: "r-gone" }, async () => async () => ({ folder: join(folder, "removed") })), /the folder this session ran in no longer exists/);
  assert.equal(agy.spawns.length, runsNow);

  // The recorded Always proceed is the flag again on a resume.
  const proceeding = (await acp.start(folder, "Four", { mode: "always-proceed" }) as { conversationId: string }).conversationId;
  await agy.exit();
  await until(() => runs.get(proceeding)?.processSince === undefined, "the run mark to clear");
  await acp.send(proceeding, { text: "Five", requestId: "r3" }, place());
  assert.deepEqual(agy.spawns.at(-1)!.argv, ["acp", "--dangerously-skip-permissions"]);

  existing(OTHER);
  await acp.send(OTHER, { text: "Six", requestId: "r4" }, place("always-proceed"));
  assert.deepEqual(agy.spawns.at(-1)!.argv, ["acp"]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: OTHER, modeId: "default" });
  assert.equal(runs.get(OTHER)?.mode, "default");

  // A workspace's agy mode is a first send's mode.
  const third = "a9200003-0000-4000-8000-000000000003";
  existing(third);
  await turnEnded(OTHER);
  await acp.send(third, { text: "Seven", requestId: "r5" }, place("plan"));
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: third, modeId: "plan" });
  assert.equal(acp.next(third).mode, "plan");
});

test("a send is confirmed by a typed step with its text or by the prompt's answer, and not by a step of other text", async (t) => {
  const { agy, acp, store, existing, place, turnEnded } = await setUp(t);
  existing(ID);
  agy.answers["session/prompt"] = (params) => { setTimeout(() => store.typed(ID, `  ${params.prompt[0].text}\n`), 50); return HOLD; };
  await acp.send(ID, { text: "Typed", requestId: "r1" }, place());
  assert.ok(acp.live(ID)?.turnStartedAt, "the turn stays open until agy answers");
  agy.finish();
  await turnEnded(ID);

  agy.answers["session/prompt"] = () => ({ stopReason: "end_turn" });
  await acp.send(ID, { text: "Answered", requestId: "r2" }, place());
  await turnEnded(ID);

  agy.answers["session/prompt"] = () => { store.typed(ID, "Something else"); return HOLD; };
  await assert.rejects(acp.send(ID, { text: "Mine", requestId: "r3" }, place()), RpcUnconfirmed);
  assert.ok(acp.live(ID)?.turnStartedAt, "an unconfirmed prompt keeps its turn open");
});

test("a refused prompt was not sent, an exit after the write is unconfirmed, one before it is unavailable, and one send runs at a time", async (t) => {
  const { agy, acp, existing, place, prompts, turnEnded } = await setUp(t);
  existing(ID);
  const prompt = agy.answers["session/prompt"];
  agy.answers["session/prompt"] = () => { throw new StandInError("bad prompt"); };
  await assert.rejects(acp.send(ID, { text: "One", requestId: "r1" }, place()), (error) => error instanceof RpcRefused && error.message === "bad prompt");
  await turnEnded(ID);
  // Nothing was sent, so the same press is a send of its own.
  agy.answers["session/prompt"] = prompt;
  await acp.send(ID, { text: "One", requestId: "r1" }, place());
  assert.equal(prompts(), 2);
  await turnEnded(ID);

  agy.answers["session/prompt"] = () => HOLD;
  // Listened to from here: the send may reject while the test still waits for the exit.
  const unconfirmed = assert.rejects(acp.send(ID, { text: "Two", requestId: "r2" }, place()), RpcUnconfirmed);
  await until(() => prompts() === 3, "the prompt");
  assert.equal(await acp.send(ID, { text: "Three", requestId: "r3" }, place()), "queued");
  await agy.exit();
  await unconfirmed;
  await until(() => !acp.live(ID)?.turnStartedAt, "the turn to end");

  assert.ok(acp.live(ID)?.messageQueue?.error);
  assert.ok(acp.withdraw(ID, "r3"));
  agy.answers["session/resume"] = () => HOLD;
  const unavailable = assert.rejects(acp.send(ID, { text: "Four", requestId: "r4" }, place()), RpcUnavailable);
  await until(() => agy.sent("session/resume").length === 2, "the second resume");
  assert.equal(await acp.send(ID, { text: "Five", requestId: "r5" }, place()), "queued");
  await agy.exit();
  await unavailable;
  assert.equal(prompts(), 3);
});

test("a second press of a send answers sent once confirmed, unconfirmed while it may still arrive, and writes it again only when nothing was typed", async (t) => {
  const { agy, acp, runs, store, existing, place, prompts, turnEnded } = await setUp(t);
  const ended = () => until(() => runs.get(ID)?.processSince === undefined, "the app to see the process end");
  existing(ID);
  agy.answers["session/prompt"] = () => HOLD;
  const press = (requestId: string) => acp.send(ID, { text: "Hello", requestId }, place());

  // Its prompt still open: nothing written again.
  await assert.rejects(press("r1"), RpcUnconfirmed);
  await assert.rejects(press("r1"), RpcUnconfirmed);
  assert.equal(prompts(), 1);
  // Confirmed later by its typed step.
  store.typed(ID, "Hello");
  await press("r1");
  agy.finish();
  await turnEnded(ID);
  assert.equal(prompts(), 1);

  // Its process ended with nothing typed: written exactly once more.
  await assert.rejects(press("r2"), RpcUnconfirmed);
  await agy.exit();
  await ended();
  agy.answers["session/prompt"] = (params) => { store.typed(ID, params.prompt[0].text); return { stopReason: "end_turn" }; };
  await press("r2");
  assert.equal(prompts(), 3);
  await press("r2");
  assert.equal(prompts(), 3);
  await turnEnded(ID);

  // Its process ended after agy typed something else: the user checks the conversation.
  agy.answers["session/prompt"] = () => { store.typed(ID, "Not this"); return HOLD; };
  await assert.rejects(press("r3"), RpcUnconfirmed);
  await agy.exit();
  await ended();
  await assert.rejects(press("r3"), RpcUnconfirmed);
  assert.equal(prompts(), 4);
});

test("a prompt agy refuses after the confirmation wait ran out is written again at the next press", async (t) => {
  const { agy, acp, existing, place, prompts, turnEnded } = await setUp(t);
  existing(ID);
  const prompt = agy.answers["session/prompt"];
  agy.answers["session/prompt"] = () => HOLD;
  const files = [{ filename: "notes.txt", mimeType: "text/plain", size: 1, content: "YQ==" }];
  const press = () => acp.send(ID, { text: "Late", requestId: "r1", files }, place());
  await assert.rejects(press(), RpcUnconfirmed);
  await assert.rejects(press(), RpcUnconfirmed);
  assert.equal(prompts(), 1);
  assert.equal(readdirSync(acp.attachmentRoot).length, 1);
  // agy took nothing of it.
  agy.finish(new StandInError("too late"));
  await turnEnded(ID);
  assert.deepEqual(readdirSync(acp.attachmentRoot), []);
  agy.answers["session/prompt"] = prompt;
  await press();
  assert.equal(prompts(), 2);
  await turnEnded(ID);
  await press();
  assert.equal(prompts(), 2);
  assert.equal(readdirSync(acp.attachmentRoot).length, 1);
});

test("a request agy asks with no turn open, or while a send resumes, holds the send back before its prompt", async (t) => {
  const { agy, acp, existing, folder, place, prompts, turnEnded } = await setUp(t);
  const id = (await acp.start(folder, "One", { mode: "default" }) as { conversationId: string }).conversationId;
  await turnEnded(id);
  agy.ask("session/request_permission", permission(id));
  await until(() => acp.live(id)?.requests.size === 1, "the request to be held");
  const calls = agy.calls.length;
  await assert.rejects(acp.send(id, { text: "Two", requestId: "r1" }, place()),
    (error) => error instanceof RpcUnavailable && /waiting for an answer/.test(error.message));
  assert.equal(agy.calls.length, calls, "nothing is written to agy");

  // Bound before its resume, so a request agy asks then is held, not refused as unknown.
  existing(ID);
  agy.answers["session/resume"] = (_, spawn) => { agy.ask("session/request_permission", permission(ID), spawn); return {}; };
  await assert.rejects(acp.send(ID, { text: "Three", requestId: "r2" }, place()),
    (error) => error instanceof RpcUnavailable && /waiting for an answer/.test(error.message));
  assert.equal(acp.live(ID)?.requests.size, 1);
  assert.equal(prompts(), 1);
  assert.ok(agy.responses.every((response) => response.error === undefined));
});

test("a send while this app's idle close is ending the process waits for its end, or ends it, and starts a fresh one", async (t) => {
  const { agy, acp, store, folder, place, turnEnded } = await setUp(t);
  agy.linger(WAITS.stop / 2);
  const id = (await acp.start(folder, "One", { mode: "default" }) as { conversationId: string }).conversationId;
  store.conversation(id, { workspace: folder });
  await turnEnded(id);
  const first = agy.spawns[0];
  await until(() => first.signalled, "the idle close");
  assert.ok(agy.running(first), "it is still ending");
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  assert.ok(!agy.running(first));
  assert.equal(agy.spawns.length, 2);
  assert.deepEqual(agy.calls.filter((call) => call.spawn === first).map((call) => call.method),
    ["initialize", "session/new", "session/set_mode", "session/prompt"]);
  assert.deepEqual(agy.calls.filter((call) => call.spawn === agy.spawns[1]).map((call) => call.method),
    ["initialize", "session/resume", "session/set_mode", "session/prompt"]);

  // One that ignores SIGTERM is ended after the Stop wait.
  agy.linger(60_000);
  await agy.exit(agy.spawns[1]);
  const other = (await acp.start(folder, "Three", { mode: "default" }) as { conversationId: string }).conversationId;
  store.conversation(other, { workspace: folder });
  await turnEnded(other);
  const stuck = agy.spawns.at(-1)!;
  await until(() => stuck.signalled, "the idle close");
  const before = Date.now();
  await acp.send(other, { text: "Four", requestId: "r2" }, place());
  assert.ok(Date.now() - before >= WAITS.stop / 2);
  assert.ok(!agy.running(stuck));
  assert.equal(agy.spawns.at(-1)!.argv[0], "acp");
  assert.notEqual(agy.spawns.at(-1), stuck);
});

test("send records are bounded, and one whose prompt can still confirm is kept", async (t) => {
  const { agy, acp, existing, place, prompts, turnEnded } = await setUp(t);
  existing(ID);
  existing(OTHER);
  const prompt = agy.answers["session/prompt"];
  agy.answers["session/prompt"] = (params, spawn) => params.sessionId === OTHER ? HOLD : prompt(params, spawn);
  await assert.rejects(acp.send(OTHER, { text: "Open", requestId: "open" }, place()), RpcUnconfirmed);
  const kept = 64; // SENDS_KEPT in antigravity-acp.ts
  for (let n = 0; n <= kept; n++) {
    await acp.send(ID, { text: `Message ${n}`, requestId: `r${n}` }, place());
    await turnEnded(ID);
  }
  const before = prompts();
  await acp.send(ID, { text: `Message ${kept}`, requestId: `r${kept}` }, place());
  assert.equal(prompts(), before);
  // The oldest was dropped, so its press is a send of its own.
  await acp.send(ID, { text: "Message 0", requestId: "r0" }, place());
  assert.equal(prompts(), before + 1);
  await assert.rejects(acp.send(OTHER, { text: "Open", requestId: "open" }, place()), RpcUnconfirmed);
});

test("a run mark is set while this app's process runs and cleared at its end, and one left over at load becomes the end", async (t) => {
  const { agy, acp, runs, data, folder } = await setUp(t);
  const id = (await acp.start(folder, "One", { mode: "default" }) as { conversationId: string }).conversationId;
  assert.ok(runs.get(id)?.processSince);
  assert.equal(runs.get(id)?.endedAt, undefined);
  const before = Date.now();
  await agy.exit();
  await until(() => runs.get(id)?.processSince === undefined, "the run mark to clear");
  assert.ok(runs.get(id)!.endedAt! >= before);
  assert.equal(acp.live(id)?.ownEndedAt, runs.get(id)!.endedAt, "the process's end is the later one");
  assert.equal(acp.live(OTHER), undefined);

  runs.started(OTHER, 1_000);
  const reloaded = new AntigravityRuns(data);
  assert.equal(reloaded.get(OTHER)?.processSince, undefined);
  assert.ok(reloaded.get(OTHER)!.endedAt! >= before);
  const restarted = createAntigravityAcp({ command: agy.command, attachmentRoot: join(data, "antigravity-attachments"), root: join(data, "unused"), runs: reloaded, waits: WAITS });
  assert.deepEqual(restarted.live(OTHER), { requests: new Map(), ownEndedAt: reloaded.get(OTHER)!.endedAt });
});

test("a turn's end is kept when agy answers the prompt, Stop ends it, or its process ends, and not for a prompt refused or never written", async (t) => {
  const { agy, acp, runs, existing, place, turnEnded } = await setUp(t);
  existing(ID);
  const prompt = agy.answers["session/prompt"];
  agy.answers["session/prompt"] = () => HOLD;
  await assert.rejects(acp.send(ID, { text: "One", requestId: "r1" }, place()), RpcUnconfirmed);
  assert.equal(acp.live(ID)?.ownEndedAt, undefined);
  let before = Date.now();
  agy.finish();
  await turnEnded(ID);
  const answered = acp.live(ID)!.ownEndedAt!;
  assert.ok(answered >= before);

  await pause(5);
  await assert.rejects(acp.send(ID, { text: "Two", requestId: "r2" }, place()), RpcUnconfirmed);
  before = Date.now();
  await acp.stop(ID);
  const stopped = acp.live(ID)!.ownEndedAt!;
  assert.ok(stopped >= before && stopped > answered);

  await pause(5);
  await assert.rejects(acp.send(ID, { text: "Three", requestId: "r3" }, place()), RpcUnconfirmed);
  before = Date.now();
  await agy.exit();
  await turnEnded(ID);
  const ended = acp.live(ID)!.ownEndedAt!;
  assert.ok(ended >= before);

  // A prompt agy refuses, or a resume refused before any prompt, starts no turn of agy's.
  agy.answers["session/prompt"] = () => { throw new StandInError("bad prompt"); };
  await assert.rejects(acp.send(ID, { text: "Four", requestId: "r5" }, place()), RpcRefused);
  await turnEnded(ID);
  assert.equal(acp.live(ID)?.ownEndedAt, ended, "the process that refused it still runs");
  agy.answers["session/prompt"] = prompt;
  await agy.exit();
  await until(() => runs.get(ID)?.processSince === undefined, "the process to end");
  const exited = acp.live(ID)!.ownEndedAt!;
  // The refused resume's process lingers after it is told to end, so no process end can hide a turn's end here.
  agy.linger(WAITS.stop);
  agy.answers["session/resume"] = () => { throw new StandInError("no such conversation"); };
  await assert.rejects(acp.send(ID, { text: "Four", requestId: "r4" }, place()), RpcRefused);
  assert.notEqual(runs.get(ID)?.processSince, undefined, "the refused resume's process is still ending");
  assert.equal(acp.live(ID)?.ownEndedAt, exited);
  await until(() => runs.get(ID)?.processSince === undefined, "the refused resume's process to end");
  // Only the processes' ends count since then, no turn's.
  assert.equal(acp.live(ID)?.ownEndedAt, Math.max(ended, runs.get(ID)!.endedAt!));
});

test("Stop cancels the turn and answers the held requests cancelled; when agy ignores the cancel, the process ends", async (t) => {
  const { agy, acp, runs, existing, place } = await setUp(t);
  const logged = t.mock.method(console, "info", () => {});
  const stops = () => logged.mock.calls.map((call) => JSON.parse(call.arguments[0] as string))
    .map(({ at, ...entry }) => (assert.equal(typeof at, "string"), entry));
  existing(ID);
  await assert.rejects(acp.stop(ID), RpcUnavailable);
  agy.answers["session/prompt"] = (params) => { setTimeout(() => agy.ask("session/request_permission", permission(params.sessionId)), 20); return HOLD; };
  await assert.rejects(acp.send(ID, { text: "Run it", requestId: "r1" }, place()), RpcUnconfirmed);
  assert.equal(acp.live(ID)?.requests.size, 1);
  await acp.stop(ID);
  assert.deepEqual(agy.sent("session/cancel"), [{ sessionId: ID }]);
  assert.deepEqual(agy.responses.map((response) => response.result), [{ outcome: { outcome: "cancelled" } }]);
  assert.equal(acp.live(ID)?.requests.size, 0);
  assert.equal(acp.live(ID)?.turnStartedAt, undefined);
  assert.ok(agy.running(agy.spawns[0]));
  assert.deepEqual(stops(), [{ event: "antigravity-stop", conversationId: ID, ended: "agy answered the cancel" }]);

  agy.notified["session/cancel"] = () => {};
  agy.answers["session/prompt"] = () => HOLD;
  await assert.rejects(acp.send(ID, { text: "Again", requestId: "r2" }, place()), RpcUnconfirmed);
  const before = Date.now();
  await acp.stop(ID);
  assert.ok(Date.now() - before >= WAITS.stop);
  assert.ok(!agy.running(agy.spawns[0]));
  assert.equal(runs.get(ID)?.processSince, undefined);
  assert.ok(acp.live(ID)!.ownEndedAt! >= before);
  assert.deepEqual(stops().at(-1), { event: "antigravity-stop", conversationId: ID, ended: "the process was ended" });
});

// A permission request as agy asks it, for a command by default.
const permission = (sessionId: string, rawInput: object = { CommandLine: "ls", Cwd: "/srv/example/notes", toolSummary: "List" },
  options: object[] = [{ optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" }], kind = "execute") =>
  ({ sessionId, toolCall: { toolCallId: "call-1", title: "ls", kind, rawInput }, options });

/** A conversation whose prompt is held open, so agy's requests come while its turn runs. */
async function turnOpen(t: { after: (fn: () => unknown) => void }) {
  const set = await setUp(t);
  set.existing(ID);
  set.agy.answers["session/prompt"] = (params) => { set.store.typed(ID, params.prompt[0].text); return HOLD; };
  await set.acp.send(ID, { text: "Go", requestId: "r1" }, set.place());
  const held = async (method: string, params: object) => {
    const before = set.acp.live(ID)!.requests.size, id = set.agy.ask(method, params);
    await until(() => set.acp.live(ID)!.requests.size > before, "the request to be held");
    return { nativeId: id, request: [...set.acp.live(ID)!.requests.values()].at(-1)! };
  };
  const response = (nativeId: string) => set.agy.responses.find((entry) => entry.id === nativeId);
  return { ...set, held, response };
}

test("Approve answers agy's one-time option, never an always one; Deny its reject option, else cancelled", async (t) => {
  const { acp, held, response } = await turnOpen(t);
  const first = await held("session/request_permission", permission(ID));
  assert.equal(acp.answer(ID, first.request.requestId, "approve"), "done");
  await until(() => response(first.nativeId), "the answer");
  assert.deepEqual(response(first.nativeId)!.result, { outcome: { outcome: "selected", optionId: "once" } });
  assert.equal(acp.answer(ID, first.request.requestId, "approve"), "gone");

  const second = await held("session/request_permission", permission(ID));
  assert.equal(acp.answer(ID, second.request.requestId, "deny"), "done");
  await until(() => response(second.nativeId), "the answer");
  assert.deepEqual(response(second.nativeId)!.result, { outcome: { outcome: "selected", optionId: "reject" } });

  const third = await held("session/request_permission", permission(ID, undefined, [{ optionId: "once", name: "Allow", kind: "allow_once" }]));
  assert.equal(acp.answer(ID, third.request.requestId, "deny"), "done");
  await until(() => response(third.nativeId), "the answer");
  assert.deepEqual(response(third.nativeId)!.result, { outcome: { outcome: "cancelled" } });
});

test("a command card shows its folder, a background command or any other request shows whole, and one it cannot show or approve once offers Deny only", async (t) => {
  const { acp, held, response } = await turnOpen(t);
  const command = await held("session/request_permission", permission(ID));
  assert.deepEqual(command.request.card, { asks: "ls\n\nin /srv/example/notes" });

  const background = { CommandLine: "npm test", Cwd: "/srv/example/notes", WaitMsBeforeAsync: 5000 };
  const whole = await held("session/request_permission", permission(ID, background));
  assert.deepEqual(whole.request.card, { asks: JSON.stringify({ title: "ls", kind: "execute", rawInput: background }, null, 2) });
  const edit = await held("session/request_permission", permission(ID, { Path: "/srv/example/notes/a.ts" }, undefined, "edit"));
  assert.deepEqual(edit.request.asks, { input: { title: "ls", kind: "edit", rawInput: { Path: "/srv/example/notes/a.ts" } } });

  const long = await held("session/request_permission", permission(ID, { CommandLine: "x".repeat(5000) }));
  assert.ok("unreadable" in long.request.card!);
  assert.deepEqual(acp.answer(ID, long.request.requestId, "approve"), long.request.card);
  const notOnce = await held("session/request_permission", permission(ID, undefined, [{ optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" }]));
  assert.deepEqual(notOnce.request.card, { unreadable: "Antigravity offers no one-time approval for this request, so it can only be denied here." });
  assert.deepEqual(acp.answer(ID, notOnce.request.requestId, "approve"), notOnce.request.card);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(response(long.nativeId), undefined);
  assert.equal(response(notOnce.nativeId), undefined);
  assert.equal(acp.answer(ID, notOnce.request.requestId, "deny"), "done");
  await until(() => response(notOnce.nativeId), "the answer");
  assert.deepEqual(response(notOnce.nativeId)!.result, { outcome: { outcome: "selected", optionId: "reject" } });
});

// A form question as agy 1.5.3 asks it (hapi's agy-question-turn.json).
const form = (properties: object) => ({ sessionId: ID, toolCallId: "call_q", mode: "form", message: "The agent has a question.",
  requestedSchema: { type: "object", properties } });
const colours = { q1: { type: "string", title: "Do you prefer RED or BLUE?", oneOf: [{ const: "1", title: "(Recommended) RED" }, { const: "2", title: "BLUE" }] } };
const other = { q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Do you prefer RED or BLUE?" } };

test("a question is answered with its option's value or free text, or declined; several questions at once can only be declined", async (t) => {
  const { acp, held, response } = await turnOpen(t);
  const chosen = await held("elicitation/create", form({ ...colours, ...other }));
  assert.deepEqual(chosen.request.followUp, { id: chosen.request.requestId, text: "Do you prefer RED or BLUE?",
    options: [{ label: "(Recommended) RED" }, { label: "BLUE" }] });
  assert.equal(acp.reply(ID, chosen.request.requestId, { text: "BLUE" }), "done");
  await until(() => response(chosen.nativeId), "the answer");
  assert.deepEqual(response(chosen.nativeId)!.result, { action: "accept", content: { q1: "2" } });

  const typed = await held("elicitation/create", form({ ...colours, ...other }));
  assert.equal(acp.reply(ID, typed.request.requestId, { text: "GREEN" }), "done");
  const free = await held("elicitation/create", form({ q1: { type: "string", title: "Which colour?" } }));
  assert.equal(acp.reply(ID, free.request.requestId, { text: "Green" }), "done");
  const strict = await held("elicitation/create", form(colours));
  assert.deepEqual(acp.reply(ID, strict.request.requestId, { text: "GREEN" }), { refused: "Choose one of the question's options: it takes no other answer" });
  assert.deepEqual(acp.answer(ID, strict.request.requestId, "approve"), { unreadable: "This is a question. Answer it, or decline it" });
  assert.equal(acp.reply(ID, strict.request.requestId, { decline: true }), "done");
  await until(() => response(strict.nativeId), "the answer");
  assert.deepEqual(response(typed.nativeId)!.result, { action: "accept", content: { q1_other: "GREEN" } });
  assert.deepEqual(response(free.nativeId)!.result, { action: "accept", content: { q1: "Green" } });
  assert.deepEqual(response(strict.nativeId)!.result, { action: "decline" });

  const several = await held("elicitation/create", form({ ...colours, q2: { type: "string", title: "And the shade?" } }));
  assert.equal(several.request.followUp, undefined);
  assert.deepEqual(several.request.card, { unreadable: "Antigravity asks several questions at once that this app cannot answer here; it can only be declined."
    + "\n\n- Do you prefer RED or BLUE?\n- And the shade?" });
  assert.deepEqual(acp.answer(ID, several.request.requestId, "approve"), several.request.card);
  assert.deepEqual(acp.reply(ID, several.request.requestId, { text: "BLUE" }), { refused: "This request is not a question this app can answer. Deny it instead" });
  const multi = await held("elicitation/create", form({ q1: { type: "array", title: "Pick colours", items: { anyOf: [{ const: "1", title: "RED" }] } } }));
  assert.ok("unreadable" in multi.request.card!);
  const constrained = await held("elicitation/create", form({ q1: { type: "string", title: "Pick", enum: ["a", "b"] } }));
  assert.equal(constrained.request.followUp, undefined);
  assert.ok("unreadable" in constrained.request.card!);
  assert.equal(acp.answer(ID, several.request.requestId, "deny"), "done");
  await until(() => response(several.nativeId), "the answer");
  assert.deepEqual(response(several.nativeId)!.result, { action: "decline" });
  const approval = await held("session/request_permission", permission(ID));
  assert.deepEqual(acp.reply(ID, approval.request.requestId, { text: "yes" }), { refused: "This request is not a question this app can answer. Deny it instead" });
});

test("a request still held when the process ends is dropped unanswered, and any other request of agy's is refused as unknown", async (t) => {
  const { acp, agy, held, response } = await turnOpen(t);
  const unknown = agy.ask("fs/read_text_file", { sessionId: ID, path: "/etc/hostname" });
  const elsewhere = agy.ask("session/request_permission", permission(OTHER));
  await until(() => response(unknown) && response(elsewhere), "the refusals");
  assert.deepEqual(response(unknown)!.error, { code: -32601, message: "Method not found" });
  assert.deepEqual(response(elsewhere)!.error, { code: -32601, message: "Method not found" });

  const open = await held("session/request_permission", permission(ID));
  await agy.exit();
  await until(() => acp.live(ID)!.requests.size === 0, "the request to be dropped");
  assert.equal(acp.answer(ID, open.request.requestId, "approve"), "gone");
  assert.equal(response(open.nativeId), undefined);
});

test("an idle process closes only after a quiet wait with nothing from agy, once agy's list shows the conversation settled", async (t) => {
  const { acp, agy, store, folder, turnEnded } = await setUp(t);
  const id = (await acp.start(folder, "One", { mode: "default" }) as { conversationId: string }).conversationId;
  store.conversation(id, { workspace: folder });
  await turnEnded(id);
  // Something from agy just before the quiet wait ends starts it again.
  await pause(WAITS.idle * 0.7);
  agy.notify("session/update", { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } } });
  await pause(WAITS.idle * 0.6);
  assert.ok(agy.running(agy.spawns[0]), "not before a quiet wait after agy's last message");
  store.conversation(id, { workspace: folder, background: true });
  await pause(WAITS.idle * 2);
  assert.ok(agy.running(agy.spawns[0]), "not while something runs in the background");
  store.conversation(id, { workspace: folder });
  await until(() => !agy.running(agy.spawns[0]), "the idle process to end");
});

const MODEL = "gemini-3.7-flash-high", OTHER_MODEL = "gpt-oss-120b-medium";
const FLIP_WORKING = "Antigravity is working on this conversation. Change to or from Always proceed once its turn ends, or stop it first.";
const FLIP_ASKING = "Antigravity is waiting for an answer in this conversation. Answer it before changing to or from Always proceed.";
const started = async (acp: { start: (...args: any[]) => Promise<any> }, folder: string, settings: { mode: Mode; model?: string } = { mode: "default" }) =>
  (await acp.start(folder, "One", settings) as { conversationId: string }).conversationId;

test("a start with a model sends set_mode, then set_model, before the prompt and records both; one without sends none; a refused set_model refuses the start and ends its process", async (t) => {
  const { agy, acp, runs, folder } = await setUp(t);
  const id = await started(acp, folder, { mode: "plan", model: MODEL });
  assert.deepEqual(agy.calls.filter((call) => call.spawn === agy.spawns[0]).map((call) => call.method),
    ["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_model"), [{ sessionId: id, modelId: MODEL }]);
  assert.deepEqual(acp.next(id), { mode: "plan", model: MODEL });
  assert.equal(runs.get(id)?.model, MODEL);

  const plain = await started(acp, folder);
  assert.equal(agy.sent("session/set_model").length, 1);
  assert.deepEqual(acp.next(plain), { mode: "default" });

  agy.answers["session/set_model"] = () => { throw new StandInError("unknown model"); };
  assert.deepEqual(await acp.start(folder, "Three", { mode: "default", model: OTHER_MODEL }), { kind: "refused", reason: "unknown model" });
  await until(() => !agy.running(agy.spawns[2]), "the refused start's process to end");
  assert.equal(agy.sent("session/prompt").length, 2);
});

test("a model change is recorded with no request, then sent before the next prompt and every later one; a turn running then sees no request and still confirms", async (t) => {
  const { agy, acp, store, folder, place, prompts, turnEnded } = await setUp(t);
  const id = await started(acp, folder);
  await turnEnded(id);
  const calls = agy.calls.length;
  acp.setSettings(id, { model: MODEL });
  assert.deepEqual(acp.next(id), { mode: "default", model: MODEL });
  assert.equal(agy.calls.length, calls, "nothing is sent at once");
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  assert.deepEqual(agy.calls.slice(calls).map((call) => call.method), ["session/set_mode", "session/set_model", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_model"), [{ sessionId: id, modelId: MODEL }]);
  await turnEnded(id);
  await acp.send(id, { text: "Three", requestId: "r2" }, place());
  assert.equal(agy.sent("session/set_model").length, 2);
  await turnEnded(id);

  agy.answers["session/prompt"] = (params) => { setTimeout(() => store.typed(id, params.prompt[0].text), 100); return HOLD; };
  const open = acp.send(id, { text: "Four", requestId: "r3" }, place());
  await until(() => prompts() === 4, "the prompt");
  const during = agy.calls.length;
  acp.setSettings(id, { model: OTHER_MODEL });
  await open;
  assert.equal(agy.calls.length, during, "the running turn sees no request");
  agy.finish();
  await turnEnded(id);
  await acp.send(id, { text: "Five", requestId: "r4" }, place());
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: id, modelId: OTHER_MODEL });
  assert.equal(agy.spawns.length, 1, "a model change ends no process");
});

test("a set_model agy refuses at a send writes nothing, and a second press after a new model choice sends once", async (t) => {
  const { agy, acp, folder, place, prompts, turnEnded } = await setUp(t);
  const id = await started(acp, folder);
  await turnEnded(id);
  acp.setSettings(id, { model: "gemini-retired" });
  agy.answers["session/set_model"] = (params) => { if (params.modelId === "gemini-retired") throw new StandInError("unknown model"); return {}; };
  await assert.rejects(acp.send(id, { text: "Two", requestId: "r1" }, place()), (error) => error instanceof RpcRefused && error.message === "unknown model");
  assert.equal(prompts(), 1);
  await turnEnded(id);
  acp.setSettings(id, { model: MODEL });
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  assert.equal(prompts(), 2);
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: id, modelId: MODEL });
});

test("clearing the model (agy's own) records none, so the next sends carry no set_model, also when cleared while a turn runs", async (t) => {
  const { agy, acp, runs, store, folder, place, turnEnded } = await setUp(t);
  const id = await started(acp, folder, { mode: "default", model: "gemini-retired" });
  await turnEnded(id);
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  const calls = agy.calls.length;
  assert.equal(acp.setSettings(id, { model: null }), "done");
  assert.equal(agy.calls.length, calls, "the running turn sees no request");
  assert.deepEqual(acp.next(id), { mode: "default" });
  assert.equal(runs.get(id)?.model, undefined);
  agy.finish();
  await turnEnded(id);
  const models = agy.sent("session/set_model").length;
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return { stopReason: "end_turn" }; };
  await acp.send(id, { text: "Three", requestId: "r2" }, place());
  assert.deepEqual(agy.calls.slice(calls).map((call) => call.method), ["session/set_mode", "session/prompt"]);
  assert.equal(agy.sent("session/set_model").length, models);
});

test("a mode change among Default, Accept edits and Plan is recorded only, and the next prompt's set_mode carries it, also when made during a turn", async (t) => {
  const { agy, acp, store, folder, place, prompts, turnEnded } = await setUp(t);
  const id = await started(acp, folder);
  await turnEnded(id);
  const calls = agy.calls.length;
  acp.setSettings(id, { mode: "plan" });
  assert.equal(agy.calls.length, calls);
  assert.ok(!agy.spawns[0].signalled && agy.running(agy.spawns[0]));
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "plan" });
  await turnEnded(id);

  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await acp.send(id, { text: "Three", requestId: "r2" }, place());
  const during = agy.calls.length;
  acp.setSettings(id, { mode: "accept-edits" });
  assert.equal(agy.calls.length, during, "the running turn sees no request");
  agy.finish();
  await turnEnded(id);
  await acp.send(id, { text: "Four", requestId: "r3" }, place());
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "accept-edits" });
  assert.deepEqual([agy.spawns.length, prompts()], [1, 4]);
});

test("a change into Always proceed ends the idle process, and a send right after waits for it to exit, never writes to it and runs with the flag; out of it, the next has none", async (t) => {
  const { agy, acp, runs, folder, place, turnEnded } = await setUp(t);
  // The old process is slow to exit after SIGTERM, as an `agy acp` was seen listed for minutes after an idle close (2026-12-12).
  agy.linger(WAITS.stop / 2);
  const id = await started(acp, folder);
  await turnEnded(id);
  const [first] = agy.spawns, written = () => agy.calls.filter((call) => call.spawn === first).length, before = written();
  let firstRan: boolean | undefined;
  const initialize = agy.answers.initialize;
  agy.answers.initialize = (params, spawn) => { if (spawn !== first) firstRan ??= agy.running(first); return initialize(params, spawn); };
  assert.equal(acp.setSettings(id, { mode: "always-proceed" }), "done");
  assert.equal(runs.get(id)?.mode, "always-proceed");
  const sending = acp.send(id, { text: "Two", requestId: "r1" }, place());
  await until(() => first.signalled, "SIGTERM");
  await sending;
  assert.equal(firstRan, false, "the new process starts once the old one has exited");
  assert.equal(written(), before, "nothing is written to the old process");
  const second = agy.spawns[1];
  assert.deepEqual(second.argv, ["acp", "--dangerously-skip-permissions"]);
  assert.deepEqual(agy.calls.filter((call) => call.spawn === second).map((call) => call.method),
    ["initialize", "session/resume", "session/set_mode", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "default" });
  await turnEnded(id);

  acp.setSettings(id, { mode: "plan" });
  await until(() => second.signalled, "SIGTERM");
  await acp.send(id, { text: "Three", requestId: "r2" }, place());
  assert.deepEqual(agy.spawns.at(-1)!.argv, ["acp"]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "plan" });
});

test("a change to or from Always proceed is refused while a turn runs, a send starts or resumes, or a request is held, and with no process it is recorded only", async (t) => {
  const { agy, acp, runs, store, folder, place, turnEnded, existing } = await setUp(t);
  const id = await started(acp, folder);
  await turnEnded(id);
  const [proc] = agy.spawns;
  const refused = (conversation: string, phrase: string) =>
    assert.deepEqual(acp.setSettings(conversation, { mode: "always-proceed" }), { refused: phrase });
  const lives = () => assert.ok(agy.running(proc) && !proc.signalled, "the process lives");

  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await acp.send(id, { text: "Two", requestId: "r1" }, place());
  refused(id, FLIP_WORKING);
  assert.equal(runs.get(id)?.mode, "default");
  lives();
  agy.finish();
  await turnEnded(id);

  agy.ask("session/request_permission", permission(id));
  await until(() => acp.live(id)?.requests.size === 1, "the request to be held");
  refused(id, FLIP_ASKING);
  assert.equal(runs.get(id)?.mode, "default");
  lives();
  // A record that cannot be saved ends nothing.
  assert.equal(acp.answer(id, [...acp.live(id)!.requests.keys()][0], "deny"), "done");
  const setMode = runs.setMode;
  runs.setMode = () => { throw new Error("the disk is full"); };
  assert.throws(() => acp.setSettings(id, { mode: "always-proceed" }),
    (error) => error instanceof RpcUnavailable && error.message === "This app could not save its record of this conversation's run");
  runs.setMode = setMode;
  lives();

  // A send that starts a process: refused while agy initializes it, before it is bound, and while it resumes.
  existing(ID);
  for (const method of ["initialize", "session/resume"]) {
    const answer = agy.answers[method];
    agy.answers[method] = () => HOLD;
    const unavailable = assert.rejects(acp.send(ID, { text: "Three", requestId: `r-${method}` }, place()), RpcUnavailable);
    await until(() => agy.calls.at(-1)?.method === method && agy.calls.at(-1)!.spawn !== proc, method);
    refused(ID, FLIP_WORKING);
    assert.equal(runs.get(ID)?.mode, undefined);
    const resumer = agy.spawns.at(-1)!;
    assert.ok(agy.running(resumer) && !resumer.signalled);
    agy.answers[method] = answer;
    await agy.exit(resumer);
    await unavailable;
  }

  // No process of this app's runs it: recorded only, and nothing starts.
  await until(() => runs.get(ID)?.processSince === undefined, "the process to end");
  const spawns = agy.spawns.length;
  assert.equal(acp.setSettings(ID, { mode: "always-proceed" }), "done");
  assert.equal(runs.get(ID)?.mode, "always-proceed");
  await pause(50);
  assert.equal(agy.spawns.length, spawns);
});

test("while the record of the modes is damaged no agy starts, nothing is sent and no mode is taken for another, until it is repaired", async (t) => {
  const { data, root, folder, agy, existing, place, prompts, acp: first } = await setUp(t), file = join(data, "antigravity-runs.json");
  existing(ID);
  first.setSettings(ID, { mode: "plan" });
  const good = JSON.stringify({ [ID]: { mode: "plan", processSince: 5 } });
  writeFileSync(file, "{");
  const acp = createAntigravityAcp({ command: agy.command, attachmentRoot: join(data, "antigravity-attachments"), root, runs: new AntigravityRuns(data), waits: WAITS });
  t.after(() => acp.close());
  const loaded = Date.now();
  await pause(20);
  const about = /permission mode could not be read\. Repair or remove antigravity-runs\.json/;
  assert.match(acp.unreadable!, about);
  await assert.rejects(acp.send(ID, { text: "Go", requestId: "r1", files: [] } as any, place("accept-edits")), (error: Error) => error instanceof RpcUnavailable && about.test(error.message));
  const started = await acp.start(folder, "Hello", { mode: "default" });
  assert.deepEqual([started.kind, about.test((started as { reason: string }).reason)], ["refused", true]);
  assert.match((acp.setSettings(ID, { mode: "accept-edits" }) as { refused: string }).refused, about);
  assert.throws(() => acp.next(ID, "accept-edits"), about);
  assert.equal(acp.live(ID), undefined);
  assert.deepEqual([agy.spawns.length, prompts(), readFileSync(file, "utf8")], [0, 0, "{"]);
  writeFileSync(file, good);
  assert.deepEqual([acp.unreadable, acp.next(ID, "accept-edits").mode, typeof acp.live(ID)?.ownEndedAt], [undefined, "plan", "number"]);
  assert.ok(acp.live(ID)!.ownEndedAt! <= loaded, "what agy wrote since this app started is another program's");
  assert.equal("processSince" in JSON.parse(readFileSync(file, "utf8"))[ID], false);
  await acp.send(ID, { text: "Go", requestId: "r1", files: [] } as any, place("accept-edits"));
  assert.equal(agy.sent("session/set_mode").at(-1).modeId ?? agy.sent("session/set_mode").at(-1).params?.modeId, "plan");
});
