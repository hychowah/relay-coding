import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_REQUEST } from "../src/relay.ts";
import { DraftStore } from "../src/store.ts";
import { claudeAgents, gitTarget, hapiSettings, secrets, setup } from "./fixture.ts";

test("lists targets without folders, and a draft is stored without contacting hapi", async (t) => {
  const { hapi, call, draft, screen } = await setup(t);
  const { targets: listed } = (await call("sessions.targets", {})).result.data;
  assert.deepEqual(listed, [
    { id: "notes", name: "Notes site", description: "Synthetic notes repository.", agents: ["claude", "codex"] },
    { id: "planner", name: "Planner", description: "Plan-only target.", agents: ["claude"] },
  ]);
  const created = await draft({ agent: "codex", title: "<b>Add paper</b>" });
  assert.equal(created.status, "draft");
  assert.equal(created.agent, "codex");
  assert.deepEqual(created.presentation, { viewId: "draft", state: { draftId: created.draftId } });
  const shown = await screen(created.draftId);
  assert.deepEqual([shown.title, shown.request, shown.permissionMode], ["<b>Add paper</b>", "Add the paper at https://example.org/paper.", "default"]);

  assert.match((await call("sessions.draft", { targetId: "missing", request: "x" })).message, /Unknown targetId/);
  assert.match((await call("sessions.draft", { targetId: "planner", agent: "codex", request: "x" })).message, /allows claude/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x".repeat(MAX_REQUEST + 1) })).message, /at most/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x", title: "t".repeat(121) })).message, /at most 120/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "  " })).message, /non-blank/);
  assert.match((await call("sessions.draft", { targetId: "notes", request: "x", directory: "/tmp" })).message, /Unknown arguments: directory/);
  assert.equal(hapi.calls.length, 0);
});

test("Start creates one session with the configured folder and mode, and sends the edited text", async (t) => {
  const { hapi, draft, status, screen, action } = await setup(t);
  const { draftId } = await draft();
  const edited = "Add the paper at https://example.org/paper.\n\nFollow the repository rules. ";
  const [first, second] = await Promise.all([action(draftId, "start", { text: edited }), action(draftId, "start", { text: "other" })]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);

  assert.deepEqual(hapi.calls.map((c) => c.path), ["/api/auth", "/api/machines/machine-from-settings/spawn", "/api/sessions/session-1/messages"]);
  assert.deepEqual(hapi.calls[0].body, { accessToken: hapiSettings.cliApiToken });
  assert.deepEqual(hapi.calls[1].body, { directory: "/srv/example/notes", agent: "codex", permissionMode: "default" });
  assert.deepEqual(hapi.calls[2].body, { text: edited });
  assert.ok(hapi.calls.slice(1).every((c) => c.auth === "Bearer jwt-1"));

  // The agent learns that it started, but not where; the user's screen shows the session.
  const reported = await status(draftId);
  assert.equal(reported.status, "started");
  assert.ok(reported.startedAt);
  assert.ok(!("sessionId" in reported) && !("hapiUrl" in reported));
  const shown = await screen(draftId);
  assert.deepEqual([shown.sessionId, shown.hapiUrl], ["session-1", "https://hapi.test/sessions/session-1"]);
  assert.equal((await action(draftId, "start", { text: edited })).status, 409);
});

