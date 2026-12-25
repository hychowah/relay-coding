// Short-lived CLI control channels for account usage, the one reading all screens share, and its log. Only the
// percentages, reset times and, for Antigravity, the names agy gives its groups (one line, bounded) leave the server or
// go into the log.
import { oneLine } from "./agent-shared.ts";
import { spawnCodex } from "./codex/codex-rpc.ts";
import type { UsageLog } from "./store.ts";

export interface WeeklyUsage {
  usedPercent: number;
  resetsAt: number | null; // epoch milliseconds, when reported
  /** A weekly window's percentage points used since `daySince`, this server's oldest logged reading of it in the past
      24 hours that is at least an hour old, when it has one. */
  dayPercent?: number;
  /** When that earlier reading was read, in epoch milliseconds. */
  daySince?: number;
}

/** One of an account's windows in a group: weekly, or five hours. */
export interface UsageWindow extends WeeklyUsage { window: "weekly" | "5h" }
/** A group of models that share their limits, by the name its CLI gives it. */
export interface UsageGroup { name: string; windows: UsageWindow[] }
/** The bounds of an Antigravity reading, for what agy prints and what the usage log gives back: at most ten groups, each
    named by one line of at most 100 characters with no space at either end (empty for a name that is not text). A name
    it gives is given back unchanged, which is how the log's rows are checked. */
export const USAGE_GROUPS = 10;
export const groupName = (name: unknown) => typeof name === "string" ? oneLine(name, 100).trimEnd() : "";

/** An account whose limits come in groups of models (Antigravity's). */
export interface GroupedUsage { groups: UsageGroup[] }
/** A reading as the screens get it: `readAt` (epoch ms) is when it was read, for them to show once it is old. */
type Dated<T> = T & { readAt: number };

/** Each account's usage, or null when its CLI could not be read. Antigravity's is `{pending: true}` while its first
    read runs. `updating` marks a reading being replaced or still pending. */
export interface AccountUsage {
  claude: Dated<WeeklyUsage> | null; codex: Dated<WeeklyUsage> | null; antigravity: Dated<GroupedUsage> | null | { pending: true };
  updating?: true;
}
interface Readers {
  claude: () => Promise<WeeklyUsage | null>; codex: () => Promise<WeeklyUsage | null>; antigravity: () => Promise<GroupedUsage | null>;
}
type Account = "claude" | "codex" | "antigravity";
const ACCOUNTS: Account[] = ["claude", "codex", "antigravity"];
const WINDOWS: UsageWindow["window"][] = ["weekly", "5h"];
const FRESH = 60_000; // ms a reading is kept before a read starts a new one
// How long one read may take before it counts as failed. Each reader kills its own CLI at 15 s, so this ends only a read
// that lost its CLI's end: without it, that read would hold back every later one until the server restarts.
const LIMIT = 20_000;
// The past day's use compares a reading with the oldest good one of the same window at least an hour older and no more
// than 24 hours: the server reads only while a screen asks, so a reading exactly a day older is often missing.
const HOUR = 60 * 60_000, DAY = 24 * HOUR;
// What tells a reset from noise between two readings of a window (seen in the usage log, December 2026). Codex's reset
// time can be a second off for a reading, so only one a minute or more away is another window. An early reset can keep
// the reset time (Claude Code), so more than one point less used is a reset too; Antigravity's rounded figure dips by one.
const SAME_RESET = 60_000, DIP = 1;
const sameReset = (a: number | null, b: number | null) => a === b || a !== null && b !== null && Math.abs(a - b) < SAME_RESET;

/** One line of the usage log: one window of one account at one reading (for Antigravity, of one of its groups, by the
    name agy gives it). Only what the screen shows of usage, and nothing of any conversation. */
interface UsageRow { at: number; account: Account; group?: string; window: UsageWindow["window"]; usedPercent: number; resetsAt: number | null }

