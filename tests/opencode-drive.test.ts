// Driving OpenCode conversations (opencode-drive.ts): no message goes out twice, one that is not known to have arrived is
// said to be so, and only what a card shows whole is approved. The server is the stand-in, the database synthetic.
import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import type { OpencodeDrive } from "../src/opencode/opencode-drive.ts";
import { createOpencodeConversations } from "../src/opencode/opencode-conversations.ts";
import { matches, type OpencodeMode } from "../src/opencode/opencode-modes.ts";
import type { Rule } from "../src/opencode/opencode-server.ts";
import { OpencodeQueued, OpencodeSends } from "../src/store.ts";
import { opencodeId } from "./fixture.ts";
import { until, world } from "./opencode-world.ts";

const OWN: Rule[] = [{ permission: "*", pattern: "*", action: "allow" }];

test("a session starts in each mode with its agent, and Ask first with its rules", async (t) => {
  const { drive, folder, opencode, rows, texts, started } = world(t);
  const own = await started(), plan = await started("plan");
  await opencode.put({ agent: [{ name: "build", permission: [...OWN, { permission: "bash", pattern: "rm *", action: "deny" }] }], tools: ["bash", "deploy"] });
  const ask = await started("ask-first"), [row] = rows("SELECT metadata, permission FROM session WHERE id = ?", ask), rules = JSON.parse(row!.permission as string) as Rule[];
  assert.deepEqual([own, plan, ask].map((id) => rows("SELECT agent, directory FROM session WHERE id = ?", id)[0]).map((row) => ({ ...row })), ["build", "plan", "build"].map((agent) => ({ agent, directory: folder })));
  assert.deepEqual([own, plan, ask].map(texts), [["First"], ["First"], ["First"]]);
  assert.deepEqual(rows("SELECT metadata, permission FROM session WHERE id = ?", own).map((row) => ({ ...row })), [{ metadata: null, permission: null }]);
  assert.deepEqual(JSON.parse(row!.metadata as string), { codingSessionsMode: "ask-first" });
  assert.deepEqual([rules[0], rules.at(-1)], [{ permission: "*", pattern: "*", action: "ask" }, { permission: "task", pattern: "*", action: "deny" }]);
  assert.ok(rules.some(({ permission, pattern, action }) => permission === "bash" && pattern === "rm *" && action === "deny"));
  await drive.send(plan, { text: "Second", requestId: "2" });
  assert.equal(opencode.requests().findLast(({ path }) => path.endsWith("/prompt_async"))!.body.agent, "plan");
});

test("a message for a model OpenCode no longer offers is not sent, and a list that cannot be read stops none", async (t) => {
  const { drive, folder, opencode, started, texts, prompts, sent } = world(t), id = await started();
  const offer = (...models: string[]) => opencode.put({ providers: { providers: [{ id: "example", models: Object.fromEntries(models.map((model) => [model, {}])) }] } });
  await offer("another-model");
  const before = sent();
  await assert.rejects(drive.send(id, { text: "Second", requestId: "2" }), (error: Error) => error instanceof RpcUnavailable && /does not offer default-model here now\. Choose another under Model in the settings.*Nothing was sent/.test(error.message));
  assert.equal(sent(), before);
  assert.equal(opencode.requests().findLast(({ path }) => path === "/config/providers")!.folder, folder);
  // The same press goes out once the model is back.
  await offer("another-model", "default-model");
  await drive.send(id, { text: "Second", requestId: "2" });
  await opencode.put({ providers: undefined, refuse: { "/config/providers": [500, {}] } });
  await drive.send(id, { text: "Third", requestId: "3" });
  await opencode.put({ refuse: {}, mute: "/config/providers" });
  await drive.send(id, { text: "Fourth", requestId: "4" });
  assert.deepEqual([texts(id), prompts().length], [["First", "Second", "Third", "Fourth"], 4]);
});

/** As OpenCode decides (permission/index.ts at 1.18.32): the last rule that matches, else ask. */
const decide = (rules: Rule[], permission: string, pattern = "*") => rules.findLast((rule) => matches(permission, rule.permission) && matches(pattern, rule.pattern))?.action ?? "ask";
/** Waits for the mode of the message just sent: OpenCode stores the message first, and then the rules that leave Ask first. */
const inMode = (drive: Pick<OpencodeDrive, "next">, id: string, mode: OpencodeMode) => until(() => drive.next(id)!.mode === mode);
const RM: Rule = { permission: "bash", pattern: "rm *", action: "deny" };

test("the mode changes with the next message, in every direction, for the session and its subagents", async (t) => {
  const { drive, opencode, rows, started, prompts } = world(t), build = [...OWN, RM], modes: OpencodeMode[] = ["own-rules", "plan", "ask-first"];
  await started();
  await opencode.put({ agent: [{ name: "build", permission: build }], tools: ["bash", "deploy"] });
  for (const from of modes) for (const to of modes.filter((mode) => mode !== from)) {
    const id = await started(from), where = `${from} to ${to}`, before = opencode.requests().filter(({ method }) => method !== "GET").length;
    assert.equal(drive.choose(id, { mode: to }), "done");
    assert.deepEqual([drive.next(id)!.mode, drive.next(id)!.state, opencode.requests().filter(({ method }) => method !== "GET").length], [to, "waiting", before], where);
    await drive.send(id, { text: "Second", requestId: where });
    await inMode(drive, id, to);
    const rules = JSON.parse(rows("SELECT permission FROM session WHERE id = ?", id)[0]!.permission as string ?? "[]") as Rule[], all = [...build, ...rules];
    // A subagent gets its parent's denies and folder rules.
    const child = [...build, ...rules.filter(({ permission, action }) => action === "deny" || permission === "external_directory")];
    assert.deepEqual([drive.next(id), prompts().at(-1)!.body.agent], [{ mode: to, model: "example/default-model", effort: undefined }, to === "plan" ? "plan" : "build"], where);
    const open = to === "ask-first" ? ["ask", "deny", "deny"] : ["allow", "allow", "allow"];
    assert.deepEqual([decide(all, "bash", "ls"), decide(all, "task"), decide(child, "deploy")], open, where);
    assert.deepEqual([all, child].map((list) => decide(list, "bash", "rm x")), ["deny", "deny"], where);
    // It stays so, and another change works again.
    await drive.send(id, { text: "Third", requestId: `${where} 3` });
    await inMode(drive, id, to);
    drive.choose(id, { mode: from });
    await drive.send(id, { text: "Fourth", requestId: `${where} 4` });
    await inMode(drive, id, from);
  }
});

