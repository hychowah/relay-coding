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

/** Each account's usage, or null when its CLI could not be read. Antigravity's is `{pending: true}` while its first
    read runs. `updating` marks a reading being replaced or still pending. */
export interface AccountUsage {
  claude: WeeklyUsage | null; codex: WeeklyUsage | null; antigravity: GroupedUsage | null | { pending: true }; updating?: true;
}
interface Readers {
  claude: () => Promise<WeeklyUsage | null>; codex: () => Promise<WeeklyUsage | null>; antigravity: () => Promise<GroupedUsage | null>;
}
const FRESH = 60_000; // ms a reading is kept before a read starts a new one

/** A reading kept for a minute: each call starts one new reading when none is kept or the kept one is a minute old
    and none runs, and gives what is kept and the reading that runs, if any. A failure is kept as null. */
function keptReading<T>(read: () => Promise<T>) {
  let kept: { at: number; value: T | null } | undefined, reading: Promise<T | null> | undefined;
  return () => {
    if (!reading && (!kept || Date.now() - kept.at >= FRESH))
      reading = read().catch(() => null).then((value) => (kept = { at: Date.now(), value }).value).finally(() => { reading = undefined; });
    return { kept, reading };
  };
}

/**
 * One reading of every account, shared by every screen on this server, since they share the CLI accounts. Claude
 * Code's and Codex's come together: the first read waits for them; later reads answer the kept reading at once, and
 * a read of one over a minute old starts one new reading in the background and adds `updating: true`. Antigravity's
 * is kept apart, so its slower CLI (about 5 s, killed at 15 s) never holds the others back: no read waits for it, and
 * while its reading runs the answer adds `updating: true` (with `{pending: true}` before its first). So each CLI runs
 * at most once a minute, one at a time, and a failed read (null) is kept for that minute too. The readers are given,
 * because claude.ts imports this module.
 */
export function accountUsage(readers: Readers) {
  const accounts = keptReading(() => Promise.all([readers.claude().catch(() => null), readers.codex().catch(() => null)])
    .then(([claude, codex]) => ({ claude, codex })));
  const antigravity = keptReading(readers.antigravity);
  return {
    async read(): Promise<AccountUsage> {
      // Both start at once; Antigravity's is looked at again after the others' wait, so one it finished meanwhile shows.
      const both = accounts();
      antigravity();
      const { claude, codex } = both.kept?.value ?? await both.reading ?? { claude: null, codex: null };
      const agy = antigravity();
      return { claude, codex, antigravity: agy.kept ? agy.kept.value : { pending: true },
        ...(both.kept && both.reading || agy.reading ? { updating: true } : {}) };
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
