import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ATTACHMENT_LIMITS as attachmentLimits } from "../src/attachments.ts";
import { MAX_REQUEST } from "../src/relay.ts";
import { DraftStore } from "../src/store.ts";
import { at, claudeAgents, gitTarget, setup } from "./fixture.ts";
import { StandInError } from "./codex-stand-in.ts";

test("lists targets without folders, and a draft is stored without starting anything", async (t) => {
  const { codex, call, draft, screen } = await setup(t);
  claudeAgents.ran();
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
  assert.deepEqual([codex.calls, claudeAgents.ran()], [[], []]);
});

test("Start creates one Codex conversation in the configured folder and mode, and sends the edited text", async (t) => {
  const { codex, draft, status, screen, action } = await setup(t);
  const { draftId } = await draft();
  const edited = "Add the paper at https://example.org/paper.\n\nFollow the repository rules. ";
  const [first, second] = await Promise.all([action(draftId, "start", { text: edited }), action(draftId, "start", { text: "other" })]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);

  const sent = (method: string) => codex.calls.filter((call) => call.method === method).map((call) => call.params);
  assert.deepEqual(sent("thread/start"), [{ cwd: "/srv/example/notes", approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" }]);
  assert.deepEqual(sent("turn/start"), [{ threadId: "019f0000-0000-7000-8000-00000000c0de", input: [{ type: "text", text: edited, text_elements: [] }] }]);

  // The agent learns that it started, but not where; the user's screen shows the conversation.
  const reported = await status(draftId);
  assert.equal(reported.status, "started");
  assert.ok(reported.startedAt);
  assert.ok(!("sessionId" in reported) && !("conversation" in reported));
  const shown = await screen(draftId);
  assert.deepEqual(shown.conversation, { agent: "codex", id: "019f0000-0000-7000-8000-00000000c0de" });
  assert.equal((await action(draftId, "start", { text: edited })).status, 409);
});

test("Start and Discard are refused unless they come from this app's own screen", async (t) => {
  const { codex, draft, status, action, request } = await setup(t);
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
  assert.deepEqual(codex.calls, []);

  assert.equal((await action(draftId, "discard")).status, 200);
  assert.equal((await status(draftId)).status, "discarded");
  assert.equal((await action(draftId, "start", { text: "x" })).status, 409);
  assert.deepEqual(codex.calls, []);
});

test("Start outcomes: a clear refusal keeps the draft, an unclear answer fails plainly", async (t) => {
  const { codex, draft, status, action } = await setup(t);
  const refusedBy = async (pattern: RegExp) => {
    const { draftId } = await draft();
    const response = await action(draftId, "start", { text: "x" });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, pattern);
    assert.equal((await status(draftId)).status, "draft");
  };
  codex.answers["thread/start"] = () => { throw new StandInError("model not available"); };
  await refusedBy(/not created: model not available.*press Start again/);
  // Codex writes nothing of a conversation until its first turn, so a refused first message leaves nothing either.
  codex.answers["thread/start"] = () => ({ thread: { id: "019f0000-0000-7000-8000-00000000c0de" } });
  codex.answers["turn/start"] = () => { throw new StandInError("input too long"); };
  await refusedBy(/input too long/);

  codex.answers["turn/start"] = () => { throw "close"; };
  const unclear = await draft();
  await action(unclear.draftId, "start", { text: "x" });
  const unclearStatus = await status(unclear.draftId);
  assert.equal(unclearStatus.status, "failed");
  assert.match(unclearStatus.reason, /Codex's answer was unclear.*may or may not have been created/);
});

test("a draft left starting by a stop is reported as failed when the store reopens", async (t) => {
  const { draft, dir, dataFile } = await setup(t);
  const { draftId } = await draft();
  writeFileSync(dataFile, readFileSync(dataFile, "utf8").replace('"status": "draft"', '"status": "starting"'));
  const reopened = new DraftStore(join(dir, "data")).get(draftId)!;
  assert.equal(reopened.status, "failed");
  assert.match(reopened.reason!, /may or may not have been created/);
});

test("a draft an earlier build started in hapi shows as started, with no session to open", async (t) => {
  const draftId = "0b9c3f9e-7d55-4a43-9c51-2f3e0c6a1d10";
  // setup() asks for its extra targets before it opens the draft store, so the drafts file is in place by then.
  const { screen } = await setup(t, (dir) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "drafts.json"), JSON.stringify([{ id: draftId, targetId: "notes", agent: "claude", title: "Fix it",
      request: "Fix it.", status: "started", createdAt: at(0), startedAt: at(1), sessionId: "hapi-session-1" }]));
    return [];
  });
  const shown = await screen(draftId);
  assert.equal(shown.status, "started");
  assert.ok(!("sessionId" in shown) && !("conversation" in shown));
});