/** A reading as log rows, Antigravity's one per group and window. */
function rowsOf(account: Account, at: number, reading: WeeklyUsage | GroupedUsage): UsageRow[] {
  const row = (window: WeeklyUsage, kind: UsageRow["window"], group?: string): UsageRow =>
    ({ at, account, ...(group === undefined ? {} : { group }), window: kind, usedPercent: window.usedPercent, resetsAt: window.resetsAt });
  return "groups" in reading ? reading.groups.flatMap((group) => group.windows.map((window) => row(window, window.window, group.name)))
    : [row(reading, "weekly")];
}

/** The one check of a row read back from the log; undefined for one this server would not have written. */
function rowOf(value: Record<string, unknown>): UsageRow | undefined {
  const { at, account, group, window, usedPercent, resetsAt } = value;
  const finite = (number: unknown): number is number => typeof number === "number" && Number.isFinite(number);
  if (!finite(at) || at > Date.now() || !ACCOUNTS.includes(account as Account) || !WINDOWS.includes(window as UsageRow["window"])) return;
  // Antigravity's rows, and only those, name their group, as `groupName` gives it.
  if ((account === "antigravity") !== (group !== undefined) || group !== undefined && (!group || groupName(group) !== group)) return;
  if (!finite(usedPercent) || usedPercent < 0 || usedPercent > 100) return;
  if (resetsAt !== null && !finite(resetsAt)) return;
  return { at, account: account as Account, ...(group === undefined ? {} : { group }), window: window as UsageRow["window"], usedPercent, resetsAt };
}

/**
 * The good readings of the past day, from the usage log at start and from each reading after, and the one rule for what
 * a weekly window used in that day. Each reading is appended to the log as it is recorded.
 */
function usageHistory(log: Pick<UsageLog, "append" | "since">) {
  let rows = log.since(Date.now() - DAY).map(rowOf).filter((row) => row !== undefined);
  return {
    /** Antigravity's last reading in the log, as its groups, if it has one in the past day: the stand-in after a restart.
        Its first `USAGE_GROUPS` groups, with the first row of each window, as agy's own output is read. */
    lastAntigravity(): { at: number; value: GroupedUsage } | undefined {
      const last = rows.findLast((row) => row.account === "antigravity");
      if (!last) return;
      const groups: UsageGroup[] = [];
      for (const row of rows) {
        if (row.account !== "antigravity" || row.at !== last.at) continue;
        const name = row.group!, window = { window: row.window, usedPercent: row.usedPercent, resetsAt: row.resetsAt };
        const group = groups.find((group) => group.name === name);
        if (group) { if (!group.windows.some((kept) => kept.window === window.window)) group.windows.push(window); }
        else if (groups.length < USAGE_GROUPS) groups.push({ name, windows: [window] });
      }
      return { at: last.at, value: { groups } };
    },
    record(account: Account, at: number, reading: WeeklyUsage | GroupedUsage) {
      const added = rowsOf(account, at, reading);
      log.append(added);
      rows = [...rows.filter((row) => row.at >= at - DAY), ...added];
    },
    /** A weekly window read at `at`, with what it used since the oldest good reading of the same window (the same account,
        group and reset time, after its last early reset, and not more used) an hour to 24 hours older; as it is when
        there is none, as in the hour after a reset. The screen draws it on weekly bars only. */
    since<W extends WeeklyUsage>(now: W, account: Account, at: number, group?: string): W {
      const day = rows.filter((row) => row.account === account && row.group === group && row.window === "weekly" && row.at <= at
        && row.at >= at - DAY && sameReset(row.resetsAt, now.resetsAt));
      const reset = day.findLastIndex((row, index) => index > 0 && row.usedPercent < day[index - 1].usedPercent - DIP);
      const from = day.slice(Math.max(reset, 0)).find((row) => row.at <= at - HOUR && row.usedPercent <= now.usedPercent);
      return from ? { ...now, dayPercent: +(now.usedPercent - from.usedPercent).toFixed(1), daySince: from.at } : now;
    },
  };
}

/** One read of an account: its reading, or null when it fails or passes `LIMIT`. A failure logs one line with fixed words
    and how long it took, so a CLI killed at its deadline tells itself apart; Antigravity's reader logs its own failures. */
