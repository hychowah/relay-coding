// The app's own `opencode serve` (opencode-server.ts): started once, found again, never mistaken for another program,
// stopped only when quiet, and its password nowhere to be seen. Every server here is the stand-in.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { localFiles, fileBytes } from "../src/code-browser.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import { createOpencodeModels } from "../src/opencode/opencode-models.ts";
import { createOpencodeServer, passwordFile, privateFiles, type ServerChange } from "../src/opencode/opencode-server.ts";
import { gitTarget, setup } from "./fixture.ts";
import { standInOpencode } from "./opencode-stand-in.ts";

delete process.env.XDG_RUNTIME_DIR; // no scope of the user's own systemd

const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean | Promise<boolean>) {
  for (let tries = 0; !await check(); tries++) {
    if (tries > 400) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}
type Waits = Parameters<typeof createOpencodeServer>[0]["waits"];
function world(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "opencode-server-"))), dataDir = join(dir, "data"), folder = join(dir, "notes");
  mkdirSync(folder);
  const opencode = standInOpencode(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  /** The app: another one over the same data folder is the app after a restart. */
  const app = (waits: Waits = {}) => {
    const server = createOpencodeServer({ command: opencode.command, dataDir, waits: { again: 10, ...waits } }), changes: ServerChange[] = [];
    server.onChange((change) => changes.push(change));
    return { ...server, changes };
  };
  return { dir, dataDir, folder, opencode, app, password: () => readFileSync(passwordFile(dataDir), "utf8"), kept: () => JSON.parse(readFileSync(join(dataDir, "opencode-server.json"), "utf8")) };
}
const nothing = { running: [], approvals: [], questions: [] };

test("the first use starts one server in an empty folder of the app's own, and nothing before it does", async (t) => {
  const { dataDir, folder, opencode, app, password } = world(t), server = app();
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual([server.current(), opencode.runs()], [undefined, []]);
  assert.deepEqual(await Promise.all([1, 2].map(() => server.use(folder, (api) => api.state(folder)))), [nothing, nothing]);
  const [start, ...more] = opencode.starts();
  assert.equal(more.length, 0);
  assert.match(start!.args.join(" "), /^serve --hostname=127\.0\.0\.1 --port=[1-9]\d+ --mdns=false$/);
  assert.deepEqual([start!.cwd, start!.entries], [join(dataDir, "opencode"), []]);
  assert.deepEqual([start!.env.OPENCODE_SERVER_PASSWORD, start!.env.OPENCODE_SERVER_USERNAME], [password(), "opencode"]);
  assert.equal(statSync(passwordFile(dataDir)).mode & 0o777, 0o600);
});