test("a new session from + starts in an existing worktree, with the same outcomes as a draft's Start", async (t) => {
  const { codex, post, request, dataFile } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex"], permissionMode: "read-only" }]);
  const workspace = await (await request("/api/workspaces/repo", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.equal(workspace.permissionMode, "read-only");
  const [main, fix] = workspace.worktrees;
  assert.deepEqual([main.branch, fix.branch], ["main", "fix-x"]);

  const sent = (method: string) => codex.calls.filter((call) => call.method === method).map((call) => call.params);
  const create = (fields: object = {}) => post("/api/sessions", { targetId: "repo", agent: "codex", worktree: fix.folder, text: "Fix x.", ...fields });
  const started = await create();
  assert.deepEqual([started.status, await started.json()], [200, { agent: "codex", id: "019f0000-0000-7000-8000-00000000c0de" }]);
  assert.deepEqual(sent("thread/start"), [{ cwd: fix.folder, approvalPolicy: "never", sandbox: "read-only", approvalsReviewer: "user" }]);
  assert.deepEqual(sent("turn/start").map((params) => params.input[0].text), ["Fix x."]);

  // A Start that did not show the title prompt cannot cause a sample.
  codex.notify("item/completed", { threadId: sent("turn/start")[0].threadId, turnId: "turn-1", item: { type: "userMessage" } });
  // The form can override the workspace mode for this session.
  await create({ model: "gpt-5-codex", effort: "high", permissionMode: "yolo" });
  assert.deepEqual(sent("thread/sample"), []);
  assert.deepEqual(sent("thread/start").at(-1), { cwd: fix.folder, model: "gpt-5-codex", approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" });
  assert.equal(sent("turn/start").at(-1)!.effort, "high");
  // The form's lists: Claude's presets and permission modes, and Codex's models with each one's efforts.
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const claudeChoices = await choices("claude");
  assert.ok(claudeChoices.models.some((model: { id: string }) => model.id === "opus") && claudeChoices.efforts.includes("max"));
  assert.ok(claudeChoices.permissionMode === "auto" && claudeChoices.permissionModes.some((mode: { id: string }) => mode.id === "plan"));
  const { permissionModes, titlePrompt, ...codexModels } = await choices("codex");
  assert.match(titlePrompt, /short title/);
  assert.equal((await create({ titlePrompt: "Use another prompt" })).status, 400);
  assert.equal((await create({ agent: "claude", titlePrompt })).status, 400);
  assert.deepEqual(permissionModes, [{ id: "default", label: "Default" }, { id: "read-only", label: "Read Only" }, { id: "autoReview", label: "Auto" },
    { id: "yolo", label: "Yolo (full access)", skipsApprovals: true }]);
  assert.deepEqual(codexModels, { models: [{ id: "gpt-5-mini", label: "GPT-5 Mini", efforts: ["low"] },
    { id: "gpt-5-codex", label: "GPT-5 Codex", efforts: ["low", "high"] }], efforts: ["low", "high"],
    attachmentLimits, last: { model: "gpt-5-codex", effort: "high" } });

  // Refused: nothing opens, and the reason shows.
  codex.answers["thread/start"] = () => { throw new StandInError("Not connected"); };
  const refused = await create();
  assert.equal(refused.status, 502);
  assert.deepEqual(Object.keys(await refused.json()), ["error"]);
  assert.throws(() => readFileSync(dataFile, "utf8"), "+ keeps no draft record");

  const starts = () => sent("thread/start").length;
  const before = starts();
  claudeAgents.ran();
  for (const bad of [{ worktree: "/srv/example/elsewhere" }, { agent: "gemini" }, { targetId: "missing" }, { text: " " }, { model: " " }, { effort: 1 },
    { permissionMode: "auto" }, { agent: "claude", permissionMode: "default" }, { agent: "claude", worktree: "/srv/example/elsewhere" },
    { name: "orchestrator-a" }])
    assert.equal((await create(bad)).status, 400);
  assert.equal(starts(), before);
  assert.deepEqual(claudeAgents.ran(), []);
});

test("+ gives the first message its files as each agent's send does", async (t) => {
  const { codex, post, request, dir } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex", "antigravity"] }]);
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const fix = join(dir, "repo-fix-x"), data = join(dir, "data");
  const create = (fields: object) => post("/api/sessions", { targetId: "repo", worktree: fix, text: "Fix x.", ...fields });
  const notes = { filename: "notes.txt", mimeType: "text/plain", content: Buffer.from("hello").toString("base64") };
  const picture = { filename: "shot.png", mimeType: "image/png", content: Buffer.from("png").toString("base64") };
  const staged = (agent: string) => existsSync(join(data, `${agent}-attachments`)) ? readdirSync(join(data, `${agent}-attachments`)) : [];

  // The + form's Attach takes the composer's limits.
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual((await choices("antigravity")).attachmentLimits, (await choices("claude")).attachmentLimits);

  // Claude Code: the staged files' references, then the request, as the one prompt of its start.
  const claude = await create({ agent: "claude", files: [notes] });
  assert.equal(claude.status, 200);
  const [folder] = staged("claude");
  const path = join(data, "claude-attachments", folder!, "attachment.txt");
  assert.deepEqual(claudeAgents.ran().map((run) => run.args.at(-1)), [`Attached file "notes.txt"\nRead the attached file at @"${path}"\n\nFix x.`]);
  assert.equal(readFileSync(path, "utf8"), "hello");
  // A start Claude Code refused (here, for trust) leaves no files behind; the screen still holds them for the next Start.
  writeFileSync(join(fix, "untrusted"), join(dir, "repo"));
  const untrusted = await create({ agent: "claude", files: [notes] });
  assert.equal((await untrusted.json()).trustDirectory !== undefined, true);
  assert.deepEqual(staged("claude"), [folder]);
  rmSync(join(fix, "untrusted"));
  claudeAgents.ran();

  // Codex: the paths before the request in the first turn, and a picture also as an image.
  const sent = (method: string) => codex.calls.filter((call) => call.method === method).map((call) => call.params);
  assert.equal((await create({ agent: "codex", files: [notes, picture] })).status, 200);
  const [input] = sent("turn/start").map((params) => params.input);
  assert.match(input[0].text, /^Attached file "notes.txt" at ".+"\nAttached file "shot.png" at ".+"\n\nFix x\.$/);
  assert.deepEqual(input.slice(1).map((part: { type: string }) => part.type), ["localImage"]);
  assert.equal(staged("codex").length, 1);
  // A start Codex refused leaves no files behind.
  codex.answers["thread/start"] = () => { throw new StandInError("Not connected"); };
  assert.equal((await create({ agent: "codex", files: [notes] })).status, 502);
  assert.equal(staged("codex").length, 1);
  // So does a first turn Codex refused on a thread it started.
  codex.answers["thread/start"] = () => ({ thread: { id: "019f0000-0000-7000-8000-0000000f11e5" } });
  codex.answers["turn/start"] = () => { throw new StandInError("input too long"); };
  assert.equal((await create({ agent: "codex", files: [notes] })).status, 502);
  assert.equal(staged("codex").length, 1);

  // Files are checked as a message's are; nothing starts.
  for (const [fields, error] of [
    [{ agent: "antigravity", permissionMode: "default", files: [{ ...notes, filename: "../a" }] }, "Invalid attachment name or file type."],
    [{ agent: "claude", files: [{ ...notes, filename: "a/b" }] }, "Invalid attachment name or file type."],
    [{ agent: "claude", files: [{ ...notes, content: "" }] }, "A file is empty or its contents are invalid."],
    [{ agent: "claude", files: "notes.txt" }, "Attach up to 10 files."],
  ] as const) {
    const refused = await create(fields);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }], JSON.stringify(fields));
  }
  // The larger limit is for files: the rest of a start stays within the screen's own 256 KiB, with or without them.
  for (const fields of [{ agent: "codex" }, { agent: "codex", files: [notes] }]) {
    const large = await create({ ...fields, text: "x".repeat(256 * 1024 + 1) });
    assert.deepEqual([large.status, await large.json()], [413, { error: "The request is too large." }], JSON.stringify(fields));
  }
  assert.deepEqual(claudeAgents.ran(), []);
});

test("both start forms refuse bad input with their reasons, and start nothing", async (t) => {
  const { codex, post, draft, status, action, dir } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["claude", "codex"] }]);
  claudeAgents.ran();
  const create = (fields: object) => post("/api/sessions", { targetId: "repo", agent: "codex", worktree: join(dir, "repo-fix-x"), text: "Fix x.", ...fields });
  for (const [fields, error] of [
    [{ targetId: "missing" }, "Unknown workspace."], [{ targetId: 7 }, "Unknown workspace."],
    [{ agent: "gemini" }, "Repo allows claude or codex."], [{ targetId: "planner", agent: "codex" }, "Planner allows claude."],
    [{ text: " " }, "The request is empty."], [{ text: 7 }, "The request is empty."],
    [{ name: "orchestrator-a" }, "Only a Claude Code session takes a name here."],
    [{ agent: "claude", name: "two\nlines" }, "Enter a single-line name of up to 200 characters."],
    [{ model: " " }, "Not a model, effort or permission mode."], [{ effort: 1 }, "Not a model, effort or permission mode."],
    [{ permissionMode: "auto" }, "Not one of Codex's permission modes."], [{ agent: "claude", permissionMode: "default" }, "Not one of Claude Code's permission modes."],
    [{ worktree: "/srv/example/elsewhere" }, "Not a worktree of this workspace."],
    [{ trustDirectory: join(dir, "repo") }, "Invalid trust directory."], [{ agent: "claude", trustDirectory: "repo" }, "Invalid trust directory."],
  ] as const) {
    const refused = await create(fields);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }], JSON.stringify(fields));
  }

  // A draft's Start: the empty request also answers the draft as the screen shows it.
  const { draftId } = await draft();
  const empty = await action(draftId, "start", { text: " " });
  assert.deepEqual([empty.status, (await empty.json()).error], [400, "The request is empty."]);
  for (const trustDirectory of [join(dir, "repo"), "repo"]) {
    const { draftId: other } = await draft({ agent: trustDirectory === "repo" ? "claude" : "codex" });
    const refused = await action(other, "start", { text: "x", trustDirectory });
    assert.deepEqual([refused.status, await refused.json()], [400, { error: "Invalid trust directory." }]);
    assert.equal((await status(other)).status, "draft");
  }
  assert.equal((await status(draftId)).status, "draft");
  assert.deepEqual([codex.calls, claudeAgents.ran()], [[], []]);
});

