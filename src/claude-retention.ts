// What this app reads and writes of Claude Code's saved background jobs (`jobs/<short id>/state.json`), each reached
// only through a checked conversation id: the native idle pin, and the model and effort a job restarts with.
// Claude Code's agent view and supervisor share a set of pinned short job IDs.
// A native pin exempts a saved job from normal idle retirement, including after its next start.
import { claudeModelId, claudeVersion } from "./claude.ts";
import { randomUUID } from "node:crypto";
import { constants, watch } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";

// Claude Code versions whose own pins.json reader and writer were read and match pinsAt and setKeepRunningWhenIdle
// below. The format is Claude Code's and undocumented, so add a version only after reading its pin code.
const PIN_VERSIONS = new Set(["2.1.332", "2.1.333"]);
// Claude Code versions whose own respawnFlags writer (on a model or effort change in a background job) and restart
// reader were read and match savedSelections below. Add a version only after reading that code.
const SAVED_SETTINGS_VERSIONS = new Set(["2.1.332", "2.1.333", "2.1.334"]);
// The effort levels those versions accept for a saved `--effort` (their own list, read with their code).
const SAVED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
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

/** The saved job of this conversation, or nothing when its folder or state names another conversation. */
async function matchedJob(root: string, id: string) {
  const short = id.slice(0, 8), folder = join(root, short);
  if (!(await lstat(folder)).isDirectory()) return;
  const job = await readJson(join(folder, "state.json"));
  if (job?.sessionId === id && (job.daemonShort === undefined || job.daemonShort === short)
    && (job.resumeSessionId === undefined || job.resumeSessionId === id) && !job.sessionIdTaken && job.template !== "exec") return job;
}

async function pinsAt(path: string): Promise<Set<string>> {
  let contents;
  try { contents = await readJson(path); }
  catch (error) { if (absent(error)) return new Set(); throw error; }
  if (!Array.isArray(contents) || !contents.every((pin) => typeof pin === "string")) throw new Error("Invalid native pins");
  return new Set(contents);
}

/**
 * Whether a job file format may be used: not off Linux; not on an unreadable version or one missing from `versions`
 * (with the reason, for a setting shown greyed out); yes on a listed one.
 */
type VersionGate = { kind: "hidden" } | { kind: "unchecked"; reason: string } | { kind: "checked" };

async function versionGate(claudePath: string, versions: Set<string>, fresh = false): Promise<VersionGate> {
  if (process.platform !== "linux") return { kind: "hidden" };
  const version = await claudeVersion(claudePath, fresh);
  if (!version) return { kind: "unchecked", reason: "Claude Code's version could not be read." };
  return versions.has(version) ? { kind: "checked" } : { kind: "unchecked", reason: `Not yet checked with Claude Code ${version}.` };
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
    if (!await matchedJob(root, id)) return {};
    const gate = await versionGate(claudePath, PIN_VERSIONS);
    if (gate.kind === "hidden") return {};
    if (gate.kind === "unchecked") return { keepRunningUnavailable: gate.reason };
    return { keepRunningWhenIdle: (await pinsAt(join(root, "pins.json"))).has(id.slice(0, 8)) };
  } catch { return {}; } // Unavailable job metadata must not prevent reading the conversation.
}

/**
 * A job's saved choices: a model name or effort level, `"default"` for Default (no flag saved), or nothing when the
 * saved flag's value is not one this app knows.
 */
export interface SavedSelections { model?: string; effort?: string }

/**
 * The model and effort a checked background job runs with and restarts with, on Linux and a listed Claude Code
 * version; otherwise nothing. Claude Code saves them as the job's respawnFlags: at startup and at each model or effort
 * change in the job it replaces the flag with the new choice, and a Default choice removes it.
 */