test("a session's own rules and metadata outlive Ask first, or it cannot be left", async (t) => {
  const { drive, opencode, rows, store, started } = world(t), run = ["question", "plan_enter", "plan_exit"].map((permission): Rule => ({ permission, action: "deny", pattern: "*" })), id = await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }] });
  const have = (rules: Rule[]) => store.write((database) => database.prepare("UPDATE session SET permission = ?, metadata = ? WHERE id = ?").run(JSON.stringify(rules), JSON.stringify({ theirs: 1 }), id));
  const kept = () => { const [row] = rows("SELECT permission, metadata FROM session WHERE id = ?", id); return { rules: JSON.parse(row!.permission as string) as Rule[], metadata: JSON.parse(row!.metadata as string) }; };
  let n = 0;
  const go = async (mode: OpencodeMode) => { assert.equal(drive.choose(id, { mode }), "done"); await drive.send(id, { text: "On", requestId: `go ${n++}` }); await inMode(drive, id, mode); };
  have(run);
  await go("ask-first");
  assert.deepEqual([decide([...OWN, ...kept().rules], "question"), kept().metadata], ["deny", { theirs: 1, codingSessionsMode: "ask-first" }]);
  await go("own-rules");
  assert.deepEqual(kept().rules.slice(0, -1).map((rule) => ({ ...rule })), run);
  await go("ask-first");
  await go("plan");
  assert.equal(kept().rules.length, 4);
  // The message field that leaves Ask first knows only whole tools.
  have([RM]);
  await go("ask-first");
  assert.deepEqual(drive.choose(id, { mode: "plan" }), { refused: "This session has rules of its own that would be lost. Start a new session for another mode" });
  assert.equal(drive.next(id)!.state, undefined);
});

test("a fork of an Ask first session, which OpenCode makes without its rules, does not count as one", async (t) => {
  const { drive, opencode, store, started } = world(t);
  await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }] });
  const id = await started("ask-first");
  store.write((database) => database.prepare("UPDATE session SET permission = NULL WHERE id = ?").run(id));
  assert.equal(drive.next(id)!.mode, "own-rules");
});

test("when OpenCode keeps the rules of Ask first, the session stays in it and the reason shows", async (t) => {
  const { drive, app, opencode, started, texts } = world(t);
  await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }], keepsRules: true });
  const id = await started("ask-first");
  drive.choose(id, { mode: "own-rules" });
  await drive.send(id, { text: "Second", requestId: "2" });
  await until(() => drive.next(id)!.state === "stuck");
  assert.deepEqual([texts(id), drive.next(id)!.mode, app().next(id)!.state], [["First", "Second"], "ask-first", "stuck"]);
  // It may be tried again.
  await opencode.put({ keepsRules: false });
  drive.choose(id, { mode: "own-rules" });
  await drive.send(id, { text: "Third", requestId: "3" });
  await inMode(drive, id, "own-rules");
  assert.equal(drive.next(id)!.state, undefined);
});

test("a choice outlives a restart, goes out once, and gives way when another program changed the session", async (t) => {
  const { drive, app, store, started, prompts, texts, opencode } = world(t), id = await started(), use = (model: string, variant = "default") =>
    store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(JSON.stringify({ id: model, providerID: "example", variant }), id));
  drive.choose(id, { model: "example/large/v1", effort: "high" });
  const again = app();
  assert.deepEqual(again.next(id), { mode: "own-rules", model: "example/large/v1", effort: "high", state: "waiting" });
  await again.send(id, { text: "Second", requestId: "2" });
  assert.deepEqual([prompts().at(-1)!.body.model, prompts().at(-1)!.body.variant], [{ providerID: "example", modelID: "large/v1" }, "high"]);
  // The session is back to what it had when they chose: the choice is spent.
  use("default-model");
  assert.deepEqual(again.next(id), { mode: "own-rules", model: "example/default-model", effort: undefined });
  // Choosing what it has is no choice.
  again.choose(id, { mode: "plan" }); again.choose(id, { mode: "own-rules" });
  assert.equal(again.next(id)!.state, undefined);
  // The terminal goes on with another model: a send says so once, before anything goes out.
  again.choose(id, { mode: "ask-first" });
  use("terminals-model", "low");
  assert.deepEqual(again.next(id), { mode: "own-rules", model: "example/terminals-model", effort: "low", state: "dropped" });
  await assert.rejects(again.send(id, { text: "Third", requestId: "3" }), (error: Error) => error instanceof RpcUnavailable && /your choice was dropped/.test(error.message));
  assert.deepEqual(texts(id), ["First", "Second"]);
  await again.send(id, { text: "Third", requestId: "3" });
  assert.deepEqual([texts(id).length, prompts().at(-1)!.body.model.modelID, prompts().at(-1)!.body.variant], [3, "terminals-model", "low"]);
  // An effort they chose that is gone since is refused; the session's own is not looked up.
  await opencode.put({ providers: { providers: [{ id: "example", models: { "terminals-model": { name: "Small", variants: { high: {} } } } }] } });
  await again.send(id, { text: "Fourth", requestId: "4" });
  again.choose(id, { effort: "max" });
  await assert.rejects(again.send(id, { text: "Fifth", requestId: "5" }), /does not offer the effort max for Small here now/);
  assert.equal(again.next(id)!.state, "waiting");
});

test("what was chosen beside Ask first still waits when the message is refused", async (t) => {
  const { drive, opencode, started } = world(t), id = await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }], prompt: { fails: "No credit" } });
  drive.choose(id, { mode: "ask-first" }); drive.choose(id, { model: "example/other" });
  await assert.rejects(drive.send(id, { text: "Second", requestId: "2" }), RpcRefused);
  assert.deepEqual(drive.next(id), { mode: "ask-first", model: "example/other", effort: undefined, state: "waiting" });
});

test("a choice made after a message that arrives late waits for the next one", async (t) => {
  const { app, opencode, started, texts } = world(t), drive = app(150), id = await started();
  drive.choose(id, { mode: "plan" });
  await opencode.put({ prompt: { after: 400 } });
  await assert.rejects(drive.send(id, { text: "Second", requestId: "2" }), RpcUnconfirmed);
  await until(() => texts(id).length === 2);
  assert.deepEqual(drive.next(id), { mode: "plan", model: "example/default-model", effort: undefined }); // it went out with it
  drive.choose(id, { mode: "own-rules" });
  await drive.send(id, { text: "Second", requestId: "2" }); // the same press only looks
  assert.deepEqual([drive.next(id)!.mode, drive.next(id)!.state], ["own-rules", "waiting"]);
});

