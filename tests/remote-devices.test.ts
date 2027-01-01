// Workspaces on other devices, against stand-in devices (tests/remote-stand-in.ts): a stand-in ssh that runs each
// device's command in bubblewrap with that device's own folders at the same paths, and a stand-in Codex executor.
// Verified only against these stand-ins; docs/development.md has the manual procedure against a real device.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseTargets, type Target } from "../src/config.ts";
import { DeviceUnavailable, parseDevices, placeKey, placeOf } from "../src/devices.ts";
import { createRemoteWorkspaces } from "../src/remote/remote-workspace.ts";
import { codexBuild, targetOf } from "../src/remote/worker.ts";
import { setup, gitTarget } from "./fixture.ts";
import { devicesSupported, execServerScript, REMOTE_WORKSPACE, standInDevices, WORKER_VERSION, type StandInDevice } from "./remote-stand-in.ts";

const skip = devicesSupported() ? false : "bubblewrap cannot give a stand-in device its own folders here";

const git = (folder: string, ...args: string[]) =>
  execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { stdio: "pipe" });
// A repository on a stand-in device, under its own workspace folder (REMOTE_WORKSPACE there).
function repository(folder: string, readme: string) {
  execFileSync("git", ["init", "-q", "-b", "main", folder]);
  writeFileSync(join(folder, "README.md"), readme);
  git(folder, "add", "README.md");
  git(folder, "commit", "-q", "-m", "Start");
}

const workspace = (id: string, device: string, agents: Target["agents"] = []): Target =>
  ({ id, name: id, description: "A workspace on a stand-in device.", directory: REMOTE_WORKSPACE, agents, permissionMode: "default", device });

/** The app with stand-in devices; `devices` says how each answers, `targets` adds workspaces on them. */
async function withDevices(t: { after: (fn: () => void) => void }, devices: Record<string, Partial<StandInDevice>>,
  targets: (dir: string) => Target[] = () => []) {
  let stand!: ReturnType<typeof standInDevices>;
  const app = await setup(t, (dir) => {
    stand = standInDevices(dir, devices);
    return targets(dir);
  }, {
    remote: () => createRemoteWorkspaces(parseDevices(Object.keys(devices).map((id) => ({ id, name: `Device ${id}`, ssh: id }))),
      { sshPath: stand.ssh, build: () => codexBuild(stand.codexPath, stand.workersDir) }),
  });
  const route = (target: string, what: string, params: Record<string, string> = {}) =>
    `/api/workspaces/${target}/browser/${what}?` + new URLSearchParams(params);
  return { ...app, stand, route };
}

test("a target on another device must name a configured device and only the agents it allows", () => {
  const devices = parseDevices([{ id: "robot", name: "Robot", ssh: "robot-alias", agents: ["codex"] }]);
  const base = { id: "arm", name: "Arm", description: "", directory: "/srv/robot/ws" };
  assert.deepEqual(parseTargets([{ ...base, agents: ["codex"], device: "robot" }], devices)[0].device, "robot");
  assert.deepEqual(parseTargets([{ ...base, agents: [], device: "robot" }], devices)[0].agents, []);
  // A local target reads as it always did: no device field, agents required.
  const local = parseTargets([{ ...base, agents: ["claude"] }], devices)[0];
  assert.equal("device" in local, false);
  assert.throws(() => parseTargets([{ ...base, agents: [] }], devices));
  assert.throws(() => parseTargets([{ ...base, agents: ["claude"], device: "robot" }], devices), /agents its device does not allow/);
  assert.throws(() => parseTargets([{ ...base, agents: [], device: "elsewhere" }], devices), /does not list/);
  assert.throws(() => parseTargets([{ ...base, agents: ["codex"], device: "robot", startApps: ["cards"] }], devices), /startApps .* local workspace/);
  assert.throws(() => parseDevices([{ id: "local", name: "Here", ssh: "here" }]));
  for (const ssh of ["-oProxyCommand=sh", "user@-oProxyCommand=sh", "user@", "user@.host"]) assert.throws(() => parseDevices([{ id: "x", name: "X", ssh }]));
  assert.equal(parseDevices([{ id: "x", name: "X", ssh: "robot_user@arm-01.lan" }])[0].ssh, "robot_user@arm-01.lan");
  assert.throws(() => parseDevices([{ id: "x", name: "X", ssh: "x", agents: ["claude"] }]), /only codex/);
  assert.throws(() => parseDevices([{ id: "x", name: "X", ssh: "x" }, { id: "x", name: "Y", ssh: "y" }]));
  // The same path on two devices is two places; a path on this computer is never one on a device.
  assert.notEqual(placeKey("robot", "/srv/robot/ws"), placeKey("rover", "/srv/robot/ws"));
  assert.deepEqual(placeOf(placeKey("robot", "/srv/robot/ws")), { device: "robot", folder: "/srv/robot/ws" });
  assert.deepEqual(placeOf("/srv/robot/ws"), { device: "local", folder: "/srv/robot/ws" });
});

