// An orchestrator starts a Claude Code session for one change: at most one per request, listed by Claude Code (and so
// by the Relay app) before it counts, and tied to its brief by a start ID. The brief's own message row is the record of
// the start, and its message ID the start ID.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { startSession as startClaude } from "../../../src/claude/claude-delivery.ts";
import { addressOf, claimStart, delivered, findStart, record, roleOf, Undelivered, type Address } from "./message-log.ts";
import { addressOfRole, folderOf, projectOf } from "./roles.ts";
import { envelope } from "./session-message.ts";

export interface StartRequest {
  name: string;
  folder: string;
  brief: string;
  request?: string; // the message ID of the request it answers
}

/**
 * Starts a session in one of the worktrees of the repository `caller` is the orchestrator of. `started` names the
 * session Claude Code lists. `unknown` means one may be running: this never starts another for the same request, nor
 * tries again by itself. Throws when nothing was started, with the reason.
 */
export async function startSession(db: DatabaseSync, caller: Address, { name, folder, brief, request }: StartRequest) {
  const project = roleOf(db, caller);
  if (!project) throw new Error("Only a project's orchestrator starts sessions. Call claim_orchestrator first, if the user made you the orchestrator.");
  const place = await realpath(folder).catch(() => undefined);
  // Asked from there, because only there it may show that it is the main worktree.
  const found = place ? await projectOf(place).catch(() => undefined) : undefined, main = found?.project === project ? found.main : await folderOf(project);
  if (!place || found?.project !== project || !found.worktrees.includes(place)) throw new Error(`${folder} is not the folder of a worktree of ${main}.`);

  const earlier = request && startedFor(db, request);
  if (earlier) return earlier;
  const id = randomUUID();
  try { record(db, { id, from: caller, kind: "brief", replyTo: request, body: brief, start: true }); }
  catch (error) {
    // The same request, asked at the same moment by another call.
    const other = request && startedFor(db, request);
    if (other) return other;
    throw new Error(`Nothing was started, because the mailbox could not record it: ${(error as Error).message}`, { cause: error });
  }
  try {
    const { recipient, notLogged } = await delivered(db, id, async () => {
      const outcome = await startClaude(process.env.CLAUDE_PATH || "claude", { folder: place, name, text: envelope(caller, brief, { messageId: id, role: addressOfRole(db, { project, main }), inReplyTo: request, start: true }) });
      if (outcome.kind === "started") return { recipient: addressOf("claude", outcome.conversationId) };
      throw new Undelivered(outcome.kind === "refused" ? "failed" : "unknown", outcome.reason);
    });
    return { status: "started", startId: id, session: recipient, ...(notLogged ? { notLogged } : {}) };
  } catch (error) {
    if (!(error instanceof Undelivered)) throw error;
    const { notLogged } = error;
    if (error.outcome === "failed") throw new Error(`Nothing was started: ${error.message}.${notLogged
      ? ` The mailbox could not record that (${notLogged}), so it still counts this request as started. To try again, leave out request.` : ""}`, { cause: error });
    // The session may have reported itself while Claude Code's list did not show it yet.
    let session: Address | undefined;
    try { session = findStart(db, { id })?.session; } catch { /* Then it is not known. A session may still be running. */ }
    return session ? { status: "started", startId: id, session } : { status: "unknown", startId: id, reason: `${error.message}. ${CHECK_FIRST}`, ...(notLogged ? { notLogged } : {}) };
  }
}

const CHECK_FIRST = "A session may be running. Check Claude Code's list, or ask the user, before you start another one.";

/** The answer for a request that already has a start. */
function startedFor(db: DatabaseSync, request: string) {
  const start = findStart(db, { request });
  if (!start) return;
  const found = { alreadyStarted: true, startId: start.id };
  return start.session ? { status: "started", ...found, session: start.session }
    : { status: "unknown", ...found, reason: `This request already has a start that is not confirmed. ${CHECK_FIRST}` };
}

/**
 * Refuses a session that is not the one a start ID belongs to. A subagent's calls carry its parent's ID, so a brief
 * that an orchestrator hands to a subagent instead ends here.
 */
export function confirmStart(db: DatabaseSync, startId: string, caller: Address) {
  if (!claimStart(db, startId, caller)) throw new Error("Stop: this session is not the one that was started for this brief. Do not build anything. Report this message to whoever gave you the brief.");
}