export async function savedSelections(claudePath: string, id: string): Promise<SavedSelections | undefined> {
  try {
    const job = await matchedJob(jobsRoot(), id);
    if (job && (await versionGate(claudePath, SAVED_SETTINGS_VERSIONS)).kind === "checked") return flagSelections(job.respawnFlags);
  } catch { /* Unavailable job metadata must not prevent reading the conversation. */ }
}

// As Claude Code's restart reader takes them: `--model` and `--effort` with `=value` or the next token, the last one
// of each counting. It drops `-m` and tokens that are not flags, so those count for nothing here either.
function flagSelections(flags: unknown): SavedSelections | undefined {
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string")) return;
  let model = "default", effort = "default";
  for (let i = 0; i < flags.length; i++) {
    const [, name, inline] = /^(--model|--effort)(?:=(.*))?$/s.exec(flags[i]) ?? [];
    if (!name) continue;
    const value: string = inline ?? flags[++i] ?? "default";
    if (name === "--model") model = value;
    else effort = value;
  }
  const savedModel = claudeModelId(model), savedEffort = effort === "default" || SAVED_EFFORTS.includes(effort) ? effort : undefined;
  return { ...(savedModel ? { model: savedModel } : {}), ...(savedEffort ? { effort: savedEffort } : {}) };
}

/**
 * Calls `onChange` each time the job's saved model or effort changes, until the returned stop is called. Nothing to
 * watch (no stop) when savedSelections has nothing for this conversation. Claude Code writes state.json often, by
 * replacing it, so the job's folder is watched and each write is read again through the same checks as above.
 */
export async function watchSavedSelections(claudePath: string, id: string, onChange: () => void): Promise<(() => void) | undefined> {
  let current = await savedSelections(claudePath, id);
  if (!current) return;
  let closed = false, checking = false, again = false;
  // One read at a time, so overlapping writes are compared in order; a write during a read reads once more.
  const check = async () => {
    if (checking) { again = true; return; }
    checking = true;
    try {
      do {
        again = false;
        const next = await savedSelections(claudePath, id);
        if (closed) return;
        if (next?.model !== current?.model || next?.effort !== current?.effort) {
          current = next;
          onChange();
        }
      } while (again);
    } finally { checking = false; }
  };
  try {
    const watcher = watch(join(jobsRoot(), id.slice(0, 8)), (_event, filename) => {
      if (!filename || filename === "state.json") void check();
    }).on("error", () => {});
    return () => { closed = true; watcher.close(); };
  } catch { /* The job's folder went away before the watch started. */ }
}

/** Called only on a screen setting change on a checked native CLI version. Interoperates with Ctrl+T. */
export async function setKeepRunningWhenIdle(claudePath: string, id: string, enabled: boolean) {
  if ((await versionGate(claudePath, PIN_VERSIONS, true)).kind !== "checked") return false;
  const root = jobsRoot(), short = id.slice(0, 8), path = join(root, "pins.json");
  let compromised = false;
  const release = await lockfile.lock(path, { realpath: false, stale: 5_000, retries: { retries: 5, minTimeout: 20 },
    onCompromised: () => { compromised = true; } });
  try {
    if (!await matchedJob(root, id)) throw new Error("Job identity changed");
    const pins = await pinsAt(path);
    if (pins.has(short) === enabled) return true;
    if (enabled) pins.add(short);
    else pins.delete(short);
    const tmp = join(root, `.pins-${randomUUID()}.tmp`);
    try {
      const content = JSON.stringify([...pins]);
      if (Buffer.byteLength(content) > MAX_JOB_BYTES) throw new Error("Native pins exceed their size limit");
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      if (compromised || !await matchedJob(root, id)) throw new Error("Pin update interrupted");
      if (!enabled) await unlink(join(root, short, "order")).catch(error => { if (!absent(error)) throw error; });
      await rename(tmp, path);
    } finally { await unlink(tmp).catch(error => { if (!absent(error)) throw error; }); }
    return true;
  } finally { await release(); }
}
