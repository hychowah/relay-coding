// Codex conversations on other devices, end to end against stand-ins only (tests/remote-stand-in.ts): stand-in devices
// behind a stand-in ssh, a stand-in Codex executor deployed to each, and a stand-in for Codex's private app-server that
// reaches its executor only through CODEX_EXEC_SERVER_URL. Codex's real app-server and executor, and real devices, are
// verified only by the manual procedure in docs/development.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Target } from "../src/config.ts";
import { deliverToCodex } from "../src/codex/codex-delivery.ts";
import { DEVICE_CLIENT } from "../src/codex/codex-transcript.ts";
import { parseDevices } from "../src/devices.ts";
import { createRemoteWorkspaces } from "../src/remote/remote-workspace.ts";
import { codexBuild } from "../src/remote/worker.ts";
import { setup, transcript } from "./fixture.ts";
import { devicesSupported, REMOTE_WORKSPACE, standInDevices, type StandInDevice } from "./remote-stand-in.ts";

const skip = devicesSupported() ? false : "bubblewrap cannot give a stand-in device its own folders here";

function repository(folder: string, readme: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", folder]);
  writeFileSync(join(folder, "README.md"), readme);
  git("add", "README.md");
  git("commit", "-q", "-m", "Start");
}

// What a device's app-server starts with switched off: Codex's features that run or reach something of this computer's.
const LOCAL_OFF = ["plugins", "hooks", "apps", "skill_mcp_dependency_install", "browser_use", "computer_use", "in_app_browser"]
  .flatMap((feature) => ["-c", `features.${feature}=false`]).concat("-c", "notify=[]");

const arm = (id: string, device: string, directory = REMOTE_WORKSPACE): Target =>
  ({ id, name: `Arm ${device}`, description: "A robot arm.", directory, agents: ["codex"], permissionMode: "default", device });

/**
 * The app with stand-in devices `a` and `b` that allow Codex, each with a workspace at the same path. `allow` changes
 * the agents a device allows from the next `restart`.
 */
async function withCodexDevices(t: { after: (fn: () => void) => void }, devices: Record<string, Partial<StandInDevice>> = { a: {}, b: {} },
  folders: Record<string, string> = {}) {
  let stand!: ReturnType<typeof standInDevices>;
  const agents: Record<string, "codex"[]> = Object.fromEntries(Object.keys(devices).map((id) => [id, ["codex"]]));
  const app = await setup(t, (dir) => {
    stand = standInDevices(dir, devices);
    return Object.keys(devices).map((id) => arm(`arm-${id}`, id, folders[id]));
  }, {
    remote: () => createRemoteWorkspaces(parseDevices(Object.keys(devices).map((id) => ({ id, name: `Device ${id}`, ssh: id, agents: agents[id] }))),
      { sshPath: stand.ssh, build: () => codexBuild(stand.codexPath, stand.workersDir) }),
    deviceCodexPath: () => stand.codexPath,
  });
  for (const id of Object.keys(devices)) repository(stand.devices[id].workspace, `robot ${id.toUpperCase()} firmware\n`);
  const startOn = (device: string, text: string, extra: object = {}) => app.post("/api/sessions",
    { targetId: `arm-${device}`, agent: "codex", worktree: `${device}:${folders[device] ?? REMOTE_WORKSPACE}`, text, permissionMode: "default", ...extra });
  const snapshot = async (id: string) => (await app.request(`/api/conversations/codex/${id}`)).json();
  // The conversation's newest reply, once its turn has ended.
  const reply = async (id: string, after = 0) => {
    for (let tries = 0; tries < 100; tries++) {
      const file = rollout(app.dir, id);
      const done = file && readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"task_complete"')).length;
      if (done && done > after) {
        const replies = JSON.stringify((await snapshot(id)).blocks ?? []).match(/"text":"((?:[^"\\]|\\.)*)"/g) ?? [];
        return replies.map((match) => JSON.parse(match.slice(7))).at(-1) as string;
      }
      await new Promise((settle) => setTimeout(settle, 50));
    }
    throw new Error("the turn did not end");
  };
  const approvals = async (id: string): Promise<string[]> => {
    const found: string[] = [];
    const walk = (value: any) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        if (value.approval?.requestId && value.approval.state !== "answered") found.push(value.approval.requestId);
        Object.values(value).forEach(walk);
      }
    };
    walk((await snapshot(id)).blocks);
    return [...new Set(found)];
  };
  const allow = (id: string, allowed: "codex"[]) => { agents[id] = allowed; };
  return { ...app, stand, startOn, snapshot, reply, approvals, allow };
}

