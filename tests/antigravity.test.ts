// Antigravity conversations through the screen's routes, read from a synthetic agy store only (tests/fixture.ts
// `antigravityStore`) and driven through the stand-in `agy acp` (tests/agy-stand-in.ts); no real agy runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ATTACHMENT_LIMITS as attachmentLimits } from "../src/attachments.ts";
import { MODE_CHOICES } from "../src/antigravity/antigravity-acp.ts";
import { HOLD, MODELS_LISTING, OBSERVED_MODELS_LISTING, StandInError } from "./agy-stand-in.ts";
import { agyLines, agyStep, antigravityStore, at, claudeAgents, claudeLines, gitTarget, setup, transcript, updateStream } from "./fixture.ts";

const ID = { working: "a9100001-0000-4000-8000-000000000001", quiet: "a9100002-0000-4000-8000-000000000002",
  untitled: "a9100003-0000-4000-8000-000000000003", listedOnly: "a9100004-0000-4000-8000-000000000004",
  elsewhere: "a9100005-0000-4000-8000-000000000005", longCommand: "a9100007-0000-4000-8000-000000000007" };
const LONG_AGO = Date.now() - 20 * 60_000;
const SETTINGS_NOTE = "A change applies from your next message. Changing to or from Always proceed restarts Antigravity for this "
  + "conversation, which ends anything it still runs in the background.";
const LISTED = JSON.parse(MODELS_LISTING).command.data.models as { id: string; label: string }[];
const MODELS_COMMAND = "--output-format=json models";
const OWN_MODEL_NOTE = " With Antigravity’s current model kept, there is no effort to choose here: choose a model first.";
const NOT_EFFORT = "Not one of this Antigravity model's efforts.", NOT_MODEL = "Not one of Antigravity's models.";
/** MODELS_LISTING as models and efforts. */
const FLASH = "gemini-3.7-flash", OSS = "gpt-oss-120b";
const SPLIT = [{ id: FLASH, label: "Gemini 3.7 Flash", efforts: ["medium", "high"], effort: "high" }, { id: OSS, label: "GPT-OSS 120B", efforts: ["medium"], effort: "medium" }];

/** A workspace over a git repository, with agy's store beside it. */
async function setUp(t: { after: (fn: () => void) => void }) {
  const app = await setup(t, (dir) => [gitTarget(dir)]);
  return { ...app, store: antigravityStore(join(app.dir, "antigravity")), repo: join(app.dir, "repo"), fix: join(app.dir, "repo-fix-x") };
}

// As the forms get them: with the one that skips approvals marked.
const OFFERED_MODES = MODE_CHOICES.map((mode) => mode.id === "always-proceed" ? { ...mode, skipsApprovals: true } : mode);

test("agy's conversations list in their workspace and in all projects, by agy's title, else the first request, and work only while agy says so, for 15 minutes", async (t) => {
  const { request, store, repo, fix } = await setUp(t);
  store.conversation(ID.working, { title: "Agy's\ntitle", workspace: repo, working: true });
  store.steps(ID.working, agyLines());
  // agy still says it works, but nothing was written for 20 minutes: an agy that ended mid-turn.
  store.conversation(ID.quiet, { workspace: fix, working: true, modified: LONG_AGO });
  store.steps(ID.quiet, agyLines("Fix the login check."), LONG_AGO);
  store.conversation(ID.untitled, { workspace: repo, modified: LONG_AGO });
  store.steps(ID.untitled, [agyStep(0, 1, "PLANNER_RESPONSE", { content: "Hello." })], LONG_AGO - 1_000);
  store.conversation(ID.listedOnly, { title: "No transcript here", workspace: repo });
  store.conversation(ID.elsewhere, { title: "Elsewhere", workspace: "/srv/example/other" });
  // agy wrote its row just now, though the transcript is 20 minutes old: it still works.
  store.conversation(ID.longCommand, { title: "Long command", workspace: repo, working: true });
  store.steps(ID.longCommand, agyLines(), LONG_AGO - 500);
  store.steps(ID.elsewhere, agyLines(), LONG_AGO - 2_000);

  const rows = (body: any) => body.sessions.map((row: any) => [row.conversation.agent, row.conversation.id, row.title, row.agentName, row.status, row.active, row.worktree]);
  const workspace = await (await request("/api/workspaces/repo?sessions=only")).json();
  assert.deepEqual(rows(workspace), [
    ["antigravity", ID.working, "Agy's title", "Antigravity", "running", true, "main"],
    ["antigravity", ID.quiet, "Fix the login check.", "Antigravity", "idle", false, "fix-x"],
    ["antigravity", ID.longCommand, "Long command", "Antigravity", "running", true, "main"],
    ["antigravity", ID.untitled, "Antigravity conversation", "Antigravity", "idle", false, "main"],
  ]);
  assert.equal(workspace.warning, undefined);
  assert.deepEqual(workspace.activity, [{ id: "repo", working: [`antigravity:${ID.working}`, `antigravity:${ID.longCommand}`], waiting: [] }]);
  // A listed conversation's row has the position of its latest reply.
  assert.ok(workspace.sessions[0].replyRevision > 0);

  const { groups } = await (await request("/api/sessions")).json();
  assert.deepEqual(groups.map((group: any) => [group.project, group.sessions.map((row: any) => row.conversation.id)]),
    [["repo", [ID.working, ID.longCommand, ID.untitled]], ["repo-fix-x", [ID.quiet]], ["other", [ID.elsewhere]]]);
});

test("a snapshot shows agy's steps as blocks and the mode of its next send, and older steps page by the cursor", async (t) => {
  const { request, store, repo } = await setUp(t);
  store.conversation(ID.working, { title: "Agy's title", workspace: repo });
  store.steps(ID.working, agyLines());
  const { session, blocks, before } = await (await request(`/api/conversations/antigravity/${ID.working}`)).json();
  assert.equal(before, null);
  assert.deepEqual(blocks.map(({ at: _, ...block }: any) => block), [
    { kind: "user", id: "0", text: "List the files.", sender: { by: "user" } },
    { kind: "note", id: "1:thinking", type: "thinking", text: "Look first." },
    { kind: "step", id: "2", title: "Run", detail: "ls", state: "completed", durationMs: 1000, output: "a.ts\nb.ts" },
    { kind: "agent", id: "3", text: "Two **files**." },
  ]);
  const { replyRevision, ...rest } = session;
  assert.ok(replyRevision > 0);
  assert.deepEqual(rest, { attachmentLimits, conversation: { agent: "antigravity", id: ID.working }, title: "Agy's title", agent: "antigravity",
    agentName: "Antigravity", folder: repo, branch: "main", worktree: repo, targetId: "repo", startedAt: Date.parse(at(1)), status: "idle",
    model: null, effort: null, permissionMode: "default", choices: { models: [], efforts: [], permissionModes: MODE_CHOICES },
    settingsNote: SETTINGS_NOTE + OWN_MODEL_NOTE });

  // 300 steps: the snapshot shows the last 200, and the cursor pages back to the first.
  const steps = Array.from({ length: 150 }, (_, n) => [agyStep(2 * n, n, "USER_INPUT", { content: `<USER_REQUEST>Step ${n}</USER_REQUEST>` }),
    agyStep(2 * n + 1, n, "PLANNER_RESPONSE", { content: `Reply ${n}` })]).flat();
  store.conversation(ID.quiet, { workspace: repo });
  store.steps(ID.quiet, steps);
  const path = `/api/conversations/antigravity/${ID.quiet}`;
  const newest = await (await request(path)).json();
  assert.equal(newest.blocks.length, 200);
  assert.equal(newest.blocks[0].text, "Step 50");
  const older = await (await request(`${path}/history?before=${newest.before}`)).json();
  assert.deepEqual([older.blocks.length, older.blocks[0].text, older.blocks.at(-1).text, older.before], [100, "Step 0", "Reply 49", null]);

  // In agy's list without a transcript here, and not in its list.
  store.conversation(ID.listedOnly, { workspace: repo });
  for (const missing of [ID.listedOnly, ID.untitled]) assert.equal((await request(`/api/conversations/antigravity/${missing}`)).status, 404);
});