test("the server starts without the app's own settings and the markers of another OpenCode", async (t) => {
  const { folder, opencode, app } = world(t), markers = { CODING_DATA_DIR: "/x", OPENCODE: "1", OPENCODE_PID: "12", AGENT: "1", OPENCODE_SERVER_USERNAME: "me", OPENCODE_CONFIG: "/kept" };
  const before = { ...process.env };
  Object.assign(process.env, markers);
  t.after(() => { for (const name of Object.keys(markers)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
  await app().use(folder, async () => {});
  assert.deepEqual(Object.keys(markers).map((name) => opencode.starts()[0]!.env[name]), [undefined, undefined, undefined, undefined, "opencode", "/kept"]);
});

test("a folder with files where the server would run stops the start", async (t) => {
  const { dataDir, folder, opencode, app } = world(t);
  mkdirSync(join(dataDir, "opencode"), { recursive: true });
  writeFileSync(join(dataDir, "opencode", "opencode.json"), "{}");
  await assert.rejects(app().use(folder, async () => {}), (error: Error) => error instanceof RpcUnavailable && /must be an empty folder/.test(error.message));
  assert.deepEqual(opencode.runs(), []);
});

test("after a restart the app finds its server, with what runs and waits there, and starts no second one", async (t) => {
  const { folder, opencode, app } = world(t), first = app();
  await first.use(folder, async () => {});
  await opencode.put({ status: { ses_a: { type: "busy" }, ses_b: { type: "idle" }, ses_c: { type: "retry" } },
    permission: [{ id: "per_1", sessionID: "ses_child", permission: "bash", patterns: ["ls"], metadata: { command: "ls" }, always: ["ls *"], tool: { messageID: "msg_1", callID: "call_1" } }],
    question: [{ id: "que_1", sessionID: "ses_a", questions: [{ question: "Which?", header: "Which", options: [{ label: "A", description: "First" }], multiple: true }] }] });
  const second = app();
  await until(() => second.changes.length > 0);
  assert.deepEqual(second.changes, [{ folder }]);
  assert.deepEqual(await second.current()!.state(folder), { running: ["ses_a", "ses_c"],
    approvals: [{ id: "per_1", session: "ses_child", permission: "bash", patterns: ["ls"], metadata: { command: "ls" }, tool: { message: "msg_1", call: "call_1" } }],
    questions: [{ id: "que_1", session: "ses_a", questions: [{ question: "Which?", options: [{ label: "A", description: "First" }], several: true, onlyOptions: false }] }] });
  await second.use(folder, async () => {});
  assert.equal(opencode.starts().length, 1);
});

test("a folder the user did not act in never reaches the server", async (t) => {
  const { dir, folder, opencode, app } = world(t), server = app(), other = join(dir, "other");
  await server.use(folder, async (api) => { await assert.rejects(api.state(other), /Only a folder the user acted in/); });
  await assert.rejects(server.current()!.state(other), /Only a folder the user acted in/);
  assert.ok(opencode.requests().every(({ folder: named, path }) => path.startsWith("/global/") ? named === undefined : named === folder));
  // A new server knows none of the folders of the one before.
  process.kill(opencode.starts()[0]!.pid, "SIGKILL");
  await until(() => server.changes.includes("lost"));
  await server.use(other, async () => {});
  await assert.rejects(server.current()!.state(folder), /Only a folder the user acted in/);
});

test("a session's folder is the one OpenCode keeps for it, and counts as used", async (t) => {
  const { dir, folder, opencode, app } = world(t), server = app({ quiet: 60, look: 10 }), real = join(dir, "real");
  await server.use(folder, async (api) => {
    await opencode.put({ directory: real, status: { ses_a: { type: "busy" } } });
    assert.equal((await api.create(folder, { agent: "build" })).folder, real);
    assert.deepEqual((await api.state(real)).running, ["ses_a"]);
  });
  await until(() => opencode.requests().some(({ path }) => path === "/global/event"));
  await opencode.event(real, "session.status", { sessionID: "ses_a" });
  await until(() => server.changes.some((change) => change !== "lost" && change.folder === real));
});

test("another process with the recorded number is never asked, given the password or stopped", async (t) => {
  const { dataDir, folder, opencode, app, kept } = world(t);
  await app().use(folder, async () => {});
  process.kill(opencode.starts()[0]!.pid, "SIGKILL");
  const other = spawn("sleep", ["60"]);
  t.after(() => other.kill());
  writeFileSync(join(dataDir, "opencode-server.json"), JSON.stringify({ ...kept(), pid: other.pid }));
  const server = app({ quiet: 0, look: 20 }), asked = opencode.requests().length;
  await server.use(folder, async () => {});
  assert.equal(opencode.starts().length, 2);
  assert.ok(isRunning(other.pid!));
  assert.ok(opencode.requests().length > asked);
});

test("a server of ours that does not answer is not replaced, and the reason names its process", async (t) => {
  const { folder, opencode, app } = world(t);
  await app().use(folder, async () => {});
  const { pid } = opencode.starts()[0]!;
  process.kill(pid, "SIGSTOP");
  await assert.rejects(app({ answer: 100 }).use(folder, async () => {}), (error: Error) => error instanceof RpcUnavailable && error.message.includes(`process ${pid}) runs but does not answer`));
  assert.equal(opencode.starts().length, 1);
});

test("a server of ours whose password is lost or another is not replaced either", async (t) => {
  const { dataDir, folder, opencode, app } = world(t);
  await app().use(folder, async () => {});
  for (const change of [() => writeFileSync(passwordFile(dataDir), "another"), () => rmSync(passwordFile(dataDir))]) {
    change();
    await assert.rejects(app({ answer: 100 }).use(folder, async () => {}), /runs but does not answer/);
  }
  assert.equal(opencode.starts().length, 1);
  assert.ok(isRunning(opencode.starts()[0]!.pid));
});

test("a server that ends, never listens or asks for no password is no server, and is not left behind", async (t) => {
  const { dataDir, folder, opencode, app } = world(t), server = app({ start: 300 });
  for (const serve of ["ends", "silent", "open"] as const) {
    opencode.behave({ serve });
    await assert.rejects(server.use(folder, async () => {}), (error: Error) => error instanceof RpcUnavailable && error.message === "OpenCode's server did not start", serve);
    await until(() => opencode.starts().every(({ pid }) => !isRunning(pid)));
    assert.ok(!existsSync(passwordFile(dataDir)));
  }
  assert.deepEqual(opencode.requests().filter(({ path }) => path !== "/global/health"), []);
  opencode.behave({});
  assert.deepEqual(await server.use(folder, (api) => api.state(folder)), nothing);
});

test("a version this app does not know, no OpenCode, or another database stops the start with the reason", async (t) => {
  const { dataDir, folder, opencode, app } = world(t), refused = (server: ReturnType<typeof app>, reason: RegExp) =>
    assert.rejects(server.use(folder, async () => {}), (error: Error) => error instanceof RpcUnavailable && reason.test(error.message));
  for (const version of ["1.18.31", "1.17.40", "2.7.0", "0.99.99"]) { opencode.behave({ version }); await refused(app(), /is not supported\. This app needs version 1, from 1\.18\.32 on/); }
  opencode.behave({ version: "local" });
  await refused(app(), /did not say its version/);
  await refused({ ...createOpencodeServer({ command: join(dataDir, "none"), dataDir }), changes: [] }, /was not found/);
  process.env.OPENCODE_DB = "/elsewhere.db";
  t.after(() => { delete process.env.OPENCODE_DB; });
  await refused(app(), /OPENCODE_DB names another database/);
  delete process.env.OPENCODE_DB;
  assert.deepEqual(opencode.starts(), []);
  opencode.behave({ version: "1.19.6" });
  await app().use(folder, async () => {});
});

test("the server is stopped only once nothing runs, waits or is under way, and the next use starts the version of then", async (t) => {
  const { folder, opencode, app } = world(t), server = app({ quiet: 60, look: 10 }), { pid } = await server.use(folder, async () => opencode.starts()[0]!);
  const stays = async () => { await new Promise((done) => setTimeout(done, 250)); assert.ok(isRunning(pid)); };
  const approval = { id: "per_1", sessionID: "ses_a", permission: "bash", patterns: [], metadata: {} };
  let release!: () => void;
  const work = server.use(folder, () => new Promise<void>((done) => { release = done; }));
  await stays();
  await opencode.put({ status: { ses_a: { type: "busy" } } });
  release(); await work;
  await stays();
  await opencode.put({ status: {}, permission: [approval] });
  await stays();
  await opencode.put({ permission: [], question: [{ id: "que_1", sessionID: "ses_a", questions: [] }] });
  await stays();
  opencode.behave({ version: "1.19.6" });
  await opencode.put({ question: [] });
  await until(() => server.changes.includes("lost"));
  await until(() => !isRunning(pid)); // ended, and collected by Node
  assert.equal(opencode.requests().filter(({ path }) => path === "/global/dispose").length, 1);
  assert.equal(server.current(), undefined);
  await server.use(folder, async () => {});
  assert.equal(opencode.starts().length, 2);
});

test("a server that ended by itself, or refused to put its work away, gets no signal", async (t) => {
  const kill = t.mock.method(process, "kill"), signals = () => kill.mock.calls.filter(({ arguments: [, signal] }) => signal === "SIGTERM").length;
  for (const dispose of ["ends", "fails"] as const) {
    const { folder, opencode, app } = world(t);
    opencode.behave({ dispose });
    const server = app({ quiet: 60, look: 10 });
    await server.use(folder, async () => {});
    if (dispose === "ends") await until(() => server.changes.includes("lost"));
    else { await until(() => opencode.requests().filter(({ path }) => path === "/global/dispose").length > 1); assert.ok(server.current()); }
    assert.equal(signals(), 0, dispose);
  }
});

test("a folder whose settings OpenCode refuses does not keep the server from stopping", async (t) => {
  const { folder, opencode, app } = world(t), server = app({ quiet: 60, look: 10 });
  await server.use(folder, async () => { await opencode.put({ refuse: { "/session/status": [400, { name: "ConfigJsonError", data: {} }] } }); });
  await until(() => server.current() === undefined);
});

test("a folder that was removed does not keep the server from stopping", async (t) => {
  const { folder, opencode, app } = world(t), server = app({ quiet: 60, look: 10 });
  await server.use(folder, async () => { await opencode.put({ refuse: { "/session/status": [500, { name: "UnknownError", data: { message: "no such folder" } }] } }); });
  await new Promise((done) => setTimeout(done, 200));
  assert.ok(server.current());
  rmSync(folder, { recursive: true });
  await until(() => server.current() === undefined);
});

test("events say only which folder to read again, and a lost connection reads all", async (t) => {
  const { folder, opencode, app } = world(t), server = app();
  await server.use(folder, async () => {});
  await until(() => server.changes.length === 1); // the connection
  server.changes.length = 0;
  await opencode.event("/srv/example/other", "session.idle", { sessionID: "ses_a" });
  await opencode.event(folder, "message.part.updated", {});
  await opencode.event(folder, "permission.asked", { sessionID: "ses_a" });
  await opencode.event(folder, "session.error", { sessionID: "ses_a", error: { name: "UnknownError", data: { message: "No model is connected" } } });
  await until(() => server.changes.length === 2);
  assert.deepEqual(server.changes, [{ folder }, { folder, failed: { session: "ses_a", reason: "No model is connected" } }]);
  await opencode.cut();
  await until(() => server.changes.length === 3);
  assert.deepEqual(server.changes.at(-1), { folder });
});

test("each request says how it ended, and an approval is only ever for once", async (t) => {
  const { folder, opencode, app } = world(t), server = app({ answer: 1_000 });
  await server.use(folder, async (api) => {
    const { id } = await api.create(folder, { agent: "build" }), waiting = (id: string, session: string) => ({ id, sessionID: session, permission: "bash", patterns: [], metadata: {}, questions: [] });
    await opencode.put({ permission: [waiting("per_1", "ses_a"), waiting("per_2", "ses_b")], question: [waiting("que_1", "ses_a"), waiting("que_2", "ses_a")] });
    const rules = [{ permission: "bash", pattern: "*", action: "ask" as const }];
    await opencode.put({ agent: [{ name: "build", mode: "primary", permission: rules }], tools: ["bash", "deploy"] });
    assert.deepEqual(await api.rules(folder), { agents: new Map([["build", rules]]), tools: ["bash", "deploy"] });
    await api.addRules(folder, id, rules, { mine: 1 });
    await api.prompt(folder, id, { messageId: "msg_1", agent: "plan", text: "Look at /this" });
    assert.deepEqual([await api.approve(folder, "per_1"), await api.deny(folder, "per_2"), await api.reply(folder, "que_1", [["A"]]), await api.decline(folder, "que_2")], ["done", "done", "done", "done"]);
    await api.remove(folder, id);
    assert.deepEqual(opencode.requests().filter(({ method, path }) => method !== "GET" && !path.startsWith("/global/")).map(({ method, path, body }) => [method, path, body]), [["POST", "/session", { agent: "build" }], ["PATCH", `/session/${id}`, { permission: rules, metadata: { mine: 1 } }],
      ["POST", `/session/${id}/prompt_async`, { messageID: "msg_1", agent: "plan", parts: [{ type: "text", text: "Look at /this" }] }],
      ["POST", "/permission/per_1/reply", { reply: "once" }], ["POST", "/permission/per_2/reply", { reply: "reject" }], ["POST", "/question/que_1/reply", { answers: [["A"]] }], ["POST", "/question/que_2/reject", undefined], ["DELETE", `/session/${id}`, undefined]]);
    await opencode.put({ refuse: { "/permission/per_1/reply": [404, { message: "not found" }], [`/session/${id}/abort`]: [400, { data: { message: "Not now" } }] }, agent: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "maybe" }] }] });
    assert.equal(await api.approve(folder, "per_1"), "gone");
    await assert.rejects(api.abort(folder, id), (error: Error) => error instanceof RpcRefused && error.message === "Not now");
    await assert.rejects(api.rules(folder), /in a form this app does not know/);
    process.kill(opencode.starts()[0]!.pid, "SIGSTOP");
    await assert.rejects(api.prompt(folder, id, { messageId: "msg_2", agent: "build", text: "x" }), RpcUnconfirmed);
    process.kill(opencode.starts()[0]!.pid, "SIGKILL");
    await until(() => server.changes.includes("lost"));
    await assert.rejects(api.prompt(folder, id, { messageId: "msg_3", agent: "build", text: "x" }), RpcUnavailable);
  });
});