test("a dropped choice stays dropped when the terminal changes the session back", async (t) => {
  const { drive, app, store, started } = world(t), id = await started(), use = (model: string) =>
    store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(JSON.stringify({ id: model, providerID: "example", variant: "default" }), id));
  drive.choose(id, { model: "example/large/v1" });
  use("other");
  assert.equal(drive.next(id)!.state, "dropped");
  use("default-model");
  assert.equal(app().next(id)!.state, "dropped");
  // One that already holds is no choice any more.
  drive.choose(id, { model: "example/large/v1" });
  use("large/v1");
  assert.equal(drive.next(id)!.state, undefined);
  use("default-model");
  assert.equal(drive.next(id)!.state, undefined);
});

test("nothing is chosen while a message that may change the settings is not known to have arrived", async (t) => {
  const { app, opencode, started, texts } = world(t), drive = app(100);
  await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }] });
  const id = await started("ask-first");
  drive.choose(id, { mode: "own-rules" });
  await opencode.put({ keepsRules: true, prompt: { after: 500 } });
  await assert.rejects(drive.send(id, { text: "Second", requestId: "2" }), RpcUnconfirmed);
  const outcome = drive.choose(id, { mode: "ask-first" });
  assert.ok(outcome !== "done" && /not known yet/.test(outcome.refused));
  await until(() => texts(id).length === 2);
  // It arrived late, and its rules are read back all the same.
  await until(() => drive.next(id)!.state === "stuck");
  assert.equal(drive.choose(id, { mode: "own-rules" }), "done");
});

test("a session whose own rules begin like Ask first does not enter it, so it keeps what it denies", async (t) => {
  const { drive, store, started } = world(t), id = await started();
  store.write((database) => database.prepare("UPDATE session SET permission = ? WHERE id = ?").run(JSON.stringify([{ permission: "*", pattern: "*", action: "ask" }, { permission: "webfetch", pattern: "*", action: "deny" }]), id));
  const outcome = drive.choose(id, { mode: "ask-first" });
  assert.ok(outcome !== "done" && /would be lost/.test(outcome.refused));
  assert.equal(drive.next(id)!.mode, "own-rules");
});

test("a change of the mode alone keeps an effort the model no longer lists", async (t) => {
  const { drive, store, opencode, started, texts } = world(t), id = await started();
  store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(JSON.stringify({ id: "default-model", providerID: "example", variant: "max" }), id));
  await opencode.put({ providers: { providers: [{ id: "example", models: { "default-model": {} } }] } });
  drive.choose(id, { mode: "plan" });
  await drive.send(id, { text: "Second", requestId: "2" });
  assert.equal(texts(id).length, 2);
});

test("a start takes a model, unless OpenCode no longer offers it", async (t) => {
  const { drive, folder, opencode, prompts, rows, started } = world(t);
  await started();
  await opencode.put({ providers: { providers: [{ id: "example", models: { "large/v1": { variants: { high: {} } } } }] } });
  const count = () => rows("SELECT id FROM session").length, before = count();
  for (const model of [{ model: "example/gone" }, { model: "example/large/v1", effort: "max" }]) {
    const outcome = await drive.start(folder, "Text", "own-rules", model);
    assert.ok(outcome.kind === "refused" && /does not offer.*Choose another .*in this form.*Nothing was sent/.test(outcome.reason));
  }
  assert.equal(count(), before);
  assert.equal((await drive.start(folder, "Text", "own-rules", { model: "example/large/v1", effort: "high" })).kind, "started");
  assert.deepEqual([prompts().at(-1)!.body.model.modelID, prompts().at(-1)!.body.variant], ["large/v1", "high"]);
});

test("a message goes on with what another program left while it was prepared", async (t) => {
  const { drive, started, store, prompts, texts } = world(t), id = await started();
  let asked = 0;
  await drive.send(id, { text: "Second", requestId: "2" }, () => {
    if (++asked === 2) store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(JSON.stringify({ id: "newer-model", providerID: "example", variant: "high" }), id));
  });
  assert.deepEqual([asked, texts(id), prompts().at(-1)!.body.model, prompts().at(-1)!.body.variant], [2, ["First", "Second"], { providerID: "example", modelID: "newer-model" }, "high"]);
});

test("Ask first without OpenCode's build agent starts and sends nothing", async (t) => {
  const { drive, folder, opencode, sent, started, prompts } = world(t);
  await started();
  await opencode.put({ agent: [{ name: "build", permission: OWN }] });
  const id = await started("ask-first"), before = sent();
  await opencode.put({ agent: [{ name: "plan", permission: OWN }] });
  const outcome = await drive.start(folder, "Text", "ask-first");
  assert.ok(outcome.kind === "refused" && /needs OpenCode's build agent/.test(outcome.reason));
  await assert.rejects(drive.send(id, { text: "More", requestId: "1" }), (error: Error) => error instanceof RpcUnavailable && /build agent/.test(error.message));
  assert.equal(sent(), before);
  assert.equal(prompts().length, 2);
});

test("before each Ask first message a rule the user added holds, and one they removed no longer does", async (t) => {
  const { drive, opencode, rows, started } = world(t);
  const settings = async (...user: Rule[]) => { await opencode.put({ agent: [{ name: "build", permission: [...OWN, ...user] }], tools: ["bash"] }); return [...OWN, ...user]; };
  await started();
  const deny = (pattern: string): Rule => ({ permission: "bash", pattern, action: "deny" });
  await settings(deny("curl *"));
  const id = await started("ask-first"), changes = () => opencode.requests().filter(({ method }) => method === "PATCH").length;
  const decide = (agent: Rule[], command: string) => [...agent, ...JSON.parse(rows("SELECT permission FROM session WHERE id = ?", id)[0]!.permission as string) as Rule[]]
    .findLast((rule) => matches("bash", rule.permission) && matches(command, rule.pattern))!.action;
  await drive.send(id, { text: "Same settings", requestId: "1" });
  assert.equal(changes(), 0);
  const now = await settings(deny("wget *"));
  await drive.send(id, { text: "Other settings", requestId: "2" });
  assert.deepEqual([changes(), decide(now, "wget x"), decide(now, "curl x"), decide(now, "ls")], [1, "deny", "ask", "ask"]);
  // OpenCode now keeps the rules' fields in another order, which is no change.
  await drive.send(id, { text: "Same again", requestId: "3" });
  assert.equal(changes(), 1);
});

test("a session another program took meanwhile gets nothing, although the server runs by then", async (t) => {
  const { drive, started, prompts, texts } = world(t), id = await started(), before = prompts().length;
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }, () => { throw new RpcUnavailable("Another program works in it"); }), /Another program/);
  assert.equal(prompts().length, before);
  // Nothing of it holds back the next press.
  await drive.send(id, { text: "Hello", requestId: "1" });
  assert.deepEqual(texts(id), ["First", "Hello"]);
});

