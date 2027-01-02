import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import * as claudeCode from "../src/claude/claude.ts";
import { createClaudeConversations } from "../src/claude/claude-conversations.ts";
import { createFollow } from "../src/conversation-follow.ts";
import { claudeAgents, claudeLines, said, setup, standInDaemon, transcript, noQuestions } from "./fixture.ts";

// Native Claude Code background conversations: worker selection, daemon delivery, settings wake and resume.

test("an unreachable, missing or ambiguous Claude worker cannot start a replacement or take a message", async (t) => {
  const { post, dir } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8);
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const worker = { id: short, sessionId: id, kind: "background", pid: process.pid, status: "idle" };
  const send = () => post(`/api/conversations/claude/${id}/messages`, { text: "Keep this draft.", requestId: randomUUID() });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  assert.equal((await post(`/api/conversations/claude/${id}/messages`, { text: "Missing request ID." })).status, 400);
  writeFileSync(claudeAgents.list, JSON.stringify([worker]));
  assert.match((await (await send()).json()).error, /daemon could not deliver/);
  const config = join(dir, "claude");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key");
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  const pending = { id: short, sessionId: short + randomUUID().slice(8), kind: "background" };
  for (const [roster, reason] of [
    [[worker, pending], /uniquely identify/], [[pending, worker], /uniquely identify/],
    [[worker, { ...pending, sessionId: id, id: "other" }], /uniquely identify/],
    [[], /No running worker/], [[{ ...worker, pid: 0 }], /No running worker/],
    [[{ ...worker, pid: -1 }], /No running worker/],
    [[{ ...worker, pid: undefined }], /No running worker/],
    [[{ ...worker, kind: "interactive" }], /run \/bg/],
    [[{ ...worker, kind: "interactive" }, worker], /uniquely identify/],
    [[worker, { ...worker, kind: "interactive" }], /uniquely identify/],
    [[{ ...worker, id: "other" }], /uniquely identify/],
    [[worker, { ...worker, sessionId: short + randomUUID().slice(8) }], /uniquely identify/],
  ] as const) {
    writeFileSync(claudeAgents.list, JSON.stringify(roster));
    const refused = await send();
    assert.equal(daemon.requests.length, 0);
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, reason);
    assert.deepEqual(claudeAgents.ran(), []);
  }
});