test("the password is in no argument, no kept state, no log and no error", async (t) => {
  const { dataDir, folder, opencode, app, password } = world(t), server = app(), secret = await server.use(folder, async () => password()), shown: string[] = [];
  await opencode.put({ refuse: { "/session/status": [500, { data: { message: `env: OPENCODE_SERVER_PASSWORD=${secret}` } }] } });
  await assert.rejects(server.current()!.state(folder), (error: Error) => { shown.push(String(error.stack), error.message); return error.message === "env: OPENCODE_SERVER_PASSWORD=…"; });
  await until(async () => await opencode.event(folder, "session.error", { sessionID: "ses_a", error: { name: secret } }) > 0); // once the app listens
  await until(() => server.changes.some((change) => change !== "lost" && change.failed));
  shown.push(JSON.stringify(server.changes), ...opencode.runs().map(({ args }) => args.join(" ")), ...["opencode-server.json", "opencode-server.log"].map((name) => readFileSync(join(dataDir, name), "utf8")));
  for (const text of shown) assert.ok(!text.includes(secret), text);
  assert.ok(secret.length > 60);
});

test("a systemd scope of its own keeps the server from ending with this app's service", async (t) => {
  const { dir, folder, opencode, app, kept } = world(t), bin = join(dir, "bin"), runtime = join(dir, "runtime"), path = process.env.PATH;
  mkdirSync(bin); mkdirSync(join(runtime, "systemd"), { recursive: true });
  writeFileSync(join(runtime, "systemd", "private"), "");
  writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\necho "$@" > '${join(dir, "scope.log")}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(join(bin, "systemd-run"), 0o755);
  Object.assign(process.env, { PATH: `${bin}:${path}`, XDG_RUNTIME_DIR: runtime });
  t.after(() => { process.env.PATH = path; delete process.env.XDG_RUNTIME_DIR; });
  await app().use(folder, async () => {});
  assert.match(readFileSync(join(dir, "scope.log"), "utf8"), /^--user --scope --quiet --collect --unit=coding-sessions-opencode-\S+ -- \S+ serve /);
  assert.equal(kept().pid, opencode.starts()[0]!.pid);
});