test("a message OpenCode refuses keeps the draft, and its next press sends it once", async (t) => {
  const { drive, opencode, started, texts } = world(t), id = await started();
  await opencode.put({ prompt: { fails: "No provider is connected" } });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), (error: Error) => error instanceof RpcRefused && error.message === "No provider is connected");
  await opencode.put({ prompt: { after: 50 } });
  await drive.send(id, { text: "Hello", requestId: "1" });
  await drive.send(id, { text: "Hello", requestId: "1" });
  assert.deepEqual(texts(id), ["First", "Hello"]);
});

test("an error of the turn before is no refusal of the message sent after it", async (t) => {
  const { drive, opencode, started, texts } = world(t), id = await started();
  await opencode.put({ prompt: { fails: "The provider failed", after: 100 } });
  await drive.send(id, { text: "One", requestId: "1" });
  // A stop's own error never counts, however late the message is.
  await opencode.put({ status: { [id]: { type: "busy" } } });
  await drive.stop(id);
  await opencode.put({ prompt: { fails: "Aborted", name: "MessageAbortedError", after: 600 } });
  await drive.send(id, { text: "Two", requestId: "2" });
  assert.deepEqual(texts(id), ["First", "One", "Two"]);
});

test("a server that ends before it takes the message has nothing of it", async (t) => {
  const { drive, opencode, started, texts } = world(t), id = await started();
  await opencode.put({ prompt: "ends" });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), (error: Error) => error instanceof RpcUnavailable && /ended before it took/.test(error.message));
  await drive.send(id, { text: "Hello", requestId: "1" });
  assert.deepEqual([texts(id), opencode.starts().length], [["First", "Hello"], 2]);
});

