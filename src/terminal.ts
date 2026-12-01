import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** How the user's terminal starts: their login shell and the environment this server was started with, minus this app's own settings. */
export interface TerminalLaunch { shell: string; env: Record<string, string> }
export interface TerminalSize { cols: number; rows: number }
/**
 * The user's login shell running in a folder the caller has already checked. Output arrives in batches;
 * a reader that falls behind pauses the shell rather than losing output. The iteration ends quietly after
 * close(), and throws a phrase safe to show ("the shell exited with code 0") when the shell ends by itself or
 * cannot start. write answers false, and drops the keys, while the shell is not taking them and many are waiting.
 * write and resize after the end do nothing. close hangs the shell up, and kills it if it stays.
 */
export interface Terminal { output: AsyncIterable<string>; write(data: string): boolean; resize(size: TerminalSize): void; close(): void }

const HOST = fileURLToPath(new URL("./terminal-host.ts", import.meta.url));
const UNREAD_LIMIT = 1_000_000; // characters of unread output before the shell is paused
const UNSENT_LIMIT = 1_000_000; // bytes of keys waiting for the shell before more are refused
const HOST_LIMIT = 5_000; // ms a closed terminal's host has to end before it is killed, which hangs up its PTY
// Markers of whatever launched this server: an agent, a systemd service, a terminal multiplexer or `npm start`.
// A person's shell must not inherit them: tools would take it for an agent's shell, talk to this service's
// systemd, or use this app's Node options, npm settings and node_modules/.bin commands. CODEX_HOME is the
// user's Codex folder, not a marker.
const LAUNCHER_MARKERS = ["CLAUDECODE", "INVOCATION_ID", "JOURNAL_STREAM", "MANAGERPID", "MANAGERPIDFDID", "MEMORY_PRESSURE_WATCH",
  "MEMORY_PRESSURE_WRITE", "SYSTEMD_EXEC_PID", "NOTIFY_SOCKET", "LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES", "WATCHDOG_USEC",
  "WATCHDOG_PID", "TMUX", "TMUX_PANE", "STY", "NODE_OPTIONS", "INIT_CWD", "NODE", "COLOR"];
const isLauncherMarker = (name: string) => LAUNCHER_MARKERS.includes(name) || name.startsWith("npm_")
  || name.startsWith("CLAUDE_CODE_") || (name.startsWith("CODEX_") && name !== "CODEX_HOME");
// npm puts each node_modules/.bin above the app, and its own node-gyp folder, before the user's PATH.
const npmPath = (folder: string) => folder.endsWith("/node_modules/.bin") || folder.includes("/@npmcli/run-script/");

/** Starts the shell, in a PTY host process of its own (terminal-host.ts) so that this server never holds the PTY. */
export function openTerminal(launch: TerminalLaunch, folder: string, size: TerminalSize): Terminal {
  const env = Object.fromEntries(Object.entries(launch.env).filter(([name]) => !isLauncherMarker(name)));
  if (env.PATH) env.PATH = env.PATH.split(":").filter((folder) => !npmPath(folder)).join(":");
  // The page draws with xterm.js, which speaks xterm-256color in true colour.
  Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: env.LANG || "C.UTF-8" });
  const host = spawn(process.execPath, [HOST, launch.shell, folder, String(size.cols), String(size.rows)], { cwd: folder, env });
  const send = (message: object) => host.stdin.write(`${JSON.stringify(message)}\n`);
  host.stdin.on("error", () => {}); // The host has ended; its exit says why.

  const unread: string[] = [];
  let unreadLength = 0, ended = false, endReason: Error | undefined, problem = "", wake = () => {};
  const finish = (reason: Error) => {
    if (ended) return;
    ended = true;
    endReason = reason;
    wake();
  };
  host.stdout.setEncoding("utf8");
  host.stdout.on("data", (data: string) => {
    if (ended) return;
    unread.push(data);
    unreadLength += data.length;
    if (unreadLength > UNREAD_LIMIT) host.stdout.pause();
    wake();
  });
  // The host reports only its own failures here; the shell's errors go to the terminal.
  host.stderr.setEncoding("utf8");
  host.stderr.on("data", (text: string) => { problem = (problem + text).slice(0, 300); });
  host.on("error", (error) => finish(new Error(`the shell could not start: ${error.message}`)));
  // After the output has been read to its end.
  host.on("close", (code, signal) => finish(new Error(problem ? `the shell could not start: ${problem.split("\n")[0]}`
    : signal ? `the shell ended with ${signal}` : `the shell exited with code ${code}`)));

  async function* output() {
    for (;;) {
      if (unread.length) {
        const batch = unread.join("");
        unread.length = 0;
        unreadLength = 0;
        host.stdout.resume();
        yield batch;
      } else if (ended) {
        if (endReason) throw endReason;
        return;
      } else await new Promise<void>((done) => { wake = done; });
    }
  }
  return {
    output: output(),
    write: (data) => {
      if (ended) return true;
      if (host.stdin.writableLength > UNSENT_LIMIT) return false;
      send({ keys: data });
      return true;
    },
    resize: (size) => { if (!ended) send({ size }); },
    close: () => {
      if (ended) return;
      ended = true;
      unread.length = 0;
      host.stdout.destroy();
      host.stdin.end();
      host.kill("SIGTERM");
      const stop = setTimeout(() => host.kill("SIGKILL"), HOST_LIMIT).unref();
      host.once("exit", () => clearTimeout(stop));
      wake();
    },
  };
}