test("a running Claude Code background session is steered through its daemon's control socket", async (t) => {
  const { post, request, dir, seen } = await setup(t);
  const id = "88888888-8888-4888-8888-888888888888", short = id.slice(0, 8), key = "synthetic-control-key";
  const file = transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const listed = (status: string) => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: process.pid, status, state: status === "busy" ? "working" : "done" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), `${key}\n`, { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  claudeAgents.ran();
  const send = async (text: string, requestId = randomUUID()) => {
    const response = await post(`/api/conversations/claude/${id}/messages`, { text, requestId });
    return [response.status, await response.json()];
  };
  const ok = { ok: true, op: "reply" };

  const log = t.mock.method(console, "info", () => {});
  const receipts = () => log.mock.calls.map(({ arguments: args }) => JSON.parse(args[0]));
  // Working: one reply line with the exact text, read at its next pause. No command runs.
  listed("busy");
  daemon.answer(ok);
  assert.deepEqual(await send("  Also check logout.\n"), [200, { status: "queued" }]);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "  Also check logout.\n", auth: key, nextTurn: true }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(receipts(), [{ at: receipts()[0].at, event: "session-send", targetSessionId: id, method: "socket", resultingSessionId: id, outcome: "queued" }]);
  // A follow-up waits behind a prompt. Answering the displayed question uses the native reply channel.
  listed("waiting");
  const job = join(config, "jobs", short);
  mkdirSync(job, { recursive: true });
  const question = { question: "Run a <test>?", options: [{ label: "Later", description: "Leave it for tomorrow." }] };
  const state = { sessionId: id, tempo: "blocked", providerEnv: "private-job-setting", needs: "Choose a time.", block: { questions: [question] } };
  const writeJob = (value: object) => writeFileSync(join(job, "state.json"), JSON.stringify(value));
  writeJob(state);
  const path = `/api/conversations/claude/${id}`;
  const snapshot = async () => (await (await request(path)).json()).session;
  // Reading after a fresh action uses the current roster.
  assert.deepEqual(await send("Separate follow-up."), [200, { status: "queued" }]);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "Separate follow-up.", auth: key, nextTurn: true }]);
  const askAgain = (callId: string) => appendFileSync(file, JSON.stringify(said(callId, 5, "assistant",
    [{ type: "tool_use", id: callId, name: "AskUserQuestion", input: { questions: [question] } }])) + "\n");
  askAgain("ask-1");
  const { prompt } = await snapshot();
  let answerTo = prompt.question.id;
  assert.deepEqual(prompt, { reason: state.needs, question: { id: answerTo, text: question.question, options: question.options } });
  const reply = (requestId = randomUUID()) => post(path + "/messages", { text: "Later", requestId, answerTo });
  writeJob({ ...state, block: { questions: [{ ...question, question: "Start a different task?" }] } });
  assert.match((await (await reply()).json()).error, /question changed/);
  writeJob(state);
  const requestId = randomUUID();
  const [first, secondTab] = await Promise.all([reply(requestId), reply()]);
  assert.deepEqual(await first.json(), { status: "sent" });
  assert.equal(secondTab.status, 409);
  assert.equal((await reply(requestId)).status, 200);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text: "Later", auth: key }]);
  askAgain("ask-2");
  const repeated = (await snapshot()).prompt.question.id;
  assert.notEqual(repeated, answerTo);
  answerTo = repeated;
  daemon.answer({ ok: false, code: "ENOREPLY" });
  assert.equal((await reply()).status, 502); // definite refusal leaves the question open
  daemon.requests.splice(0);
  daemon.answer(null);
  const uncertain = randomUUID();
  assert.equal((await reply(uncertain)).status, 502);
  const logged = receipts().length;
  assert.deepEqual(receipts().at(-1), { at: receipts().at(-1).at, event: "session-send", targetSessionId: id, method: "socket", resultingSessionId: null, outcome: "unconfirmed" });
  assert.equal((await reply(uncertain)).status, 502);
  assert.equal(receipts().length, logged);
  assert.equal((await reply()).status, 409);
  assert.equal(daemon.requests.splice(0).length, 1);
  askAgain("ask-3");
  answerTo = (await snapshot()).prompt.question.id;
  writeJob({ ...state, sessionId: randomUUID() });
  assert.equal((await snapshot()).prompt.question, undefined);
  assert.equal((await reply()).status, 502);
  daemon.answer({ ok: false, code: "ENOREPLY" });
  assert.equal((await send("Try this later."))[0], 502);
  assert.equal(daemon.requests.splice(0).length, 1);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.ok(seen.every((body) => !body.includes("private-job-setting")));
  // A group is answered with one reviewed text reply. Changing even its last question invalidates the reply.
  const questions = ["When?", "Where?", "Which files?", "Ask first?"].map((question) => ({ question, options: [{ label: "Later" }] }));
  writeJob({ ...state, block: { questions } });
  const { group } = (await snapshot()).prompt;
  assert.deepEqual(group.questions.map((q: { text: string; options: object[] }) => [q.text, q.options]),
    questions.map((q) => [q.question, q.options]));
  const text = "1. When?\nLater\n\n2. Where?\nHere\n\n3. Which files?\nText files\n\n4. Ask first?\nYes";
  const groupReply = () => post(path + "/messages", { text, requestId: randomUUID(), answerTo: group.id });
  writeJob({ ...state, block: { questions: [...questions.slice(0, -1), question] } });
  assert.match((await (await groupReply()).json()).error, /question changed/);
  assert.equal(daemon.requests.length, 0);
  writeJob({ ...state, block: { questions } });
  daemon.answer(ok);
  assert.deepEqual(await (await groupReply()).json(), { status: "sent" });
  assert.equal((await groupReply()).status, 409);
  assert.deepEqual(daemon.requests.splice(0), [{ proto: 1, op: "reply", short, text, auth: key }]);
  // Idle: it starts a turn at once, after the daemon restarts; nothing is stopped or woken.
  listed("idle");
  daemon.answer({ ok: false, code: "ERESPAWNING" }, ok);
  assert.deepEqual(await send("Next."), [200, { status: "sent" }]);
  assert.equal(daemon.requests.splice(0).length, 2);
  assert.deepEqual(claudeAgents.ran(), []);
  daemon.answer(() => { writeFileSync(claudeAgents.list, "[]"); return { ok: false, code: "ERESPAWNING" }; }, ok);
  assert.equal((await send("Wait for the original worker."))[0], 502);
  assert.equal(daemon.requests.splice(0).length, 1);
  listed("idle");
  // A daemon can lose a job while its worker still runs. A send must never launch a copy.
  daemon.answer({ ok: false, code: "ENOJOB" });
  assert.equal((await send("Keep the original."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(JSON.parse(readFileSync(claudeAgents.list, "utf8")).map((worker: any) => worker.sessionId), [id]);
  // Even if the worker disappears during delivery, a send cannot wake a new worker.
  daemon.answer(() => { writeFileSync(claudeAgents.list, "[]"); return { ok: false, code: "ENOJOB" }; });
  assert.equal((await send("Wake."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  listed("busy");
  daemon.answer({ ok: false, code: "EAUTH" });
  assert.equal((await send("More."))[0], 502);
  assert.deepEqual(claudeAgents.ran(), []);
  // After an update, the daemon refuses a new turn for a worker still on the earlier build. A worker in a turn keeps
  // its run: nothing is stopped or retried.
  listed("busy");
  daemon.requests.splice(0);
  daemon.answer({ ok: false, code: "ESKEW" }, ok);
  const [skewed, { error: skewReason, unconfirmed: skewUnconfirmed }] = await send("After the update.");
  assert.equal(skewed, 502);
  assert.equal(skewUnconfirmed, undefined);
  assert.match(skewReason, /earlier Claude Code build.*Send again when it is idle/);
  assert.equal(daemon.requests.splice(0).length, 1);
  assert.equal(receipts().at(-1).outcome, "refused");
  assert.deepEqual(claudeAgents.ran(), []);
  // Taken but not answered: it may have arrived, so nothing sends it again.
  listed("idle");
  daemon.answer(null);
  const [unconfirmed, { error: notConfirmed }] = await send("Maybe.");
  assert.equal(unconfirmed, 502);
  assert.equal(notConfirmed, "Claude Code did not confirm it; check the conversation before sending again.");
  assert.deepEqual(claudeAgents.ran(), []);
  daemon.requests.splice(0);

  // A code alone cannot establish whether the daemon accepted the line.
  for (const acknowledgement of [{ code: "ESTARTING" }, { ok: "false", code: "ERESPAWNING" }]) {
    const requestId = randomUUID();
    daemon.answer(acknowledgement, ok);
    const result = await send("No replay.", requestId);
    assert.equal(daemon.requests.length, 1);
    assert.equal(result[0], 502);
    assert.match(result[1].error, /did not confirm/);
    assert.equal(result[1].unconfirmed, true);
    assert.equal(receipts().at(-1).outcome, "unconfirmed");
    assert.deepEqual(await send("No replay.", requestId), result);
    assert.equal(daemon.requests.splice(0).length, 1);
  }

  // Commands are refused before anything is sent.
  for (const text of ["/compact", "!ls", "  /compact", "\n!ls"]) assert.deepEqual(await send(text), [400, { error: "Type commands in its terminal." }]);
  assert.deepEqual([daemon.requests, claudeAgents.ran()], [[], []]);
  assert.ok(seen.every((body) => !body.includes(key)));
});

test("Claude settings wake the same conversation without a prompt and change it in Claude Code's own picker", { timeout: 30_000 }, async (t) => {
  const { dir, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`, settingsPath = path + "/settings";
  const file = transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir }))), original = readFileSync(file);
  const listed = (status: string, kind = "background") => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, kind, sessionId: id, pid: process.pid, status }]));
  t.after(() => {
    writeFileSync(claudeAgents.list, "[]");
    rmSync(claudeAgents.list + ".attach-draft", { force: true });
  });
  claudeAgents.ran();

  listed("busy");
  assert.equal((await post(settingsPath, { model: "opus" })).status, 409);
  listed("waiting");
  assert.equal((await post(settingsPath, { effort: "high" })).status, 409);
  listed("idle", "interactive");
  assert.equal((await post(settingsPath, { model: "opus" })).status, 409);
  // `claude attach` would pick one of two workers under the same short id.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, kind: "background", sessionId: id, pid: process.pid, status: "idle" },
    { id: short, kind: "background", sessionId: short + randomUUID().slice(8), pid: process.pid, status: "idle" }]));
  const twin = await post(settingsPath, { model: "opus" });
  assert.equal(twin.status, 409);
  assert.match((await twin.json()).error, /uniquely identify/);
  writeFileSync(claudeAgents.list, "[]");

  assert.equal((await post(`/api/conversations/claude/${randomUUID()}/settings`, { model: "opus" })).status, 404);
  for (const input of [{ model: "opus\n/stop" }, { effort: "auto" }, { permissionMode: "plan" }, {}, { model: "opus", effort: "high" }])
    assert.equal((await post(settingsPath, input)).status, 400);
  assert.equal((await post(settingsPath, { model: "opus" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const snapshot = async () => (await (await request(path)).json()).session;
  const initial = await snapshot();
  assert.ok(initial.choices.models.some((model: { id: string }) => model.id === "default"));
  assert.ok(initial.choices.efforts.includes("high"));
  assert.deepEqual(initial.choices.permissionModes, []);
  assert.deepEqual(claudeAgents.ran(), []);

  // The first choice resumes the stopped conversation without a prompt, once; each choice is made in its picker.
  writeFileSync(join(dir, "listed-late"), "");
  for (const setting of [{ model: "opus" }, { effort: "high" }, { model: "default" }])
    assert.equal((await post(settingsPath, setting)).status, 200);
  const attached = { cwd: dir, args: ["attach", short] };
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] },
    { ...attached, applied: { model: "opus" } }, { ...attached, applied: { effort: "high" } }, { ...attached, applied: { model: "default" } }]);
  const configured = await snapshot();
  assert.deepEqual([configured.model, configured.effort, configured.permissionMode, configured.settingsUnavailable],
    [null, null, null, ""]);

  // A draft in Claude Code's input stops the change before anything is typed.
  writeFileSync(claudeAgents.list + ".attach-draft", "");
  const refused = await post(settingsPath, { effort: "max" });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /Finish the draft in Claude Code's terminal/);
  assert.deepEqual(claudeAgents.ran(), [{ ...attached, input: "a draft" }]);
  assert.deepEqual(readFileSync(file), original);
});

test("the Claude Code settings route takes only a model of Claude Code's picker, Default included, and refuses another with its reason", async (t) => {
  const { post } = await setup(t);
  claudeAgents.ran();
  // A conversation with no transcript here: a choice the route takes goes no further than looking the conversation up.
  const path = `/api/conversations/claude/${randomUUID()}/settings`;
  for (const model of ["default", "opus", "fable", "sonnet", "haiku"]) {
    const taken = await post(path, { model });
    assert.deepEqual([taken.status, await taken.json()], [404, { error: "This conversation has no transcript here." }], model);
  }
  for (const input of [{ model: "Default" }, { model: "gpt-5-codex" }, { model: "claude-opus-4-8" }, { model: "sonnet[1m]" }, { effort: "auto" },
    { model: "opus", permissionMode: "auto" }]) {
    const refused = await post(path, input);
    assert.deepEqual([refused.status, await refused.json()], [400, { error: "Choose a Claude Code model or effort level." }], JSON.stringify(input));
  }
  assert.deepEqual(claudeAgents.ran(), []);
});

test("Resume and send resumes a stopped Claude Code conversation without the message, then delivers only to its worker", async (t) => {
  const { dir, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  t.mock.method(console, "info", () => {});
  claudeAgents.ran();
  const send = async (text: string, fields: object = {}, requestId = randomUUID()) => {
    const response = await post(`${path}/messages`, { text, requestId, ...fields });
    return [response.status, await response.json()];
  };
  const delivered = () => daemon.requests.splice(0).map((line) => [line.short, line.text]);
  const snapshot = async () => (await (await request(path)).json()).session;
  const resumeCall = { cwd: dir, args: ["--bg", "--resume", id] };
  assert.equal((await snapshot()).status, "stopped");

  // Only `true`, and never with a reply to a question.
  for (const fields of [{ resume: "yes" }, { resume: false }, { resume: true, answerTo: "a".repeat(64) }])
    assert.equal((await send("Go on.", fields))[0], 400);
  assert.deepEqual(claudeAgents.ran(), []);

  // The resume carries no message. The message goes through the socket to the worker the resume confirmed.
  daemon.answer({ ok: true, op: "reply" });
  assert.deepEqual(await send("Go on.", { resume: true }), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), [resumeCall]);
  assert.deepEqual(delivered(), [[short, "Go on."]]);
  assert.equal((await snapshot()).status, "idle");
  // A listed worker is left as it is.
  assert.deepEqual(await send("And then?", { resume: true }), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "And then?"]]);

  // Resumed, but the daemon refuses delivery: the draft's retry, now to a running worker, just delivers.
  assert.equal((await post(`${path}/stop`, {})).status, 200);
  claudeAgents.ran();
  daemon.answer({ ok: false, code: "ENOJOB" }, { ok: true, op: "reply" });
  const requestId = randomUUID();
  const [status, refused] = await send("Retry me.", { resume: true }, requestId);
  assert.equal(status, 502);
  assert.match(refused.error, /daemon could not deliver/);
  assert.deepEqual(claudeAgents.ran(), [resumeCall]);
  assert.equal((await snapshot()).status, "idle");
  assert.deepEqual(delivered(), [[short, "Retry me."]]);
  assert.deepEqual(await send("Retry me.", {}, requestId), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "Retry me."]]);

  // Listed with a process that is gone, it may still run, so Claude Code answers the resume with a copy. The copy is
  // stopped at once, nothing is sent, and the user is told that trying again is likely to do the same.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: 99_999_999 }]));
  const [copyStatus, copied] = await send("Not to a copy.", { resume: true });
  assert.equal(copyStatus, 502);
  assert.match(copied.error, /stopped the copy.*Trying again is likely to do the same/);
  const [resumedCall, stopCall] = claudeAgents.ran();
  assert.deepEqual(resumedCall, resumeCall);
  assert.equal(stopCall.args[0], "stop");
  assert.notEqual(stopCall.args[1], short);
  assert.deepEqual(JSON.parse(readFileSync(claudeAgents.list, "utf8")).map((agent: { id: string }) => agent.id), [short]);
  assert.deepEqual(delivered(), []);
});

test("Send restarts an idle worker left on an earlier Claude Code build, then delivers once to the worker the resume confirmed", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  const idle = { id: short, sessionId: id, kind: "background", pid: process.pid, status: "idle", state: "done" };
  writeFileSync(claudeAgents.list, JSON.stringify([idle]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  t.mock.method(console, "info", () => {});
  claudeAgents.ran();
  const send = async (text: string, fields: object = {}) => {
    const response = await post(`${path}/messages`, { text, requestId: randomUUID(), ...fields });
    return [response.status, await response.json()];
  };
  const delivered = () => daemon.requests.splice(0).map((line) => [line.short, line.text, line.nextTurn]);
  const restart = [{ cwd: process.cwd(), args: ["stop", short] }, { cwd: dir, args: ["--bg", "--resume", id] }];

  // Refused before delivery, so the old worker stops, the conversation resumes under its own id without the
  // message, and the message goes once to the resumed worker.
  daemon.answer({ ok: false, code: "ESKEW" }, { ok: true, op: "reply" });
  assert.deepEqual(await send("After the update."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), restart);
  assert.deepEqual(delivered(), [[short, "After the update.", true], [short, "After the update.", true]]);

  // The resumed worker is refused too: one restart only, and the draft stays.
  daemon.answer({ ok: false, code: "ESKEW" });
  const [status, { error }] = await send("Still refused.");
  assert.equal(status, 502);
  assert.match(error, /Even after the resume.*refuses.*Your draft is still here/);
  assert.deepEqual(claudeAgents.ran(), restart);
  assert.equal(delivered().length, 2);

  // A worker that starts a turn before the stop keeps its run.
  writeFileSync(claudeAgents.list, JSON.stringify([idle]));
  daemon.answer(() => { writeFileSync(claudeAgents.list, JSON.stringify([{ ...idle, status: "busy", state: "working" }])); return { ok: false, code: "ESKEW" }; });
  const [busy, { error: busyReason }] = await send("Not mid-turn.");
  assert.equal(busy, 502);
  assert.match(busyReason, /Send again when it is idle/);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.equal(delivered().length, 1);

  // Resume and send already resumed the worker: a refusal stops nothing and keeps the draft.
  writeFileSync(claudeAgents.list, "[]");
  daemon.answer({ ok: false, code: "ESKEW" });
  const [resumed, { error: resumedReason }] = await send("Resumed already.", { resume: true });
  assert.equal(resumed, 502);
  assert.match(resumedReason, /Even after the resume/);
  assert.deepEqual(claudeAgents.ran(), [restart[1]]);
  assert.equal(delivered().length, 1);
});

test("Resume runs a stopped Claude Code conversation under its own id without a message, and only a send delivers", async (t) => {
  const { dir, post, request } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  t.mock.method(console, "info", () => {});
  claudeAgents.ran();
  const snapshot = async () => (await (await request(path)).json()).session;
  assert.equal((await snapshot()).status, "stopped");

  for (const [response, status] of [
    [await post(`/api/conversations/codex/${id}/resume`, {}), 400],
    [await post(`/api/conversations/claude/${randomUUID()}/resume`, {}), 404],
    [await post(`${path}/resume`, {}, { "Sec-Fetch-Site": "cross-site" }), 403],
    [await request(`${path}/resume`, { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } }), 403],
  ] as const) assert.equal(response.status, status);
  assert.deepEqual(claudeAgents.ran(), []);

  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { ok: true });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.equal((await snapshot()).status, "idle");
  assert.equal(daemon.requests.length, 0);
  // A listed worker is left as it is.
  assert.equal((await post(`${path}/resume`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran(), []);

  daemon.answer({ ok: true, op: "reply" });
  assert.deepEqual(await (await post(`${path}/messages`, { text: "Go on.", requestId: randomUUID() })).json(), { status: "sent" });
  assert.deepEqual(daemon.requests.map((line) => [line.short, line.text]), [[short, "Go on."]]);

  // Listed with a process that is gone, it may still run, so Claude Code answers a resume with a copy. The copy, under
  // the conversation's name, is stopped at once.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", pid: 99_999_999, name: "orchestrator-a" }]));
  claudeAgents.ran();
  const copied = await post(`${path}/resume`, {});
  assert.equal(copied.status, 502);
  assert.match((await copied.json()).error, /stopped the copy.*Trying again is likely to do the same/);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args[0]), ["--bg", "stop"]);
  assert.deepEqual(JSON.parse(readFileSync(claudeAgents.list, "utf8")).map((agent: { id: string }) => agent.id), [short]);

  // A copy Claude Code does not stop stays listed, and the reason names it.
  writeFileSync(`${claudeAgents.list}.stop-fails`, "");
  t.after(() => unlinkSync(`${claudeAgents.list}.stop-fails`));
  const kept = await (await post(`${path}/resume`, {})).json();
  const copies = JSON.parse(readFileSync(claudeAgents.list, "utf8")).filter((agent: { id: string }) => agent.id !== short);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].name, "orchestrator-a");
  assert.match(kept.error, new RegExp(`started a copy \\(${copies[0].id}\\).*did not stop it: Could not stop`));
});

test("Claude Code's resume and stop run in a systemd scope of their own while the user's systemd runs, else as they are", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  // A stand-in systemd-run notes its arguments and runs the command after `--`. The user's systemd manager runs while
  // its socket is in the runtime folder the stand-in `claude` gives this test process.
  const bin = join(dir, "bin"), log = join(dir, "systemd-run.log"), manager = join(process.env.XDG_RUNTIME_DIR!, "systemd");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(join(bin, "systemd-run"), 0o755);
  mkdirSync(manager);
  writeFileSync(join(manager, "private"), "");
  const searchPath = process.env.PATH;
  process.env.PATH = `${bin}:${searchPath}`;
  t.after(() => { process.env.PATH = searchPath; rmSync(manager, { recursive: true, force: true }); });
  const scopes = () => {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    rmSync(log, { force: true });
    return text.split("\n").filter(Boolean);
  };
  const claude = claudeAgents.command.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const scope = (...args: string[]) => new RegExp(`^--user --scope --quiet --collect --unit=(coding-sessions-claude-\\d+-[0-9a-f]{8}) -- ${claude} ${args.join(" ")}$`);
  claudeAgents.ran();

  // A resume runs in the conversation's folder, in a scope of its own, and so does the daemon it may start.
  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { ok: true });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  const [resumed, ...more] = scopes();
  const resumeUnit = scope("--bg", "--resume", id).exec(resumed)?.[1];
  assert.ok(resumeUnit, resumed);
  assert.deepEqual(more, []);
  // Each command gets a scope of its own.
  assert.equal((await post(`${path}/stop`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", short]]);
  const [stopped] = scopes();
  const stopUnit = scope("stop", short).exec(stopped)?.[1];
  assert.ok(stopUnit, stopped);
  assert.notEqual(stopUnit, resumeUnit);

  // Without the manager, or without a runtime folder, there is no service to outlive: the command runs as it is.
  rmSync(manager, { recursive: true });
  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { ok: true });
  assert.deepEqual([claudeAgents.ran(), scopes()], [[{ cwd: dir, args: ["--bg", "--resume", id] }], []]);
  assert.equal((await post(`${path}/stop`, {})).status, 200);
  claudeAgents.ran();
  const runtime = process.env.XDG_RUNTIME_DIR;
  delete process.env.XDG_RUNTIME_DIR;
  t.after(() => { process.env.XDG_RUNTIME_DIR = runtime; });
  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { ok: true });
  assert.deepEqual([claudeAgents.ran(), scopes()], [[{ cwd: dir, args: ["--bg", "--resume", id] }], []]);
});

test("a stopped session whose folder is gone says so to a resume and a send, and nothing runs or stops", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: join(dir, "removed-worktree") })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const gone = "the folder this session ran in no longer exists, so it cannot go on.";
  assert.deepEqual(await (await post(`${path}/resume`, {})).json(), { error: `The conversation was not resumed: ${gone}` });
  assert.deepEqual(await (await post(`${path}/messages`, { text: "Go on.", resume: true, requestId: randomUUID() })).json(), { error: "This session cannot get messages now, because its folder was removed. Nothing was sent." });
  assert.deepEqual(claudeAgents.ran(), []);
});

test("Resume says why Claude Code's list failed, and starts nothing", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`, fails = `${claudeAgents.list}.fails`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => rmSync(fails, { force: true }));
  claudeAgents.ran();
  const list = "Claude Code's list of sessions (`claude agents --json`)";

  writeFileSync(fails, "Synthetic list failure.\n");
  const refused = await post(`${path}/resume`, {});
  assert.equal(refused.status, 502);
  assert.deepEqual(await refused.json(), { error: `The conversation was not resumed: ${list} exited with code 1: Synthetic list failure.` });
  writeFileSync(fails, "");
  assert.deepEqual(await (await post(`${path}/resume`, {})).json(),
    { error: `The conversation was not resumed: ${list} exited with code 1 and printed no reason.` });
  assert.deepEqual(claudeAgents.ran(), []);
  // A list that ran past its time, with the fields Node's execFile gave for its own timeout.
  assert.equal(claudeCode.listFailure({ killed: true, signal: "SIGTERM", code: null, message: "Command failed: claude agents --json\n" }),
    `${list} did not answer within 10 seconds`);
  assert.equal(claudeCode.listFailure({ killed: false, signal: "SIGKILL", code: null, message: "Command failed: claude agents --json\n" }),
    `${list} was ended by SIGKILL`);
  // A list that never ran keeps Node's own message.
  assert.equal(claudeCode.listFailure({ code: "ENOENT", message: "spawn claude ENOENT" }), "spawn claude ENOENT");
});

test("a list read begun while a Claude Code command runs is not kept past that command", async (t) => {
  const id = randomUUID(), short = id.slice(0, 8), hold = `${claudeAgents.list}.stop-hold`;
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: short, sessionId: id, pid: process.pid, status: "idle" }]));
  writeFileSync(hold, "");
  t.after(() => { rmSync(hold, { force: true }); writeFileSync(claudeAgents.list, "[]"); });
  claudeAgents.ran();
  const stopping = claudeCode.stop(claudeAgents.command, id);
  // Once `stop` has started, and while it is held before it removes the session, a reader asks: the list still shows
  // the session running.
  for (const end = Date.now() + 10_000; !claudeAgents.ran().some((call) => call.args[0] === "stop");) {
    assert.ok(Date.now() < end, "the stand-in `stop` did not start");
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.ok((await claudeCode.roster(claudeAgents.command)).has(id));
  rmSync(hold);
  await stopping;
  assert.equal((await claudeCode.roster(claudeAgents.command)).has(id), false);
});

// The app finds no stale record on a computer without a machine id, as Claude Code then cannot tell machines apart.
const machine = existsSync("/etc/machine-id") ? readFileSync("/etc/machine-id", "utf8").trim() : "";
test("a stale record from before a restart is offered for clearing, and only the user's confirmation removes it before resuming",
  { skip: !machine && "this computer has no /etc/machine-id" }, async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const version = claudeAgents.list + ".version";
  t.after(() => rmSync(version, { force: true }));
  const config = process.env.CLAUDE_CONFIG_DIR!, sessions = join(config, "sessions");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  t.mock.method(console, "info", () => {});
  mkdirSync(sessions, { recursive: true });
  const before = `linux:${machine}:pid:[1]`, pid = 99_999_998, key = `${pid}.${"a".repeat(64)}.key`;
  // A record of a process from before the computer's start, in another pid namespace, with its key file.
  const leave = (fields: object = {}, sessionId = id, at = pid) => {
    writeFileSync(join(sessions, `${at}.json`), JSON.stringify({ pid: at, sessionId, kind: "bg", startedAt: 1_000, pidDomain: before, ...fields }));
    writeFileSync(join(sessions, `${at}.${"a".repeat(64)}.key`), "synthetic");
  };
  const files = () => readdirSync(sessions).sort();
  const copyStopped = async (body: object = {}) => {
    const response = await post(`${path}/resume`, body);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /stopped the copy/);
    assert.deepEqual(claudeAgents.ran().map((call) => call.args[0]), ["--bg", "stop"]);
  };
  // Another conversation's stale record stays through all of this.
  leave({}, randomUUID(), 99_999_997);
  leave();
  claudeAgents.ran();

  // On a Claude Code version whose records were not read, Resume behaves as before.
  await copyStopped();
  assert.deepEqual(files(), [`99999997.${"a".repeat(64)}.key`, "99999997.json", key, `${pid}.json`]);

  // On a listed version, nothing starts: the answer offers to clear the record.
  writeFileSync(version, "2.1.335 (Claude Code)");
  const offered = await post(`${path}/resume`, {});
  assert.equal(offered.status, 409);
  const offer = await offered.json();
  assert.equal(offer.staleClaim, true);
  assert.match(offer.error, /record .* before the computer restarted.*nothing was started/);
  assert.deepEqual(claudeAgents.ran(), []);

  // A record that may belong to a running process is never offered: Resume behaves as before.
  const pidFile = join(sessions, `${pid}.json`), other = join(dir, "record.json");
  for (const [fields, arrange] of [
    [{ startedAt: Date.now() }], [{ pidDomain: "linux:another-machine:pid:[1]" }], [{ pid: 12 }],
    [{ pid: process.pid }, () => renameSync(pidFile, join(sessions, `${process.pid}.json`))],
    [{}, () => { renameSync(pidFile, other); symlinkSync(other, pidFile); }],
    [{}, () => linkSync(pidFile, other)],
  ] as [object, (() => void)?][]) {
    leave(fields);
    arrange?.();
    await copyStopped();
    for (const file of readdirSync(sessions)) if (file.startsWith(`${process.pid}.`)) rmSync(join(sessions, file));
    rmSync(pidFile, { force: true });
    rmSync(other, { force: true });
  }
  // Without a machine id (Claude Code then writes an empty machine part), no record is known to be from this machine.
  const readFile = fs.promises.readFile;
  const unreadable = t.mock.method(fs.promises, "readFile", ((file: unknown, ...rest: unknown[]) => file === "/etc/machine-id"
    ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })) : (readFile as Function)(file, ...rest)) as typeof readFile);
  // The app imports readFile by name, so the built-in module's exports are synced both ways.
  syncBuiltinESMExports();
  try {
    leave({ pidDomain: "linux::pid:[1]" });
    await copyStopped();
  } finally {
    unreadable.mock.restore();
    syncBuiltinESMExports();
  }
  leave();

  // Input is checked once, and a confirmation only goes with a resume.
  assert.equal((await post(`${path}/resume`, { clearStaleClaim: "yes" })).status, 400);
  assert.equal((await post(`${path}/messages`, { text: "No.", requestId: randomUUID(), clearStaleClaim: true })).status, 400);
  assert.deepEqual(claudeAgents.ran(), []);

  // The confirmation removes exactly that conversation's record and key, then resumes under its own id.
  assert.deepEqual(await (await post(`${path}/resume`, { clearStaleClaim: true })).json(), { ok: true });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(files(), [`99999997.${"a".repeat(64)}.key`, "99999997.json"]);

  // Resume and send: offered without starting anything or sending, then the confirmed retry resumes and delivers.
  writeFileSync(claudeAgents.list, "[]");
  leave();
  const requestId = randomUUID();
  const refused = await post(`${path}/messages`, { text: "After the restart.", requestId, resume: true });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).staleClaim, true);
  assert.deepEqual([claudeAgents.ran(), daemon.requests.length], [[], 0]);
  const sent = await post(`${path}/messages`, { text: "After the restart.", requestId, resume: true, clearStaleClaim: true });
  assert.deepEqual(await sent.json(), { status: "sent" });
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(daemon.requests.map((line) => line.text), ["After the restart."]);
  assert.ok(!existsSync(pidFile));

  // A model or effort change offers it too, and leaves the clearing to Resume.
  writeFileSync(claudeAgents.list, "[]");
  leave();
  const setting = await post(`${path}/settings`, { model: "opus" });
  assert.equal(setting.status, 409);
  assert.equal((await setting.json()).staleClaim, true);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.ok(existsSync(pidFile));
});