test("the password file and the server's output are never shown: by path, also once gone, through a hard link, or the password as a copy", async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]), root = realpathSync(join(dir, "repo")), key = passwordFile(join(dir, "data"));
  const secret = "coding-sessions-private-invented", show = (path: string) => request(`/api/workspaces/repo/browser/text?${new URLSearchParams({ worktree: root, path })}`);
  const diff = (file: string) => request(`/api/workspaces/repo/worktrees/file?${new URLSearchParams({ worktree: root, file })}`);
  writeFileSync(key, secret);
  linkSync(key, join(root, "linked.txt"));
  writeFileSync(join(root, "copied.txt"), secret + "\n");
  const log = privateFiles(join(dir, "data"))[1]!;
  writeFileSync(log, `OPENCODE_SERVER_PASSWORD=${secret}`);
  linkSync(log, join(root, "log.txt"));
  assert.deepEqual([(await diff("log.txt")).status, (await (await show("log.txt")).json()).text], [403, undefined]);
  for (const name of ["linked.txt", "copied.txt"]) {
    assert.equal((await diff(name)).status, 403, name);
    const { text, unavailable } = await (await show(name)).json();
    assert.deepEqual([text, !!unavailable], [undefined, true], name);
    // The mailbox reads through the same function, and knows no path of this app's.
    assert.equal(await fileBytes(localFiles(() => []), root, name, 1000), "protected", name);
  }
  assert.deepEqual((await (await request(`/api/workspaces/repo/browser/search?${new URLSearchParams({ worktree: root, mode: "text", q: "invented" })}`)).json()).results, []);

  // The data folder inside a workspace, as in this app's own repository; the file in Git's history and then removed.
  const inside = await setup(t, (dir) => [{ ...gitTarget(dir) }]), home = realpathSync(join(inside.dir, "repo"));
  assert.equal(passwordFile("data").startsWith(process.cwd()), true);
  rmSync(join(inside.dir, "data"), { recursive: true, force: true });
  mkdirSync(join(home, "kept"));
  execFileSync("ln", ["-s", join(home, "kept"), join(inside.dir, "data")]);
  writeFileSync(join(home, "kept", "opencode-server.key"), secret);
  execFileSync("git", ["-C", home, "add", "kept"]);
  execFileSync("git", ["-C", home, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Invented key"]);
  rmSync(join(home, "kept", "opencode-server.key"));
  const gone = await inside.request(`/api/workspaces/repo/worktrees/file?${new URLSearchParams({ worktree: home, file: "kept/opencode-server.key" })}`);
  assert.equal(gone.status, 403);
  assert.ok(!(await gone.text()).includes(secret));
});