test("a missing agy store lists the other agents' conversations without a warning; one it cannot read says so, also on an open page", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo");
  const claudeId = "a9100006-0000-4000-8000-000000000006";
  transcript(dir, "claude", claudeId, claudeLines.map((line) => ({ ...line, cwd: repo })));
  const listing = async () => (await request("/api/workspaces/repo?sessions=only")).json();
  const missing = await listing();
  assert.deepEqual([missing.sessions.map((row: any) => row.conversation.id), missing.warning], [[claudeId], undefined]);

  antigravityStore(join(dir, "antigravity"));
  writeFileSync(join(dir, "antigravity", "conversation_summaries.db"), "not a database, but long enough to be read as one by SQLite here");
  const response = await request("/api/workspaces/repo?sessions=only");
  assert.equal(response.status, 200);
  const unreadable = await response.json();
  assert.deepEqual([unreadable.sessions.map((row: any) => row.conversation.id), unreadable.warning],
    [[claudeId], "Antigravity's conversation list could not be read."]);
  assert.equal((await (await request("/api/sessions")).json()).warning, "Antigravity's conversation list could not be read.");
  // An open page says the list could not be read, not that the conversation is gone.
  const path = `/api/conversations/antigravity/${ID.working}`;
  for (const read of [path, `${path}/history?before=100`]) {
    const answer = await request(read);
    assert.deepEqual([read, answer.status, await answer.json()], [read, 502, { error: "Antigravity's conversation list could not be read." }]);
  }
  assert.deepEqual(claudeAgents.ran(), []);
});

test("a followed agy conversation changes when its transcript grows and when agy writes its list", { timeout: 15_000 }, async (t) => {
  const { app, store, repo } = await setUp(t);
  store.conversation(ID.working, { workspace: repo, working: true });
  const file = store.steps(ID.working, agyLines());
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "antigravity", id: ID.working })).status, 200);
  const changed = { type: "conversation-changed" };
  assert.deepEqual(await updates.next(), changed); // a watch's start
  // Waits for the next change, after the watches' own starts.
  const quietThen = async (change: () => void) => {
    for (let next = updates.next(); ;) {
      const event = await Promise.race([next, new Promise((done) => setTimeout(done, 300, "quiet"))]);
      if (event === "quiet") { change(); return next; }
      next = updates.next();
    }
  };
  assert.deepEqual(await quietThen(() => appendFileSync(file, JSON.stringify(agyStep(4, 5, "PLANNER_RESPONSE", { content: "Done." })) + "\n")), changed);
  // agy marks the turn's end only in its list.
  assert.deepEqual(await quietThen(() => store.conversation(ID.working, { workspace: repo, working: false })), changed);
  // A file deleted and written anew, as SQLite does with the database's log, is watched again.
  const log = join(repo, "..", "antigravity", "conversation_summaries.db-wal");
  assert.deepEqual(await quietThen(() => writeFileSync(log, "")), changed); // watched, or found by the watch's next look
  await quietThen(() => { rmSync(log); writeFileSync(log, ""); });
  assert.deepEqual(await quietThen(() => appendFileSync(log, "x")), changed);
});

/**
 * A workspace that allows Antigravity, in Plan, over a git repository, with agy's store beside it. agy lists each
 * conversation it creates in its workspace. `seed` runs before the app's stores load.
 */
async function driven(t: { after: (fn: () => void) => void }, seed: (data: string) => void = () => {}) {
  const app = await setup(t, (dir) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    seed(join(dir, "data"));
    return [{ ...gitTarget(dir), agents: ["claude", "antigravity"], permissionMode: "plan" }];
  });
  const store = antigravityStore(join(app.dir, "antigravity")), repo = join(app.dir, "repo");
  app.agy.answers["session/new"] = (params) => { const id = randomUUID(); store.conversation(id, { workspace: params.cwd }); return { sessionId: id }; };
  const path = (id: string) => `/api/conversations/antigravity/${id}`;
  const snapshot = async (id: string) => (await app.request(`http://127.0.0.1:3263${path(id)}`)).json();
  // Waits until no turn of this app's is open for the conversation. A send or start is confirmed once agy has written
  // the message, which can be before agy answers its prompt; until then another send is queued and a flip refused.
  const turnEnd = (id: string) => until(() => {
    const live = app.antigravity.live(id);
    return !live?.preparing && !live?.turnStartedAt;
  }, "the turn's end");
  // A new conversation from +, in `mode`, its first turn ended.
  const start = async (text = "List the files.", mode = "default") => {
    const response = await app.post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo, text, permissionMode: mode });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    await turnEnd(body.id);
    return body.id as string;
  };
  const send = (id: string, text: string, requestId: string = randomUUID(), extra: object = {}) =>
    app.post(`${path(id)}/messages`, { text, requestId, ...extra });
  const methods = (spawn = app.agy.spawns.at(-1)!) => app.agy.calls.filter((call) => call.spawn === spawn).map((call) => call.method);
  return { ...app, store, repo, path, snapshot, start, send, turnEnd, methods };
}

/** Waits until `ready()` holds, for at most two seconds. */
async function until(ready: () => unknown, what = "the condition") {
  for (const end = Date.now() + 2_000; !await ready();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("+ starts an agy conversation in each mode: the flag only for Always proceed, the mode sent before the prompt and shown", async (t) => {
  const { agy, start, snapshot, methods, repo, post } = await driven(t);
  for (const mode of MODE_CHOICES.map((choice) => choice.id)) {
    const id = await start(`Hello in ${mode}`, mode), spawn = agy.spawns.at(-1)!;
    assert.deepEqual(spawn.argv, mode === "always-proceed" ? ["acp", "--dangerously-skip-permissions"] : ["acp"]);
    assert.equal(spawn.cwd, repo);
    assert.deepEqual(methods(spawn), ["initialize", "session/new", "session/set_mode", "session/prompt"]);
    assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: mode === "always-proceed" ? "default" : mode });
    assert.deepEqual(agy.sent("session/prompt").at(-1), { sessionId: id, prompt: [{ type: "text", text: `Hello in ${mode}` }] });
    const { session, blocks } = await snapshot(id);
    assert.deepEqual([session.permissionMode, session.status, session.cannotSend, blocks.at(-1).text], [mode, "idle", undefined, `Hello in ${mode}`]);
  }
  const before = agy.spawns.length;
  for (const [body, error] of [[{ permissionMode: "auto" }, "Not one of Antigravity's permission modes."],
    [{ model: "gemini", permissionMode: "default" }, NOT_MODEL],
    // A model is agy's entry without its effort, and an effort comes with a model it has.
    [{ model: LISTED[0].id, permissionMode: "default" }, NOT_MODEL],
    [{ effort: "high", permissionMode: "default" }, "Choose an Antigravity model for this effort."],
    [{ model: FLASH, effort: "xhigh", permissionMode: "default" }, NOT_EFFORT],
    [{ name: "Mine" }, "Only a Claude Code session takes a name here."], [{ text: " /swarm go" }, "Type Antigravity's commands in agy itself."],
    // + always names a mode; the target's mode (which may be Always proceed) is for a draft's Start only.
    [{}, "Choose an Antigravity permission mode."]] as const) {
    const refused = await post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo, text: "Go", ...body });
    assert.deepEqual([refused.status, await refused.json()], [400, { error }]);
  }
  assert.equal(agy.spawns.length, before);
});