test("a message not known to have arrived is only looked for, also after a restart, and holds back the next", async (t) => {
  const { app, opencode, started, texts, prompts, store } = world(t), id = await started(), drive = app(100);
  await until(() => drive.live(id) === undefined && opencode.requests().some(({ path }) => path === "/global/event"));
  await opencode.put({ prompt: "never" });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  const restarted = app(100);
  await assert.rejects(restarted.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  await assert.rejects(restarted.send(id, { text: "Other", requestId: "2" }), (error: Error) => error instanceof RpcUnavailable && /not known yet/.test(error.message));
  assert.equal(prompts().length, 2);
  // It turns up after all.
  store.write((database) => {
    const message = prompts()[1]!.body.messageID;
    database.prepare("INSERT INTO message VALUES (?, ?, 1, 1, '{\"role\":\"user\"}')").run(message, id);
    database.prepare("INSERT INTO part VALUES ('prt_late', ?, ?, 1, 1, '{\"type\":\"text\",\"text\":\"Hello\"}')").run(message, id);
  });
  await restarted.send(id, { text: "Hello", requestId: "1" });
  await opencode.put({ prompt: { after: 0 } });
  await restarted.send(id, { text: "Other", requestId: "2" });
  assert.deepEqual([prompts().length, texts(id).sort()], [3, ["First", "Hello", "Other"]]);
});

test("after minutes an open message no longer holds back another one, but is itself never sent again", async (t) => {
  const { app, opencode, started, texts, prompts, put } = world(t), id = await started();
  await opencode.put({ prompt: "never" });
  await assert.rejects(app(100).send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  const later = app(100, 0);
  await assert.rejects(later.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  await put({ prompt: { after: 0 }, status: { [id]: { type: "busy" } } });
  await assert.rejects(later.send(id, { text: "Other", requestId: "2" }), /still working/);
  await put({ status: {} });
  await later.send(id, { text: "Other", requestId: "2" });
  await assert.rejects(later.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  assert.deepEqual([prompts().length, texts(id)], [3, ["First", "Other"]]);
});

test("once the server that got an unconfirmed message has ended, nothing arrived and the next message goes out", async (t) => {
  const { app, opencode, started, texts } = world(t), id = await started(), drive = app(100);
  await opencode.put({ prompt: "never" });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  process.kill(opencode.starts()[0]!.pid, "SIGKILL");
  await until(() => { try { process.kill(opencode.starts()[0]!.pid, 0); return false; } catch { return true; } });
  await drive.send(id, { text: "Other", requestId: "2" });
  assert.deepEqual(texts(id), ["First", "Other"]);
});

test("two presses of one message send it once, and another message waits", async (t) => {
  const { drive, opencode, started, texts } = world(t), id = await started();
  await opencode.put({ prompt: { after: 100 } });
  const presses = [1, 2].map(() => drive.send(id, { text: "Hello", requestId: "1" }));
  assert.equal(drive.live(id)?.preparing, true);
  await assert.rejects(drive.send(id, { text: "Other", requestId: "2" }), /already on its way/);
  await Promise.all(presses);
  assert.deepEqual([texts(id), drive.live(id)], [["First", "Hello"], undefined]);
});

test("a start whose first message is refused leaves no session, and says so when one may be left", async (t) => {
  const { drive, folder, opencode, started, rows } = world(t);
  await started();
  await opencode.put({ prompt: { fails: "No provider is connected" } });
  assert.deepEqual(await drive.start(folder, "Text", "own-rules"), { kind: "refused", reason: "No provider is connected" });
  assert.equal(rows("SELECT id FROM session").length, 1);
  await opencode.put({ prompt: "ends" });
  assert.equal((await drive.start(folder, "Text", "own-rules")).kind, "unknown");
  opencode.behave({ version: "1.17.0" });
  const refused = await drive.start(folder, "Text", "own-rules");
  assert.ok(refused.kind === "refused" && /is not supported/.test(refused.reason));
});

test("a turn that runs shows, also after a restart; it takes no message until it is stopped with its subagents", async (t) => {
  const { app, opencode, started, put, store } = world(t);
  const id = await started(), child = opencodeId("ses", 900);
  store.session(child, { parent: id });
  await put({ status: { [id]: { type: "busy" }, [child]: { type: "busy" } } });
  const drive = app();
  await until(() => drive.live(id)?.running);
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), (error: Error) => error instanceof RpcUnavailable && /still working/.test(error.message));
  assert.equal(await drive.stop(id), "stopped");
  assert.deepEqual(opencode.requests().filter(({ path }) => path.endsWith("/abort")).map(({ path }) => path), [id, child].map((session) => `/session/${session}/abort`));
  assert.deepEqual([drive.live(id), await drive.stop(id)], [undefined, "idle"]);
  await drive.send(id, { text: "Hello", requestId: "1" });
});

test("after a restart a turn of this app's is not idle before its server has said so, and not for ever when none does", async (t) => {
  const { app, dir, root, opencode, started, put, store } = world(t), id = await started(), foreign = opencodeId("ses", 902), old = Date.now() - 20 * 60_000;
  await put({ status: { [id]: { type: "busy" } } });
  store.session(foreign, { at: old });
  store.message(foreign, 1, old, { role: "assistant", time: { created: old } });
  /** The status at the first look after a restart, and once the server was asked; each change is told to the page. */
  const restarted = async (answer?: number) => {
    const drive = app(undefined, undefined, answer), { read } = createOpencodeConversations(root, drive, { kept: () => undefined }, { mayAsk: () => false, of: () => ({}) }, new OpencodeQueued(join(dir, "data")));
    const status = async (session: string) => (await read(session))!.listed.activity.status;
    let told = 0;
    drive.onChange(id, () => { told++; });
    assert.deepEqual([drive.finding(), await status(id), await status(foreign)], [true, "running", "idle"]);
    await until(() => !drive.finding());
    assert.ok(told);
    return status(id);
  };
  assert.equal(await restarted(), "running");
  // Its first answer is lost.
  await opencode.put({ mute: "/session/status" });
  assert.equal(await restarted(), "running");
  // A stop right after the restart waits for the answer too.
  assert.equal(await app().stop(id), "stopped");
  assert.equal(await restarted(), "idle");
  // It runs and answers nothing.
  const { pid } = opencode.starts().at(-1)!;
  process.kill(pid, "SIGSTOP");
  assert.equal(await restarted(200), "idle");
  process.kill(pid, "SIGKILL");
  assert.equal(await restarted(), "idle");
});

test("a session that was only opened has nothing live, and stopping it asks the server nothing", async (t) => {
  const { dir, drive, opencode, started, store } = world(t), other = opencodeId("ses", 901);
  store.session(other, { folder: join(dir, "other") });
  assert.deepEqual([drive.live(other), await drive.stop(other), opencode.runs()], [undefined, "idle", []]);
  await started();
  const before = opencode.requests().length;
  assert.deepEqual([drive.live(other), await drive.stop(other), await drive.answer(other, "per_1", "approve")], [undefined, "idle", "gone"]);
  assert.ok(opencode.requests().slice(before).every(({ folder }) => folder !== join(dir, "other")));
});

test("a session goes on in the folder OpenCode keeps for it, also when it was reached through a link", async (t) => {
  const { app, dir, drive, folder, opencode, put } = world(t), link = join(dir, "link");
  symlinkSync(folder, link);
  const outcome = await drive.start(link, "First", "own-rules");
  assert.ok(outcome.kind === "started");
  await drive.send(outcome.conversationId, { text: "Hello", requestId: "1" });
  const about = opencode.requests().filter(({ loads }) => loads);
  assert.ok(about.length >= 2 && about.every((request) => request.folder === folder && request.loads === folder));
  // Its turn ends also for an app that found the server again: the link is no second folder.
  const id = outcome.conversationId;
  await put({ status: { [id]: { type: "busy" } } });
  const restarted = app();
  await until(() => restarted.live(id)?.running);
  await put({ status: {} });
  await until(() => restarted.live(id) === undefined);
});

test("the next message goes on with the agent of the last prompt, as after an approved plan", async (t) => {
  const { drive, started, store, prompts } = world(t), id = await started("plan");
  store.message(id, 700, Date.now() + 1, { role: "user", agent: "build" }, [{ type: "text", text: "Execute the plan", synthetic: true }]);
  await drive.send(id, { text: "Go on", requestId: "1" });
  assert.deepEqual(prompts().map(({ body }) => body.agent), ["plan", "build"]);
});

test("a message goes on with the model and effort the session last used, whatever the agent's settings name", async (t) => {
  const { drive, folder, opencode, rows, started, store, prompts } = world(t);
  const own = await started(), plan = await started("plan");
  await opencode.put({ agent: [{ name: "build", permission: OWN, model: { providerID: "example", modelID: "agents-model" }, variant: "max" }], tools: [] });
  const ask = await started("ask-first");
  const use = (id: string, model: object | null) => store.write((database) => database.prepare("UPDATE session SET model = ? WHERE id = ?").run(model && JSON.stringify(model), id));
  const modelOf = (id: string) => JSON.parse(rows("SELECT model FROM session WHERE id = ?", id)[0]!.model as string);
  // The user chose these in the terminal; a model's id may hold slashes. An effort goes out as stored, also one the model
  // lacks, which OpenCode ignores by its source.
  const chosen = { id: "maker/some-model", providerID: "router", variant: "high" };
  for (const [index, id] of [own, plan, ask].entries()) {
    use(id, chosen);
    await drive.send(id, { text: "More", requestId: `${index}` });
    assert.deepEqual([modelOf(id), prompts().at(-1)!.body.model, prompts().at(-1)!.body.variant], [chosen, { providerID: "router", modelID: "maker/some-model" }, "high"]);
  }
  // No effort chosen, or one that was lost: the default stays, also where the settings give the agent an effort for this model.
  const plain = { id: "agents-model", providerID: "example", variant: "default" };
  use(own, plain);
  await drive.send(own, { text: "More", requestId: "4" });
  assert.deepEqual(modelOf(own), plain);
  // The session itself holds none: its newest message that does.
  const old = opencodeId("ses", 910), later = Date.now() - 60_000;
  store.session(old, { folder, at: later });
  store.message(old, 1, later, { role: "user", agent: "build", model: { providerID: "router", modelID: "older-model", variant: "low" } }, [{ type: "text", text: "Hi" }]);
  store.answer(old, 2, later + 1, [{ type: "text", text: "Hello" }]);
  store.message(old, 3, later + 2, { role: "user", agent: "build" }, [{ type: "text", text: "Again" }]);
  store.answer(old, 4, later + 3, [{ type: "text", text: "Hello" }]);
  await drive.send(old, { text: "More", requestId: "5" });
  assert.deepEqual([prompts().at(-1)!.body.model.modelID, prompts().at(-1)!.body.variant], ["older-model", "low"]);
  // Nothing names one: neither does the message, and OpenCode chooses.
  const bare = opencodeId("ses", 911);
  store.session(bare, { folder, at: later });
  await drive.send(bare, { text: "More", requestId: "6" });
  assert.deepEqual(["model" in prompts().at(-1)!.body, "variant" in prompts().at(-1)!.body], [false, false]);
});

test("a message whose fate is open is remembered however many others follow", (t) => {
  const { dir } = world(t), kept = join(dir, "sends"), sends = new OpencodeSends(kept), send = (state: "open" | "sent") => ({ requestId: "1", messageId: "msg", server: "1", at: 1, state });
  sends.set("open", send("open"));
  for (let n = 0; n < 70; n++) sends.set(`sent-${n}`, send("sent"));
  const again = new OpencodeSends(kept);
  assert.deepEqual([again.get("open")?.state, again.get("sent-0"), again.get("sent-69")?.state], ["open", undefined, "sent"]);
});

test("a session whose folder is gone takes no message and starts nothing", async (t) => {
  const { dir, drive, opencode, store } = world(t), id = opencodeId("ses", 902);
  store.session(id, { folder: join(dir, "gone") });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), (error: Error) => error instanceof RpcUnavailable && /no longer exists/.test(error.message));
  assert.deepEqual(opencode.runs(), []);
});

