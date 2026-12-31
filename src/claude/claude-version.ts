// Claude Code's version, and the rule that a format of Claude Code's own files is used only on a version checked for it:
// its code for the format was read or, where the list's own comment allows it, the format was observed by hand. Each module
// that needs this keeps its own version list and applies this gate itself. The prompt a job waits at (`pendingPrompt` in
// claude.ts) and a conversation's plan (claude-plan.ts) are read without it.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

let versionRead: { command: string; checkedAt: number; version: Promise<string | undefined> } | undefined;

/**
 * Claude Code's version, such as "2.1.333", or nothing when it cannot be read. One read is shared for up to a minute
 * across transcript updates; `fresh` reads again.
 */
export function claudeVersion(command: string, fresh = false): Promise<string | undefined> {
  if (!versionRead || fresh || versionRead.command !== command || Date.now() - versionRead.checkedAt > 60_000) {
    const version = run(command, ["--version"], { timeout: 5_000, maxBuffer: 4096 })
      .then(({ stdout }) => /^(\d{1,4}\.\d{1,4}\.\d{1,6})(?: \(Claude Code\))?$/.exec(stdout.trim())?.[1], () => undefined);
    versionRead = { command, checkedAt: Date.now(), version };
  }
  return versionRead.version;
}

/**
 * Whether a format of Claude Code's own files may be used: not off Linux; not on an unreadable version or one missing
 * from `versions` (with the reason); yes on a listed one.
 */
export type VersionGate = { kind: "hidden" } | { kind: "unchecked"; reason: string } | { kind: "checked" };

export async function versionGate(claudePath: string, versions: Set<string>, fresh = false): Promise<VersionGate> {
  if (process.platform !== "linux") return { kind: "hidden" };
  const version = await claudeVersion(claudePath, fresh);
  if (!version) return { kind: "unchecked", reason: "Claude Code's version could not be read." };
  return versions.has(version) ? { kind: "checked" } : { kind: "unchecked", reason: `Not yet checked with Claude Code ${version}.` };
}