test("a Relay draft may choose Antigravity and starts only on the screen's Start, in its target's mode; a refused start leaves it a draft", async (t) => {
  const { agy, call, action, screen, status, snapshot } = await driven(t);
  const draft = (await call("sessions.draft", { targetId: "repo", agent: "antigravity", request: "Add a test." })).result.data;
  assert.equal(draft.agent, "antigravity");
  assert.equal(agy.spawns.length, 0, "a Relay operation starts nothing");
  assert.equal((await screen(draft.draftId)).permissionMode, "plan");

  const command = await action(draft.draftId, "start", { text: "/swarm Add a test." });
  assert.deepEqual([command.status, (await command.json()).error], [400, "Type Antigravity's commands in agy itself."]);
  assert.equal((await status(draft.draftId)).status, "draft");
  assert.equal(agy.spawns.length, 0);

  const initialize = agy.answers.initialize;
  agy.answers.initialize = () => { throw "exit"; };
  const refused = await action(draft.draftId, "start", { text: "Add a test." });
  assert.equal(refused.status, 502);
  assert.equal((await refused.json()).error, "The session was not created: Antigravity did not start. You can press Start again.");
  assert.equal((await status(draft.draftId)).status, "draft");

  agy.answers.initialize = initialize;
  const started = await (await action(draft.draftId, "start", { text: "Add a test, please." })).json();
  assert.equal(started.draft.status, "started");
  assert.equal(started.draft.conversation.agent, "antigravity");
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: started.draft.conversation.id, modeId: "plan" });
  assert.deepEqual(agy.sent("session/prompt").at(-1).prompt, [{ type: "text", text: "Add a test, please." }]);
  assert.equal((await snapshot(started.draft.conversation.id)).session.permissionMode, "plan");
});

test("Antigravity stages the first request and file-only follow-ups, with native blocks when advertised", async (t) => {
  const { dir, agy, post, repo, send, snapshot, turnEnd } = await driven(t);
  const root = join(dir, "data", "antigravity-attachments");
  const notes = { filename: 'a"@b.txt', mimeType: "text/plain", content: Buffer.alloc(300_000, 65).toString("base64") };
  const image = { filename: "shot.png", mimeType: "image/png", content: "YWJj" };
  const audio = { filename: "voice.wav", mimeType: "audio/wav", content: "ZA==" };
  const pdf = { filename: "paper.pdf", mimeType: "application/pdf", content: "ZQ==" };
  const video = { filename: "clip.mp4", mimeType: "video/mp4", content: "Zg==" };
  agy.answers.initialize = () => ({ protocolVersion: 1, agentInfo: { version: "1.5.27" },
    agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } } });
  const response = await post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo,
    text: "Compare them.", permissionMode: "default", files: [notes, image, audio, pdf, video] });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const first = agy.sent("session/prompt")[0].prompt, folder = join(root, readdirSync(root)[0]!);
  assert.equal(readFileSync(join(folder, "attachment.txt")).toString("base64"), notes.content);
  assert.deepEqual(first.slice(1), [{ type: "image", data: image.content, mimeType: image.mimeType },
    { type: "audio", data: audio.content, mimeType: audio.mimeType },
    { type: "resource", resource: { uri: "file://" + join(folder, "attachment-4.pdf"), mimeType: pdf.mimeType, blob: pdf.content } },
    { type: "resource", resource: { uri: "file://" + join(folder, "attachment-5.mp4"), mimeType: video.mimeType, blob: video.content } }]);
  const { session, blocks } = await snapshot(id);
  assert.equal(session.title, "Compare them.");
  assert.equal(blocks[0].text, "Compare them.");
  assert.deepEqual(blocks[0].filenames, [notes.filename, image.filename, audio.filename, pdf.filename, video.filename]);
  await turnEnd(id);
  const requestId = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await send(id, "", requestId, { files: [notes] })).status, 200);
  assert.equal(agy.sent("session/prompt").length, 2);
  assert.equal(readdirSync(root).length, 2);
  const last = (await snapshot(id)).blocks.at(-1);
  assert.deepEqual([last.text, last.filenames], ["", [notes.filename]]);
  assert.equal((await post(`/api/conversations/antigravity/${id}/messages`,
    { text: "Review.", requestId: "x".repeat(300_000), files: [notes] })).status, 413);

  // Large documents go by path even when the process accepts embedded PDFs.
  await turnEnd(id);
  const large = { ...pdf, content: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") };
  assert.equal((await send(id, "", randomUUID(), { files: [large, image] })).status, 200);
  const parts = agy.sent("session/prompt").at(-1).prompt;
  assert.match(parts[0].text, /paper\.pdf/);
  assert.deepEqual(parts.slice(1), [first[1]]);

  for (const [version, embeddedContext] of [["1.5.26", true], ["1.5.27", false]] as const) {
    agy.answers.initialize = () => ({ protocolVersion: 1, agentInfo: { version },
      agentCapabilities: { promptCapabilities: { embeddedContext } } });
    assert.equal((await post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo,
      text: "Review.", permissionMode: "default", files: [pdf, video] })).status, 200);
    const parts = agy.sent("session/prompt").at(-1).prompt;
    assert.equal(parts.length, 1);
    assert.match(parts[0].text, /paper\.pdf.*clip\.mp4/);
  }
});

test("Antigravity keeps path references on uncertain delivery, cleans up refusals and restages only on a safe retry", async (t) => {
  const { dir, agy, send, start, store, post, repo } = await driven(t);
  const root = join(dir, "data", "antigravity-attachments");
  const files = [{ filename: "shot.png", mimeType: "image/png", content: "YWJj" }];
  const prompt = agy.answers["session/prompt"];
  agy.answers["session/prompt"] = () => { throw new StandInError("refused"); };
  assert.equal((await post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo,
    text: "Check.", permissionMode: "default", files })).status, 502);
  assert.deepEqual(readdirSync(root), []);
  agy.answers["session/prompt"] = prompt;
  const id = await start(), key = randomUUID();
  const press = () => send(id, "Review.", key, { files });
  agy.answers["session/prompt"] = () => { throw new StandInError("refused"); };
  assert.equal((await press()).status, 502);
  assert.deepEqual(readdirSync(root), []);
  agy.answers["session/prompt"] = () => HOLD;
  assert.equal((await press()).status, 502);
  const sent = agy.sent("session/prompt").at(-1).prompt;
  assert.equal(sent.length, 1);
  const path = join(root, readdirSync(root)[0]!, "attachment.png");
  assert.ok(sent[0].text.includes(JSON.stringify(path)));
  assert.equal(readFileSync(path, "utf8"), "abc");
  assert.equal((await press()).status, 502);
  store.typed(id, sent[0].text);
  assert.equal((await press()).status, 200);
  assert.equal(agy.sent("session/prompt").length, 4);
  assert.equal(readdirSync(root).length, 1);
  agy.finish();
});

test("a send is confirmed, refused or unconfirmed with the draft kept; invalid files, commands and Claude Code's fields are refused; one send at a time", async (t) => {
  const { agy, store, start, send, turnEnd, methods } = await driven(t);
  const id = await start();
  assert.equal(agy.spawns.length, 1);
  const sent = await send(id, "Go on.");
  assert.deepEqual([sent.status, await sent.json()], [200, {}]);
  assert.equal(agy.spawns.length, 1, "the running process takes it");
  assert.deepEqual(methods().slice(-2), ["session/set_mode", "session/prompt"]);

  const prompts = () => agy.sent("session/prompt").length, before = prompts();
  for (const [text, extra, error] of [
    ["Look.", { files: [{ filename: "../a.txt", mimeType: "text/plain", content: "YQ==" }] }, "Invalid attachment name or file type."],
    ["Yes", { answerTo: "a".repeat(64) }, "Antigravity messages cannot answer a question or request a resume."], ["Go on.", { resume: true }, "Antigravity messages cannot answer a question or request a resume."],
    ["  /swarm go", {}, "Type Antigravity's commands in agy itself."]] as const) {
    const refused = await send(id, text, randomUUID(), extra);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }]);
  }
  assert.equal(prompts(), before);

  await turnEnd(id);
  agy.answers["session/prompt"] = () => { throw new StandInError("agy refused it"); };
  const refused = await send(id, "Refuse this.");
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "The message was not sent: agy refused it." }]);

  // agy neither types nor answers it: unconfirmed, and the turn stays open, so another send is refused and writes nothing.
  agy.answers["session/prompt"] = () => HOLD;
  const unclear = await send(id, "Did this arrive?");
  assert.deepEqual([unclear.status, await unclear.json()], [502, { error: "Antigravity did not confirm the message (Antigravity did not confirm it "
    + "within 0.5 seconds). Check the conversation before sending it again.", unconfirmed: true }]);
  const busy = await send(id, "Another one.");
  assert.equal(busy.status, 502);
  assert.equal((await busy.json()).error, "The message was not sent: Antigravity is still on this conversation's last message. "
    + "Wait for it, or stop it, before sending another.");
  assert.equal(prompts(), before + 2);
  store.typed(id, "Did this arrive?");
  agy.finish();
});