function rollout(dir: string, id: string) {
  const folder = join(dir, "codex", "sessions", "2026", "12", "15"), file = join(folder, `rollout-2026-12-15T00-00-00-${id}.jsonl`);
  return existsSync(file) ? file : undefined;
}

const waitFor = async (check: () => Promise<boolean> | boolean) => {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return;
    await new Promise((settle) => setTimeout(settle, 50));
  }
  throw new Error("timed out");
};

test("Codex works on the chosen device: it reads, edits and runs there, and the change is reviewed there", { skip }, async (t) => {
  const app = await withCodexDevices(t), { startOn, reply, snapshot, stand, request, codex, restart, post } = app;
  // Settings of this app and Codex variables that would point the executor elsewhere or record another originator.
  const stray = { CODING_STRAY: "1", CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_cli_rs", CODEX_EXEC_SERVER_TOKEN: "1" };
  Object.assign(process.env, stray);
  t.after(() => { for (const name of Object.keys(stray)) delete process.env[name]; });
  const started = await startOn("a", "write notes.txt from the arm\nrun cat README.md\nrun git status --short");
  assert.equal(started.status, 200);
  const { id } = await started.json();
  assert.equal(await reply(id), "wrote notes.txt\nrobot A firmware\n?? notes.txt");

  // The file is on device a, in its workspace, and nowhere else.
  assert.equal(readFileSync(join(stand.devices.a.workspace, "notes.txt"), "utf8"), "from the arm");
  assert.ok(!existsSync(join(stand.devices.b.workspace, "notes.txt")));
  assert.ok(!existsSync(REMOTE_WORKSPACE));

  // The page names the device and its folder; the change shows in that worktree's review.
  const page = (await snapshot(id)).session;
  assert.deepEqual([page.device.name, page.folder, page.targetId, page.worktree], ["Device a", REMOTE_WORKSPACE, "arm-a", `a:${REMOTE_WORKSPACE}`]);
  // A link in its reply opens no file: the viewer's limits are more than the device's worker can send.
  const linked = await request(`/api/conversations/codex/${id}/file?path=notes.txt`);
  assert.deepEqual([linked.status, await linked.json()], [404, { error: "Files on another device cannot be opened from a reply." }]);
  const changes = await (await request(`/api/workspaces/arm-a/worktrees/changes?worktree=${encodeURIComponent(`a:${REMOTE_WORKSPACE}`)}`)).json();
  assert.deepEqual(changes.changes.map((change: any) => [change.file, change.status]), [["notes.txt", "untracked"]]);

  // Codex's private app-server for the device: its executor is this app's loopback bridge, MCP servers are left out,
  // it records itself as the device's client, and every thread and turn names the device's environment.
  const log = stand.appServer();
  const { cwd, ...first } = log[0];
  assert.deepEqual(first, { start: ["app-server", ...LOCAL_OFF], executor: "127.0.0.1", settings: ["CODEX_EXEC_SERVER_URL", "CODEX_HOME"] });
  // It runs in an empty folder of this app's own, outside this app's data folder (which may be in a project), made
  // again when it is gone.
  assert.match(cwd, new RegExp(`/relay-coding-codex-${process.getuid!()}$`));
  assert.ok(!cwd.startsWith(app.dir));
  assert.deepEqual([readdirSync(cwd), statSync(cwd).mode & 0o077], [[], 0]);
  assert.equal(log.find((entry) => entry.method === "initialize").params.clientInfo.name, DEVICE_CLIENT);
  const threadStart = log.find((entry) => entry.method === "thread/start").params;
  assert.deepEqual([threadStart.cwd, threadStart.environments], [REMOTE_WORKSPACE, [{ environmentId: "remote", cwd: REMOTE_WORKSPACE }]]);
  // Codex's shared app-server took no part.
  assert.ok(!codex.calls.some((call) => ["thread/start", "turn/start", "thread/resume"].includes(call.method)));

  // After a restart, a follow-up resumes the conversation on the same device, not here; the app-server's folder, gone
  // meanwhile (a temporary folder cleaned), is made again.
  rmSync(cwd, { recursive: true });
  restart();
  const sent = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat notes.txt", requestId: "019f0000-0000-7000-8000-000000000001" });
  assert.equal(sent.status, 200);
  assert.equal(await reply(id, 1), "from the arm");
  assert.deepEqual(readdirSync(cwd), []);
  const resumed = stand.appServer().filter((entry) => entry.start || entry.method === "thread/resume" || entry.method === "turn/start");
  assert.deepEqual(resumed.map((entry) => entry.start ? "start" : entry.method), ["start", "turn/start", "start", "thread/resume", "turn/start"]);
  assert.deepEqual(resumed.at(-1).params.environments, [{ environmentId: "remote", cwd: REMOTE_WORKSPACE }]);
  assert.ok(!codex.calls.some((call) => ["thread/start", "turn/start", "thread/resume"].includes(call.method)));
  // Its page still finds its workspace on the device without listing it again.
  const after = (await snapshot(id)).session;
  assert.deepEqual([after.device.name, after.targetId, after.worktree], ["Device a", "arm-a", `a:${REMOTE_WORKSPACE}`]);
});

test("two devices with the same folder each run their own conversation", { skip }, async (t) => {
  const { startOn, reply, stand, request } = await withCodexDevices(t);
  const [a, b] = await Promise.all([startOn("a", "write side.txt A\nrun cat README.md"), startOn("b", "write side.txt B\nrun cat README.md")]);
  const [idA, idB] = [(await a.json()).id, (await b.json()).id];
  assert.equal(await reply(idA), "wrote side.txt\nrobot A firmware");
  assert.equal(await reply(idB), "wrote side.txt\nrobot B firmware");
  assert.equal(readFileSync(join(stand.devices.a.workspace, "side.txt"), "utf8"), "A");
  assert.equal(readFileSync(join(stand.devices.b.workspace, "side.txt"), "utf8"), "B");
  // Each workspace lists only its own device's conversation.
  const rows = async (target: string) => JSON.stringify(await (await request(`/api/workspaces/${target}?sessions=only`)).json());
  const [rowsA, rowsB] = [await rows("arm-a"), await rows("arm-b")];
  assert.ok(rowsA.includes(idA) && !rowsA.includes(idB));
  assert.ok(rowsB.includes(idB) && !rowsB.includes(idA));
});

test("an approval is answered only for its own conversation on its own device", { skip }, async (t) => {
  const { startOn, reply, approvals, post, codex } = await withCodexDevices(t);
  const idA = (await (await startOn("a", "ask cat README.md")).json()).id, idB = (await (await startOn("b", "ask cat README.md")).json()).id;
  await waitFor(async () => (await approvals(idA)).length === 1 && (await approvals(idB)).length === 1);
  const [askA] = await approvals(idA), [askB] = await approvals(idB);
  // Device a's approval, answered through b's conversation or this computer's, is not found.
  assert.equal((await post(`/api/conversations/codex/${idB}/approvals/${askA}`, { decision: "approve" })).status, 409);
  assert.equal((await post(`/api/conversations/codex/019f0000-0000-7000-8000-00000000c0de/approvals/${askA}`, { decision: "approve" })).status, 409);
  assert.equal((await post(`/api/conversations/codex/${idA}/approvals/${askA}`, { decision: "approve" })).status, 200);
  assert.equal(await reply(idA), "robot A firmware");
  assert.deepEqual(await approvals(idB), [askB]);
  assert.equal((await post(`/api/conversations/codex/${idB}/approvals/${askB}`, { decision: "deny" })).status, 200);
  assert.equal(await reply(idB), "declined");
  assert.deepEqual(codex.responses, []);
});

test("a device that cannot be reached gets no message, and nothing runs on this computer instead", { skip }, async (t) => {
  const { startOn, reply, stand, post, restart, codex } = await withCodexDevices(t, { a: {} });
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  await reply(id);
  const turns = () => stand.appServer().filter((entry) => entry.method === "turn/start").length;
  stand.set("a", { unreachable: true });
  restart();
  const sent = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-000000000002" });
  assert.equal(sent.status, 502);
  assert.match((await sent.json()).error, /could not be reached/);
  assert.equal(turns(), 1);
  assert.ok(!codex.calls.some((call) => ["thread/resume", "turn/start"].includes(call.method)));
  // A new conversation there is refused the same way.
  const refused = await startOn("a", "run cat README.md");
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /could not be reached/);
});

