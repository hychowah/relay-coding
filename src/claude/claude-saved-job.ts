// What this app reads of Claude Code's saved background jobs (`jobs/<short id>/state.json`), each reached only through a
// checked conversation id: the model and effort a job restarts with, and whether it was started without tools.
import { claudeModelId } from "./claude.ts";
import { claudeConfig } from "./claude-config.ts";
import { versionGate } from "./claude-version.ts";
import { constants, watch } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

// Claude Code versions whose own respawnFlags writer (on a model or effort change in a background job) and restart
// reader match savedSelections below. Add a version only after reading that code or, for a build whose code cannot be
// read, observing by hand that each change writes the flags as savedSelections reads them (docs/development.md says
// which versions were observed).
const SAVED_SETTINGS_VERSIONS = new Set(["2.1.332", "2.1.333", "2.1.334", "2.1.340"]);
// The effort levels those versions accept for a saved `--effort` (their own list, read with their code).
const SAVED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MAX_JOB_BYTES = 8 * 1024 * 1024;
const jobsRoot = () => claudeConfig("jobs");

async function readJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_JOB_BYTES) throw new Error("Invalid job data");
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
}

/** The saved job of this conversation, or nothing when its folder or state names another conversation. */
async function matchedJob(id: string) {
  const short = id.slice(0, 8), folder = join(jobsRoot(), short);
  if (!(await lstat(folder)).isDirectory()) return;
  const job = await readJson(join(folder, "state.json"));
  if (job?.sessionId === id && (job.daemonShort === undefined || job.daemonShort === short)
    && (job.resumeSessionId === undefined || job.resumeSessionId === id) && !job.sessionIdTaken && job.template !== "exec") return job;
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
    const job = await matchedJob(id);
    if (job && (await versionGate(claudePath, SAVED_SETTINGS_VERSIONS)).kind === "checked") return flagSelections(job.respawnFlags);
  } catch { /* Unavailable job metadata must not prevent reading the conversation. */ }
}

/** Whether the conversation's saved job shows that it was started without tools, as the page assistant's were while this app
    had one: every tool denied, no hooks and no MCP server. A job that cannot be read shows nothing. */
export async function startedWithoutTools(id: string): Promise<boolean> {
  const flags: unknown = (await matchedJob(id).catch(() => undefined))?.respawnFlags;
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string")) return false;
  const settings = flags.flatMap((flag, index) => {
    if (flag !== "--settings") return [];
    try { return [JSON.parse(flags[index + 1]!)]; } catch { return [undefined]; }
  });
  return flags.includes("--strict-mcp-config") && !flags.some((flag) => flag.startsWith("--mcp-config") || flag.startsWith("--settings="))
    && settings.length === 1 && settings[0]?.disableAllHooks === true && !!settings[0].permissions?.deny?.includes?.("*");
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