test("Resume and send looks again at a job listed without a process, resumes a parked one, and sends only to the worker it confirmed", async (t) => {
  const { dir, post } = await setup(t);
  const id = randomUUID(), short = id.slice(0, 8), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const config = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  t.mock.method(console, "info", () => {});
  const send = async (text: string, requestId = randomUUID()) => {
    const response = await post(`${path}/messages`, { text, requestId, resume: true });
    return [response.status, await response.json()];
  };
  const delivered = () => daemon.requests.splice(0).map((line) => [line.short, line.text]);
  const listed = (fields: object) => writeFileSync(claudeAgents.list,
    JSON.stringify([{ id: short, sessionId: id, kind: "background", status: "idle", ...fields }]));
  claudeAgents.ran();

  // Listed without a process id, the job may be starting: one more look finds its worker, and nothing is started.
  listed({ late: true });
  assert.deepEqual(await send("Wait for it."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual(delivered(), [[short, "Wait for it."]]);

  // The worker changed after the resume confirmed one: nothing is sent, and the draft's retry goes to the new one.
  listed({ pid: process.pid, nextPid: process.ppid });
  const requestId = randomUUID();
  const [changedStatus, changed] = await send("Only to the confirmed worker.", requestId);
  assert.equal(changedStatus, 502);
  assert.match(changed.error, /worker .*changed/);
  assert.deepEqual(delivered(), []);
  assert.deepEqual(await send("Only to the confirmed worker.", requestId), [200, { status: "sent" }]);
  assert.deepEqual(delivered(), [[short, "Only to the confirmed worker."]]);

  // A resume that exits with an error is not confirmed, even when it printed the conversation's id.
  writeFileSync(claudeAgents.list, "[]");
  writeFileSync(join(dir, "bg-fails"), "");
  const [failedStatus, failed] = await send("Not after a failed resume.");
  assert.equal(failedStatus, 502);
  assert.match(failed.error, /exited with an error/);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(delivered(), []);
  // A copy that printed its id before a failed exit is still stopped.
  listed({ pid: 99_999_999 });
  assert.match((await send("Not to a failed copy."))[1].error, /stopped the copy/);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args[0]), ["--bg", "stop"]);
  assert.deepEqual(JSON.parse(readFileSync(claudeAgents.list, "utf8")).map((agent: { id: string }) => agent.id), [short]);
  assert.deepEqual(delivered(), []);
  unlinkSync(join(dir, "bg-fails"));

  // Still without a process id on the second look, as Claude Code lists a stopped job: it is parked, so it resumes.
  writeFileSync(claudeAgents.list, JSON.stringify([{ id: short, sessionId: id, kind: "background", state: "blocked",
    startedAt: Date.now() - 86_400_000 }]));
  assert.deepEqual(await send("Wake the parked job."), [200, { status: "sent" }]);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: dir, args: ["--bg", "--resume", id] }]);
  assert.deepEqual(delivered(), [[short, "Wake the parked job."]]);
});

