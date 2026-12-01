import { spawn, type IPty } from "@lydell/node-pty";

/** How the user's terminal starts: their login shell and the environment this server was started with, minus this app's own settings. */
export interface TerminalLaunch { shell: string; env: Record<string, string> }
export interface TerminalSize { cols: number; rows: number }
/**
 * The user's login shell running in a folder the caller has already checked. Output arrives in batches;
 * a reader that falls behind pauses the shell rather than losing output. The iteration ends quietly after
 * close(), and throws a phrase safe to show ("the shell exited with code 0") when the shell ends by itself.
 * write and resize after the end do nothing.
 */
export interface Terminal { output: AsyncIterable<string>; write(data: string): void; resize(size: TerminalSize): void; close(): void }

const UNREAD_LIMIT = 1_000_000; // characters of unread output before the shell is paused
const EXIT_CHECK = 50; // ms between checks that a paused shell still runs
// Markers of whatever launched this server: an agent, a systemd service or `npm start`. A person's shell must not
// inherit them: tools would take it for an agent's shell, log to this service's journal, or use this app's npm
// settings and its node_modules/.bin commands.
const LAUNCHER_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "INVOCATION_ID", "JOURNAL_STREAM", "MANAGERPID", "MANAGERPIDFDID",
  "MEMORY_PRESSURE_WATCH", "MEMORY_PRESSURE_WRITE", "SYSTEMD_EXEC_PID", "INIT_CWD", "NODE", "COLOR"];
const isLauncherMarker = (name: string) => LAUNCHER_MARKERS.includes(name) || name.startsWith("npm_");
// npm puts each node_modules/.bin above the app, and its own node-gyp folder, before the user's PATH.
const npmPath = (folder: string) => folder.endsWith("/node_modules/.bin") || folder.includes("/@npmcli/run-script/");

/** Starts the shell. Throws a phrase safe to show when it cannot start. */
export function openTerminal(launch: TerminalLaunch, folder: string, size: TerminalSize): Terminal {
  const env = Object.fromEntries(Object.entries(launch.env).filter(([name]) => !isLauncherMarker(name)));
  if (env.PATH) env.PATH = env.PATH.split(":").filter((folder) => !npmPath(folder)).join(":");
  // The page draws with xterm.js, which speaks xterm-256color in true colour.
  Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: env.LANG || "C.UTF-8" });
  let shell: IPty;
  try { shell = spawn(launch.shell, ["-l"], { name: "xterm-256color", cwd: folder, env, ...size }); }
  catch (error) { throw new Error(`the shell could not start: ${(error as Error).message}`); }

  const unread: string[] = [];
  let unreadLength = 0, ended = false, endReason: Error | undefined, wake = () => {};
  // node-pty reports an exit only after reading to the end, and drops what is left 200 ms after the shell ends.
  // So a paused shell that ends resumes at once: what it left fits in the system's buffers.
  let paused: ReturnType<typeof setInterval> | undefined;
  const resume = () => { clearInterval(paused); paused = undefined; shell.resume(); };
  shell.onData((data) => {
    if (ended) return;
    unread.push(data);
    unreadLength += data.length;
    if (!paused && unreadLength > UNREAD_LIMIT) {
      shell.pause();
      paused = setInterval(() => { try { process.kill(shell.pid, 0); } catch { resume(); } }, EXIT_CHECK);
    }
    wake();
  });
  shell.onExit(({ exitCode, signal }) => {
    clearInterval(paused);
    if (ended) return;
    ended = true;
    endReason = new Error(signal ? `the shell ended with signal ${signal}` : `the shell exited with code ${exitCode}`);
    wake();
  });

  async function* output() {
    for (;;) {
      if (unread.length) {
        const batch = unread.join("");
        unread.length = 0;
        unreadLength = 0;
        if (paused) resume();
        yield batch;
      } else if (ended) {
        if (endReason) throw endReason;
        return;
      } else await new Promise<void>((done) => { wake = done; });
    }
  }
  return {
    output: output(),
    write: (data) => { if (!ended) shell.write(data); },
    resize: ({ cols, rows }) => { if (!ended) shell.resize(cols, rows); },
    close: () => {
      if (ended) return;
      ended = true;
      unread.length = 0;
      clearInterval(paused);
      // As a terminal window closing. Whether its background jobs end too is the shell's choice: bash ends them, dash does not.
      shell.kill("SIGHUP");
      wake();
    },
  };
}