test("Git setup on a device cannot initialize the same folder here", async (t) => {
  const { request, post, dir } = await withDevices(t, { arm: {} }, (directory) => [{ ...workspace("arm", "arm", ["codex"]), directory }]);
  const read = await request("/api/orchestrators?" + new URLSearchParams({ project: "arm:" + dir }));
  assert.equal((await read.json()).gitSetup, undefined);
  assert.equal((await post("/api/workspaces/arm/initialize-git", { confirmFolder: dir })).status, 403);
  assert.equal(existsSync(join(dir, ".git")), false);
});

test("the worker matches this computer's Codex build, or names the files a device needs", async (t) => {
  assert.equal(targetOf("Linux aarch64\n"), "aarch64-unknown-linux-musl");
  assert.equal(targetOf("Darwin arm64"), "aarch64-apple-darwin");
  assert.equal(targetOf("Linux x86_64"), "x86_64-unknown-linux-musl");
  assert.equal(targetOf("MINGW64_NT-10.0 x86_64"), undefined);
  const { stand } = await withDevices(t, {});
  const build = await codexBuild(stand.codexPath, stand.workersDir);
  assert.ok(!("missing" in build));
  assert.equal(build.version, WORKER_VERSION);
  assert.ok(!("missing" in await build.files(stand.target)));
  const other = await build.files(stand.target.startsWith("x86_64") ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl");
  assert.ok("missing" in other && other.missing.includes(join(stand.workersDir, WORKER_VERSION)));
  assert.ok("missing" in await codexBuild("/nonexistent/codex", stand.workersDir));
});

test("two devices with the same workspace path are separate workspaces with their own contents", { skip }, async (t) => {
  const { request, route, stand, call } = await withDevices(t, { a: {}, b: {} }, () => [workspace("arm-a", "a"), workspace("arm-b", "b")]);
  repository(stand.devices.a.workspace, "robot A firmware\n");
  repository(stand.devices.b.workspace, "robot B firmware\n");
  writeFileSync(join(stand.devices.a.workspace, "README.md"), "robot A firmware, changed\n");

  // Nothing connects until the user opens a workspace.
  await request("/api/sessions");
  assert.equal(stand.calls().length, 0);
  const a = await (await request("/api/workspaces/arm-a")).json(), b = await (await request("/api/workspaces/arm-b")).json();
  assert.deepEqual(a.worktrees.map((tree: any) => [tree.folder, tree.branch, tree.files]), [[`a:${REMOTE_WORKSPACE}`, "main", 1]]);
  assert.deepEqual(b.worktrees.map((tree: any) => [tree.folder, tree.branch, tree.files]), [[`b:${REMOTE_WORKSPACE}`, "main", 0]]);
  assert.deepEqual([a.device.name, a.device.state, b.device.state], ["Device a", "connected", "connected"]);

  const text = async (target: string, worktree: string) => (await (await request(route(target, "text", { worktree, path: "README.md" }))).json()).text;
  assert.equal(await text("arm-a", `a:${REMOTE_WORKSPACE}`), "robot A firmware, changed\n");
  assert.equal(await text("arm-b", `b:${REMOTE_WORKSPACE}`), "robot B firmware\n");
  // One device's worktree, or the bare path, is never another's.
  for (const worktree of [`b:${REMOTE_WORKSPACE}`, REMOTE_WORKSPACE])
    assert.equal((await request(route("arm-a", "text", { worktree, path: "README.md" }))).status, 400);
  assert.equal((await request(`/api/workspaces/arm-a/worktrees/changes?worktree=${encodeURIComponent(`b:${REMOTE_WORKSPACE}`)}`)).status, 400);

  const changed = await (await request(`/api/workspaces/arm-a/worktrees/changes?worktree=${encodeURIComponent(`a:${REMOTE_WORKSPACE}`)}`)).json();
  assert.deepEqual(changed.changes.map((change: any) => [change.file, change.status]), [["README.md", "modified"]]);
  const diff = await (await request(`/api/workspaces/arm-a/worktrees/file?` + new URLSearchParams({ worktree: `a:${REMOTE_WORKSPACE}`, file: "README.md" }))).json();
  assert.deepEqual([diff.diff.added, diff.diff.removed], [1, 1]);
  const found = await (await request(route("arm-a", "search", { worktree: `a:${REMOTE_WORKSPACE}`, mode: "text", q: "FIRMWARE" }))).json();
  assert.deepEqual(found.results.map((match: any) => [match.file, match.line]), [["README.md", 1]]);
  const named = await (await request(route("arm-b", "search", { worktree: `b:${REMOTE_WORKSPACE}`, mode: "names", q: "readme" }))).json();
  assert.deepEqual(named.results, [{ file: "README.md" }]);
  // A search whose matches pass git grep's bound there (16 MiB) answers the first ones, marked truncated.
  writeFileSync(join(stand.devices.b.workspace, "log.txt"), "firmware line\n".repeat(1_500_000));
  const many = await (await request(route("arm-b", "search", { worktree: `b:${REMOTE_WORKSPACE}`, mode: "text", q: "firmware" }))).json();
  assert.equal(many.results.length, 200);
  assert.equal(many.truncated, true);
  assert.ok(many.results.every((match: any, index: number) => match.file === "README.md" || (match.file === "log.txt" && match.text === "firmware line")));

  // Each device ran only its own destination, with the options the stand-in requires.
  assert.deepEqual([...new Set(stand.calls().map((call) => call.destination))].sort(), ["a", "b"]);
  // A workspace only browsed is not offered to the Relay agent, and the terminal stays on this computer.
  const offered = (await call("sessions.targets", {})).result.data.targets.map((target: any) => target.id);
  assert.ok(!offered.includes("arm-a") && !offered.includes("arm-b"));
  const terminal = await request("/api/workspaces/arm-a/terminal", { method: "POST", body: JSON.stringify({ worktree: `a:${REMOTE_WORKSPACE}`, cols: 80, rows: 24 }),
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } });
  assert.equal(terminal.status, 400);
});