test("Send resumes a conversation whose process ended, and Stop ends the turn this app's process runs", async (t) => {
  const { agy, store, start, send, turnEnd, methods, snapshot, post, path, antigravity } = await driven(t);
  const id = await start("One", "accept-edits");
  const turnEnded = antigravity.live(id)!.ownEndedAt!;
  await new Promise((done) => setTimeout(done, 5));
  await agy.exit();
  await until(() => antigravity.live(id)!.ownEndedAt! > turnEnded, "the process's end");
  assert.equal((await snapshot(id)).session.status, "idle");
  assert.equal((await send(id, "Two")).status, 200);
  assert.equal(agy.spawns.length, 2);
  assert.deepEqual(methods(), ["initialize", "session/resume", "session/set_mode", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: id, modeId: "accept-edits" });

  // A turn that runs on: the page shows it, and Stop cancels it.
  await turnEnd(id);
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "Three")).status, 200);
  const running = (await snapshot(id)).session;
  assert.equal(running.status, "running");
  assert.ok(running.turnStartedAt);
  const stopped = await post(`${path(id)}/stop`, {});
  assert.deepEqual([stopped.status, await stopped.json()], [200, { ok: true }]);
  assert.deepEqual(agy.sent("session/cancel"), [{ sessionId: id }]);
  assert.equal((await snapshot(id)).session.status, "idle");
  const again = await post(`${path(id)}/stop`, {});
  assert.deepEqual([again.status, await again.json()], [502, { error: "The session was not stopped: No turn of this app's runs in this conversation." }]);
});

test("approvals and questions agy asks show on the page, waiting, and are answered only by the user's Approve, Deny, reply or Dismiss", async (t) => {
  const { agy, store, repo, start, send, snapshot, post, path } = await driven(t);
  const logged = t.mock.method(console, "info", () => {});
  // The antigravity-answer lines: each answer's kind and outcome, with nothing of the question or the reply.
  const answers = () => logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0])))
    .filter((line) => line.event === "antigravity-answer").map(({ conversationId, answer, outcome }) => ({ conversationId, answer, outcome }));
  const id = await start();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "Run ls.")).status, 200);
  const responses = () => agy.responses.length;
  // What agy asks, once the page shows it held: its step and the snapshot's status.
  const asked = async (method: string, params: object) => {
    const before = (await snapshot(id)).blocks.filter((block: any) => block.approval).length;
    agy.ask(method, { sessionId: id, ...params });
    let shown: any;
    await until(async () => { shown = await snapshot(id); return shown.blocks.filter((block: any) => block.approval).length > before; }, "the request on the page");
    return { session: shown.session, step: shown.blocks.at(-1) };
  };
  const command = { toolCall: { toolCallId: "call-1", title: "ls", kind: "execute", rawInput: { CommandLine: "ls", Cwd: repo } },
    options: [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" }] };

  const first = await asked("session/request_permission", command);
  assert.equal(first.session.status, "waiting");
  assert.deepEqual(first.step.approval, { requestId: first.step.approval.requestId, state: "pending", asks: `ls\n\nin ${repo}` });
  const queued = await send(id, "Meanwhile.");
  assert.deepEqual(await queued.json(), { status: "queued" });
  assert.equal(responses(), 0, "nothing answers it but the user");
  const approve = (step: any, decision: string) => post(`${path(id)}/approvals/${step.approval.requestId}`, { decision });
  assert.deepEqual([(await approve(first.step, "always")).status], [400]);
  assert.equal((await approve(first.step, "approve")).status, 200);
  await until(() => responses() === 1, "the answer");
  assert.deepEqual(agy.responses[0].result, { outcome: { outcome: "selected", optionId: "once" } });
  assert.equal((await approve(first.step, "approve")).status, 409);

  const second = await asked("session/request_permission", command);
  assert.equal((await approve(second.step, "deny")).status, 200);
  await until(() => responses() === 2, "the answer");
  assert.deepEqual(agy.responses[1].result, { outcome: { outcome: "selected", optionId: "reject" } });

  const question = { mode: "form", message: "The agent has a question.", requestedSchema: { type: "object", properties: {
    q1: { type: "string", title: "Do you prefer RED or BLUE?", oneOf: [{ const: "1", title: "RED" }, { const: "2", title: "BLUE" }] } } } };
  const third = await asked("elicitation/create", question);
  assert.deepEqual([third.session.status, third.session.asking], ["waiting", true]);
  assert.deepEqual(third.step.approval.followUp, { id: third.step.approval.requestId, text: "Do you prefer RED or BLUE?", options: [{ label: "RED" }, { label: "BLUE" }] });
  const reply = (step: any, body: object) => post(`${path(id)}/questions/${step.approval.requestId}`, body);
  const empty = await reply(third.step, { text: "  " });
  assert.deepEqual([empty.status, await empty.json()], [400, { error: "Enter a reply or dismiss the question." }]);
  const notAnOption = await reply(third.step, { text: "GREEN" });
  assert.deepEqual([notAnOption.status, await notAnOption.json()], [409, { error: "Choose one of the question's options: it takes no other answer." }]);
  assert.equal((await reply(third.step, { text: "BLUE" })).status, 200);
  await until(() => responses() === 3, "the answer");
  assert.deepEqual(agy.responses[2].result, { action: "accept", content: { q1: "2" } });

  const fourth = await asked("elicitation/create", question);
  assert.equal((await reply(fourth.step, { dismiss: true })).status, 200);
  await until(() => responses() === 4, "the answer");
  assert.deepEqual(agy.responses[3].result, { action: "decline" });
  assert.equal((await reply(fourth.step, { dismiss: true })).status, 409);
  assert.deepEqual(answers(), [
    { conversationId: id, answer: "approve", outcome: "done" }, { conversationId: id, answer: "approve", outcome: "gone" },
    { conversationId: id, answer: "deny", outcome: "done" },
    { conversationId: id, answer: "reply", outcome: "refused: no reply or dismiss" },
    { conversationId: id, answer: "reply", outcome: "refused: Choose one of the question's options: it takes no other answer" },
    { conversationId: id, answer: "reply", outcome: "done" }, { conversationId: id, answer: "decline", outcome: "done" },
    { conversationId: id, answer: "decline", outcome: "gone" }]);

  // A request still open when the process ends goes unanswered, and the page settles.
  await asked("session/request_permission", command);
  await agy.exit();
  await until(async () => (await snapshot(id)).session.status === "idle", "the page to settle");
  const { blocks } = await snapshot(id);
  assert.equal(blocks.filter((block: any) => block.approval?.state === "pending").length, 0);
  assert.equal(responses(), 4);
});

test("a conversation this app never ran shows and sends in its workspace's mode, never Always proceed, and in agy's own model until the user chooses one", async (t) => {
  const conversation = "a9100008-0000-4000-8000-000000000008";
  const { agy, store, repo, snapshot, send } = await driven(t);
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  assert.equal((await snapshot(conversation)).session.permissionMode, "plan");
  assert.equal((await send(conversation, "Go on.")).status, 200);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: conversation, modeId: "plan" });
  assert.deepEqual(agy.spawns.at(-1)!.argv, ["acp"]);
  assert.equal((await snapshot(conversation)).session.permissionMode, "plan");

  assert.equal((await snapshot(conversation)).session.model, null);
  assert.equal(agy.sent("session/set_model").length, 0);
});