test("a running Claude Code conversation shows the name other sessions reach it by, and the other running sessions under it", async (t) => {
  const { dir, post, request } = await setup(t);
  const id = randomUUID(), path = `/api/conversations/claude/${id}`;
  transcript(dir, "claude", id, claudeLines.map((line) => ({ ...line, cwd: dir })));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 }); // past the list's cache window
  const listed = (...entries: object[]) => { writeFileSync(claudeAgents.list, JSON.stringify(entries)); t.mock.timers.tick(5_000); };
  const running = (sessionId: string, fields: object = {}) => ({ id: sessionId.slice(0, 8), sessionId, kind: "background",
    pid: process.pid, status: "idle", state: "done", name: "orchestrator-a", ...fields });
  const snapshot = async () => (await (await request(path)).json()).session;

  // Stopped, Claude Code lists no name for it.
  listed();
  const stopped = await snapshot();
  assert.deepEqual([stopped.claudeName, stopped.namesakes], [undefined, undefined]);

  // Running alone, its listed name shows, bounded, and a rename in this app changes only the title.
  // A name over 200 characters shows cut, and another name sharing its first 200 characters is not the same name.
  listed(running(id, { name: "x".repeat(300) }), running(randomUUID(), { name: "x".repeat(250) }));
  const long = await snapshot();
  assert.deepEqual([long.claudeName, long.namesakes], [`${"x".repeat(199)}…`, undefined]);
  listed(running(id));
  assert.equal((await post(`${path}/rename`, { title: "Plan review" })).status, 200);
  const renamed = await snapshot();
  assert.deepEqual([renamed.title, renamed.claudeName, renamed.namesakes], ["Plan review", "orchestrator-a", undefined]);

  // Other running sessions under the same name are its namesakes; a session under another name is not.
  const busy = randomUUID(), inTerminal = randomUUID(), unrelated = randomUUID();
  listed(running(id), running(busy, { status: "busy", state: "working" }), running(inTerminal, { kind: "interactive" }),
    running(unrelated, { name: "orchestrator-b" }));
  assert.deepEqual((await snapshot()).namesakes,
    [{ id: busy, status: "running", terminal: false }, { id: inTerminal, status: "idle", terminal: true }]);

  // A background namesake stops through its own conversation's Stop; one in a terminal is stopped there.
  claudeAgents.ran();
  assert.equal((await post(`/api/conversations/claude/${busy}/stop`, {})).status, 200);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [["stop", busy.slice(0, 8)]]);
  const terminalStop = await post(`/api/conversations/claude/${inTerminal}/stop`, {});
  assert.equal(terminalStop.status, 502);
  assert.match((await terminalStop.json()).error, /stop it there/);
  assert.deepEqual(claudeAgents.ran(), []);
  assert.deepEqual((await snapshot()).namesakes, [{ id: inTerminal, status: "idle", terminal: true }]);
});

