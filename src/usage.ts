// Short-lived CLI control channels for account usage, and the one reading all screens share. Only the percentage and
// reset time leave the server.
import { spawnCodex } from "./codex/codex-rpc.ts";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
}

/** Each account's weekly usage, or null when its CLI could not be read. `updating` marks a reading being replaced. */
export interface AccountUsage { claude: WeeklyUsage | null; codex: WeeklyUsage | null; updating?: true }

/**
 * One reading of both accounts, shared by every screen on this server, since they share the CLI accounts. The first
 * read waits for the CLIs; later reads answer the kept reading at once. A read of a reading over a minute old starts
 * one new reading in the background and adds `updating: true`. The readers are given, because claude.ts imports this
 * module.
 */
export function accountUsage(readers: Record<"claude" | "codex", () => Promise<WeeklyUsage | null>>) {
  let kept: { at: number; usage: AccountUsage } | undefined;
  let reading: Promise<AccountUsage> | undefined;
  const start = () => reading ??= Promise.all([readers.claude().catch(() => null), readers.codex().catch(() => null)])
    .then(([claude, codex]) => (kept = { at: Date.now(), usage: { claude, codex } }).usage)
    .finally(() => { reading = undefined; });
  return {
    async read(): Promise<AccountUsage> {
      if (!kept) return start();
      if (Date.now() - kept.at < 60_000) return kept.usage;
      start();
      return { ...kept.usage, updating: true };
    },
  };
}

export function weeklyWindow(percent: unknown, reset: number): WeeklyUsage | null {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return { usedPercent: percent, resetsAt: reset > 0 && Number.isFinite(new Date(reset).getTime()) ? reset : null };
}

/** Codex's weekly window, from a short-lived app-server of its own; null when Codex cannot say. */
export async function codexWeeklyUsage(command: string) {
  const channel = await spawnCodex(command).catch(() => undefined);
  if (!channel) return null;
  try {
    const result: any = await channel.request("account/rateLimits/read", {});
    const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
    if (limits?.limitId && limits.limitId !== "codex") return null;
    const week = [limits?.primary, limits?.secondary].find((window) => window?.windowDurationMins === 10080);
    return weeklyWindow(week?.usedPercent, typeof week?.resetsAt === "number" ? week.resetsAt * 1000 : NaN);
  } catch { return null; }
  finally { channel.close(); }
}