/** A tool call in the store, and the request about it. */
function calls({ store }: ReturnType<typeof world>) {
  return (session: string, n: number, tool: string, input: object | undefined, more: object = {}) => {
    store.message(session, n, Date.now() + n, { role: "assistant", time: { created: 1 } }, [{ type: "tool", tool, callID: `call_${n}`, state: { status: input ? "running" : "pending", input: input ?? {}, ...more } }]);
    return { step: opencodeId("prt", n * 100), tool: { messageID: opencodeId("msg", n), callID: `call_${n}` } };
  };
}
const approval = (id: string, sessionID: string, tool: object, permission: string, metadata: object, patterns = ["*"]) => ({ id, sessionID, permission, patterns, metadata, always: ["*"], tool });

test("an approval shows on its step, whole, and is allowed only this once", async (t) => {
  const all = world(t), { drive, folder, opencode, started, put } = all, id = await started(), call = calls(all)(id, 500, "bash", { command: "npm test", workdir: "web" });
  await put({ status: { [id]: { type: "busy" } }, permission: [approval("per_1", id, call.tool, "bash", { command: "npm test" })] });
  await until(() => drive.live(id)?.requests.size);
  const { requests } = drive.live(id)!, request = requests.get(call.step)!;
  assert.deepEqual([request.requestId, request.state, request.card], ["per_1", "pending", { asks: `npm test\n\nin ${folder}/web` }]);
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), /waiting for an answer/);
  assert.equal(await drive.answer(id, "per_1", "approve"), "done");
  assert.deepEqual([drive.live(id)!.requests.size, await drive.answer(id, "per_1", "approve")], [0, "gone"]);
  assert.deepEqual(opencode.requests().filter(({ path }) => path.startsWith("/permission/")).map(({ body }) => body), [{ reply: "once" }]);
});

test("changes show as diffs, other requests with their input, and one not known whole can only be denied", async (t) => {
  const all = world(t), { drive, folder, opencode, started, put } = all, id = await started(), call = calls(all);
  const patch = (from: string) => `--- ${from}\n+++ ${from}\n@@ -1 +1 @@\n-a\n+b\n`, file = join(folder, "a.txt");
  const there = join(folder, "there.txt"), files = (one: object) => ({ files: [{ patch: patch(file), filePath: file, ...one }] });
  writeFileSync(there, "kept");
  const SEND = "coding-mailbox_send_to_session", brief = (body: string) => ({ provider: "claude", sessionId: "11111111-1111-4111-8111-111111111111", body });
  const cards = [
    approval("per_1", id, call(id, 501, "edit", { filePath: file }).tool, "edit", { filepath: file, diff: patch(file) }),
    approval("per_2", id, call(id, 502, "apply_patch", {}).tool, "edit", { files: [{ filePath: file, movePath: `${file}.old`, type: "move", patch: patch(file) }] }),
    approval("per_3", id, call(id, 503, "github_issue", { title: "Hi" }).tool, "github_issue", {}),
    approval("per_4", id, call(id, 504, "bash", undefined).tool, "bash", { command: "ls" }),
    approval("per_5", id, call(id, 505, "edit", {}).tool, "edit", { filepath: file, diff: "" }),
    approval("per_6", id, call(id, 506, "apply_patch", {}).tool, "edit", files({ type: "add", filePath: there })),
    approval("per_7", id, call(id, 507, "apply_patch", {}).tool, "edit", files({ type: "move", movePath: there })),
    approval("per_8", id, call(id, 508, "execute", { code: "github.issue(x)" }).tool, "github_issue", {}),
    approval("per_9", id, call(id, 509, "apply_patch", {}).tool, "edit", files({ type: "delete", filePath: there })),
    // What a tool writes hides nothing of what is asked, and its paths are the session's, not this app's.
    approval("per_a", id, call(id, 510, "deploy", { to: "live" }).tool, "deploy", { permission: "read", patterns: ["a.txt"], input: "nothing" }),
    { ...approval("per_b", id, {}, "deploy", { input: "nothing" }), tool: undefined },
    approval("per_c", id, call(id, 511, "apply_patch", {}).tool, "edit", files({ type: "add", filePath: "there.txt" })),
    // The coding mailbox's tools name their input themselves (its opencode-plugin.ts): shown once, whole or not at all.
    approval("per_e", id, call(id, 513, SEND, brief("Check it.")).tool, SEND, { input: brief("Check it.") }),
    approval("per_f", id, call(id, 514, SEND, brief("x".repeat(4_000))).tool, SEND, { input: brief("x".repeat(4_000)) }),
    approval("per_g", id, call(id, 515, SEND, undefined).tool, SEND, { input: brief("Check it.") }),
    approval("per_d", id, call(id, 512, "apply_patch", {}).tool, "edit", files({ filePath: ["a.txt"] })),
  ];
  await put({ status: { [id]: { type: "busy" } }, permission: cards });
  await until(() => drive.live(id)?.requests.size === cards.length);
  const card = (n: number | string) => [...drive.live(id)!.requests.values()].find(({ requestId }) => requestId === `per_${n}`)!.card as any;
  assert.deepEqual([card(1).diffs[0].file, card(1).diffs[0].added, card(2).diffs[0].file, card(9).diffs[0].file], [file, 1, `${file} → ${file}.old`, `${there} (deleted)`]);
  assert.deepEqual(JSON.parse(card(3).asks), { permission: "github_issue", patterns: ["*"], input: { title: "Hi" } });
  assert.deepEqual(JSON.parse(card("a").asks), { permission: "deploy", patterns: ["*"], metadata: { permission: "read", patterns: ["a.txt"], input: "nothing" }, input: { to: "live" } });
  assert.deepEqual(JSON.parse(card("b").asks), { permission: "deploy", patterns: ["*"], metadata: { input: "nothing" } });
  assert.deepEqual(JSON.parse(card("e").asks), { permission: SEND, patterns: ["*"], input: brief("Check it.") });
  for (const n of [4, 5, 6, 7, 8, "c", "d", "f", "g"]) assert.deepEqual([typeof card(n).unreadable, typeof (await drive.answer(id, `per_${n}`, "approve") as any).unreadable], ["string", "string"]);
  assert.equal(await drive.answer(id, "per_4", "deny"), "done");
  assert.deepEqual(opencode.requests().filter(({ path }) => path.startsWith("/permission/")).map(({ body }) => body), [{ reply: "reject" }]);
  assert.equal(drive.live(id)!.requests.size, 0); // a refusal takes the session's others with it
});

