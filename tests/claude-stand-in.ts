// The stand-ins for Claude Code: its `claude` command and its daemon's control socket. Kept apart from fixture.ts,
// which re-exports them, so the coding mailbox's tests use them without loading the app's server.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

// One stand-in for the `claude` command. `agents --json` prints its list file; `--bg` starts or wakes a session in
// that list, under its `--name` or, for a copy, the copied session's name, and `stop` removes one, printing what the
// real one prints. A `.stop-fails` file beside the list makes `stop` fail, and while a `.stop-hold` one is there (at
// most 10 s) `stop` waits before it removes the session. A folder with an `untrusted` file is not trusted. It records
// each other call's folder and arguments. A `.next` file beside the list becomes the list once this one was read. `attach` draws Claude Code's screen as claude-attach-stand-in.cjs describes.
// The app keeps the list's answer for 5 s, so a test that changes the file moves the clock on.
const attachStandIn = fileURLToPath(new URL("./claude-attach-stand-in.cjs", import.meta.url));
const standInClaude = (list: string, calls: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2), agents = JSON.parse(fs.readFileSync(${JSON.stringify(list)}, "utf8"));
if (args[0] === "--version") {
  console.log(fs.existsSync(${JSON.stringify(list)} + ".version") ? fs.readFileSync(${JSON.stringify(list)} + ".version", "utf8") : "2.1.332 (Claude Code)");
  process.exit(0);
}
if (args[0] === "workspace-trust") {
  if (fs.existsSync("trust-unsupported")) process.exit(1);
  const root = fs.readFileSync("untrusted", "utf8") || process.cwd();
  console.log(JSON.stringify({ trusted: false, directory: process.cwd(), root }));
  process.exit(0);
}
if (args[0] === "--print") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { type, request_id, request } = JSON.parse(line);
    if (type !== "control_request" || !args.includes("--no-session-persistence")) process.exit(1);
    let trust;
    if (request.subtype === "initialize" && request.workspaceTrust) {
      const root = fs.readFileSync("untrusted", "utf8") || process.cwd();
      const recorded = request.workspaceTrust.directory === root && request.workspaceTrust.accepted === true && !fs.existsSync("trust-unconfirmed");
      if (recorded) fs.unlinkSync("untrusted");
      trust = { workspace_trust_recorded: recorded };
    }
    const response = request.subtype === "initialize" ? trust ?? { account: "private" }
      : request.subtype === "get_usage" && request.skip_behaviors ? {
        rate_limits: { seven_day_opus: { utilization: 90 }, seven_day: { utilization: 0, resets_at: "2031-03-01T12:00:00Z" } }
      } : null;
    if (!response) process.exit(1);
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } }));
  });
  return;
}
if (args[0] === "attach") {
  require(${JSON.stringify(attachStandIn)})(${JSON.stringify(list)}, ${JSON.stringify(calls)}, args[1]);
  return;
}
if (args[0] === "agents") {
  // A \`.slow\` file beside the list makes this one read answer after that many ms, and is removed.
  const slow = ${JSON.stringify(list)} + ".slow";
  if (fs.existsSync(slow)) {
    const wait = Number(fs.readFileSync(slow, "utf8"));
    fs.rmSync(slow);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  }
  // A \`.fails\` file makes this one read exit with code 1, its text on stderr, and is removed.
  const fails = ${JSON.stringify(list)} + ".fails";
  if (fs.existsSync(fails)) {
    process.stderr.write(fs.readFileSync(fails, "utf8"));
    fs.rmSync(fails);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(agents));
  // A session started in a folder with a \`listed-late\` file gets its process id at the next look, as real ones can.
  // A \`nextPid\` entry shows that process id from the next look, as a worker that restarted under the same id.
  // Only such a change is written back: a read still running when a test writes the list must not put back the list
  // it read.
  let changed = false;
  for (const agent of agents) {
    if (agent.late) { delete agent.late; agent.pid = process.ppid; changed = true; }
    else if (agent.nextPid) { agent.pid = agent.nextPid; delete agent.nextPid; changed = true; }
  }
  if (changed) fs.writeFileSync(${JSON.stringify(list)}, JSON.stringify(agents));
  const next = ${JSON.stringify(list)} + ".next";
  if (fs.existsSync(next)) fs.renameSync(next, ${JSON.stringify(list)});
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
const save = () => fs.writeFileSync(${JSON.stringify(list)}, JSON.stringify(agents));
if (args[0] === "stop") {
  const index = agents.findIndex((agent) => agent.id === args[1]);
  if (index < 0) { console.error("No background session " + args[1]); process.exit(1); }
  if (fs.existsSync(${JSON.stringify(list)} + ".stop-fails")) { console.error("Could not stop " + args[1]); process.exit(1); }
  const hold = ${JSON.stringify(list)} + ".stop-hold";
  for (const end = Date.now() + 10_000; fs.existsSync(hold) && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  agents.splice(index, 1);
  save();
  console.log("stopped " + args[1]);
  process.exit(0);
}
if (fs.existsSync("untrusted")) {
  // The real one exits 0 here too.
  console.error("Workspace not trusted. Run \`claude\` in " + process.cwd() + " once and accept the trust prompt, then retry.");
  process.exit(0);
}
const resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
const promptlessResume = resumed && args.length === 3;
if (promptlessResume && fs.readFileSync(0, "utf8") !== "") process.exit(1);
// A parked session, listed without a process id as the real list shows a stopped job, wakes under its own id.
// A session listed with a process id still runs, and is copied under a new id. So is one that a record in
// CLAUDE_CONFIG_DIR/sessions names under another pid namespace: Claude Code 2.1.335 counts such a record as live.
const parked = resumed ? agents.findIndex((agent) => agent.sessionId === resumed && !agent.pid) : -1;
if (parked >= 0) agents.splice(parked, 1);
const heldElsewhere = (sessionId) => {
  const folder = require("node:path").join(process.env.CLAUDE_CONFIG_DIR, "sessions");
  const machine = fs.existsSync("/etc/machine-id") ? fs.readFileSync("/etc/machine-id", "utf8").trim() : "";
  const domain = "linux:" + machine + ":" + fs.readlinkSync("/proc/self/ns/pid");
  if (!fs.existsSync(folder)) return false;
  return fs.readdirSync(folder).filter((name) => /^\\d+\\.json$/.test(name)).some((name) => {
    const record = JSON.parse(fs.readFileSync(require("node:path").join(folder, name), "utf8"));
    return record.sessionId === sessionId && record.pidDomain !== undefined && record.pidDomain !== domain;
  });
};
const copied = resumed ? agents.find((agent) => agent.sessionId === resumed) ?? (heldElsewhere(resumed) ? {} : undefined) : undefined;
const sessionId = resumed && !copied ? resumed : crypto.randomUUID(), id = sessionId.slice(0, 8);
const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : copied?.name;
agents.push({ id, sessionId, kind: "background", cwd: process.cwd(), status: promptlessResume ? "idle" : "busy", state: promptlessResume ? "done" : "working",
  ...(name !== undefined ? { name } : {}),
  ...(fs.existsSync("listed-late") ? { late: true } : { pid: process.ppid }) });
save();
if (sessionId === resumed) console.log("note: woke session " + id + " with its saved options (--permission-mode, --model).");
console.log("backgrounded · " + id + (resumed ? " · a name" : "") + "\\n  claude attach " + id + "   open it\\n  claude stop " + id + "     stop it");
// In a folder with a \`bg-fails\` file it fails after printing the id.
if (fs.existsSync("bg-fails")) process.exit(1);
`;
// A stand-in for Claude Code's daemon, on the control socket Claude Code uses for this CLAUDE_CONFIG_DIR. It records
// each reply request and answers it with the next of `answers`, the last one again and again; a function's answer
// is what it returns.
export async function standInDaemon(t: { after: (fn: () => void) => void }, config: string) {
  const folder = join("/tmp", `cc-daemon-${process.getuid!()}`, createHash("sha256").update(config).digest("hex").slice(0, 8));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const requests: { op: string; text: string; short: string; nextTurn?: boolean }[] = [], answers: (object | null | (() => object))[] = [];
  const server = createServer((socket) => {
    let got = "";
    socket.on("data", (chunk) => {
      got += chunk;
      if (!got.includes("\n")) return;
      const request = JSON.parse(got.slice(0, got.indexOf("\n")));
      // A real daemon may ping this socket when it looks for stale ones.
      if (request.op !== "reply") return socket.end();
      requests.push(request);
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      // null: it takes the line and closes without an answer.
      if (next === null) return socket.end();
      socket.end(JSON.stringify(typeof next === "function" ? next() : next) + "\n");
    });
  });
  await new Promise<void>((done) => server.listen(join(folder, "control.sock"), done));
  t.after(() => server.close());
  return { requests, answer: (...list: typeof answers) => answers.splice(0, answers.length, ...list) };
}

export const claudeAgents = (() => {
  const folder = mkdtempSync(join(tmpdir(), "coding-claude-")), list = join(folder, "agents.json"), calls = join(folder, "calls.jsonl");
  const command = join(folder, "claude");
  // A runtime folder with no systemd manager in it, so the app runs this stand-in as it is and never asks the
  // user's own systemd for a scope (`inOwnScope`). A test that gives it a manager's socket gets a scope.
  const runtime = join(folder, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = runtime;
  writeFileSync(list, "[]");
  writeFileSync(command, standInClaude(list, calls));
  chmodSync(command, 0o755);
  after(() => rmSync(folder, { recursive: true }));
  /** The calls since the last one read, as {cwd, args}. */
  const ran = () => {
    const text = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    rmSync(calls, { force: true });
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { cwd: string; args: string[] });
  };
  return { command, list, ran };
})();