test("the models come as names only, without naming a folder, and the user's keys reach nothing", async (t) => {
  const { dir, dataDir, folder, opencode, app } = world(t), server = app(), KEY = "invented-provider-key";
  assert.deepEqual(await server.use(folder, async (api) => api.models(folder).catch((error: Error) => error.message)), "OpenCode answered in a form this app does not know");
  const providers = [{ id: "example", name: "Example\nInc.", key: KEY, env: [KEY], options: { apiKey: KEY }, models: {
    "large/v1": { id: "other", name: "Large", headers: { "x-key": KEY }, options: { key: KEY }, variants: { low: { key: KEY }, max: {} } }, plain: { name: " " } } }, { id: "empty", key: KEY, models: {} }];
  await opencode.put({ providers: { providers, default: { example: KEY } } });
  const models = createOpencodeModels({ server, dataDir }), names = [{ id: "example/large/v1", label: "Large", provider: "Example Inc.", efforts: ["low", "max"] }, { id: "example/plain", label: "plain", provider: "Example Inc.", efforts: [] }];
  assert.equal(models.kept(), undefined);
  // The server is at work, so it does not start again for the list.
  await opencode.put({ status: { ses_a: { type: "busy" } } });
  const [read, twice] = await Promise.all([models.read(), models.read()]);
  assert.deepEqual([read.models, read.old, twice], [names, true, read]);
  const asked = () => opencode.requests().filter(({ path }) => path === "/config/providers");
  assert.deepEqual(asked().map(({ folder }) => folder), [folder, undefined]); // the two presses read it once
  assert.deepEqual(server.current() && await server.use(folder, (api) => api.models(folder)), names);
  // After a restart the list is there, and nothing was asked for it.
  assert.deepEqual([createOpencodeModels({ server: app(), dataDir }).kept(), asked().length], [read, 3]);
  // A read that fails says why without a piece of the answer, and the last list stays.
  const shown: string[] = [];
  const failing = async (state: Parameters<typeof opencode.put>[0], reason: RegExp) => {
    await opencode.put(state);
    await assert.rejects(models.read(), (error: Error) => { shown.push(String(error.stack), JSON.stringify(error), String(error.cause)); return reason.test(error.message); });
    assert.equal(models.kept(), read);
  };
  await failing({ providers: `{"providers":[{"key":"${KEY}"` }, /a form this app does not know/);
  await failing({ providers: { providers: [{ id: 7, key: KEY, models: {} }] } }, /a form this app does not know/);
  await failing({ refuse: { "/config/providers": [500, { data: { message: `bad key ${KEY}` } }] } }, /^OpenCode could not list its models$/);
  await failing({ refuse: {}, mute: "/config/providers" }, /did not answer/);
  for (const name of readdirSync(dataDir).filter((name) => name !== "opencode")) shown.push(readFileSync(join(dataDir, name), "utf8"));
  assert.ok(shown.length > 14 && shown.every((text) => !text.includes(KEY)), dir);
});

