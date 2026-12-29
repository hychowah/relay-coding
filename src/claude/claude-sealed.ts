// Claude Code conversations without tools, for the page assistant: its start, and the check before every message. What
// takes the tools away are Claude Code's own settings, given at the start and kept in the saved job, which a resume
// without flags starts from again: every tool denied, no hooks, and no MCP server but those named on the command, which
// names none. `dontAsk` alone would still run what the user's own rules allow. So nothing is sent unless the Claude Code
// version is one on which this was seen to hold, and the saved job still has those settings.
import type { StartOutcome } from "../config.ts";
import { CannotContinue, NOT_WANTED, start } from "./claude.ts";
import { holdsFlags } from "./claude-retention.ts";
import { versionGate } from "./claude-version.ts";

// Claude Code versions on which, in a live check, a session told to use tools ran none, at the start and after a stop
// and a resume, with these flags in the saved job (docs/development.md). Add a version only after that check.
const SEALED_VERSIONS = new Set(["2.1.358"]);
const STRICT = "--strict-mcp-config", SETTINGS = "--settings";
const FLAGS = [SETTINGS, JSON.stringify({ disableAllHooks: true, permissions: { deny: ["*"] } }), STRICT];

/** Why Claude Code cannot be used without tools here, a phrase, or nothing. */
async function sealUnavailable(claudePath: string): Promise<string | undefined> {
  const gate = await versionGate(claudePath, SEALED_VERSIONS, true);
  return gate.kind === "checked" ? undefined : gate.kind === "hidden" ? "Claude Code without tools was only checked on Linux"
    : `Claude Code is not confirmed to run without tools here: ${gate.reason.replace(/\.$/, "")}`;
}

/** Starts a conversation without tools in `folder`, or nothing. `text` is the app's own: the seal is only confirmed
    (`confirmSealed`) once the session is there. */
export async function startSealed(claudePath: string, folder: string, text: string, { wanted, ...choice }: { model?: string; effort?: string; name: string; acceptedDirectory?: string; wanted: () => boolean }): Promise<StartOutcome> {
  const reason = await sealUnavailable(claudePath) ?? (wanted() ? undefined : NOT_WANTED);
  return reason ? { kind: "refused", reason } : start(claudePath, folder, text, { ...choice, permissionMode: "dontAsk", flags: FLAGS });
}

/** Throws a phrase unless the conversation has no tools, now and once it is resumed; CannotContinue when its own saved job says otherwise. */
export async function confirmSealed(claudePath: string, id: string): Promise<void> {
  const reason = await sealUnavailable(claudePath);
  if (reason) throw new Error(reason);
  const held = await holdsFlags(id, (flags) => {
    const settings = flags.flatMap((flag, index) => flag === SETTINGS ? [JSON.parse(flags[index + 1])] : []);
    return flags.includes(STRICT) && !flags.some((flag) => flag.startsWith("--mcp-config") || flag.startsWith(`${SETTINGS}=`))
      && settings.length === 1 && settings[0]?.disableAllHooks === true && !!settings[0].permissions?.deny?.includes("*");
  }).catch(() => false);
  if (!held) throw new CannotContinue("Claude Code's saved job does not show that this session has no tools");
}
