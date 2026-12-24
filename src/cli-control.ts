import { execFile } from "node:child_process";
import { createInterface } from "node:readline";

/** One bounded CLI control exchange: null when the command ends, or is killed after `timeout` ms, without the requested
    answer. Close stdin as soon as that arrives. */
export async function cliControl<T>(command: string, args: string[], cwd: string, initialize: object,
  onMessage: (message: any, send: (request: object) => void) => T | null | undefined, timeout = 15_000) {
  const child = execFile(command, args, { cwd, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  const input = child.stdin!, lines = createInterface({ input: child.stdout! });
  // The lines end with stdout's own end, which comes neither from a missing executable nor from a command killed at its
  // deadline or over `maxBuffer` (execFile destroys stdout then). The child's "close" follows all of them.
  child.once("close", () => lines.close());
  input.on("error", () => {}); // The command may exit before it reads the request.
  const send = (request: object) => input.write(JSON.stringify(request) + "\n");
  try {
    send(initialize);
    for await (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const result = onMessage(message, send);
      if (result !== undefined) return result;
    }
  } finally {
    lines.close();
    input.end(); // Let the CLI shut down normally. The deadline also bounds unresponsive commands.
  }
  return null;
}