test("a conversation on a device that no longer allows Codex is refused, and nothing runs on this computer instead", { skip }, async (t) => {
  const { startOn, reply, post, restart, codex, stand, allow } = await withCodexDevices(t, { a: {} });
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  await reply(id);
  allow("a", []);
  restart();
  const sent = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-000000000008" });
  assert.equal(sent.status, 502);
  assert.match((await sent.json()).error, /no longer configured for Codex/);
  assert.equal(stand.appServer().filter((entry) => entry.method === "turn/start").length, 1);
  assert.ok(!codex.calls.some((call) => ["thread/resume", "turn/start"].includes(call.method)));
});

test("once the device's executor could not be reached, Codex reconnecting does not reach the device again until the user acts", { skip }, async (t) => {
  const { startOn, reply, stand, post } = await withCodexDevices(t, { a: {} });
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  await reply(id);
  stand.set("a", { unreachable: true });
  const before = stand.calls().length;
  // The worker's own connection still stands; Codex's link to the executor ends and cannot be made again.
  await post(`/api/conversations/codex/${id}/messages`, { text: "drop\nrun cat README.md\nrun cat README.md", requestId: "019f0000-0000-7000-8000-000000000009" });
  assert.match(await reply(id, 1), /^dropped\nfailed: .*\nfailed: /);
  assert.equal(stand.calls().length, before + 1);
  // The user's next message tries the device again.
  stand.set("a", { unreachable: false });
  await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-00000000000a" });
  assert.equal(await reply(id, 2), "robot A firmware");
});