test("a followed conversation's watches start in order, report its changes and stop when another is followed", {
  skip: process.platform !== "linux" && "saved job settings use the format read on Linux",
  timeout: 10_000,
}, async (t) => {
  const { dir } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 }); // past the version cache
  const a = randomUUID(), b = randomUUID(), jobFolder = join(dir, "claude/jobs", a.slice(0, 8)), state = join(jobFolder, "state.json");
  // A saved background job for a, whose saved model and effort are watched; b has none.
  mkdirSync(jobFolder, { recursive: true });
  writeFileSync(state, JSON.stringify({ sessionId: a, template: "bg", respawnFlags: ["--model=opus"] }));
  const named = new Map([[jobFolder, "saved a"], [transcript(dir, "claude", a, claudeLines), "claude a"], [transcript(dir, "claude", b, claudeLines), "claude b"]]);
  // Each watch notes its start, and its stop takes it away. A file watch's change is a write of its file.
  const started: string[] = [], watching = new Set<string>(), changes: (() => void)[] = [];
  const watchFile = fs.watch;
  const watched = t.mock.method(fs, "watch", ((path: string, listener: (event: string, file: string) => void) => {
    const name = named.get(path);
    if (!name) return (watchFile as Function)(path, listener);
    started.push(name);
    watching.add(name);
    changes.push(() => listener("change", name.startsWith("saved") ? "state.json" : path));
    return { on() { return this; }, close() { watching.delete(name); } };
  }) as unknown as typeof fs.watch);
  // The app imports watch by name, so the built-in module's exports are synced both ways.
  syncBuiltinESMExports();
  t.after(() => { watched.mock.restore(); syncBuiltinESMExports(); });
  const permissions = { held: () => undefined, watch: (id: string, onChange: () => void) => {
    const name = `live claude ${id === a ? "a" : "b"}`;
    started.push(name);
    watching.add(name);
    changes.push(onChange);
    return () => { watching.delete(name); };
  } };
  const claude = createClaudeConversations(claudeAgents.command, join(dir, "data", "claude-attachments"), noQuestions, { get: () => undefined, set: () => {} }, permissions, join(dir, "data", "assistant"));
  let changed = 0;
  const following = createFollow(({ id }: { agent: string; id: string }, onChange) => claude.watch(id, onChange), () => { changed++; });
  await following.follow({ agent: "claude", id: a });
  // A Claude Code conversation's saved settings and held permission request are watched before its transcript, whose
  // watch reports once as it starts.
  assert.deepEqual(started, ["saved a", "live claude a", "claude a"]);
  assert.deepEqual([...watching], ["saved a", "live claude a", "claude a"]);
  assert.equal(changed, 1);
  changed = 0;
  writeFileSync(state, JSON.stringify({ sessionId: a, template: "bg", respawnFlags: ["--model=sonnet"] }));
  for (const change of changes) change();
  for (const deadline = performance.now() + 5_000; changed < 3;) {
    assert.ok(performance.now() < deadline, "a watch did not report its change");
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(changed, 3);
  // Another conversation without a saved job has its held permission request watched, then its transcript.
  await following.follow({ agent: "claude", id: b });
  assert.deepEqual(started.slice(3), ["live claude b", "claude b"]);
  assert.deepEqual([...watching], ["live claude b", "claude b"]);
  await following.follow();
  assert.deepEqual([...watching], []);
});

test("a quiet look keeps nothing of what Claude Code says of a reply, and answers as the others do", async (t) => {
  const { dir } = await setup(t), id = randomUUID(), kept: string[] = [], questions = { mayAsk: () => true, of: (_: string, __: unknown, { said }: { said?: boolean } = {}) => said ? { asking: true } : {} } as any;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 }); // past an earlier read of the list
  transcript(dir, "claude", id, claudeLines, Date.now() - 60_000);
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: id.slice(0, 8), sessionId: id, pid: process.pid, status: "idle", state: "blocked" }]));
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const claude = createClaudeConversations(claudeAgents.command, join(dir, "data", "claude-attachments"), questions, { get: () => undefined, set: (_, id) => { kept.push(id); } }, { held: () => undefined, watch: () => () => {} }, join(dir, "data", "assistant"));
  const look = async (quiet: boolean) => [(await claude.words(id, quiet))!.listed, (await (await claude.candidates(quiet)).candidates[0]!.look(() => true))!.row].map(({ activity }) => activity.asking);
  assert.deepEqual([await look(true), kept.length], [[true, true], 0]);
  assert.deepEqual([await look(false), kept.length], [[true, true], 2]);
});