test("a device that cannot be reached is never replaced by this computer", { skip }, async (t) => {
  // Each target's folder is a real repository on this computer, at the very path the device would have it.
  const { request, route, stand } = await withDevices(t, { gone: { unreachable: true }, stranger: { hostKey: "unknown" }, locked: { auth: "denied" } },
    (dir) => { const local = gitTarget(dir).directory; return ["gone", "stranger", "locked"].map((id) => ({ ...workspace(id, id), directory: local })); });
  for (const [id, state, said] of [["gone", "unreachable", /could not be reached/], ["stranger", "host-key", /host key is not verified/], ["locked", "auth", /could not sign in/]] as const) {
    const answer = await request(`/api/workspaces/${id}`);
    assert.equal(answer.status, 502);
    const body = await answer.json();
    assert.equal(body.device.state, state);
    assert.match(body.error, said);
    assert.equal(body.worktrees, undefined);
  }
  // The local repository at the same path stays out of reach through these workspaces.
  const local = join(stand.devices.gone.home, "..", "..", "..", "repo");
  assert.ok(existsSync(join(local, ".git")));
  for (const worktree of [`gone:${local}`, local]) assert.equal((await request(route("gone", "directory", { worktree }))).status, 502);
  // Nothing was copied to a device that did not let this app in.
  assert.ok(stand.calls().every((call) => !call.command.includes("cat >")));
});

