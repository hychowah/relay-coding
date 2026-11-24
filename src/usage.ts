// Short-lived CLI control channels for account usage. Only the percentage and reset time leave the server.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
}

export function weeklyWindow(percent: unknown, reset: number): WeeklyUsage | null {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return { usedPercent: percent, resetsAt: reset > 0 && Number.isFinite(new Date(reset).getTime()) ? reset : null };
}

/** Send initialize, then the provider's one account read. Ignore notifications. Any failure means unavailable. */
export async function readUsage(command: string, args: string[], initialize: object,
  onMessage: (message: any, send: (request: object) => void) => WeeklyUsage | null | undefined) {
  const child = execFile(command, args, { cwd: homedir(), timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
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

export function codexWeeklyUsage(command: string) {
  return readUsage(command, ["app-server"], {
    id: 1, method: "initialize", params: { clientInfo: { name: "relay_coding_sessions", version: "1" } },
  }, (message, send) => {
    if (message?.id === 1) {
      if (!message.result) return null;
      send({ method: "initialized" });
      send({ id: 2, method: "account/rateLimits/read", params: {} });
    }
    if (message?.id !== 2) return;
    const result = message.result;
    const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
    if (limits?.limitId && limits.limitId !== "codex") return null;
    const week = [limits?.primary, limits?.secondary].find((window) => window?.windowDurationMins === 10080);
    return weeklyWindow(week?.usedPercent, typeof week?.resetsAt === "number" ? week.resetsAt * 1000 : NaN);
  });
}
