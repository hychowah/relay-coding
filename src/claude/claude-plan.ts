// The plan Claude Code keeps for a conversation: one Markdown file outside the transcript, found only through a checked
// conversation id. With each prompt, Claude Code tells its agent to write a plan there and only point at it in the
// reply, so the transcript does not hold it (observed in 2.1.353 to 2.1.358, docs/development.md). The agent then
// changes the file with its edit tool or a shell command. Either way the tool's result reaches the transcript after
// the change, so the transcript's watch also covers the plan.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { claudeConfig } from "./claude-config.ts";

const PLAN_BYTES = 64 * 1024; // plans are asked to be about 25 lines

/** A conversation's plan as it is now: untrusted Markdown, and when it was last written (ms). */
export interface SessionPlan { text: string; updatedAt: number }

/**
 * The plan of a checked conversation id, or nothing when it has none that can be read. Never throws: a plan must not
 * prevent reading the conversation. One longer than PLAN_BYTES is cut and ends with "…". The folder can hold the
 * agent's other drafts, so it is never listed.
 */
export async function sessionPlan(id: string): Promise<SessionPlan | undefined> {
  try {
    const file = await open(claudeConfig("plans", `${id}-drafts`, "plan-for-review.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(PLAN_BYTES + 1), 0, PLAN_BYTES + 1, 0);
      const cut = bytesRead > PLAN_BYTES;
      // `stream` leaves out a character the cut splits.
      const text = new TextDecoder().decode(buffer.subarray(0, Math.min(bytesRead, PLAN_BYTES)), { stream: cut });
      if (text.trim()) return { text: cut ? text + "\n\n…" : text, updatedAt: Math.round(stat.mtimeMs) };
    } finally { await file.close(); }
  } catch { /* Most conversations have no plan. */ }
}
