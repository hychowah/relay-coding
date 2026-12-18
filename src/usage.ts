// Short-lived CLI control channels for account usage, and the one reading all screens share. Only the percentages,
// reset times and, for Antigravity, the names agy gives its groups (one line, bounded) leave the server.
import { spawnCodex } from "./codex/codex-rpc.ts";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
  /** A weekly window's percentage points used since `daySince`, this server's oldest reading of it in the past 24
      hours that is at least an hour old, when it has one. */
  dayPercent?: number;
  /** When that earlier reading was read, in epoch milliseconds. */
  daySince?: number;
}

/** One of an account's windows in a group: weekly, or five hours. */
export interface UsageWindow extends WeeklyUsage { window: "weekly" | "5h" }
/** A group of models that share their limits, by the name its CLI gives it. */
export interface UsageGroup { name: string; windows: UsageWindow[] }
/** An account whose limits come in groups of models (Antigravity's). `readAt` (epoch ms) marks a reading over five
    minutes old, such as one saved before a restart, while a new one runs. */
export interface GroupedUsage { groups: UsageGroup[]; readAt?: number }

/** Each account's usage, or null when its CLI could not be read. Antigravity's is `{pending: true}` while its first
    read runs. `updating` marks a reading being replaced or still pending. */
export interface AccountUsage {
  claude: WeeklyUsage | null; codex: WeeklyUsage | null; antigravity: GroupedUsage | null | { pending: true }; updating?: true;
}
interface Readers {
  claude: () => Promise<WeeklyUsage | null>; codex: () => Promise<WeeklyUsage | null>; antigravity: () => Promise<GroupedUsage | null>;
}
const FRESH = 60_000; // ms a reading is kept before a read starts a new one
// The age past which a reading shows when it was read (`readAt`): older than the bar's two-minute re-ask leaves it.
const DATED = 5 * 60_000;
// The past day's use compares a reading with the oldest good one of the same window at least an hour older and no more
// than 24 hours: the server reads only while a screen asks, so a reading exactly a day older is often missing.
const HOUR = 60 * 60_000, DAY = 24 * HOUR;

/** A reading kept for a minute: each call starts one new reading when none is kept or the kept one is a minute old
    and none runs, and gives what is kept, the reading that runs, if any, and `earlier`, the good readings an hour to
    24 hours older than the kept one, oldest first. A failure is kept as null. `saved` is a reading from before a
    restart, kept as from when it was read. Good readings it reads are remembered for 24 hours, in memory only. */
function keptReading<T>(read: () => Promise<T | null>, saved?: { at: number; value: T }) {
  let kept: { at: number; value: T | null } | undefined = saved, reading: Promise<T | null> | undefined;
  const past: { at: number; value: T }[] = [];
  return () => {
    if (!reading && (!kept || Date.now() - kept.at >= FRESH))
      reading = read().catch(() => null).then((value) => {
        kept = { at: Date.now(), value };
        if (value) past.push({ at: kept.at, value });
        while (past[0] && past[0].at < kept.at - DAY) past.shift();
        return value;
      }).finally(() => { reading = undefined; });
    const now = kept?.at ?? 0;
    return { kept, reading, earlier: past.filter((entry) => entry.at <= now - HOUR && entry.at >= now - DAY) };
  };
}

type Earlier<T> = { at: number; value: T }[];
/** A weekly window with what it used since the oldest of the earlier readings of the same window (the same reset
    time, and not more used); as it is when there is none, as after a reset. The screen draws it on weekly bars only. */
function sinceDayAgo<W extends WeeklyUsage>(now: W, earlier: { at: number; window: WeeklyUsage | null | undefined }[]): W {
  const from = earlier.find(({ window }) => window && window.resetsAt === now.resetsAt && now.usedPercent >= window.usedPercent);
  return from ? { ...now, dayPercent: +(now.usedPercent - from.window!.usedPercent).toFixed(1), daySince: from.at } : now;
}
const groupsSince = (now: GroupedUsage, earlier: Earlier<GroupedUsage>): GroupedUsage => ({
  ...now, groups: now.groups.map((group) => ({ ...group, windows: group.windows.map((window) => window.window !== "weekly" ? window : sinceDayAgo(window,
    earlier.map(({ at, value }) => ({ at, window: value.groups.find((entry) => entry.name === group.name)?.windows.find((entry) => entry.window === window.window) })))) })),
});

/**
 * One reading of every account, shared by every screen on this server, since they share the CLI accounts. Claude
 * Code's and Codex's come together: the first read waits for them; later reads answer the kept reading at once, and
 * a read of one over a minute old starts one new reading in the background and adds `updating: true`. Antigravity's
 * is kept apart, so its slower CLI (about 5 s, killed at 15 s) never holds the others back: no read waits for it, and
 * while its reading runs the answer adds `updating: true` (with `{pending: true}` before its first). So each CLI runs
 * at most once a minute, one at a time, and a failed read (null) is kept for that minute too. The readers are given,
 * because claude.ts imports this module.
 *
 * Antigravity's reading saved before a restart (`saved`) stands in, with its `readAt` when over five minutes old, only
 * until the first read after the restart ends, good or failed: a failed read shows Unavailable, as for the other two
 * accounts. The model list instead keeps its saved copy when a read fails, because an old list still names models agy
 * accepts or refuses at the send itself, while an old usage figure shown after a failure would pass for a current one.
 */
export function accountUsage(readers: Readers, saved: { antigravity?: { at: number; value: GroupedUsage } } = {}) {
  const accounts = keptReading(() => Promise.all([readers.claude().catch(() => null), readers.codex().catch(() => null)])
    .then(([claude, codex]) => ({ claude, codex })));
  const antigravity = keptReading(readers.antigravity, saved.antigravity);
  return {
    async read(): Promise<AccountUsage> {
      // Both start at once; Antigravity's is looked at again after the others' wait, so one it finished meanwhile shows.
      const both = accounts();
      antigravity();
      const { claude, codex } = both.kept?.value ?? await both.reading ?? { claude: null, codex: null };
      const before = accounts().earlier, agy = antigravity(), kept = agy.kept?.value, shown = kept && groupsSince(kept, agy.earlier);
      return { claude: claude && sinceDayAgo(claude, before.map(({ at, value }) => ({ at, window: value.claude }))),
        codex: codex && sinceDayAgo(codex, before.map(({ at, value }) => ({ at, window: value.codex }))),
        antigravity: !agy.kept ? { pending: true } : shown && Date.now() - agy.kept.at >= DATED ? { ...shown, readAt: agy.kept.at } : shown ?? null,
        ...(both.kept && both.reading || agy.reading ? { updating: true } : {}) };
    },
    /** Starts Antigravity's reading when one is due, as a read would, answering nothing: the read at server start. */
    start() { antigravity(); },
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
