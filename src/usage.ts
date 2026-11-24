// Short-lived CLI control channels for account usage. Only the percentage and reset time leave the server.
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { cliControl } from "./cli-control.ts";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
}

export function weeklyWindow(percent: unknown, reset: number): WeeklyUsage | null {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return { usedPercent: percent, resetsAt: reset > 0 && Number.isFinite(new Date(reset).getTime()) ? reset : null };
}

export function codexWeeklyUsage(command: string) {
  const home = homedir();
  // Services can omit the standalone installer's bin directory from PATH.
  const path = [process.env.PATH ?? "/usr/bin:/bin", join(home, ".local", "bin")].join(delimiter);
  return cliControl(command, ["app-server"], home, {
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
  }, { ...process.env, PATH: path });
}