test("+ takes a model and effort from agy's list as agy's entry: set_mode, then set_model, before the prompt, recorded and shown split; a model alone takes the first effort agy lists; without one none is sent; a refused set_model refuses the start", async (t) => {
  const { agy, repo, post, request, snapshot, methods, start } = await driven(t);
  const plus = (body: object) => post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: repo, text: "Go", permissionMode: "plan", ...body });
  const response = await plus({ model: FLASH, effort: "medium" }), { id } = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(methods(), ["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_model"), [{ sessionId: id, modelId: LISTED[1].id }]);
  const { session } = await snapshot(id);
  assert.deepEqual([session.model, session.effort, session.choices.efforts, session.permissionMode], [FLASH, "medium", ["medium", "high"], "plan"]);
  // The next + form opens with the pair as it names them, not agy's entry.
  assert.deepEqual((await (await request("/api/choices/antigravity", { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).last, { model: FLASH, effort: "medium" });
  // agy lists Flash's high first.
  const first = await (await plus({ model: FLASH })).json();
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: first.id, modelId: LISTED[0].id });
  assert.deepEqual([(await snapshot(first.id)).session.model, (await snapshot(first.id)).session.effort], [FLASH, "high"]);

  const plain = await start();
  assert.deepEqual(methods(), ["initialize", "session/new", "session/set_mode", "session/prompt"]);
  assert.equal((await snapshot(plain)).session.model, null);

  agy.answers["session/set_model"] = () => { throw new StandInError("unknown model"); };
  const refused = await plus({ model: OSS });
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "The session was not created: unknown model." }]);
  assert.deepEqual(agy.sent("session/set_model").at(-1)!.modelId, LISTED[2].id);
  await until(() => !agy.running(agy.spawns.at(-1)!), "the refused start's process to end");
  assert.equal(agy.sent("session/prompt").length, 3);
});

test("choices answer agy's entries as models with their own efforts; when agy cannot list them, choices answer none, + naming a model or a model change is refused, and + without one starts", async (t) => {
  const listed = await driven(t);
  const choices = async (app: typeof listed) => (await app.request("/api/choices/antigravity", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual(await choices(listed), { models: SPLIT, efforts: [],
    permissionModes: OFFERED_MODES, permissionMode: "default", attachmentLimits, last: {} });

  const failing = await driven(t);
  failing.agyModels.commands[MODELS_COMMAND] = () => ({ stdout: "", code: 1 });
  assert.deepEqual(await choices(failing), { models: [], efforts: [], permissionModes: OFFERED_MODES, permissionMode: "default", attachmentLimits, last: {} });
  const plus = await failing.post("/api/sessions", { targetId: "repo", agent: "antigravity", worktree: failing.repo, text: "Go",
    permissionMode: "default", model: FLASH });
  const unlisted = { error: "Antigravity's models could not be listed." };
  assert.deepEqual([plus.status, await plus.json()], [502, unlisted]);
  assert.equal(failing.agy.spawns.length, 0);
  const id = await failing.start();
  for (const body of [{ model: FLASH }, { effort: "high" }]) {
    const change = await failing.post(`${failing.path(id)}/settings`, body);
    assert.deepEqual([change.status, await change.json()], [502, unlisted]);
  }
});

test("after a restart the saved list answers choices, the page and a settings change at once while one read runs", async (t) => {
  const conversation = "a9100014-0000-4000-8000-000000000014", RETIRED = "gemini-retired";
  const saved = [{ id: `${RETIRED}-high`, label: "Gemini Retired (High)" }, ...LISTED];
  const { agyModels, store, repo, snapshot, request, post, path } = await driven(t, (data) =>
    writeFileSync(join(data, "antigravity-kept.json"), JSON.stringify({ models: { at: Date.now() - 3 * 60 * 60_000, value: saved } })));
  agyModels.commands[MODELS_COMMAND] = () => HOLD;
  const choices = await (await request("/api/choices/antigravity", { headers: { "Sec-Fetch-Site": "same-origin" } })).json();
  assert.deepEqual(choices.models.map((model: { id: string }) => model.id), [RETIRED, FLASH, OSS]);
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  assert.deepEqual((await snapshot(conversation)).session.choices.models.map((model: { id: string }) => model.id), [RETIRED, FLASH, OSS]);
  // A model agy dropped since is checked against the saved list; agy's own set_model refuses it at the send.
  assert.equal((await post(`${path(conversation)}/settings`, { model: RETIRED })).status, 200);
  assert.equal((await snapshot(conversation)).session.model, RETIRED);
  await until(() => agyModels.spawns.length === 1, "the one read");
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(agyModels.spawns.length, 1);
});

test("an effort change worked out from a model that another screen changed meanwhile is refused, and the other screen's model stays", async (t) => {
  const conversation = "a9100015-0000-4000-8000-000000000015";
  const { antigravity, store, repo, snapshot, post, path } = await driven(t, (data) =>
    writeFileSync(join(data, "antigravity-runs.json"), JSON.stringify({ [conversation]: { mode: "default", model: `${FLASH}-high` } })));
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  await until(async () => (await snapshot(conversation)).session.choices.models.length === SPLIT.length, "the kept list");
  // The other screen's change lands right after this one read the recorded model, before it is written.
  const next = antigravity.next.bind(antigravity);
  let other = true;
  t.mock.method(antigravity, "next", (id: string, workspaceMode?: string) => {
    const answer = next(id, workspaceMode);
    if (other) { other = false; antigravity.setSettings(id, { model: `${OSS}-medium` }); }
    return answer;
  });
  const refused = await post(`${path(conversation)}/settings`, { effort: "medium" });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /model was changed meanwhile/);
  const { session } = await snapshot(conversation);
  assert.deepEqual([session.model, session.effort], [OSS, "medium"]);
});

test("the page shows the recorded model, agy's list as kept (none before its first read, which no page waits for) and the settings note", async (t) => {
  const conversation = "a9100011-0000-4000-8000-000000000011";
  const { agyModels, store, repo, snapshot } = await driven(t);
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  agyModels.commands[MODELS_COMMAND] = () => HOLD;
  const first = (await snapshot(conversation)).session;
  assert.deepEqual([first.model, first.effort, first.choices.models, first.choices.efforts, first.settingsNote, "settingsUnavailable" in first],
    [null, null, [], [], SETTINGS_NOTE + OWN_MODEL_NOTE, false]);
  assert.deepEqual((await snapshot(conversation)).session.choices.models, []);
  await until(() => agyModels.spawns.length === 1, "the one read");

  const kept = await driven(t);
  kept.store.conversation(conversation, { workspace: kept.repo });
  kept.store.steps(conversation, agyLines());
  assert.deepEqual((await kept.snapshot(conversation)).session.choices.models, []);
  await until(async () => (await kept.snapshot(conversation)).session.choices.models.length === SPLIT.length, "the kept list");
  assert.deepEqual((await kept.snapshot(conversation)).session.choices.models, SPLIT.map(({ id, label }) => ({ id, label })));
  assert.equal((await kept.post(`${kept.path(conversation)}/settings`, { model: OSS })).status, 200);
  const chosen = (await kept.snapshot(conversation)).session;
  assert.deepEqual([chosen.model, chosen.effort, chosen.choices.efforts, chosen.settingsNote], [OSS, "medium", ["medium"], SETTINGS_NOTE]);
  assert.equal(kept.agyModels.spawns.length, 1);
});

test("settings change an agy conversation's model or mode, one at a time, from its next message; Always proceed restarts it, refused while a turn runs", async (t) => {
  const { agy, store, dir, start, send, turnEnd, snapshot, post, path, methods } = await driven(t);
  const id = await start();
  const set = (body: object, conversation = id) => post(`${path(conversation)}/settings`, body);
  for (const [body, error] of [
    [{ model: FLASH, permissionMode: "plan" }, "Choose an Antigravity model, effort or permission mode."],
    [{ model: FLASH, effort: "high" }, "Choose an Antigravity model, effort or permission mode."],
    [{}, "Choose an Antigravity model, effort or permission mode."],
    [{ effort: "high" }, "Choose an Antigravity model first: agy keeps the effort of its own model."],
    [{ permissionMode: "auto" }, "Not one of Antigravity's permission modes."], [{ model: "gemini-9" }, NOT_MODEL]] as const) {
    const refused = await set(body);
    assert.deepEqual([refused.status, await refused.json()], [400, { error }], JSON.stringify(body));
  }
  const missing = await set({ permissionMode: "plan" }, "a9100012-0000-4000-8000-000000000012");
  assert.deepEqual([missing.status, await missing.json()], [404, { error: "This conversation has no transcript here." }]);

  // A model change sends nothing at once; the next send sends it before its prompt.
  const calls = agy.calls.length;
  assert.deepEqual(await (await set({ model: OSS })).json(), { ok: true });
  assert.equal(agy.calls.length, calls);
  assert.equal((await snapshot(id)).session.model, OSS);
  assert.equal((await send(id, "Two")).status, 200);
  assert.deepEqual(methods().slice(-3), ["session/set_mode", "session/set_model", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: id, modelId: LISTED[2].id });

  // agy refuses the model: nothing is written, and the composer keeps the draft.
  await turnEnd(id);
  const prompts = () => agy.sent("session/prompt").length, before = prompts();
  agy.answers["session/set_model"] = () => { throw new StandInError("unknown model"); };
  const refused = await send(id, "Three");
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "The message was not sent: unknown model." }]);
  assert.equal(prompts(), before);
  agy.answers["session/set_model"] = () => ({});

  // A change into Always proceed while a turn runs is refused, and one among the other modes is not.
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "Four")).status, 200);
  const working = await set({ permissionMode: "always-proceed" });
  assert.deepEqual([working.status, await working.json()], [409, { error: "The setting was not changed: Antigravity is working on this conversation. "
    + "Change to or from Always proceed once its turn ends, or stop it first." }]);
  assert.equal((await set({ permissionMode: "accept-edits" })).status, 200);
  agy.finish();
  await until(async () => (await snapshot(id)).session.status === "idle", "the turn to end");
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return { stopReason: "end_turn" }; };

  // Once it is idle, the change is recorded and the process ends; the next send runs with the flag.
  const [first] = agy.spawns;
  assert.equal((await set({ permissionMode: "always-proceed" })).status, 200);
  assert.equal((await snapshot(id)).session.permissionMode, "always-proceed");
  assert.equal((await send(id, "Five")).status, 200);
  assert.ok(!agy.running(first));
  assert.deepEqual(agy.spawns.at(-1)!.argv, ["acp", "--dangerously-skip-permissions"]);
  assert.deepEqual(methods(), ["initialize", "session/resume", "session/set_mode", "session/set_model", "session/prompt"]);

  // A record that cannot be saved: a failure, not a conflict.
  await turnEnd(id);
  mkdirSync(join(dir, "data", "antigravity-runs.json.tmp"));
  const unsaved = await set({ permissionMode: "plan" });
  assert.deepEqual([unsaved.status, await unsaved.json()], [502, { error: "The setting was not changed: This app could not save its record of this conversation's run." }]);
  rmSync(join(dir, "data", "antigravity-runs.json.tmp"), { recursive: true });
  assert.equal((await snapshot(id)).session.permissionMode, "always-proceed");
});