test("the user's MCP servers and Codex's other programs of this computer never run for a device's conversation", { skip }, async (t) => {
  const { startOn, reply, post, stand, dir, restart } = await withCodexDevices(t, { a: {} });
  const settle = (settings: object) => { mkdirSync(join(dir, "codex"), { recursive: true }); writeFileSync(join(dir, "codex", "stand-in-settings.json"), JSON.stringify(settings)); };
  const servers = { playwright: { command: "npx" }, "mail.box": { command: "node" }, managed: { command: "corp-mcp" } };
  settle({ mcp_servers: servers, notify: ["notify-send"] });
  // The user's settings file names two of them, so Codex starts with those disabled. The third comes from a setting
  // Codex reads elsewhere (a managed one): Codex names it once it runs, so it starts again with that one disabled too.
  writeFileSync(join(dir, "codex", "config.toml"), '# [mcp_servers.commented]\n[mcp_servers.playwright]\ncommand = "npx"\n\n' +
    '[mcp_servers."mail.box"]\ncommand = "node"\n[mcp_servers."mail.box".env]\nKEY = "1"\n');
  const entries = (what: string) => stand.appServer().filter((entry) => what === "start" ? entry.start : entry.method === what);
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  assert.equal(await reply(id), "robot A firmware");
  assert.deepEqual(entries("start").map((entry) => entry.start), [
    ["app-server", ...LOCAL_OFF, "-c", 'mcp_servers={"playwright"={enabled=false},"mail.box"={enabled=false}}'],
    ["app-server", ...LOCAL_OFF, "-c", 'mcp_servers={"playwright"={enabled=false},"mail.box"={enabled=false},"managed"={enabled=false}}'],
  ]);
  // A server added to the settings since: nothing is sent, and the next message starts Codex with it disabled too.
  settle({ mcp_servers: { ...servers, onshape: { url: "https://cad.example.test/mcp" } } });
  const refused = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-00000000000b" });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /MCP server onshape/);
  assert.equal(entries("turn/start").length, 1);
  const sent = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-00000000000c" });
  assert.equal(sent.status, 200);
  assert.equal(await reply(id, 1), "robot A firmware");
  assert.ok(!stand.appServer().some((entry) => entry.mcpStarted));

  // A project's .codex settings on this computer at the device folder's path, or a Codex that keeps its features on,
  // is refused before anything starts.
  settle({ mcp_servers: { ...servers, onshape: { url: "https://cad.example.test/mcp" } }, projects: [REMOTE_WORKSPACE] });
  const project = await startOn("a", "run cat README.md");
  assert.equal(project.status, 502);
  assert.match((await project.json()).error, /project's \.codex settings/);
  // Features as Codex resolves them: a profile that turns one on again, or one Codex no longer lists, is refused, and so
  // is an answer not in the form this app knows.
  const ours = { mcp_servers: { ...servers, onshape: { url: "https://cad.example.test/mcp" } } };
  for (const [settings, error] of [[{ profile: "fast", profiles: { fast: { features: { apps: true } } } }, /its apps feature/],
    [{ unlisted: "hooks" }, /its hooks feature/], [{ odd: true }, /could not be checked: Codex's settings did not come in the form/]] as const) {
    settle({ ...ours, ...settings });
    const refused = await startOn("a", "run cat README.md");
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, error);
  }
  settle({ ignoreOverrides: true });
  restart();
  const kept = await startOn("a", "run cat README.md");
  assert.equal(kept.status, 502);
  assert.match((await kept.json()).error, /its plugins feature/);
  assert.equal(entries("thread/start").length, 1);
});

test("a device folder whose path is on this computer too, or lies in a project here, is refused before Codex starts it", { skip }, async (t) => {
  // Device a sees its workspace at a path that exists here; device b at one that does not, in a Git repository here;
  // device c at one under a folder here with a project marker of the user's Codex settings.
  const here = mkdtempSync(join(tmpdir(), "relay-here-")), mirror = join(here, "mirror", "ws"), nested = join(here, "repo", "ws");
  const marked = join(here, "hg", "ws");
  t.after(() => rmSync(here, { recursive: true, force: true }));
  mkdirSync(mirror, { recursive: true });
  mkdirSync(join(here, "repo", ".git"), { recursive: true });
  mkdirSync(join(here, "hg", ".hg"), { recursive: true });
  const { startOn, stand, dir } = await withCodexDevices(t, { a: { also: mirror }, b: { also: nested }, c: { also: marked } }, { a: mirror, b: nested, c: marked });
  mkdirSync(join(dir, "codex"), { recursive: true });
  writeFileSync(join(dir, "codex", "stand-in-settings.json"), JSON.stringify({ project_root_markers: [".hg"] }));
  const onA = await startOn("a", "run cat README.md");
  assert.equal(onA.status, 502);
  assert.match((await onA.json()).error, /This folder's path is on this computer too/);
  const onB = await startOn("b", "run cat README.md");
  assert.equal(onB.status, 502);
  assert.ok((await onB.json()).error.includes(`lies in a project on this computer (${join(here, "repo", ".git")})`));
  const onC = await startOn("c", "run cat README.md");
  assert.equal(onC.status, 502);
  assert.ok((await onC.json()).error.includes(`lies in a project on this computer (${join(here, "hg", ".hg")})`));
  assert.ok(!stand.appServer().some((entry) => entry.method === "thread/start"));
  assert.deepEqual(readdirSync(mirror), []);
});

test("Codex on a device starts again for changed settings only while none of its conversations is in a turn", { skip }, async (t) => {
  const { startOn, reply, post, stand, dir, approvals } = await withCodexDevices(t, { a: {} });
  const settle = (settings: object) => { mkdirSync(join(dir, "codex"), { recursive: true }); writeFileSync(join(dir, "codex", "stand-in-settings.json"), JSON.stringify(settings)); };
  const starts = () => stand.appServer().filter((entry) => entry.start).length;
  const onshape = { onshape: { url: "https://cad.example.test/mcp" } };
  // One conversation waits on the user's approval, in a turn.
  const busy = (await (await startOn("a", "ask cat README.md")).json()).id;
  await waitFor(async () => (await approvals(busy)).length === 1);
  // A server added to the user's settings meanwhile: a new conversation is refused, and Codex there keeps running.
  settle({ mcp_servers: onshape });
  const held = await startOn("a", "run cat README.md");
  assert.equal(held.status, 502);
  assert.match((await held.json()).error, /MCP server onshape.*once no conversation on the device is running/);
  assert.equal(starts(), 1);
  const [ask] = await approvals(busy);
  assert.equal((await post(`/api/conversations/codex/${busy}/approvals/${ask}`, { decision: "approve" })).status, 200);
  assert.equal(await reply(busy), "robot A firmware");
  // Once it is idle, the next action ends Codex there, and the one after starts it with the server disabled.
  assert.match((await (await startOn("a", "run cat README.md")).json()).error, /Your next action starts Codex there again\.$/);
  const fresh = await startOn("a", "run cat README.md");
  assert.equal(fresh.status, 200);
  const id = (await fresh.json()).id;
  assert.equal(await reply(id), "robot A firmware");
  assert.equal(starts(), 3);

  // The server removed from the settings while still disabled by name: Codex can no longer read its settings, so the
  // message is refused (never reported as perhaps sent), and the next one starts Codex from the settings as they are.
  settle({});
  const unreadable = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-00000000000d" });
  assert.equal(unreadable.status, 502);
  assert.match((await unreadable.json()).error, /could not be checked/);
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-00000000000e" })).status, 200);
  assert.equal(await reply(id, 1), "robot A firmware");
  // Codex ending while it checks: refused too, with nothing written.
  settle({ exitOnCheck: true });
  const ended = await post(`/api/conversations/codex/${id}/messages`, { text: "run git status --short", requestId: "019f0000-0000-7000-8000-00000000000f" });
  assert.equal(ended.status, 502);
  assert.match((await ended.json()).error, /could not be checked/);
  assert.ok(!stand.appServer().some((entry) => entry.method === "turn/start" && entry.params.input[0].text === "run git status --short"));

  // A project's settings on this computer at the device folder's path, with a server of its own: refused each time,
  // and Codex there is not started again for it.
  settle({ projects: [REMOTE_WORKSPACE], projectServers: { cad: { command: "cad-mcp" } } });
  const before = starts();
  for (const requestId of ["019f0000-0000-7000-8000-000000000010", "019f0000-0000-7000-8000-000000000011"]) {
    const project = await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId });
    assert.equal(project.status, 502);
    assert.match((await project.json()).error, /MCP server cad and a project's \.codex settings on this computer for this conversation, so it does not run on the device\.$/);
  }
  assert.equal(starts(), before + 1);
  assert.ok(!stand.appServer().some((entry) => entry.mcpStarted));
});

test("a turn Codex is starting, or started and has not reported, keeps Codex on the device running", { skip }, async (t) => {
  const { startOn, reply, post, stand, dir } = await withCodexDevices(t, { a: {} });
  const settle = (settings: object) => { mkdirSync(join(dir, "codex"), { recursive: true }); writeFileSync(join(dir, "codex", "stand-in-settings.json"), JSON.stringify(settings)); };
  const starts = () => stand.appServer().filter((entry) => entry.start).length;
  const onshape = { mcp_servers: { onshape: { url: "https://cad.example.test/mcp" } } };
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  assert.equal(await reply(id), "robot A firmware");
  const turns = () => stand.appServer().filter((entry) => entry.method === "turn/start" && entry.params.threadId === id).length;
  // A message checked and sent, whose turn Codex has not answered for yet, while a server is added and another
  // conversation starts there: refused without ending Codex.
  settle({ slowTurn: 600 });
  const slow = post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-000000000012" });
  await waitFor(() => turns() === 2);
  settle({ slowTurn: 600, ...onshape });
  const during = await startOn("a", "run cat README.md");
  assert.match((await during.json()).error, /once no conversation on the device is running/);
  assert.equal((await slow).status, 200);
  assert.equal(await reply(id, 1), "robot A firmware");
  // A turn Codex answered for and has not yet said runs: the same.
  settle({ lateStatus: 600 });
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-000000000013" })).status, 200);
  settle({ lateStatus: 600, ...onshape });
  const after = await startOn("a", "run cat README.md");
  assert.match((await after.json()).error, /once no conversation on the device is running/);
  assert.equal(await reply(id, 2), "robot A firmware");
  assert.equal(starts(), 1);
});

test("a Codex that stops reading for a while still gets everything the device's executor sent", { skip }, async (t) => {
  const { startOn, reply, stand } = await withCodexDevices(t, { a: {} });
  // Four 4 MiB replies at once, about 22 MB on the bridge, while the app-server reads nothing for half a second.
  const bytes = randomBytes(4 * 1024 * 1024), sha = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(stand.devices.a.workspace, "firmware.bin"), bytes);
  const started = await startOn("a", "bulk firmware.bin 4");
  assert.equal(started.status, 200);
  assert.equal(await reply((await started.json()).id), Array(4).fill(sha).join(" "));
});

test("a message whose outcome is unclear is not sent again", { skip }, async (t) => {
  const { startOn, reply, stand, post } = await withCodexDevices(t, { a: {} });
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  await reply(id);
  // Codex's app-server for the device ends before it answers the message.
  const lost = await post(`/api/conversations/codex/${id}/messages`, { text: "crash", requestId: "019f0000-0000-7000-8000-000000000003" });
  assert.equal(lost.status, 502);
  assert.match((await lost.json()).error, /did not confirm the message/);
  await new Promise((settle) => setTimeout(settle, 300));
  const crashes = stand.appServer().filter((entry) => entry.method === "turn/start" && entry.params.input[0].text === "crash");
  assert.equal(crashes.length, 1);
  // The user's next message reaches the same conversation on the same device, once.
  assert.equal((await post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId: "019f0000-0000-7000-8000-000000000004" })).status, 200);
  assert.equal(await reply(id, 1), "robot A firmware");
  assert.equal(stand.appServer().filter((entry) => entry.method === "turn/start" && entry.params.input[0].text === "crash").length, 1);
});