async function attempt<T>(account: Account, read: () => Promise<T | null>): Promise<T | null> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => { timer = setTimeout(done, LIMIT, undefined).unref(); });
  const value = await Promise.race([read().catch(() => null), late]);
  clearTimeout(timer);
  if (value === undefined || value === null && account !== "antigravity")
    console.info(JSON.stringify({ event: "usage-read", at: new Date().toISOString(), account,
      failed: value === undefined ? "did not end" : "no reading", ms: Math.round(performance.now() - started) }));
  return value ?? null;
}

/** A reading kept for a minute: each call starts one new reading when none is kept or the kept one is a minute old
    and none runs, and gives what is kept and the reading that runs, if any. A failure is kept as null; a good reading
    is given to `remember` with the time it is kept under. `saved` is a reading from before a restart, kept as from when
    it was read. */
function keptReading<T>(account: Account, read: () => Promise<T | null>, remember: (at: number, value: T) => void, saved?: { at: number; value: T }) {
  let kept: { at: number; value: T | null } | undefined = saved, reading: Promise<T | null> | undefined;
  return () => {
    if (!reading && (!kept || Date.now() - kept.at >= FRESH))
      reading = attempt(account, read).then((value) => {
        kept = { at: Date.now(), value };
        if (value) remember(kept.at, value);
        return value;
      }).finally(() => { reading = undefined; });
    return { kept, reading };
  };
}

/**
 * One reading of every account, shared by every screen on this server, since they share the CLI accounts. Each account
 * is read and kept apart, so one that is slow or fails holds back no other. The first read waits for Claude Code's and
 * Codex's; later reads answer the kept readings at once, and a read of one over a minute old starts one new reading in
 * the background and adds `updating: true`. No read waits for Antigravity's slower CLI (about 5 s, killed at 15 s):
 * while its reading runs the answer adds `updating: true` (with `{pending: true}` before its first). So each CLI runs
 * at most once a minute, one at a time, and a failed read (null) is kept for that minute too. Each reading says
 * when it was read (`readAt`). The readers are given, because claude.ts imports this module.
 *
 * Every good reading is appended to the usage log (`UsageLog`, usage-log.jsonl), which is kept for good; the past day
 * of it is read back at start, so each weekly window's past day's use (`dayPercent`) survives a restart.
 *
 * Antigravity's last reading in the log, when under a day old, stands in after a restart, only until the first read
 * after the restart ends, good or failed: a failed read shows Unavailable, as for the other two accounts. The model list instead keeps its saved copy when a read fails, because
 * an old list still names models agy accepts or refuses at the send itself, while an old usage figure shown after a
 * failure would pass for a current one.
 */
export function accountUsage(readers: Readers, log: Pick<UsageLog, "append" | "since">) {
  const history = usageHistory(log);
  const claude = keptReading("claude", readers.claude, (at, value) => history.record("claude", at, value));
  const codex = keptReading("codex", readers.codex, (at, value) => history.record("codex", at, value));
  const antigravity = keptReading("antigravity", readers.antigravity, (at, value) => history.record("antigravity", at, value), history.lastAntigravity());
  return {
    async read(): Promise<AccountUsage> {
      // All start at once; each is looked at again after the wait for a first reading, so one that ended meanwhile shows.
      const first = [claude(), codex()];
      antigravity();
      await Promise.all(first.map(({ kept, reading }) => kept ? undefined : reading));
      const now = { claude: claude(), codex: codex(), antigravity: antigravity() };
      const weekly = (account: "claude" | "codex") => {
        const kept = now[account].kept;
        return kept?.value ? { ...history.since(kept.value, account, kept.at), readAt: kept.at } : null;
      };
      const grouped = ({ at, value }: { at: number; value: GroupedUsage | null }) => value && { readAt: at,
        groups: value.groups.map((group) => ({ ...group, windows: group.windows.map((window) =>
          window.window === "weekly" ? history.since(window, "antigravity", at, group.name) : window) })) };
      return { claude: weekly("claude"), codex: weekly("codex"),
        antigravity: now.antigravity.kept ? grouped(now.antigravity.kept) : { pending: true },
        ...(Object.values(now).some(({ reading }) => reading) ? { updating: true } : {}) };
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
