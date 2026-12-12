// Short-lived CLI control channels for account usage, and the one reading all screens share. Only the percentages,
// reset times and, for Antigravity, the names agy gives its groups (one line, bounded) leave the server.
import { spawnCodex } from "./codex/codex-rpc.ts";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
}

/** One of an account's windows in a group: weekly, or five hours. */
export interface UsageWindow extends WeeklyUsage { window: "weekly" | "5h" }
/** A group of models that share their limits, by the name its CLI gives it. */
export interface UsageGroup { name: string; windows: UsageWindow[] }
/** An account whose limits come in groups of models (Antigravity's). */
export interface GroupedUsage { groups: UsageGroup[] }

/** Each account's usage, or null when its CLI could not be read. `updating` marks a reading being replaced. */
export interface AccountUsage { claude: WeeklyUsage | null; codex: WeeklyUsage | null; antigravity: GroupedUsage | null; updating?: true }
type Readers = { [Account in Exclude<keyof AccountUsage, "updating">]: () => Promise<AccountUsage[Account]> };

/**
 * One reading of every account, shared by every screen on this server, since they share the CLI accounts. The first
 * read waits for the CLIs; later reads answer the kept reading at once. A read of a reading over a minute old starts
 * one new reading in the background and adds `updating: true`. So each CLI runs at most once a minute, one at a time,
 * and a failed read (null) is kept for that minute too. The readers are given, because claude.ts imports this module.
 */
export function accountUsage(readers: Readers) {
  let kept: { at: number; usage: AccountUsage } | undefined;
  let reading: Promise<AccountUsage> | undefined;
  const start = () => reading ??= Promise.all([readers.claude().catch(() => null), readers.codex().catch(() => null),
    readers.antigravity().catch(() => null)])
    .then(([claude, codex, antigravity]) => (kept = { at: Date.now(), usage: { claude, codex, antigravity } }).usage)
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