test("on a device, symbolic links, Git metadata and large or binary files stay as closed as here", { skip }, async (t) => {
  const { request, route, stand } = await withDevices(t, { a: {} }, () => [workspace("arm", "a")]);
  const ws = stand.devices.a.workspace;
  repository(ws, "readme\n");
  mkdirSync(join(ws, "src"));
  writeFileSync(join(ws, "src", "main.c"), "int main() { return 0; }\n");
  symlinkSync("/etc", join(ws, "etc-link"));
  symlinkSync("README.md", join(ws, "readme-link"));
  writeFileSync(join(ws, "big.txt"), "x".repeat(600 * 1024));
  writeFileSync(join(ws, "image.bin"), Buffer.from([0x89, 0x50, 0, 1, 2]));
  const worktree = `a:${REMOTE_WORKSPACE}`;
  await request("/api/workspaces/arm");
  const listed = await (await request(route("arm", "directory", { worktree }))).json();
  const kinds = Object.fromEntries(listed.entries.map((entry: any) => [entry.name, entry.kind]));
  assert.deepEqual(kinds, { src: "directory", "README.md": "file", "big.txt": "file", "image.bin": "file", "etc-link": "link", "readme-link": "link" });
  for (const path of ["etc-link/hostname", "readme-link"]) assert.equal((await request(route("arm", "text", { worktree, path }))).status, 404);
  for (const path of [".git/config", "../ws/README.md", "/etc/hostname"]) assert.equal((await request(route("arm", "text", { worktree, path }))).status, 400);
  assert.match((await (await request(route("arm", "text", { worktree, path: "big.txt" }))).json()).unavailable, /512 KiB/);
  assert.match((await (await request(route("arm", "text", { worktree, path: "image.bin" }))).json()).unavailable, /Binary/);
  assert.equal((await (await request(route("arm", "text", { worktree, path: "src/main.c" }))).json()).text, "int main() { return 0; }\n");
  writeFileSync(join(ws, "large.html"), "x".repeat(512 * 1024 + 1));
  const preview = await request(route("arm", "text", { worktree, path: "large.html", preview: "1" }));
  assert.match((await preview.json()).unavailable, /512 KiB/);
  // The worker read only under the workspace, and never through a link.
  const paths = stand.workerCalls("a").flatMap((call: any) => call.path ? [call.path] : []);
  assert.ok(paths.every((path: string) => path.startsWith(REMOTE_WORKSPACE)));
  assert.ok(!stand.workerCalls("a").some((call: any) => call.method === "fs/readFile" && /link/.test(call.path)));
});

test("the worker's files are copied once, checked on the device before each start, and never run once changed", { skip }, async (t) => {
  const { request, stand, dir } = await withDevices(t, { a: {} }, () => [workspace("arm", "a")]);
  repository(stand.devices.a.workspace, "readme\n");
  // A provider sign-in on this computer, which must never reach a device.
  mkdirSync(join(dir, "codex"), { recursive: true });
  writeFileSync(join(dir, "codex", "auth.json"), JSON.stringify({ token: "sign-in-secret" }));
  assert.equal((await request("/api/workspaces/arm")).status, 200);
  const uploads = () => stand.calls().filter((call) => call.command.includes("cat >")).length;
  // The executor and the sandbox helper beside it.
  assert.equal(uploads(), 2);
  const cache = join(stand.devices.a.home, ".cache", "relay-coding", "codex-exec-server");
  const [folder] = readdirSync(cache);
  assert.match(folder, new RegExp(`^${WORKER_VERSION.replace(/\./g, "\\.")}-${stand.target}-[0-9a-f]{12}$`));
  const worker = join(cache, folder, "bin", "codex-exec-server");
  assert.equal(statSync(worker).mode & 0o777, 0o700);
  assert.equal((statSync(join(cache, folder)).mode & 0o077), 0);

  // As after a restart, the copy there is checked and kept. A copy changed while its worker is closed is refused at
  // its next start, and copied again at the next action.
  const { remote, trees } = await reopen(t, stand);
  assert.equal((await trees("a", REMOTE_WORKSPACE))[0].branch, "main");
  assert.equal(uploads(), 2);
  for (const [file, copied] of [[worker, 3], [join(cache, folder, "codex-resources", "bwrap"), 4]] as const) {
    remote.close();
    writeFileSync(file, "#!/bin/sh\necho changed\n");
    await assert.rejects(trees("a", REMOTE_WORKSPACE), (error: Error) => error instanceof DeviceUnavailable && /changed/.test(error.message));
    assert.equal(remote.view("a").state, "incompatible");
    assert.equal((await trees("a", REMOTE_WORKSPACE))[0].branch, "main");
    assert.equal(uploads(), copied);
  }
  // A folder of the worker's that others could write to is refused, and nothing in it runs, until it is closed again.
  for (const open of [join(cache, folder, "bin"), join(stand.devices.a.home, ".cache")]) {
    remote.close();
    chmodSync(open, 0o770);
    await assert.rejects(trees("a", REMOTE_WORKSPACE), (error: Error) => error instanceof DeviceUnavailable && /others can write/.test(error.message));
    assert.equal(remote.view("a").state, "incompatible");
    chmodSync(open, 0o700);
    assert.equal((await trees("a", REMOTE_WORKSPACE))[0].branch, "main");
  }

  // Only the worker went to the device: no file of this computer's Codex home, and no secret in any command.
  const everything = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? everything(join(folder, entry.name)) : [readFileSync(join(folder, entry.name), "utf8")]);
  assert.ok(everything(stand.devices.a.home).every((text) => !text.includes("sign-in-secret")));
  assert.ok(stand.calls().every((call) => !call.command.includes("auth.json") && !call.command.includes(join(dir, "codex"))));
});

