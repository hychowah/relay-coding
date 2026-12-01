// Claude Code's agent view and supervisor share a set of pinned short job IDs (checked versions: PIN_VERSIONS in
// claude.ts). A native pin exempts a saved job from normal idle retirement, including after its next start.
import { nativePinSupport } from "./claude.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";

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

/**
 * The snapshot's idle setting: `keepRunningWhenIdle` on a checked Claude Code version, `keepRunningUnavailable` with
 * the reason on an unchecked one, and neither when the transcript cannot be bound to a saved native job. Reading never
 * creates a pin file, and an unchecked version's pin file is not read.
 */
export async function keepRunningState(claudePath: string, id: string): Promise<{ keepRunningWhenIdle?: boolean; keepRunningUnavailable?: string }> {
  const root = jobsRoot();
  try {
    if (!await matchesJob(root, id)) return {};
    const support = await nativePinSupport(claudePath);
    if (!support.supported) return support.reason ? { keepRunningUnavailable: support.reason } : {};
    return { keepRunningWhenIdle: (await pinsAt(join(root, "pins.json"))).has(id.slice(0, 8)) };
  } catch { return {}; } // Unavailable job metadata must not prevent reading the conversation.
}

/** Called only on a screen setting change on a checked native CLI version. Interoperates with Ctrl+T. */
export async function setKeepRunningWhenIdle(claudePath: string, id: string, enabled: boolean) {
  if (!(await nativePinSupport(claudePath, true)).supported) return false;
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
