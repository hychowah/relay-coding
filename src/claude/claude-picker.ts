import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { needFolder } from "../config.ts";

/** One session-only choice for a running Claude Code background session: a model alias (or "default") or an effort level. */
export type ClaudeSetting = { model: string } | { effort: string };

const HOST = fileURLToPath(new URL("./claude-picker-host.ts", import.meta.url));
const DEADLINE = 30_000; // ms for the whole change, past the host's own waits
// ms an abandoned host has to close the picker and end before it is killed, past its own tidying (LATE_WAIT and two Esc
// tries of up to twice CLOSE_WAIT) and hang-up (HANGUP_LIMIT) in claude-picker-host.ts
const HOST_LIMIT = 10_000;
const UNCONFIRMED = "Claude Code did not confirm the change. Check the conversation in Claude Code before trying again";

/**
 * Changes a running Claude Code background session's model or effort for that session only, in Claude Code's own
 * /model or /effort picker, through a `claude attach` client that lives only for this change in a PTY host process of
 * its own (claude-picker-host.ts), so this server never holds the PTY. It types only what the change needs, uses the
 * picker's session-only action and never the user's defaults, and resolves once Claude Code's screen confirms the
 * change and the host has ended. Closing the attach client leaves the worker running. It starts, stops and messages
 * nothing else. Throws a phrase safe to show as text: fixed, except that an attach client that ended before
 * Claude Code drew its own screen, showing only one line (its refusal), is quoted by that line (at most 300 characters). The caller has checked the worker
 * (idle, background, not at a prompt) and the value; one change per worker at a time.
 */
export async function changeSessionSetting(claudePath: string, worker: { id: string }, folder: string, setting: ClaudeSetting): Promise<void> {
  const [kind, value] = "model" in setting ? ["model", setting.model] : ["effort", setting.effort];
  await needFolder(folder);
  const host = spawn(process.execPath, [HOST, claudePath, worker.id, kind, value],
    { cwd: folder, env: { ...process.env, TERM: "xterm-256color" } });
  host.stdin.on("error", () => {}); // The host has ended; its exit says why.
  let said = "", problem = "", started = true;
  host.stdout.setEncoding("utf8");
  host.stdout.on("data", (data: string) => { said += data; });
  // The host reports only its own failures here.
  host.stderr.setEncoding("utf8");
  host.stderr.on("data", (text: string) => { problem = (problem + text).slice(0, 300); });
  // Past the deadline the host is told to give up, which closes the picker, and is killed if it stays.
  const deadline = setTimeout(() => {
    host.stdin.end();
    setTimeout(() => host.kill("SIGKILL"), HOST_LIMIT).unref();
  }, DEADLINE);
  return new Promise((resolve, reject) => {
    host.once("error", (error) => { started = false; reject(new Error(`the picker could not start: ${error.message}`)); });
    host.once("close", () => {
      clearTimeout(deadline);
      if (!started) return;
      let result: { ok?: unknown; error?: unknown } | undefined;
      try { result = JSON.parse(said.slice(0, said.indexOf("\n"))); } catch { /* No answer: it ended early or was stopped. */ }
      if (result?.ok === true) resolve();
      else reject(new Error(typeof result?.error === "string" ? result.error
        : problem ? `the picker could not start: ${problem.split("\n")[0]}` : UNCONFIRMED));
    });
  });
}