test("a command on a device returns all its output, or fails where the device could not keep it all", { skip }, async (t) => {
  const { stand } = await withDevices(t, { a: {} });
  const { remote } = await reopen(t, stand);
  const channel = await remote.worker("a")!.channel();
  // Output that comes over time, and more than one read takes (each at most 1 MiB).
  assert.equal((await channel.run(["sh", "-c", "printf a; sleep 0.2; printf b; sleep 0.2; printf c"], REMOTE_WORKSPACE)).stdout, "abc");
  const large = (await channel.run(["sh", "-c", "head -c 3000000 /dev/zero | tr '\\0' x"], REMOTE_WORKSPACE)).stdout;
  assert.equal(large.length, 3_000_000);
  assert.match(large, /^x+$/);
  // An executor that dropped part of the output (Codex's keeps its last MiB): refused, never returned short.
  writeFileSync(join(stand.devices.a.home, "keep-output-bytes"), "1000");
  await assert.rejects(channel.run(["sh", "-c", "head -c 200000 /dev/zero | tr '\\0' x"], REMOTE_WORKSPACE), /not kept whole/);
  // A partial run answers only what came before the first gap: here nothing.
  assert.deepEqual(await channel.run(["sh", "-c", "head -c 200000 /dev/zero | tr '\\0' x"], REMOTE_WORKSPACE, { partial: true }),
    { code: null, stdout: "", stderr: "", truncated: true });
});

test("a worker naming another Codex version is refused with what to do; one naming this computer's connects", { skip }, async (t) => {
  const { request, stand } = await withDevices(t, { a: {} }, () => [workspace("arm", "a")]);
  repository(stand.devices.a.workspace, "readme\n");
  // One naming this computer's release connects. One saying "0.0.0" (unknown), as Codex 0.177.3's does, is the
  // stand-in every other device test connects to.
  const executor = join(stand.codexPath, "..", "codex-exec-server");
  writeFileSync(executor, execServerScript(WORKER_VERSION));
  chmodSync(executor, 0o755);
  const { trees: named } = await reopen(t, stand);
  assert.equal((await named("a", REMOTE_WORKSPACE))[0].branch, "main");
  writeFileSync(executor, execServerScript("0.1.0"));
  chmodSync(executor, 0o755);
  const answer = await request("/api/workspaces/arm");
  assert.equal(answer.status, 502);
  const body = await answer.json();
  assert.equal(body.device.state, "incompatible");
  assert.match(body.error, new RegExp(`not Codex ${WORKER_VERSION.replace(/\./g, "\\.")}'s`));
  // The reason stays once the refused worker has ended, and a sidebar refresh does not connect again.
  const { remote, trees } = await reopen(t, stand);
  await assert.rejects(trees("a", REMOTE_WORKSPACE), /not Codex/);
  await new Promise((settle) => setTimeout(settle, 300));
  assert.equal(remote.view("a").state, "incompatible");
  const calls = stand.calls().length;
  assert.equal((await request("/api/workspaces/arm?sessions=only")).status, 200);
  assert.equal(stand.calls().length, calls);
});

