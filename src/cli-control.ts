import { execFile } from "node:child_process";
import { createInterface } from "node:readline";

/** One bounded CLI control exchange. Close stdin as soon as the requested answer arrives. */
export async function cliControl<T>(command: string, args: string[], cwd: string, initialize: object,
  onMessage: (message: any, send: (request: object) => void) => T | null | undefined, env?: NodeJS.ProcessEnv) {
  const child = execFile(command, args, { cwd, env, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  const input = child.stdin!, lines = createInterface({ input: child.stdout! });
  child.once("error", () => lines.close()); // A missing executable closes stdout without an end event.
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