test("a worker's whole brief shows as text on its card, or it can only be denied", async (t) => {
  const all = world(t), { drive, folder, started, put } = all, id = await started(), call = calls(all), START = "coding-mailbox_start_session";
  const lines = `Goal: "fast".\n\n${"A line of the brief.\n".repeat(1_500)}The end.`, input = { name: "Map", folder, brief: lines }, request = "11111111-1111-4111-8111-111111111111";
  const asked: [object, object?][] = [[input], [{ ...input, brief: "Go.", request }],
    // Not as the tool takes it: shown with its input as any other request, by the usual limit.
    [{ ...input, brief: "Go.", mode: "plan" }], [{ ...input, brief: "Go.", name: "Map\nFolder: /srv/example" }], [{ ...input, brief: "Go.", request: 5 }], [{ ...input, brief: "Go." }, {}],
    [{ ...input, mode: "plan" }], [{ ...input, brief: "x".repeat(40_000) }]];
  await put({ status: { [id]: { type: "busy" } }, permission: asked.map(([given, metadata = { input: given }], n) => approval(`per_${n}`, id, call(id, 520 + n, START, given).tool, START, metadata)) });
  await until(() => drive.live(id)?.requests.size === asked.length);
  const card = (n: number) => [...drive.live(id)!.requests.values()].find(({ requestId }) => requestId === `per_${n}`)!.card as any;
  assert.equal(card(0).asks, `Name: Map\nFolder: ${folder}\n\n${lines}`);
  assert.equal(card(1).asks, `Name: Map\nFolder: ${folder}\nAnswers the request: ${request}\n\nGo.`);
  for (const n of [2, 3, 4, 5]) assert.deepEqual(JSON.parse(card(n).asks).input, asked[n]![0], String(n));
  for (const n of [6, 7]) assert.deepEqual([typeof card(n).unreadable, typeof (await drive.answer(id, `per_${n}`, "approve") as any).unreadable], ["string", "string"]);
  assert.equal(await drive.answer(id, "per_0", "approve"), "done");
});

test("a start as orchestrator needs the mailbox's plugin in the folder, by the settings as they are now", async (t) => {
  const { app, folder, opencode, started, put, sent, dir } = world(t), drive = app(), CLAIM = "coding-mailbox_claim_orchestrator", starts = () => opencode.starts().filter(({ args }) => args[0] === "serve").length;
  assert.match((await drive.cannotLead(folder, "own-rules"))!, /^OpenCode does not have the coding mailbox’s plugin.*README\.md/);
  assert.equal(starts(), 1, "it was just started, so its settings are new");
  await put({ tools: ["read", CLAIM] });
  assert.equal(await drive.cannotLead(folder, "own-rules"), undefined);
  // One that ran has old settings: it starts again when it rests, and the new one of the stand-in has no plugin.
  await put({ tools: ["read"] });
  assert.match((await drive.cannotLead(folder, "own-rules"))!, /under OpenCode$/);
  assert.equal(starts(), 2);
  assert.equal(sent(), 1, "only the end of the first server");
  // At work it stays.
  const id = await started();
  await put({ status: { [id]: { type: "busy" } } });
  assert.match((await drive.cannotLead(folder, "own-rules"))!, /plugin.*at rest, then try again$/);
  assert.equal(starts(), 2);
  // Not known is not missing.
  await opencode.put({ mute: "/experimental/tool/ids" });
  assert.match((await drive.cannotLead(folder, "own-rules"))!, /^This app could not see whether .*did not answer$/);
  assert.match((await drive.cannotLead(join(dir, "gone"), "own-rules"))!, /^This app could not see whether/);
});

test("a start as orchestrator is refused where it could not go out or its rules turn the role's tool off", async (t) => {
  const { drive, folder, put } = world(t), CLAIM = "coding-mailbox_claim_orchestrator", rule = (permission: string, action: string) => ({ permission, pattern: "*", action });
  await drive.cannotLead(folder, "own-rules"); // it runs
  const agent = (...permission: object[]) => [{ name: "build", permission: [rule("*", "allow"), ...permission] }, { name: "plan", permission: [] }];
  await put({ tools: ["read", CLAIM], agent: agent() });
  for (const mode of ["own-rules", "plan", "ask-first"] as const) assert.equal(await drive.cannotLead(folder, mode), undefined, mode);
  await put({ agent: agent(rule("coding-mailbox_*", "deny")) });
  for (const mode of ["own-rules", "ask-first"] as const) assert.match((await drive.cannotLead(folder, mode))!, /turn the tool .* off/);
  await put({ agent: agent(rule("coding-mailbox_*", "deny"), rule(CLAIM, "ask")) });
  assert.equal(await drive.cannotLead(folder, "ask-first"), undefined);
  await put({ agent: [] });
  assert.match((await drive.cannotLead(folder, "ask-first"))!, /build agent/);
  await put({ agent: agent(), providers: { providers: [{ id: "example", name: "Example", models: { one: {} } }] } });
  assert.equal(await drive.cannotLead(folder, "ask-first", { model: "example/one" }), undefined);
  assert.match((await drive.cannotLead(folder, "ask-first", { model: "example/gone" }))!, /does not offer gone here now/);
});

test("a subagent's requests show on the step that runs it, and none hides another", async (t) => {
  const all = world(t), { drive, started, put, store } = all, id = await started(), child = opencodeId("ses", 903), call = calls(all);
  store.session(child, { parent: id });
  const task = call(id, 510, "task", { description: "Look" }, { metadata: { sessionId: child } }), one = call(child, 511, "bash", { command: "ls" }), two = call(child, 512, "bash", { command: "pwd" });
  await put({ status: { [id]: { type: "busy" }, [child]: { type: "busy" } }, permission: [approval("per_1", child, one.tool, "bash", { command: "ls" }), approval("per_2", child, two.tool, "bash", { command: "pwd" })] });
  await until(() => drive.live(id)?.requests.size === 2);
  assert.deepEqual([...drive.live(id)!.requests].map(([key, { requestId }]) => [key, requestId]), [[task.step, "per_1"], ["per_2", "per_2"]]);
  assert.equal(drive.live(child), undefined);
  assert.equal(await drive.answer(id, "per_2", "approve"), "done");
});

