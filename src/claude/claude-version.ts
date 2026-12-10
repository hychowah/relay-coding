// Claude Code's version, and the rule that a format of Claude Code's own files is used only on a version whose code for
// it was read. Each module that reads or writes such a file keeps its own version list and applies this gate itself.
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
 * from `versions` (with the reason, for a setting shown greyed out); yes on a listed one.
 */
export type VersionGate = { kind: "hidden" } | { kind: "unchecked"; reason: string } | { kind: "checked" };

export async function versionGate(claudePath: string, versions: Set<string>, fresh = false): Promise<VersionGate> {
  if (process.platform !== "linux") return { kind: "hidden" };
  const version = await claudeVersion(claudePath, fresh);
  if (!version) return { kind: "unchecked", reason: "Claude Code's version could not be read." };
  return versions.has(version) ? { kind: "checked" } : { kind: "unchecked", reason: `Not yet checked with Claude Code ${version}.` };
}