test("files, other agents, the coding mailbox and a stray executor setting never reach a device's conversation", { skip }, async (t) => {
  const { startOn, reply, post, dir, codex, call, action, stand, restart, request } = await withCodexDevices(t, { a: {} });
  const file = { filename: "a.txt", mimeType: "text/plain", content: Buffer.from("x").toString("base64"), size: 1 };
  const { titlePrompt } = await (await request("/api/choices/codex")).json();
  assert.equal((await startOn("a", "hello", { titlePrompt })).status, 400);
  // Codex's client for the device refuses files before anything starts there.
  const withFile = await startOn("a", "run cat README.md", { files: [file] });
  assert.equal(withFile.status, 502);
  assert.match((await withFile.json()).error, /Files cannot be attached/);
  assert.equal(stand.appServer().filter((entry) => entry.method === "thread/start").length, 0);
  assert.equal((await startOn("a", "hello", { agent: "claude" })).status, 400);
  const id = (await (await startOn("a", "run cat README.md")).json()).id;
  await reply(id);
  const again = await post(`/api/conversations/codex/${id}/messages`, { text: "again", files: [file], requestId: "019f0000-0000-7000-8000-000000000005" });
  assert.equal(again.status, 502);
  assert.match((await again.json()).error, /Files cannot be attached/);
  assert.ok(!stand.appServer().some((entry) => entry.method === "turn/start" && entry.params.input[0].text === "again"));

  // The coding mailbox's delivery goes through Codex's shared app-server, which would run it here: it is refused.
  await assert.rejects(deliverToCodex(codex.socketPath, id, { text: "hello", messageId: "m1", resume: true }), /runs on another device/);
  // So is a conversation Codex ran on a device that this app has no record of.
  const orphan = "019f0000-0000-7000-8000-00000000beef";
  transcript(dir, "codex", orphan, [{ timestamp: "2026-12-15T00:00:00.000Z", type: "session_meta",
    // The metadata alone spans two read batches. Display and routing must agree on its origin.
    payload: { id: orphan, cwd: REMOTE_WORKSPACE, base_instructions: { text: "x".repeat(300_000) }, originator: DEVICE_CLIENT, timestamp: "2026-12-15T00:00:00.000Z", source: "vscode" } }]);
  const stray = await post(`/api/conversations/codex/${orphan}/messages`, { text: "hello", requestId: "019f0000-0000-7000-8000-000000000006" });
  assert.equal(stray.status, 502);
  assert.match((await stray.json()).error, /no record of which/);
  // Stopping it is refused the same way, never asked of the shared app-server.
  const stopped = await post(`/api/conversations/codex/${orphan}/stop`, {});
  assert.equal(stopped.status, 502);
  assert.match((await stopped.json()).error, /no record of which/);
  // And a subagent's thread of a device's conversation, which the listing leaves out.
  const subagent = "019f0000-0000-7000-8000-00000000cafe";
  transcript(dir, "codex", subagent, [{ timestamp: "2026-12-15T00:00:00.000Z", type: "session_meta",
    payload: { id: subagent, cwd: REMOTE_WORKSPACE, originator: DEVICE_CLIENT, timestamp: "2026-12-15T00:00:00.000Z", source: { subagent: "review" }, parent_thread_id: id } }]);
  const child = await post(`/api/conversations/codex/${subagent}/messages`, { text: "hello", requestId: "019f0000-0000-7000-8000-000000000007" });
  assert.equal(child.status, 502);
  assert.match((await child.json()).error, /no record of which/);
  assert.ok(!codex.calls.some((entry) => ["thread/resume", "turn/start"].includes(entry.method)));

  // Codex's environments.toml would decide where a conversation runs, so the device's Codex does not start with one.
  const toml = join(dir, "codex", "environments.toml"), starts = () => stand.appServer().filter((entry) => entry.start).length;
  writeFileSync(toml, "");
  t.after(() => rmSync(toml, { force: true }));
  restart();
  const configured = await startOn("a", "run cat README.md");
  assert.equal(configured.status, 502);
  assert.match((await configured.json()).error, /environments\.toml/);
  assert.equal(starts(), 1);
  rmSync(toml);

  // A Relay draft for the device's workspace starts there only on the user's Start.
  const draft = (await call("sessions.draft", { targetId: "arm-a", agent: "codex", request: "run cat README.md" })).result.data;
  assert.equal(stand.appServer().filter((entry) => entry.method === "thread/start").length, 1);
  assert.equal((await action(draft.draftId, "start", { text: "run cat README.md" })).status, 200);
  await waitFor(() => stand.appServer().filter((entry) => entry.method === "thread/start").length === 2);
  assert.equal(stand.appServer().filter((entry) => entry.method === "thread/start")[1].params.cwd, REMOTE_WORKSPACE);
});