test("several questions are asked one after another and answered together", async (t) => {
  const all = world(t), { drive, opencode, started, put } = all, id = await started(), call = calls(all)(id, 520, "question", {});
  const options = [{ label: "Red", description: "Warm" }, { label: "Blue", description: "" }];
  await put({ question: [{ id: "que_1", sessionID: id, tool: call.tool, questions: [{ question: "Which colour?", header: "Colour", options }, { question: "Which sizes?", header: "Size", options: [], multiple: true }] }] });
  await until(() => drive.live(id)?.requests.size);
  const asked = () => drive.live(id)!.requests.get(call.step)!;
  assert.deepEqual(asked().followUp, { id: "que_1:0", text: "Question 1 of 2\n\nWhich colour?", options: [{ label: "Red", description: "Warm" }, { label: "Blue" }] });
  assert.deepEqual([await drive.reply(id, "que_1:0", { text: "Red" }), await drive.reply(id, "que_1:0", { text: "Red" })], ["done", "gone"]);
  assert.match(asked().followUp!.text, /^Question 2 of 2\n\nWhich sizes\?/);
  assert.equal(opencode.requests().filter(({ path }) => path.startsWith("/question/")).length, 0);
  assert.equal(await drive.reply(id, "que_1:1", { text: "Small and large" }), "done");
  assert.deepEqual(opencode.requests().findLast(({ path }) => path.startsWith("/question/"))!.body, { answers: [["Red"], ["Small and large"]] });
  assert.equal(drive.live(id), undefined);
});

test("a question that takes only its options takes no other text, and one can be declined", async (t) => {
  const all = world(t), { drive, opencode, started, put } = all, id = await started("plan"), call = calls(all)(id, 530, "plan_exit", {});
  await put({ question: ["que_1", "que_2"].map((question) => ({ id: question, sessionID: id, tool: call.tool, questions: [{ question: "Switch to build?", header: "Build", custom: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] }] })) });
  await until(() => drive.live(id)?.requests.size === 2);
  assert.ok("refused" in (await drive.reply(id, "que_1:0", { text: "Rather not" }) as object));
  assert.ok("unreadable" in (await drive.answer(id, "que_1:0", "approve") as object));
  assert.deepEqual([await drive.reply(id, "que_1:0", { text: "No" }), await drive.answer(id, "que_2:0", "deny")], ["done", "done"]);
  assert.deepEqual(opencode.requests().filter(({ path }) => path.startsWith("/question/")).map(({ path, body }) => [path, body]), [["/question/que_1/reply", { answers: [["No"]] }], ["/question/que_2/reject", undefined]]);
});

test("an open approval shows again after a restart, and a stop takes it away without an event", async (t) => {
  const all = world(t), { app, started, put } = all, id = await started(), call = calls(all)(id, 540, "bash", { command: "ls" });
  await put({ status: { [id]: { type: "busy" } }, permission: [approval("per_1", id, call.tool, "bash", { command: "ls" })] });
  const drive = app();
  let changes = 0;
  drive.onChange(id, () => changes++);
  await until(() => drive.live(id)?.requests.has(call.step));
  assert.ok(changes > 0);
  assert.equal(await drive.stop(id), "stopped");
  assert.deepEqual([drive.live(id), await drive.answer(id, "per_1", "approve")], [undefined, "gone"]);
});

for (const [name, more] of [["opencode-sends.json", /messages sent to OpenCode/], ["opencode-choices.json", /you chose for the next message/]] as const) test(`while ${name} is damaged nothing is sent and no choice is lost, the session still shows, and a repaired file counts at once`, async (t) => {
  const { dir, root, folder, app, drive, opencode, started, texts, sent } = world(t), id = await started(), file = join(dir, "data", name);
  assert.equal(drive.choose(id, { mode: "plan" }), "done");
  const good = readFileSync(file, "utf8"), before = sent();
  writeFileSync(file, "{");
  const next = app(), { read } = createOpencodeConversations(root, next, { kept: () => undefined }, { mayAsk: () => false, of: () => ({}) }, new OpencodeQueued(join(dir, "data")));
  assert.match(next.unreadable!, more);
  assert.ok(next.unreadable!.endsWith(`Repair or remove ${name} in this app’s data folder`));
  await assert.rejects(next.send(id, { text: "Second", requestId: "2" }), (error: Error) => error instanceof RpcUnavailable && error.message.includes(name) && error.message.endsWith("Nothing was sent"));
  assert.match((next.choose(id, { mode: "own-rules" }) as { refused: string }).refused, more);
  assert.deepEqual([next.next(id)!.mode, next.next(id)!.state], ["own-rules", undefined], "what the session has");
  const { page } = (await read(id))!;
  assert.deepEqual([page.cannotSend, (page.own as any).settingsUnavailable, page.permissionMode, page.blocks.length > 0], [`${next.unreadable}.`, `${next.unreadable}.`, "own-rules", true]);
  if (name === "opencode-sends.json") assert.deepEqual([(await next.start(folder, "Another", "plan")).kind, await next.cannotLead(folder, "plan")], ["refused", next.unreadable]);
  assert.deepEqual([sent(), readFileSync(file, "utf8")], [before, "{"]);
  writeFileSync(file, good);
  assert.deepEqual([next.unreadable, next.next(id)?.state], [undefined, "waiting"]);
  await next.send(id, { text: "Second", requestId: "2" });
  assert.deepEqual([texts(id), next.next(id)!.mode, opencode.starts().length], [["First", "Second"], "plan", 1]);
});

test("while the choices are damaged, a message that may have arrived is not called unsent", async (t) => {
  const { dir, app, opencode, started, prompts } = world(t), id = await started(), drive = app(100);
  await until(() => drive.live(id) === undefined && opencode.requests().some(({ path }) => path === "/global/event"));
  await opencode.put({ prompt: "never" });
  await assert.rejects(drive.send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  writeFileSync(join(dir, "data", "opencode-choices.json"), "{");
  await assert.rejects(app(100).send(id, { text: "Hello", requestId: "1" }), RpcUnconfirmed);
  await assert.rejects(app(100).send(id, { text: "Other", requestId: "2" }), (error: Error) => error instanceof RpcUnavailable && /Nothing was sent/.test(error.message));
  assert.equal(prompts().length, 2);
});
