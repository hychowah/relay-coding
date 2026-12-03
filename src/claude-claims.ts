// Claude Code's records of the process that holds a conversation (`sessions/<pid>.json`, and that process's
// `sessions/<pid>.<hash>.key`), found only through a checked conversation id and removed only on the user's confirmed
// Resume. Claude Code counts a record that names another process namespace as live, because it cannot look at that
// process, and its sweep never removes one. So after the computer restarts, the record of a conversation that was
// running makes every resume of it start a copy. A record counts as stale here only when its process is provably gone.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, readFile, readlink, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { versionGate } from "./claude-version.ts";

/**
 * Claude Code versions whose own record writer, sweep and resume check were read and match staleRecords below: a
 * record names its `pid`, `sessionId`, `startedAt` (ms) and `pidDomain` (`linux:<machine id>:<pid namespace link>`),
 * the sweep removes only dead records of the current domain, and `--bg --resume` starts a copy while any record of
 * another domain names the conversation. Add a version only after reading that code.
 */
const CLAIM_VERSIONS = new Set(["2.1.333", "2.1.334", "2.1.335"]);
const MAX_RECORD_BYTES = 256 * 1024; // Claude Code's own limit for a record

interface Found { name: string; dev: number; ino: number }

const sessionsFolder = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * This machine's id and pid namespace, as Claude Code writes them into a record's `pidDomain` on Linux. Claude Code
 * writes an empty machine part when it cannot read the id, so without one a record cannot be told to be from this
 * machine, and nothing is stale.
 */
async function currentDomain() {
  const machine = await readFile("/etc/machine-id", "utf8").then((text) => text.trim(), () => "");
  if (!machine) throw new Error("No machine id");
  return { machine, space: await readlink("/proc/self/ns/pid") };
}

/**
 * Whether a process this one can look at runs in that pid namespace. A parent namespace sees its children's
 * processes, so this tells a namespace that still has processes, such as a sandbox's, from one a restart ended,
 * without trusting the clock. A process whose namespace cannot be read is skipped.
 */
async function spaceInUse(space: string) {
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    if (await readlink(`/proc/${name}/ns/pid`).catch(() => "") === space) return true;
  }
  return false;
}

/** When the computer last started, in ms. Every process alive now started after it. */
async function bootTime() {
  const seconds = /^btime (\d+)$/m.exec(await readFile("/proc/stat", "utf8"))?.[1];
  if (!seconds) throw new Error("No boot time");
  return Number(seconds) * 1000;
}

// A regular file with one name, read without following a link.
async function readRecord(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) throw new Error("Not a record");
    return { found: { dev: stat.dev, ino: stat.ino }, record: JSON.parse(await file.readFile("utf8")) };
  } finally { await file.close(); }
}

/**
 * The files of the records that make Claude Code answer a resume of this conversation with a copy, when every one of
 * them is stale; nothing when there is none, or when one may still belong to a running process. A stale record names
 * this machine and another pid namespace that no visible process runs in, its own pid, and a start before the
 * computer's current start; no process here has its pid, so no new process is about to write its name. Its key files
 * (never read) go with it, listed before it.
 */
async function staleRecords(conversationId: string): Promise<Found[] | undefined> {
  try {
    const folder = sessionsFolder(), names = await readdir(folder), id = conversationId.toLowerCase();
    const { machine, space } = await currentDomain(), domain = `linux:${machine}:${space}`, booted = await bootTime();
    const files: Found[] = [];
    for (const name of names) {
      const [, pidText] = /^(\d+)\.json$/.exec(name) ?? [];
      if (!pidText) continue;
      const pid = Number(pidText);
      if (String(pid) !== pidText) continue; // Claude Code reads only canonical names
      let read;
      try { read = await readRecord(join(folder, name)); } catch { continue; }
      const { record } = read;
      if (typeof record?.sessionId !== "string" || record.sessionId.toLowerCase() !== id) continue;
      // Claude Code judges a record of this namespace, or one without a domain, by its process itself.
      if (typeof record.pidDomain !== "string" || record.pidDomain === domain) continue;
      const [, recordMachine, recordSpace] = /^linux:([^:]*):(pid:\[\d+\])$/.exec(record.pidDomain) ?? [];
      if (recordMachine !== machine || !recordSpace || recordSpace === space || record.pid !== pid
        || typeof record.startedAt !== "number" || !(record.startedAt < booted) || alive(pid) || await spaceInUse(recordSpace)) return;
      // Keys before the record: a failed removal then leaves the record, and Clear can be offered again.
      for (const key of names) {
        if (!new RegExp(`^${pid}\\.[0-9a-f]{64}\\.key$`).test(key)) continue;
        const stat = await lstat(join(folder, key));
        if (!stat.isFile() || stat.nlink !== 1) return;
        files.push({ name: key, dev: stat.dev, ino: stat.ino });
      }
      files.push({ name, ...read.found });
    }
    return files.length ? files : undefined;
  } catch { /* Without Claude Code's records or this computer's start, nothing is stale. */ }
}

/**
 * On the user's confirmed Resume: finds the stale records again and removes exactly the files it found. Each is moved
 * aside first and removed only if it is still the file that was checked; one that changed is put back and nothing
 * else is removed. Answers whether there was anything to remove.
 */
async function clearStaleRecords(conversationId: string): Promise<boolean> {
  const files = await staleRecords(conversationId);
  if (!files) return false;
  const folder = sessionsFolder();
  for (const { name, dev, ino } of files) {
    const path = join(folder, name), aside = join(folder, `.${name}.${randomUUID()}.stale`);
    try { await rename(path, aside); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const stat = await lstat(aside);
    if (stat.dev === dev && stat.ino === ino) { await unlink(aside); continue; }
    // Replaced since the check: put it back, unless something has taken its name again, and keep it either way.
    await link(aside, path).then(() => unlink(aside), () => {});
    throw new Error("A Claude Code record changed while it was being cleared");
  }
  return true;
}

/** Nothing was started: a stale Claude Code record would turn the resume into a copy. The user may clear it. */
export class StaleClaim extends Error {}

/**
 * Called just before `claude --bg --resume`, once Claude Code's fresh list does not show the conversation running, on
 * a Claude Code version listed in CLAIM_VERSIONS (read again each time: Claude Code may have updated itself). Without
 * `clear`, throws StaleClaim when stale records would make the resume start a copy. With `clear`, the user's
 * confirmation, removes them; a failure throws, so nothing is resumed.
 */
export async function settleStaleRecords(claudePath: string, conversationId: string, clear: boolean) {
  if (!clear) {
    if (await staleRecords(conversationId) && (await versionGate(claudePath, CLAIM_VERSIONS, true)).kind === "checked")
      throw new StaleClaim("Claude Code still has a record saying this conversation runs in a process from before the "
        + "computer restarted. That process is gone, but while the record stays, Claude Code answers every resume with a "
        + "copy, so nothing was started");
    return;
  }
  if ((await versionGate(claudePath, CLAIM_VERSIONS, true)).kind !== "checked") return;
  try { await clearStaleRecords(conversationId); }
  catch (error) { throw new Error(`The stale record was not cleared, so nothing was started: ${(error as Error).message}`); }
}
