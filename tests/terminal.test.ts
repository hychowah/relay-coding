// The Terminal dock's shell. These run a real /bin/sh in a temporary folder, a stand-in for the user's login
// shell; no agent, hapi or Claude Code is involved.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const [terminal, output] = open(t, { CLAUDECODE: "1", JOURNAL_STREAM: "8:1", INVOCATION_ID: "x", npm_config_prefix: "/app", INIT_CWD: "/app",
    KEPT: "yes", PATH: `/app/node_modules/.bin:${process.env.PATH ?? "/usr/bin:/bin"}` });
  terminal.write('echo "[$CLAUDECODE][$JOURNAL_STREAM][$INVOCATION_ID][$npm_config_prefix][$INIT_CWD][$KEPT][$TERM]"; echo "path=$PATH"; pwd\n');
  const text = await readUntil(output, /\]\r?\n.*coding-terminal-/s);
  assert.match(text, /\[\]\[\]\[\]\[\]\[\]\[yes\]\[xterm-256color\]/);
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

test("a reader that falls behind loses no output", { timeout: 20_000 }, async (t) => {
  const [terminal, output] = open(t);
  terminal.write("yes | head -n 1500000; echo DO\"\"NE\n");
  await new Promise((done) => setTimeout(done, 500));
  const text = await readUntil(output, /DONE/);
  assert.equal(text.match(/y\r\n/g)?.length, 1_500_000);
});

test("a shell that exits while its reader is behind still delivers all its output", { timeout: 20_000 }, async (t) => {
  const [terminal, output] = open(t);
  // Just over the unread limit, so the shell is paused yet can finish and exit before anything is read.
  terminal.write("head -c 1001000 /dev/zero | tr '\\0' y; echo; echo E\"\"ND; exit 0\n");
  await new Promise((done) => setTimeout(done, 2000));
  let text = "";
  await assert.rejects(async () => { for (let next = await output.next(); !next.done; next = await output.next()) text += next.value; },
    { message: "the shell exited with code 0" });
  assert.ok(text.includes(`${"y".repeat(1_001_000)}\r\nEND\r\n`), "the whole output, then END");
});

test("the shell starts as the user's, without this app's own settings in its environment", (t) => {
  const dir = folder(t), targets = join(dir, "targets.json");
  writeFileSync(targets, JSON.stringify([{ id: "a", name: "A", description: "", directory: "/srv/a", agents: ["claude"] }]));
  const { terminal } = loadSettings({ HAPI_SETTINGS_FILE: join(dir, "hapi.json"), CODING_TARGETS_FILE: targets, HAPI_SOURCE_DIR: "/srv/hapi",
    PORT: "4000", RELAY_ALLOWED_ORIGINS: "http://127.0.0.1:3210", CLAUDE_PATH: "claude", CODEX_PATH: "codex", SHELL: "/bin/zsh", HOME: "/home/u" });
  assert.deepEqual(terminal, { shell: "/bin/zsh", env: { SHELL: "/bin/zsh", HOME: "/home/u" } });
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
