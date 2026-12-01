// Claude Code's agent view and supervisor share a set of pinned short job IDs.
// A native pin exempts a saved job from normal idle retirement, including after its next start.
import { claudeVersion } from "./claude.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";

// Claude Code versions whose own pins.json reader and writer were read and match pinsAt and setKeepRunningWhenIdle
// below. The format is Claude Code's and undocumented, so add a version only after reading its pin code.
const PIN_VERSIONS = new Set(["2.1.332", "2.1.333"]);
const MAX_JOB_BYTES = 8 * 1024 * 1024;
const jobsRoot = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "jobs");
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function readJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_JOB_BYTES) throw new Error("Invalid job data");
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
}

async function matchesJob(root: string, id: string) {
  const short = id.slice(0, 8), folder = join(root, short);
  if (!(await lstat(folder)).isDirectory()) return false;
  const job = await readJson(join(folder, "state.json"));
  return job?.sessionId === id && (job.daemonShort === undefined || job.daemonShort === short)
    && (job.resumeSessionId === undefined || job.resumeSessionId === id) && !job.sessionIdTaken && job.template !== "exec";
}

async function pinsAt(path: string): Promise<Set<string>> {
  let contents;
  try { contents = await readJson(path); }
  catch (error) { if (absent(error)) return new Set(); throw error; }
  if (!Array.isArray(contents) || !contents.every((pin) => typeof pin === "string")) throw new Error("Invalid native pins");
  return new Set(contents);
}

/** Not offered off Linux; offered greyed out with a reason on an unchecked or unreadable version; offered on a checked one. */
type PinGate = { kind: "hidden" } | { kind: "unchecked"; reason: string } | { kind: "checked" };

async function pinGate(claudePath: string, fresh = false): Promise<PinGate> {
  if (process.platform !== "linux") return { kind: "hidden" };
  const version = await claudeVersion(claudePath, fresh);
  if (!version) return { kind: "unchecked", reason: "Claude Code's version could not be read." };
  return PIN_VERSIONS.has(version) ? { kind: "checked" } : { kind: "unchecked", reason: `Not yet checked with Claude Code ${version}.` };
}

/**
 * The snapshot's idle setting: `keepRunningWhenIdle` on a checked Claude Code version, `keepRunningUnavailable` with
 * the reason on an unchecked one, and neither off Linux or when the transcript cannot be bound to a saved native job.
 * Reading never creates a pin file. It reuses the version read for up to a minute, so just after Claude Code updates
 * itself the snapshot may still read the pin file under the old version; a write always reads the version again.
 */
export async function keepRunningState(claudePath: string, id: string): Promise<{ keepRunningWhenIdle?: boolean; keepRunningUnavailable?: string }> {
  const root = jobsRoot();
  try {
    if (!await matchesJob(root, id)) return {};
    const gate = await pinGate(claudePath);
    if (gate.kind === "hidden") return {};
    if (gate.kind === "unchecked") return { keepRunningUnavailable: gate.reason };
    return { keepRunningWhenIdle: (await pinsAt(join(root, "pins.json"))).has(id.slice(0, 8)) };
  } catch { return {}; } // Unavailable job metadata must not prevent reading the conversation.
}

/** Called only on a screen setting change on a checked native CLI version. Interoperates with Ctrl+T. */
export async function setKeepRunningWhenIdle(claudePath: string, id: string, enabled: boolean) {
  if ((await pinGate(claudePath, true)).kind !== "checked") return false;
  const root = jobsRoot(), short = id.slice(0, 8), path = join(root, "pins.json");
  let compromised = false;
  const release = await lockfile.lock(path, { realpath: false, stale: 5_000, retries: { retries: 5, minTimeout: 20 },
    onCompromised: () => { compromised = true; } });
  try {
    if (!await matchesJob(root, id)) throw new Error("Job identity changed");
    const pins = await pinsAt(path);
    if (pins.has(short) === enabled) return true;
    if (enabled) pins.add(short);
    else pins.delete(short);
    const tmp = join(root, `.pins-${randomUUID()}.tmp`);
    try {
      const content = JSON.stringify([...pins]);
      if (Buffer.byteLength(content) > MAX_JOB_BYTES) throw new Error("Native pins exceed their size limit");
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      if (compromised || !await matchesJob(root, id)) throw new Error("Pin update interrupted");
      if (!enabled) await unlink(join(root, short, "order")).catch(error => { if (!absent(error)) throw error; });
      await rename(tmp, path);
    } finally { await unlink(tmp).catch(error => { if (!absent(error)) throw error; }); }
    return true;
  } finally { await release(); }
}