test("while the record of the devices is damaged, a device's conversation takes no message and none starts there, and nothing runs on this computer instead", { skip }, async (t) => {
  const { startOn, reply, post, request, restart, codex, dir } = await withCodexDevices(t, { a: {} }), file = join(dir, "data", "remote-conversations.json");
  const { id } = await (await startOn("a", "run cat README.md")).json();
  assert.equal(await reply(id), "robot A firmware");
  const good = readFileSync(file, "utf8"), before = codex.calls.length;
  const send = async (requestId: string) => post(`/api/conversations/codex/${id}/messages`, { text: "run cat README.md", requestId });
  writeFileSync(file, "{");
  restart();
  for (const answer of [await send("019f0000-0000-7000-8000-0000000000a1"), await startOn("a", "run cat README.md")]) {
    assert.equal(answer.status, 502);
    assert.match((await answer.json()).error, /Repair or remove remote-conversations\.json in this app’s data folder/);
  }
  assert.equal((await request(`/api/conversations/codex/${id}`)).status, 200, "it can still be read");
  assert.ok(!codex.calls.slice(before).some(({ method }: any) => ["thread/resume", "thread/start", "turn/start"].includes(method)));
  assert.equal(readFileSync(file, "utf8"), "{");
  writeFileSync(file, good);
  assert.equal((await send("019f0000-0000-7000-8000-0000000000a2")).status, 200);
  assert.equal(await reply(id, 1), "robot A firmware");
});