test("a press for the models starts the server, brings no folder in, and does not keep it on", async (t) => {
  const { opencode, app, kept } = world(t), server = app({ quiet: 0, look: 20 });
  await assert.rejects(server.models(), /a form this app does not know/);
  assert.deepEqual([opencode.starts().length, kept().folders], [1, []]);
  await until(() => server.changes.includes("lost"));
});

test("a press for the models starts the server again only when nothing runs, waits or is under way in it", async (t) => {
  const { folder, opencode, app } = world(t), server = app({ rest: 50 }), offer = () => opencode.put({ providers: { providers: [] } });
  const rest = () => new Promise((done) => setTimeout(done, 60)), running = () => opencode.starts().map(({ pid }) => isRunning(pid));
  await server.use(folder, offer);
  assert.deepEqual([(await server.models()).old, running()], [true, [true]]); // a use ended just now
  let needed = true;
  server.keepWhile(() => needed);
  await rest();
  assert.deepEqual([(await server.models()).old, running()], [true, [true]]); // a message it took may not be stored yet
  needed = false;
  for (const state of [{ status: { ses_a: { type: "busy" } } }, { status: {}, permission: [{ id: "per_1", sessionID: "ses_a", permission: "bash", patterns: [], metadata: {} }] }]) {
    await opencode.put(state); await rest();
    assert.deepEqual([(await server.models()).old, running()], [true, [true]]);
  }
  await opencode.put({ permission: [] });
  let done!: () => void;
  const use = server.use(folder, () => new Promise<void>((end) => { done = end; }));
  await rest();
  assert.deepEqual([(await server.models()).old, running()], [true, [true]]); // one is in hand
  done(); await use; await rest();
  // A use that comes while it looks is a reason to leave it on.
  const looks = server.models(), started = server.use(folder, async (api) => api.server);
  assert.deepEqual([(await looks).old, (await started).startsWith(`${opencode.starts()[0]!.pid} `), running()], [true, true, [true]]);
  await rest();
  // At rest it starts again, and a use that comes once it stops gets the new one.
  opencode.behave({ providers: { providers: [{ id: "new", models: { one: {} } }] } });
  const press = server.models();
  await until(() => opencode.requests().some(({ path }) => path === "/global/dispose"));
  const name = await server.use(folder, async (api) => api.server), { models, old } = await press;
  assert.deepEqual([models.map(({ id }) => id), old], [["new/one"], false]);
  assert.deepEqual([running(), server.changes.includes("lost")], [[false, true], true]);
  assert.ok(name.startsWith(`${opencode.starts()[1]!.pid} `));
  // One that cannot be stopped is asked as it is.
  await offer(); await opencode.put({ refuse: { "/global/dispose": [500, {}] } }); await rest();
  assert.deepEqual([(await server.models()).old, running()], [true, [false, true]]);
});