test("the + form's Claude Code choices, and Codex's reason when it cannot list its models", async (t) => {
  const { codex, request } = await setup(t);
  const choices = (agent: string) => request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.deepEqual(await (await choices("claude")).json(), {
    models: ["opus", "fable", "sonnet", "haiku"].map((id) => ({ id, label: id })), efforts: ["low", "medium", "high", "xhigh", "max"],
    permissionModes: [{ id: "acceptEdits", label: "Accept Edits" }, { id: "auto", label: "Auto" }, { id: "bypassPermissions", label: "Yolo", skipsApprovals: true },
      { id: "manual", label: "manual" }, { id: "dontAsk", label: "dontAsk" }, { id: "plan", label: "Plan Mode" }], permissionMode: "auto",
    attachmentLimits, last: {} });
  // The stand-in's model/list answers with data that is not a list.
  codex.setModels("not a list" as unknown as object[]);
  const refused = await choices("codex");
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "Codex's models could not be listed: Codex did not list its models." }]);
});

test("each agent's choices give the model and effort of its last start from +, in any workspace and after a restart", async (t) => {
  const { codex, post, request, dir, draft, action, restart } = await setup(t, (dir) => {
    const repo = { ...gitTarget(dir), agents: ["claude" as const, "codex" as const] };
    return [repo, { ...repo, id: "other", name: "Other" }];
  });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const start = async (fields: object) => (await post("/api/sessions", { targetId: "repo", worktree: join(dir, "repo-fix-x"), text: "Fix x.", ...fields })).status;
  const last = async (agent: string) => (await (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).last;
  assert.equal(await start({ agent: "claude", model: "opus", effort: "max" }), 200);
  assert.equal(await start({ agent: "codex", model: "gpt-5-mini", effort: "low" }), 200);
  assert.equal(await start({ agent: "codex", targetId: "other", model: "gpt-5-codex", effort: "high" }), 200);
  // A draft names no model, so its start is not a choice of Default.
  assert.equal((await action((await draft()).draftId, "start", { text: "x" })).status, 200);
  codex.answers["thread/start"] = () => { throw new StandInError("model not available"); };
  assert.equal(await start({ agent: "codex", model: "gpt-5-mini", effort: "low" }), 502);
  restart();
  assert.deepEqual([await last("claude"), await last("codex")], [{ model: "opus", effort: "max" }, { model: "gpt-5-codex", effort: "high" }]);
  // Default is a choice too.
  assert.equal(await start({ agent: "claude" }), 200);
  assert.deepEqual([await last("claude"), await last("codex")], [{}, { model: "gpt-5-codex", effort: "high" }]);
  // A session that started is answered as started when the choice cannot be saved.
  const file = join(dir, "data", "last-models.json");
  rmSync(file);
  mkdirSync(file);
  restart();
  assert.equal(await start({ agent: "claude", model: "sonnet" }), 200);
  assert.deepEqual(await last("claude"), { model: "sonnet" });
});

test("another app starts sessions only in a workspace that lists it, in a mode it names that keeps approvals", async (t) => {
  const { codex, agy, post, call, request, dir, restart } = await setup(t, (dir) => {
    const repo = { ...gitTarget(dir), agents: ["claude" as const, "codex" as const, "antigravity" as const] };
    return [{ ...repo, startApps: ["cards"] }, { ...repo, id: "other", name: "Other", startApps: ["elsewhere"] }, { ...repo, id: "own", name: "Own" }];
  });
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  claudeAgents.ran();
  const user = (fields: object) => post("/api/sessions", { targetId: "repo", worktree: join(dir, "repo-fix-x"), text: "Fix x.", ...fields });
  const app = (fields: object) => user({ caller: "cards", agent: "codex", permissionMode: "autoReview", ...fields });
  const choices = async (agent: string) => (await request(`/api/choices/${agent}`, { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  const { titlePrompt } = await choices("codex");
  codex.calls.length = 0;

  const mode = "An app must choose a permission mode.", skips = "An app cannot start a session in a mode that skips approvals.";
  const screenOnly = "Only this app's own screen can trust a folder or ask for a title.";
  for (const [fields, error] of [
    ...["Cards", "", "elsewhere", "__proto__", 7, null, ["cards"]].map((caller) => [{ caller }, "Repo does not list this app in startApps."] as const),
    [{ targetId: "other" }, "Other does not list this app in startApps."], [{ targetId: "own" }, "Own does not list this app in startApps."],
    [{ permissionMode: undefined }, mode], [{ agent: "claude", permissionMode: undefined }, mode], [{ agent: "antigravity", permissionMode: undefined }, mode],
    [{ permissionMode: "yolo" }, skips], [{ agent: "claude", permissionMode: "bypassPermissions" }, skips], [{ agent: "antigravity", permissionMode: "always-proceed" }, skips],
    [{ agent: "claude", permissionMode: "auto", trustDirectory: join(dir, "repo") }, screenOnly], [{ titlePrompt }, screenOnly],
    // The route's own checks hold for an app too.
    [{ worktree: "/srv/example/elsewhere" }, "Not a worktree of this workspace."], [{ permissionMode: "auto" }, "Not one of Codex's permission modes."],
  ] as const) {
    const refused = await app(fields);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }], JSON.stringify(fields));
  }
  assert.deepEqual([codex.calls, claudeAgents.ran(), agy.spawns.length], [[], [], 0]);
  const record = join(dir, "data", "app-starts.json");
  assert.equal(existsSync(record), false);

  // The + form still opens with what the user chose last.
  assert.equal((await user({ agent: "codex", model: "gpt-5-mini", effort: "low" })).status, 200);
  assert.equal(existsSync(record), false);
  const started = await app({ model: "gpt-5-codex", effort: "high" });
  assert.deepEqual([started.status, await started.json()], [200, { agent: "codex", id: "019f0000-0000-7000-8000-00000000c0de" }]);
  assert.equal((await app({ agent: "claude", permissionMode: "auto", model: "opus" })).status, 200);
  assert.deepEqual(claudeAgents.ran().map((run) => run.args), [["--bg", "--permission-mode", "auto", "--model", "opus", "Fix x."]]);
  assert.deepEqual([(await choices("codex")).last, (await choices("claude")).last], [{ model: "gpt-5-mini", effort: "low" }, {}]);

  // An unclear answer stays unclear, for the app to leave alone.
  codex.answers["turn/start"] = () => { throw "close"; };
  const unclear = await app({});
  assert.deepEqual([unclear.status, (await unclear.json()).uncertain], [502, true]);

  // Relay and the screen's menu do not learn which apps may start sessions.
  assert.deepEqual((await call("sessions.targets", {})).result.data.targets.find((target: { id: string }) => target.id === "repo"),
    { id: "repo", name: "Repo", description: "Synthetic repository.", agents: ["claude", "codex", "antigravity"] });
  for (const path of ["/api/workspaces", "/api/report-workspaces", "/api/workspaces/repo"]) assert.doesNotMatch(await (await request(path)).text(), /startApps/);

  // A session that runs is answered as started when its record cannot be saved; the log names no session.
  rmSync(record);
  mkdirSync(join(record + ".tmp"));
  restart();
  const warned = t.mock.method(console, "warn", () => {});
  const unsaved = await app({ agent: "claude", permissionMode: "auto" });
  const { id } = await unsaved.json();
  assert.deepEqual([unsaved.status, typeof id], [200, "string"]);
  assert.deepEqual(warned.mock.calls.map((entry) => entry.arguments), [["An app's session started but could not be recorded, so that app cannot stop it."]]);
});

test("Claude Code starts its own background session in the folder, always with an explicit permission mode", async (t) => {
  const { post, dir, draft, action, screen } = await setup(t, (dir) => [{ ...gitTarget(dir), directory: join(dir, "repo") + "/" },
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
});