test("on agy's observed list, an effort change sets the recorded model's entry with that effort, refused when the model has none; a model change keeps the effort the new model has, else takes the first agy lists", async (t) => {
  const { agy, agyModels, start, send, turnEnd, snapshot, post, path } = await driven(t);
  agyModels.commands[MODELS_COMMAND] = () => ({ stdout: OBSERVED_MODELS_LISTING + "\n" });
  const id = await start();
  const set = async (body: object) => { const response = await post(`${path(id)}/settings`, body); return [response.status, await response.json()]; };
  const shown = async () => { const { session } = await snapshot(id); return [session.model, session.effort, session.choices.efforts]; };
  const refused = (error: string) => [400, { error }];
  const ok = [200, { ok: true }];

  assert.deepEqual(await set({ model: "gemini-4-neon" }), ok);
  assert.deepEqual(await shown(), ["gemini-4-neon", "high", ["low", "medium", "high", "xhigh"]]);
  assert.deepEqual(await set({ effort: "xhigh" }), ok);
  assert.deepEqual(await shown(), ["gemini-4-neon", "xhigh", ["low", "medium", "high", "xhigh"]]);
  assert.deepEqual(await set({ model: "gemini-4-hydrogen" }), ok);
  assert.deepEqual(await shown(), ["gemini-4-hydrogen", "xhigh", ["low", "medium", "high", "xhigh"]]);
  // Carbon has no xhigh: agy lists medium first for it.
  assert.deepEqual(await set({ model: "gemini-4-carbon" }), ok);
  assert.deepEqual(await shown(), ["gemini-4-carbon", "medium", ["low", "medium", "high"]]);
  assert.deepEqual(await set({ effort: "xhigh" }), refused(NOT_EFFORT));
  assert.deepEqual(await set({ effort: "max" }), refused(NOT_EFFORT));
  assert.deepEqual(await shown(), ["gemini-4-carbon", "medium", ["low", "medium", "high"]]);
  // An entry id is not a model, and an Orchestrator variant is a model with no efforts.
  assert.deepEqual(await set({ model: "gemini-4-neon-high" }), refused(NOT_MODEL));
  assert.deepEqual(await set({ model: "gemini-pro-orchestrator" }), ok);
  assert.deepEqual(await shown(), ["gemini-pro-orchestrator", null, []]);
  assert.deepEqual(await set({ effort: "high" }), refused(NOT_EFFORT));
  assert.equal((await send(id, "Go on.")).status, 200);
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: id, modelId: "gemini-pro-orchestrator" });
  await turnEnd(id);
  assert.deepEqual(await set({ model: "claude-opus-5-5" }), ok);
  assert.deepEqual(await set({ effort: "low" }), ok);
  assert.equal((await send(id, "And again.")).status, 200);
  assert.deepEqual(agy.sent("session/set_model").at(-1), { sessionId: id, modelId: "claude-opus-5-5-low" });
});

test("a recorded entry agy does not list shows as itself with no effort, though its id ends in an effort, and takes no effort change", async (t) => {
  const conversation = "a9100014-0000-4000-8000-000000000014";
  const { store, repo, snapshot, post, path } = await driven(t, (data) =>
    writeFileSync(join(data, "antigravity-runs.json"), JSON.stringify({ [conversation]: { mode: "default", model: "gemini-9-high" } })));
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  await until(async () => (await snapshot(conversation)).session.choices.models.length === SPLIT.length, "the kept list");
  const { session } = await snapshot(conversation);
  assert.deepEqual([session.model, session.effort, session.choices.efforts], ["gemini-9-high", null, []]);
  const refused = await post(`${path(conversation)}/settings`, { effort: "low" });
  assert.deepEqual([refused.status, await refused.json()], [400, { error: "Antigravity no longer lists this conversation's model. Choose a model first." }]);
});

test("a null model (keep agy's current model) clears a recorded model agy refuses, without agy's list and during a turn, so the next send carries no set_model", async (t) => {
  const conversation = "a9100013-0000-4000-8000-000000000013";
  const { agy, agyModels, store, repo, snapshot, send, post, path } = await driven(t, (data) =>
    writeFileSync(join(data, "antigravity-runs.json"), JSON.stringify({ [conversation]: { mode: "default", model: "gemini-retired" } })));
  agyModels.commands[MODELS_COMMAND] = () => ({ stdout: "", code: 1 });
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  const shown = (await snapshot(conversation)).session;
  // A recorded entry agy does not list shows as itself, with no effort.
  assert.deepEqual([shown.model, shown.effort, shown.choices.models, shown.choices.efforts], ["gemini-retired", null, [], []]);
  agy.answers["session/set_model"] = () => { throw new StandInError("unknown model"); };
  const stuck = await send(conversation, "One");
  assert.deepEqual([stuck.status, await stuck.json()], [502, { error: "The message was not sent: unknown model." }]);
  const prompts = () => agy.sent("session/prompt").length;
  assert.equal(prompts(), 0);

  const cleared = await post(`${path(conversation)}/settings`, { model: null });
  assert.deepEqual([cleared.status, await cleared.json()], [200, { ok: true }]);
  assert.equal((await snapshot(conversation)).session.model, null);
  agy.answers["session/prompt"] = (params) => { store.typed(conversation, params.prompt[0].text); return HOLD; };
  assert.equal((await send(conversation, "One")).status, 200);
  assert.deepEqual([prompts(), agy.sent("session/set_model").length], [1, 1]);
  // During a turn it touches no process, so it is not refused.
  assert.equal((await post(`${path(conversation)}/settings`, { model: null })).status, 200);
  agy.finish();

  // Claude Code and Codex take no null model.
  for (const agent of ["claude", "codex"]) {
    const refused = await post(`/api/conversations/${agent}/${conversation}/settings`, { model: null });
    assert.deepEqual([refused.status, await refused.json()], [400, { error: "Not a model, effort or permission mode." }]);
  }
});