// The same stand-in devices through a fresh set of workers, as after a service restart.
async function reopen(t: { after: (fn: () => void) => void }, stand: ReturnType<typeof standInDevices>) {
  const remote = createRemoteWorkspaces(parseDevices(Object.keys(stand.devices).map((id) => ({ id, name: id, ssh: id }))),
    { sshPath: stand.ssh, build: () => codexBuild(stand.codexPath, stand.workersDir) });
  t.after(() => remote.close());
  // The device's worktrees as the host lists them for a workspace there.
  const trees = (id: string, directory: string) => remote.host(id)!.worktrees({ id: "w", name: "w", directory, agents: [] } as unknown as Target);
  return { remote, trees };
}

test("a device's repository whose Git data is in a folder of its own works in its working folder", { skip }, async (t) => {
  const { stand } = await withDevices(t, { a: {} }), folder = stand.devices.a.workspace;
  repository(folder, "robot A firmware\n");
  git(folder, "config", "core.worktree", "..");
  renameSync(join(folder, ".git"), join(folder, ".git-local"));
  writeFileSync(join(folder, ".git"), "gitdir: .git-local\n");
  assert.deepEqual(await (await reopen(t, stand)).trees("a", REMOTE_WORKSPACE), [{ folder: `a:${REMOTE_WORKSPACE}`, branch: "main", gitName: `a:${REMOTE_WORKSPACE}/.git-local` }]);
});

test("a device's .design that cannot be read is an error, and a missing one is not", { skip }, async (t) => {
  const { request, route, stand } = await withDevices(t, { a: {} }, () => [workspace("arm", "a")]);
  const root = stand.devices.a.workspace, designs = join(root, ".design");
  repository(root, "workspace");
  const scan = async () => {
    const response = await request(route("arm", "designs", { worktree: `a:${REMOTE_WORKSPACE}` }));
    return { status: response.status, body: await response.json() };
  };
  const refused = { status: 404, body: { error: "This path is unavailable. It may have moved or be a symbolic link." } };
  assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: false } });
  symlinkSync(".", designs);
  assert.deepEqual(await scan(), refused);
  unlinkSync(designs);
  writeFileSync(designs, "A file");
  assert.deepEqual(await scan(), refused);
  unlinkSync(designs);
  mkdirSync(designs);
  if (process.getuid?.() !== 0) {
    chmodSync(designs, 0o000);
    try { assert.deepEqual(await scan(), refused); } finally { chmodSync(designs, 0o755); }
  }
  assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: false } });
});

test("a device reports design revisions without opening its archive", { skip }, async (t) => {
  const { request, post, route, stand } = await withDevices(t, { a: {} }, () => [workspace("arm", "a")]);
  const root = stand.devices.a.workspace, worktree = `a:${REMOTE_WORKSPACE}`;
  repository(root, "workspace");
  const archive = join(root, ".design", ".versions");
  mkdirSync(archive, { recursive: true });
  const file = ".design/ui.html", url = "/api/workspaces/arm/designs?" + new URLSearchParams({ worktree });
  writeFileSync(join(archive, "1.json"), JSON.stringify({ file, title: "Prior", parent: null, created: 1 }));
  writeFileSync(join(archive, "1.html"), "Previous");
  const scan = async () => (await request(route("arm", "designs", { worktree }))).json();
  assert.deepEqual(await scan(), { files: [], truncated: false });
  writeFileSync(join(root, file), "Working");
  const listing = await scan();
  assert.deepEqual(listing.files, [file]);
  assert.match(listing.revisions[file], /^7:\d+$/);
  const watch = "outside.html";
  writeFileSync(join(root, watch), "Other");
  const watched = await (await request(route("arm", "designs", { worktree, watch }))).json();
  assert.deepEqual(watched.files, [file]);
  assert.match(watched.revisions[watch], /^5:\d+$/);
  assert.ok(!stand.workerCalls("a").some((call) => call.method === "fs/readFile" && call.path?.endsWith(watch)));
  assert.deepEqual(await (await request(url)).json(), { designs: [], writable: false });
  assert.equal((await post(url, { file, parent: null, title: "Blocked", source: "New" })).status, 403);
  assert.ok(!stand.workerCalls("a").some((call) => call.path?.includes(".versions")));
});