test("a damaged record of the server starts no second one, ends nothing, and counts again once it is repaired", async (t) => {
  const { dataDir, folder, opencode, app } = world(t), file = join(dataDir, "opencode-server.json");
  await app().use(folder, async () => {});
  const good = readFileSync(file, "utf8"), key = readFileSync(passwordFile(dataDir), "utf8");
  for (const damaged of ["", "{", "{}", "null"]) {
    writeFileSync(file, damaged);
    const next = app();
    await assert.rejects(next.use(folder, async () => {}), (error: Error) => error instanceof RpcUnavailable && /starts no other\. Restart the computer, which ends it, then remove opencode-server\.json/.test(error.message));
    assert.deepEqual([await next.found, await next.rest(), next.current()], [[], false, undefined]);
    assert.deepEqual([opencode.starts().length, readFileSync(file, "utf8"), readFileSync(passwordFile(dataDir), "utf8")], [1, damaged, key]);
    writeFileSync(file, good);
    await next.use(folder, (api) => api.state(folder));
    assert.equal(opencode.starts().length, 1, "it is found again");
  }
});

test("a server that rest ended counts as ended, also when its closed event stream shows that first", async (t) => {
  const { folder, app } = world(t), server = app({ again: 1, rest: 0 });
  for (let n = 0; n < 5; n++) {
    await server.use(folder, async () => {});
    await until(() => server.changes.some((change) => change !== "lost"));
    assert.equal(await server.rest(), true);
    assert.equal(server.current(), undefined);
  }
});