test("a workspace in Always proceed gives a conversation this app never ran Default", async (t) => {
  const conversation = "a9100009-0000-4000-8000-000000000009";
  const app = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ["antigravity"], permissionMode: "always-proceed" }]);
  const store = antigravityStore(join(app.dir, "antigravity")), repo = join(app.dir, "repo");
  store.conversation(conversation, { workspace: repo });
  store.steps(conversation, agyLines());
  const path = `/api/conversations/antigravity/${conversation}`;
  assert.equal((await (await app.request(path)).json()).session.permissionMode, "default");
  assert.equal((await app.post(`${path}/messages`, { text: "Go on.", requestId: randomUUID() })).status, 200);
  assert.deepEqual(app.agy.spawns.at(-1)!.argv, ["acp"]);
  assert.deepEqual(app.agy.sent("session/set_mode").at(-1), { sessionId: conversation, modeId: "default" });
});

test("while agy's list says another program works on a conversation, the page cannot send and Send is refused", async (t) => {
  const conversation = "a9100010-0000-4000-8000-000000000010";
  const { agy, store, repo, snapshot, send, path, post } = await driven(t);
  store.conversation(conversation, { workspace: repo, working: true });
  store.steps(conversation, agyLines());
  const { session } = await snapshot(conversation);
  const notice = "Antigravity is working on this conversation in another program. Send to it or stop it there.";
  assert.deepEqual([session.status, session.cannotSend], ["running", notice]);
  const refused = await send(conversation, "Go on.");
  assert.deepEqual([refused.status, await refused.json()], [502, { error: `The message was not sent: ${notice}` }]);
  assert.equal((await post(`${path(conversation)}/stop`, {})).status, 502);
  assert.equal(agy.spawns.length, 0);
});

test("a working status agy wrote when this app's own turn started is not another program's once that turn ends", async (t) => {
  const { agy, store, repo, start, snapshot, send, turnEnd } = await driven(t);
  const startedAt = Date.now();
  const id = await start("One");
  // agy wrote its row when the turn started and has not marked it idle yet; this app's process still runs.
  store.conversation(id, { workspace: repo, working: true, modified: startedAt });
  const { session } = await snapshot(id);
  assert.deepEqual([session.status, session.cannotSend], ["idle", undefined]);
  assert.equal((await send(id, "Two")).status, 200);
  assert.equal(agy.spawns.length, 1);
  // A working status written after that turn ended is another program's.
  await turnEnd(id);
  store.conversation(id, { workspace: repo, working: true, modified: Date.now() + 1_000 });
  assert.equal((await snapshot(id)).session.cannotSend, "Antigravity is working on this conversation in another program. Send to it or stop it there.");
});

test("after a restart, a working status agy wrote before this app's process ended is idle, and Send resumes", async (t) => {
  const conversation = "a9100011-0000-4000-8000-000000000011";
  // A process of this app's ran it when the service stopped: its run mark is left over.
  const { agy, store, repo, snapshot, send, methods } = await driven(t, (data) =>
    writeFileSync(join(data, "antigravity-runs.json"), JSON.stringify({ [conversation]: { mode: "accept-edits", processSince: Date.now() - 120_000 } })));
  store.conversation(conversation, { workspace: repo, working: true, modified: Date.now() - 60_000 });
  store.steps(conversation, agyLines(), Date.now() - 60_000);
  const { session } = await snapshot(conversation);
  assert.deepEqual([session.status, session.cannotSend, session.permissionMode], ["idle", undefined, "accept-edits"]);
  assert.equal((await send(conversation, "Go on.")).status, 200);
  assert.deepEqual(methods(), ["initialize", "session/resume", "session/set_mode", "session/prompt"]);
  assert.deepEqual(agy.sent("session/set_mode").at(-1), { sessionId: conversation, modeId: "accept-edits" });
});

test("activity counts a conversation beyond the sidebar's recent rows while this app's process runs its turn or holds a request for it", async (t) => {
  const { agy, store, start, send, snapshot, request, repo, dir } = await driven(t);
  const id = await start();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "Run ls.")).status, 200);
  // Its transcript is quiet for 10 minutes, behind 30 newer idle conversations in the same workspace.
  const quiet = (Date.now() - 10 * 60_000) / 1000;
  const file = join(dir, "antigravity", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  utimesSync(file, quiet, quiet);
  for (let i = 0; i < 30; i++) {
    const newer = randomUUID();
    store.conversation(newer, { workspace: repo, modified: Date.now() - 60_000 });
    store.steps(newer, agyLines(), Date.now() - 60_000 + i * 1_000);
  }
  const activity = async () => {
    const body = await (await request("/api/workspaces/repo?sessions=only")).json();
    assert.equal(body.sessions.length, 30);
    assert.ok(!body.sessions.some((row: any) => row.conversation.id === id), "it is beyond the recent rows");
    return body.activity.find((entry: any) => entry.id === "repo");
  };
  assert.deepEqual([(await activity()).working, (await activity()).waiting], [[`antigravity:${id}`], []]);
  agy.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "call-1", title: "ls", kind: "execute", rawInput: { CommandLine: "ls" } },
    options: [{ optionId: "once", name: "Allow", kind: "allow_once" }] });
  await until(async () => (await snapshot(id)).session.status === "waiting", "the request on the page");
  assert.deepEqual([(await activity()).working, (await activity()).waiting], [[], [`antigravity:${id}`]]);
});

test("pin, rename and Not waiting act on an agy conversation as this app's own", async (t) => {
  const { post, store, repo } = await setUp(t);
  store.conversation(ID.working, { workspace: repo });
  store.steps(ID.working, agyLines());
  const path = `/api/conversations/antigravity/${ID.working}`;
  for (const [action, body] of [["pin", { pinned: true }], ["rename", { title: "Mine" }], ["not-waiting", { asked: "x" }]] as const)
    assert.equal((await post(`${path}/${action}`, body)).status, 200, action);
  assert.equal((await post(`${path}/resume`, {})).status, 400);
});

test("a followed agy conversation changes when this app's process holds a request or ends, with no file written", { timeout: 15_000 }, async (t) => {
  const { app, agy, store, start, send } = await driven(t);
  const id = await start();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "Run ls.")).status, 200);
  const updates = await updateStream(app, t);
  assert.equal((await updates.follow({ agent: "antigravity", id })).status, 200);
  const changed = { type: "conversation-changed" };
  // Waits for the next change, after the watches' own starts.
  const quietThen = async (change: () => void) => {
    for (let next = updates.next(); ;) {
      const event = await Promise.race([next, new Promise((done) => setTimeout(done, 300, "quiet"))]);
      if (event === "quiet") { change(); return next; }
      next = updates.next();
    }
  };
  assert.deepEqual(await quietThen(() => agy.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "call-1", title: "ls",
    kind: "execute", rawInput: { CommandLine: "ls" } }, options: [{ optionId: "once", name: "Allow", kind: "allow_once" }] })), changed);
  assert.deepEqual(await quietThen(() => { void agy.exit(); }), changed);
});