test("Start and Discard are refused unless they come from this app's own screen", async (t) => {
  const { hapi, draft, status, action, request } = await setup(t);
  const { draftId } = await draft();
  const refused = [
    action(draftId, "start", { text: "x" }, { "Sec-Fetch-Site": "cross-site" }),
    action(draftId, "discard", {}, { "Sec-Fetch-Site": "same-site" }),
    action(draftId, "start", { text: "x" }, { "Content-Type": "text/plain" }),
    // What a cross-site HTML form can send.
    request(`/api/drafts/${draftId}/start`, { method: "POST", body: "text=x", headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
  ];
  for (const response of await Promise.all(refused)) assert.equal(response.status, 403);
  assert.equal((await status(draftId)).status, "draft");
  assert.equal(hapi.calls.length, 0);

  assert.equal((await action(draftId, "discard")).status, 200);
  assert.equal((await status(draftId)).status, "discarded");
  assert.equal((await action(draftId, "start", { text: "x" })).status, 409);
  assert.equal(hapi.calls.length, 0);
});

test("Start outcomes: a clear refusal keeps the draft, an unclear answer or unsent request fails plainly", async (t) => {
  const { hapi, draft, status, screen, action, dataFile, settingsFile, seen } = await setup(t);
  const refusedBy = async (behaviour: Partial<typeof hapi.behaviour>, pattern: RegExp) => {
    Object.assign(hapi.behaviour, behaviour);
    const { draftId } = await draft();
    const response = await action(draftId, "start", { text: "x" });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, pattern);
    assert.equal((await status(draftId)).status, "draft");
  };
  // The settings file is read at sign-in, which is kept until hapi refuses it.
  writeFileSync(settingsFile, JSON.stringify({ ...hapiSettings, machineId: "" }));
  await refusedBy({}, /settings file has no machineId/);
  writeFileSync(settingsFile, JSON.stringify(hapiSettings));
  await refusedBy({ spawnStatus: 503, spawn: { error: "Not connected" } }, /Not connected.*HTTP 503.*press Start again/);
  await refusedBy({ spawnStatus: 200, spawn: { type: "error", message: "Agent unavailable", childStarted: false } }, /Agent unavailable/);

  hapi.behaviour.spawn = { type: "error", message: "RPC timed out" };
  const unclear = await draft();
  await action(unclear.draftId, "start", { text: "x" });
  const unclearStatus = await status(unclear.draftId);
  assert.equal(unclearStatus.status, "failed");
  assert.match(unclearStatus.reason, /RPC timed out.*may or may not have been created/);

  Object.assign(hapi.behaviour, { spawn: { type: "success", sessionId: "session-2" }, messageStatus: 409 });
  const half = await draft();
  await action(half.draftId, "start", { text: "x" });
  const halfStatus = await status(half.draftId);
  assert.equal(halfStatus.status, "failed");
  assert.match(halfStatus.reason, /session was created, but the request was not sent/);
  assert.ok(!("sessionId" in halfStatus));
  assert.equal((await screen(half.draftId)).sessionId, "session-2");

  // Nothing from hapi's settings file, apart from the machine id hapi itself reports, is shown or stored.
  for (const text of [...seen, readFileSync(dataFile, "utf8")])
    for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test("a draft left starting by a stop is reported as failed when the store reopens", async (t) => {
  const { draft, dir, dataFile } = await setup(t);
  const { draftId } = await draft();
  writeFileSync(dataFile, readFileSync(dataFile, "utf8").replace('"status": "draft"', '"status": "starting"'));
  const reopened = new DraftStore(join(dir, "data")).get(draftId)!;
  assert.equal(reopened.status, "failed");
  assert.match(reopened.reason!, /may or may not have been created/);
});

test("a new session from + starts in an existing worktree, with the same outcomes as a draft's Start", async (t) => {
  const { hapi, post, request, dataFile } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex"], permissionMode: "read-only" }]);
  const workspace = await (await request("/api/workspaces/repo", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.equal(workspace.permissionMode, "read-only");
  const [main, fix] = workspace.worktrees;
  assert.deepEqual([main.branch, fix.branch], ["main", "fix-x"]);

  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "codex", worktree: fix.folder, text: "Fix x.", ...fields });
  const started = await create();
  assert.deepEqual([started.status, await started.json()], [200, { sessionId: "session-1" }]);
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn") || c.path.endsWith("/messages")).map((c) => c.body),
    [{ directory: fix.folder, agent: "codex", permissionMode: "read-only" }, { text: "Fix x." }]);

  // The form can override the workspace mode for this session.
  await create({ model: "gpt-5-codex", effort: "high", permissionMode: "yolo" });
  assert.deepEqual(hapi.calls.filter((c) => c.path.endsWith("/spawn")).at(-1)!.body,
    { directory: fix.folder, agent: "codex", permissionMode: "yolo", model: "gpt-5-codex", modelReasoningEffort: "high" });
  // The form's lists: Claude's presets and permission modes, and the machine's Codex models with each one's efforts, or only Default.
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const claudeChoices = await choices("claude");
  assert.ok(claudeChoices.models.some((model: { id: string }) => model.id === "opus") && claudeChoices.efforts.includes("max"));
  assert.ok(claudeChoices.permissionMode === "auto" && claudeChoices.permissionModes.some((mode: { id: string }) => mode.id === "plan"));
  const { permissionModes, ...codexModels } = await choices("codex");
  assert.ok(permissionModes.some((mode: { id: string }) => mode.id === "read-only"));
  assert.ok(permissionModes.some((mode: { id: string }) => mode.id === "yolo"));
  assert.deepEqual(codexModels, { models: [{ id: "gpt-5-mini", label: "GPT-5 Mini", efforts: ["low"] },
    { id: "gpt-5-codex", label: "GPT-5 Codex", efforts: ["low", "high"] }], efforts: ["low", "high"] });
  hapi.behaviour.machineModelsStatus = 503;
  assert.deepEqual(await choices("codex"), { models: [], efforts: [], permissionModes });

  // Created but not sent: the session opens with the reason. Refused: nothing opens, and the reason shows.
  hapi.behaviour.messageStatus = 409;
  const unsent = await (await create()).json();
  assert.equal(unsent.sessionId, "session-1");
  assert.match(unsent.error, /created, but the request was not sent/);
  Object.assign(hapi.behaviour, { spawnStatus: 503, spawn: { error: "Not connected" } });
  const refused = await create();
  assert.equal(refused.status, 502);
  assert.deepEqual(Object.keys(await refused.json()), ["error"]);
  assert.throws(() => readFileSync(dataFile, "utf8"), "+ keeps no draft record");

  const spawns = () => hapi.calls.filter((c) => c.path.endsWith("/spawn")).length;
  const before = spawns();
  claudeAgents.ran();
  for (const bad of [{ worktree: "/srv/example/elsewhere" }, { agent: "gemini" }, { targetId: "missing" }, { text: " " }, { model: " " }, { effort: 1 },
    { permissionMode: "auto" }, { agent: "claude", permissionMode: "default" }, { agent: "claude", worktree: "/srv/example/elsewhere" },
    { name: "orchestrator-a" }])
    assert.equal((await create(bad)).status, 400);
  assert.equal(spawns(), before);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("Claude Code starts its own background session in the folder, always with an explicit permission mode", async (t) => {
  const { hapi, post, dir, draft, action, screen } = await setup(t, (dir) => [{ ...gitTarget(dir), directory: join(dir, "repo") + "/" },
    { id: "plain", name: "Plain", description: "A target in a mode Claude Code does not have.", directory: dir, agents: ["claude"], permissionMode: "default" }]);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const fix = join(dir, "repo-fix-x");
  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "claude", worktree: fix, text: "Fix x.", ...fields });
  // From +: auto unless the form chose another mode, and the chosen model and effort; the answer opens its conversation.
  const started = await create({ model: "opus", effort: "max" });
  const conversationId = JSON.parse(readFileSync(claudeAgents.list, "utf8"))[0].sessionId;
  assert.deepEqual([started.status, await started.json(), claudeAgents.ran()], [200, { agent: "claude", id: conversationId },
    [{ cwd: fix, args: ["--bg", "--permission-mode", "auto", "--model", "opus", "--effort", "max", "Fix x."] }]]);
  await create({ permissionMode: "plan" });
  assert.deepEqual(claudeAgents.ran()[0].args, ["--bg", "--permission-mode", "plan", "Fix x."]);
  // A name from + becomes Claude Code's name for the session, trimmed; one led by a dash stays the option's value.
  await create({ name: " orchestrator-a " });
  assert.deepEqual(claudeAgents.ran()[0].args, ["--bg", "--permission-mode", "auto", "--name", "orchestrator-a", "Fix x."]);
  assert.equal(JSON.parse(readFileSync(claudeAgents.list, "utf8")).at(-1).name, "orchestrator-a");
  await create({ name: "-dash-led" });
  assert.deepEqual(claudeAgents.ran()[0].args, ["--bg", "--permission-mode", "auto", "--name", "-dash-led", "Fix x."]);
  for (const name of [" ", "two\nlines", "x".repeat(201), "clear\u001b[2J", 7]) {
    const refused = await create({ name });
    assert.deepEqual([refused.status, (await refused.json()).error], [400, "Enter a single-line name of up to 200 characters."]);
  }
  assert.deepEqual(claudeAgents.ran(), []);

  // A new session that joins Claude Code's list only at the next look still opens.
  writeFileSync(join(fix, "listed-late"), "");
  const late = await create();
  const lateId = JSON.parse(readFileSync(claudeAgents.list, "utf8")).at(-1).sessionId;
  assert.deepEqual([late.status, await late.json()], [200, { agent: "claude", id: lateId }]);
  rmSync(join(fix, "listed-late"));
  claudeAgents.ran();

  // A linked worktree's trust decision covers the root Claude names. The first attempt grants nothing.
  const repo = join(dir, "repo");
  const sessionCount = () => JSON.parse(readFileSync(claudeAgents.list, "utf8")).length;
  const before = sessionCount();
  writeFileSync(join(fix, "untrusted"), repo);
  const refused = await create();
  const offer = await refused.json();
  assert.equal(refused.status, 502);
  assert.equal(offer.trustDirectory, repo);
  assert.match(offer.error, /Workspace not trusted/);
  assert.equal((await create({ trustDirectory: fix })).status, 502);
  writeFileSync(join(fix, "trust-unconfirmed"), "");
  assert.equal((await create({ trustDirectory: repo })).status, 502);
  assert.equal(sessionCount(), before);
  assert.ok(existsSync(join(fix, "untrusted")));
  rmSync(join(fix, "trust-unconfirmed"));
  claudeAgents.ran();
  assert.equal((await create({ trustDirectory: repo, text: "-edited request", permissionMode: "plan" })).status, 200);
  assert.equal(sessionCount(), before + 1);
  assert.deepEqual(claudeAgents.ran(), [{ cwd: fix, args: ["--bg", "--permission-mode", "plan", "--", "-edited request"] }]);

  // If the CLI cannot report a trust scope, keep its terminal instructions and the editable draft.
  writeFileSync(join(repo, "untrusted"), "");
  writeFileSync(join(repo, "trust-unsupported"), "");
  const pending = await draft({ targetId: "repo", agent: "claude" });
  const retryDraft = (fields = {}) => action(pending.draftId, "start", { text: "Edited draft.", ...fields });
  const fallback = await (await retryDraft()).json();
  assert.match(fallback.error, /accept the trust prompt/);
  assert.equal(fallback.trustDirectory, undefined);
  assert.equal(fallback.draft.status, "draft");
  rmSync(join(repo, "trust-unsupported"));
  const prompted = await (await retryDraft()).json();
  assert.equal(prompted.trustDirectory, repo);
  assert.equal(prompted.draft.request, "Edited draft.");
  assert.equal((await (await retryDraft({ trustDirectory: repo })).json()).draft.status, "started");
  assert.equal((await retryDraft({ trustDirectory: repo })).status, 409);
  claudeAgents.ran();

  // A draft starts in its target's folder, named by its title, in its target's mode when Claude Code has it, else auto.
  for (const [targetId, mode, folder] of [["repo", "acceptEdits", join(dir, "repo")], ["plain", "auto", dir]]) {
    const { draftId } = await draft({ targetId, agent: "claude", title: "Fix it" });
    assert.equal((await action(draftId, "start", { text: "Fix it." })).status, 200);
    assert.deepEqual(claudeAgents.ran(), [{ cwd: folder, args: ["--bg", "--permission-mode", mode, "--name", "Fix it", "Fix it."] }]);
    const shown = await screen(draftId);
    assert.deepEqual([shown.status, shown.permissionMode, shown.conversation.agent, shown.sessionId], ["started", mode, "claude", undefined]);
  }
  assert.equal(hapi.calls.length, 0);
});
