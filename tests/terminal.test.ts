// The Terminal dock's shell. These run a real /bin/sh in a temporary folder, a stand-in for the user's login
// shell; no agent or Claude Code is involved.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/config.ts";
import { openTerminal, type Terminal } from "../src/terminal.ts";
import { base, gitTarget, setup, shells } from "./fixture.ts";

const folder = (t: { after: (fn: () => void) => void }) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coding-terminal-")));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const launch = (env: Record<string, string> = {}) => ({ shell: "/bin/sh", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });

/** Reads a terminal's output until it matches, and returns all of it. */
async function readUntil(output: AsyncIterator<string>, pattern: RegExp) {
  let text = "";
  while (!pattern.test(text)) {
    const next = await output.next();
    if (next.done) throw new Error(`The output ended before ${pattern}: ${text}`);
    text += next.value;
  }
  return text;
}
const open = (t: { after: (fn: () => void) => void }, env?: Record<string, string>): [Terminal, AsyncIterator<string>] => {
  const terminal = openTerminal(launch(env), folder(t), { cols: 80, rows: 24 });
  t.after(() => terminal.close());
  return [terminal, terminal.output[Symbol.asyncIterator]()];
};

test("the shell takes keys and sizes, and its own exit ends the output with the reason", { timeout: 10_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("echo $((40 + 2))\n");
  await readUntil(output, /42/);
  terminal.resize({ cols: 100, rows: 30 });
  terminal.write("stty size\n");
  await readUntil(output, /30 100/);
  terminal.write("exit 3\n");
  await assert.rejects(readUntil(output, /never/), { message: "the shell exited with code 3" });
  terminal.write("ignored after the end\n");
});

test("the shell runs in the folder without the markers of whatever launched this server, in xterm's terminal type", { timeout: 10_000 }, async (t) => {
  // A bad NODE_OPTIONS would also stop the PTY host, which is node, from starting.
  const markers = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CODEX_SANDBOX: "seatbelt", JOURNAL_STREAM: "8:1", INVOCATION_ID: "x",
    NOTIFY_SOCKET: "/run/notify", LISTEN_FDS: "1", TMUX: "/tmp/tmux", STY: "1.pts", NODE_OPTIONS: "--require /nonexistent",
    npm_config_prefix: "/app", INIT_CWD: "/app" };
  const [terminal, output] = open(t, { ...markers, CODEX_HOME: "/codex-home", KEPT: "yes", PATH: `/app/node_modules/.bin:${process.env.PATH ?? "/usr/bin:/bin"}` });
  terminal.write(`echo "${Object.keys(markers).map((name) => `[$${name}]`).join("")}[$CODEX_HOME][$KEPT][$TERM]"; echo "path=$PATH"; pwd\n`);
  const text = await readUntil(output, /\]\r?\n.*coding-terminal-/s);
  assert.ok(text.includes(`${"[]".repeat(Object.keys(markers).length)}[/codex-home][yes][xterm-256color]`), text);
  assert.doesNotMatch(text.match(/path=.*/)![0], /node_modules/);
});

