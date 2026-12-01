// The PTY host of one Terminal dock shell, started by terminal.ts as `node terminal-host.ts <shell> <folder> <cols> <rows>`
// with the shell's environment as its own. It starts the shell and nothing else: node-pty leaves the PTY open to
// every process its owner starts, so only this process and the shell hold it.
// stdin: JSON lines, {keys} to type and {size} to resize. Its end, or SIGTERM, hangs the shell up.
// stdout: the shell's output as text. This process then ends as the shell did.
import { write } from "node:fs";
import { Socket } from "node:net";
import { spawn, type IPty } from "@lydell/node-pty";

const [shellPath, folder, cols, rows] = process.argv.slice(2);
const KEYS_LIMIT = 64_000; // characters of keys held here before reading more waits
const EXIT_CHECK = 50; // ms between checks that a paused shell still runs
const HANGUP_LIMIT = 2_000; // ms a hung-up shell has before it is killed

let shell: IPty;
try { shell = spawn(shellPath, ["-l"], { name: "xterm-256color", cwd: folder, env: process.env, cols: Number(cols), rows: Number(rows) }); }
catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
}

// Output. A socket on stdout writes without blocking, so this process keeps reading and writing while the
// server reads slowly; when it falls behind, the shell is paused. node-pty reports an exit only after reading to
// the end, and drops what is left 200 ms after the shell ends, so a paused shell that ended resumes at once:
// what it left fits in the system's buffers.
// `exited`: the shell has ended, so its PTY and process id are gone; nothing is sent to either any more.
const out = new Socket({ fd: 1, readable: false });
out.on("error", () => {}); // The server stopped reading: it closed this terminal.
let paused: ReturnType<typeof setInterval> | undefined, closing = false, exited = false;
const resume = () => { clearInterval(paused); paused = undefined; shell.resume(); };
shell.onData((data) => {
  if (closing || out.write(data) || paused || exited) return;
  shell.pause();
  paused = setInterval(() => { try { process.kill(shell.pid, 0); } catch { exited = true; resume(); } }, EXIT_CHECK);
});
out.on("drain", () => { if (paused) resume(); });

let killer: ReturnType<typeof setTimeout> | undefined;
shell.onExit(({ exitCode, signal }) => {
  exited = true;
  clearInterval(paused);
  clearTimeout(killer);
  const end = () => {
    if (signal) {
      process.kill(process.pid, signal);
      // Node ignores some signals, such as SIGPIPE.
      process.exit(128 + signal);
    }
    process.exit(exitCode);
  };
  if (closing) end(); else out.end(end);
});

// Keys go to the PTY through the thread pool, not node-pty's own write, which can block: a shell that is not
// reading them holds up only that write, while its output keeps flowing. node-pty 1.1.0 has the PTY's descriptor
// as UnixTerminal.fd without typing it; check it again when the pinned version changes.
const ptyFd = (shell as unknown as { fd: unknown }).fd;
if (typeof ptyFd !== "number") {
  process.stderr.write("node-pty did not give the PTY's descriptor\n");
  process.exit(1);
}
const fd = ptyFd;
let buffer = "", keys: string[] = [], keysLength = 0, writing = false;
function typeKeys() {
  if (writing || closing || exited || !keys.length) return;
  writing = true;
  const bytes = Buffer.from(keys.join(""));
  keys = [];
  keysLength = 0;
  process.stdin.resume();
  const from = (start: number) => {
    if (start >= bytes.length || closing || exited) { writing = false; typeKeys(); return; }
    write(fd, bytes, start, bytes.length - start, null, (error, written) => {
      if (error?.code === "EAGAIN") setTimeout(() => from(start), 10);
      else if (error) writing = false; // The shell has ended.
      else from(start + written);
    });
  };
  from(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  if (exited) return;
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (typeof message.keys === "string") { keys.push(message.keys); keysLength += message.keys.length; }
    // The PTY closes a moment before its exit is reported.
    else if (message.size) try { shell.resize(message.size.cols, message.size.rows); } catch { /* It has ended. */ }
  }
  if (keysLength > KEYS_LIMIT) process.stdin.pause();
  typeKeys();
});

// The server closed this terminal, or ended: hang up as a terminal window closing does, reading the shell to its
// end so its exit is seen. Whether its background jobs end too is the shell's choice: bash ends them, dash does not.
// SIGTERM arrives even while reading stdin waits for the shell to take keys.
function hangUp() {
  if (closing) return;
  closing = true;
  out.destroy();
  if (exited) return;
  if (paused) resume();
  const signal = (name: string) => { if (!exited) try { process.kill(shell.pid, name); } catch { /* It has ended. */ } };
  signal("SIGHUP");
  killer = setTimeout(() => signal("SIGKILL"), HANGUP_LIMIT);
}
process.stdin.on("end", hangUp);
process.on("SIGTERM", hangUp);