test("busy sends wait for prompt completion, in order, with removal, deduplication and no competing send", async (t) => {
  const { agy, store, start, send, snapshot, path, post } = await driven(t);
  const id = await start();
  const prompts = () => agy.sent("session/prompt").map((p) => p.prompt[0].text);
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await send(id, "First")).status, 200);
  const second = randomUUID(), removed = randomUUID();
  const queue = (text: string, key: string = randomUUID()) => send(id, text, key);
  assert.equal((await queue("/command")).status, 400);
  assert.deepEqual(await (await queue("Second", second)).json(), { status: "queued" });
  assert.deepEqual(await (await queue("Second", second)).json(), { status: "queued" });
  assert.equal((await queue("Remove", removed)).status, 200);
  assert.equal((await queue("Third")).status, 200);
  assert.equal((await post(path(id) + "/withdraw", { requestId: removed })).status, 200);
  const files = [{ filename: "note.txt", mimeType: "text/plain", content: "YQ==" }];
  const refused = await send(id, "File", randomUUID(), { files });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /Attach files once the turn ends/);
  assert.deepEqual((await snapshot(id)).session.messageQueue.queued.map((m: any) => m.text), ["Second", "Third"]);
  assert.equal(prompts().length, 2);
  agy.finish();
  await until(() => prompts().at(-1) === "Second");
  await until(async () => (await snapshot(id)).session.messageQueue?.queued.length === 1);
  assert.deepEqual(await (await queue("Second", second)).json(), {});
  assert.equal(prompts().length, 3);
  agy.finish();
  await until(() => prompts().at(-1) === "Third");
  await until(async () => !(await snapshot(id)).session.messageQueue);
  assert.deepEqual(prompts().slice(1), ["First", "Second", "Third"]);
  agy.finish();
});

test("interruption or a failed destination or delivery check leaves follow-ups recoverable", async (t) => {
  const { agy, store, start, send, snapshot, path, post, repo } = await driven(t);
  for (const reason of ["stop", "max_tokens", "exit", "refusal", "other"]) {
    const id = await start();
    agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
    await send(id, "Working");
    for (const text of ["Next", "Last"]) assert.equal((await send(id, text, randomUUID())).status, 200);
    const before = agy.sent("session/prompt").length;
    if (reason === "stop") assert.equal((await post(path(id) + "/stop", {})).status, 200);
    if (reason === "max_tokens") agy.finish(reason);
    if (reason === "other") {
      store.conversation(id, { workspace: repo, working: true, modified: Date.now() + 10_000 });
      agy.finish();
    }
    if (reason === "exit") await agy.exit();
    if (reason === "refusal") {
      agy.answers["session/prompt"] = () => { throw new StandInError("refused"); };
      agy.finish();
    }
    await until(async () => (await snapshot(id)).session.messageQueue?.error);
    const queue = (await snapshot(id)).session.messageQueue;
    assert.deepEqual(queue.queued.map((m: any) => m.text), ["Next", "Last"]);
    assert.equal(agy.sent("session/prompt").length, before + Number(reason === "refusal"));
    agy.answers["session/prompt"] = (params) => { store.typed(params.sessionId, params.prompt[0].text); return { stopReason: "end_turn" }; };
  }
});

test("ten follow-ups fit and removing one frees a place", async (t) => {
  const { agy, store, start, send, snapshot, post, path } = await driven(t);
  const id = await start();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await send(id, "Working");
  const queue = () => send(id, "Next", randomUUID());
  for (let n = 0; n < 10; n++) assert.equal((await queue()).status, 200);
  const full = (await snapshot(id)).session.messageQueue;
  assert.equal((await queue()).status, 502);
  assert.deepEqual((await snapshot(id)).session.messageQueue, full);
  assert.equal((await post(path(id) + "/withdraw", { requestId: full.queued[0].requestId })).status, 200);
  assert.equal((await queue()).status, 200);
});

test("a late end_turn after an unconfirmed send cannot release a queued follow-up", async (t) => {
  const { agy, start, send, snapshot } = await driven(t);
  const id = await start();
  agy.answers["session/prompt"] = () => HOLD;
  const pending = send(id, "Working");
  await until(() => agy.sent("session/prompt").length === 2);
  assert.equal((await send(id, "Wait", randomUUID())).status, 200);
  assert.equal((await pending).status, 502);
  agy.finish();
  await until(async () => (await snapshot(id)).session.messageQueue?.error);
  assert.equal(agy.sent("session/prompt").length, 2);
});

test("the conversation stays running and Stop prevents a queued prompt during configuration", async (t) => {
  const { agy, store, start, send, snapshot, post, path } = await driven(t);
  const id = await start();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await send(id, "Working");
  const key = randomUUID();
  await send(id, "Next", key);
  let release!: () => void;
  const configuring = new Promise<void>((done) => { release = done; });
  agy.answers["session/set_mode"] = async () => { await configuring; return {}; };
  agy.finish();
  await until(() => agy.sent("session/set_mode").length === 3);
  const session = (await snapshot(id)).session;
  assert.equal(session.status, "running");
  assert.equal(session.messageQueue.sending, key);
  assert.equal((await post(path(id) + "/stop", {})).status, 200);
  release();
  await until(async () => !(await snapshot(id)).session.messageQueue.sending);
  assert.equal(agy.sent("session/prompt").length, 2);
});

test("Stop is available during direct Send preparation and prevents the write", async (t) => {
  const { agy, start, send, snapshot, post, path } = await driven(t);
  const id = await start();
  let release!: () => void;
  const configuring = new Promise<void>((done) => { release = done; });
  agy.answers["session/set_mode"] = async () => { await configuring; return {}; };
  const pending = send(id, "Direct");
  await until(() => agy.sent("session/set_mode").length === 2);
  const { session } = await snapshot(id);
  assert.equal(session.status, "running");
  assert.equal(session.turnStartedAt, undefined);
  assert.equal((await post(path(id) + "/stop", {})).status, 200);
  release();
  assert.equal((await pending).status, 502);
  assert.equal(agy.sent("session/prompt").length, 1);
});

test("late confirmation clears the timed-out queue head but leaves later messages stopped", async (t) => {
  const { agy, store, start, send, snapshot } = await driven(t);
  const id = await start(), key = randomUUID();
  agy.answers["session/prompt"] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  await send(id, "Direct");
  await send(id, "Late", key);
  await send(id, "Last");
  agy.answers["session/prompt"] = () => HOLD;
  agy.finish();
  await until(async () => (await snapshot(id)).session.messageQueue?.error);
  store.typed(id, "Late");
  agy.finish();
  await until(async () => (await snapshot(id)).session.status === "idle");
  const { messageQueue } = (await snapshot(id)).session;
  assert.ok(messageQueue.error);
  assert.deepEqual(messageQueue.queued.map((message: any) => message.text), ["Last"]);
  assert.deepEqual(await (await send(id, "Late", key)).json(), {});
  assert.equal(agy.sent("session/prompt").length, 3);
});

test("while the record of the modes is damaged, each setting and a send is refused with the file's name, and the conversation still shows", async (t) => {
  const { dir, store, repo, send, snapshot, post, path, agy } = await driven(t, (data) => writeFileSync(join(data, "antigravity-runs.json"), "{")), id = randomUUID(), file = join(dir, "data", "antigravity-runs.json");
  store.conversation(id, { workspace: repo });
  store.steps(id, agyLines());
  const about = /Repair or remove antigravity-runs\.json in this app’s data folder/;
  for (const body of [{ model: OSS }, { effort: "high" }, { model: null }, { permissionMode: "plan" }]) {
    const answer = await post(`${path(id)}/settings`, body);
    assert.equal(answer.status, 409, JSON.stringify(body));
    assert.match((await answer.json()).error, about);
  }
  assert.match((await (await send(id, "Two")).json()).error, about);
  const { session, blocks } = await snapshot(id);
  assert.match(session.cannotSend, about);
  assert.deepEqual([session.permissionMode, blocks.length > 0], [null, true]);
  assert.deepEqual([readFileSync(file, "utf8"), agy.spawns.length], ["{", 0]);
});