test("close ends the shell and the output quietly", { timeout: 10_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("echo pid=$$\n");
  const pid = Number((await readUntil(output, /pid=\d+/)).match(/pid=(\d+)/)![1]);
  terminal.close();
  assert.deepEqual(await output.next(), { done: true, value: undefined });
  for (let tries = 0; tries < 50 && isRunning(pid); tries++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(isRunning(pid), false);
});
const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("no process this server starts can reach an open shell's PTY: the server holds none",
  { timeout: 10_000, skip: !existsSync("/proc/self/fd") && "needs /proc" }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("echo ready-$((1 + 1))\n");
  await readUntil(output, /ready-2/);
  const ptys = (links: string[]) => links.filter((link) => /^\/dev\/(ptmx|pts\/)/.test(link));
  const own = readdirSync("/proc/self/fd").flatMap((fd) => { try { return [readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; } });
  assert.deepEqual(ptys(own), []);
  // A command started as this app starts its commands.
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", "for fd in /proc/$$/fd/*; do readlink \"$fd\"; done; true"]);
  assert.deepEqual(ptys(stdout.split("\n")), []);
});

test("a large paste into a shell that is not reading keeps this server running, and too many keys are refused", { timeout: 20_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("sleep 3; echo awake-$((1 + 1))\n");
  await new Promise((done) => setTimeout(done, 300));
  const paste = "x".repeat(200_000);
  const started = Date.now();
  assert.equal(terminal.write(paste), true);
  await new Promise((done) => setTimeout(done, 20));
  assert.ok(Date.now() - started < 500, "the event loop keeps turning");
  const answers = [];
  for (let i = 0; i < 8; i++) answers.push(terminal.write(paste));
  assert.ok(answers.includes(false), "keys beyond the limit are refused");
  await readUntil(output, /awake-2/);
});

test("close kills a shell that ignores the hangup, even with keys waiting for it", { timeout: 15_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("trap '' HUP; stty raw -echo; echo pid=$$; sleep 30\n");
  const pid = Number((await readUntil(output, /pid=\d+/)).match(/pid=(\d+)/)![1]);
  terminal.write("x".repeat(200_000));
  await new Promise((done) => setTimeout(done, 100));
  terminal.write("x".repeat(200_000));
  terminal.write("x");
  await new Promise((done) => setTimeout(done, 100));
  terminal.close();
  for (let tries = 0; tries < 200 && isRunning(pid); tries++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(isRunning(pid), false);
});

test("a reader that falls behind loses no output", { timeout: 20_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("yes | head -n 1500000; echo DO\"\"NE\n");
  await new Promise((done) => setTimeout(done, 500));
  const text = await readUntil(output, /DONE/);
  assert.equal(text.match(/y\r\n/g)?.length, 1_500_000);
});

test("a shell that exits while its reader is behind still delivers all its output, resized or not", { timeout: 30_000 }, async (t) => {
  // Where the shell is paused depends on the system's buffers, so these sizes span that point: some shells
  // are paused yet can finish and exit before anything is read. A resize then reaches a shell that has ended.
  const sizes = Array.from({ length: 16 }, (_, i) => 1_150_000 + i * 25_000);
  const shells = sizes.map((size) => {
    const [terminal, output] = open(t);
    terminal.write(`head -c ${size} /dev/zero | tr '\\0' y; echo; echo E""ND; exit 0\n`);
    return { size, terminal, output };
  });
  await new Promise((done) => setTimeout(done, 2500));
  for (const { terminal } of shells) terminal.resize({ cols: 90, rows: 30 });
  await Promise.all(shells.map(async ({ size, output }) => {
    let text = "";
    await assert.rejects(async () => { for (let next = await output.next(); !next.done; next = await output.next()) text += next.value; },
      { message: "the shell exited with code 0" });
    assert.ok(text.includes(`${"y".repeat(size)}\r\nEND\r\n`), `all ${size} characters, then END`);
  }));
});

test("the shell starts as the user's, without this app's own settings in its environment", (t) => {
  const dir = folder(t), targets = join(dir, "targets.json");
  writeFileSync(targets, JSON.stringify([{ id: "a", name: "A", description: "", directory: "/srv/a", agents: ["claude"] }]));
  const { terminal } = loadSettings({ CODING_TARGETS_FILE: targets,
    PORT: "4000", RELAY_ALLOWED_ORIGINS: "http://127.0.0.1:3210", CLAUDE_PATH: "claude", CODEX_PATH: "codex", AGY_PATH: "agy", OPENCODE_PATH: "opencode", SHELL: "/bin/zsh", HOME: "/home/u" });
  assert.deepEqual(terminal, { shell: "/bin/zsh", env: { SHELL: "/bin/zsh", HOME: "/home/u" } });
});

test("settings load with their defaults", (t) => {
  const dir = folder(t), targets = join(dir, "targets.json");
  writeFileSync(targets, JSON.stringify([{ id: "a", name: "A", description: "", directory: "/srv/a", agents: ["claude"] }]));
  const settings = loadSettings({ CODING_TARGETS_FILE: targets, PORT: "4000", SHELL: "/bin/sh", HOME: "/home/u" });
  assert.deepEqual([settings.port, settings.targets.map((target) => target.id), settings.claudePath, settings.codexPath, settings.agyPath, settings.opencodePath],
    [4000, ["a"], "claude", "codex", "agy", "opencode"]);
  assert.deepEqual(settings.terminal, { shell: "/bin/sh", env: { SHELL: "/bin/sh", HOME: "/home/u" } });
});

// The screen's terminal API. Opening answers a stream of JSON lines, read here as the page reads it.
type App = { request: (url: string, init?: RequestInit) => Response | Promise<Response> };
const request = (app: App, targetId: string, body: object) => app.request(`${base}/api/workspaces/${targetId}/terminal`,
  { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } });
async function refusal(app: App, targetId: string, body: object) {
  const response = await request(app, targetId, body);
  return { status: response.status, error: (await response.json()).error };
}
async function opening(app: App, targetId: string, body: object) {
  const response = await request(app, targetId, body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/x-ndjson");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const line = async (): Promise<any> => {
    while (!buffer.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += value;
    }
    const at = buffer.indexOf("\n"), text = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    return JSON.parse(text);
  };
  const until = async (pattern: RegExp) => {
    let text = "";
    for (let next = await line(); next; next = await line()) {
      if (next.closed) return next.closed;
      text += next.output;
      if (pattern.test(text)) return text;
    }
    throw new Error("The stream ended without a reason.");
  };
  return { terminalId: (await line()).terminalId as string, until, cancel: () => reader.cancel() };
}

test("the screen opens a shell only in a checked worktree, and closes it with its stream", { timeout: 15_000 }, async (t) => {
  const { app, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const size = { cols: 80, rows: 24 }, worktree = join(dir, "repo-fix-x");
  assert.deepEqual(await refusal(app, "missing", { worktree, ...size }), { status: 404, error: "Unknown workspace." });
  assert.deepEqual(await refusal(app, "repo", { worktree: dir, ...size }), { status: 400, error: "Not a worktree of this workspace." });
  assert.equal((await refusal(app, "repo", { worktree, cols: 0, rows: 24 })).status, 400);

  const shell = await opening(app, "repo", { worktree, ...size });
  const keys = (action: string, body: object) => post(`/api/terminals/${shell.terminalId}/${action}`, body);
  assert.equal((await keys("input", { data: "pwd\n" })).status, 200);
  assert.match(await shell.until(/repo-fix-x/), /repo-fix-x/);
  assert.equal((await keys("resize", { cols: 1, rows: 24 })).status, 400);
  assert.equal((await keys("input", { data: 7 })).status, 400);
  assert.equal((await keys("resize", { cols: 100, rows: 30 })).status, 200);
  // A paste the shell does not read leaves the server answering.
  assert.equal((await keys("input", { data: "sleep 2\n" })).status, 200);
  assert.equal((await keys("input", { data: "x".repeat(200_000) })).status, 200);
  assert.equal((await post("/api/workspaces", { folder: dir })).status, 200);
  let refused: Response | undefined;
  for (let i = 0; i < 8 && !refused; i++) {
    const answer = await keys("input", { data: "x".repeat(200_000) });
    if (answer.status !== 200) refused = answer;
  }
  assert.deepEqual([refused?.status, (await refused?.json()).error], [503, "The shell is not taking keys yet. These were not typed."]);
  assert.deepEqual(shells(dir), { opened: 1, live: 1 });
  await shell.cancel();
  for (let tries = 0; tries < 50 && shells(dir).live; tries++) await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(shells(dir), { opened: 1, live: 0 });
  assert.equal((await keys("input", { data: "x" })).status, 404);

  // An added folder outside git is its own root, and a shell's own exit ends the stream with the reason.
  const plain = join(dir, "plain");
  mkdirSync(plain);
  const { workspace } = await (await post("/api/workspaces", { folder: plain })).json();
  const own = await opening(app, workspace.id, { worktree: plain, ...size });
  await post(`/api/terminals/${own.terminalId}/input`, { data: "pwd; exit\n" });
  assert.equal(await own.until(/never/), "The terminal closed: the shell exited with code 0.");

  // A root replaced by a symbolic link opens nothing.
  renameSync(plain, join(dir, "previous"));
  symlinkSync(dir, plain);
  assert.deepEqual(await refusal(app, workspace.id, { worktree: plain, ...size }),
    { status: 404, error: "The workspace folder has moved or become a symbolic link." });
});
