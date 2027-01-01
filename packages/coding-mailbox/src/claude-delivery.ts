// A mailbox message into a Claude Code conversation, through the app's own delivery operation, as the screen sends.
import { deliver, NoTranscript, NoWorker, startedWithoutTools, UnconfirmedSend } from "../../../src/claude/claude-delivery.ts";
import { Undelivered } from "./message-log.ts";

/**
 * Delivers to a running background worker. With `resume`, a conversation that Claude Code's list shows stopped is
 * resumed under its own id first, without the message, and the message goes only to the worker that resume confirmed.
 * Either way an idle worker left on an earlier Claude Code build is restarted once, as the screen's Send does.
 * An old session of the page assistant, which the app no longer has, takes no message: its saved job shows no tools.
 */
export async function deliverToClaude(recipient: string, text: string, resume: boolean) {
  if (await startedWithoutTools(recipient)) throw new Undelivered("failed", "This is an old session of the page assistant, which Relay Coding no longer has. It takes no messages.");
  try {
    const { status } = await deliver(process.env.CLAUDE_PATH || "claude", recipient, { text, resume: resume ? "if-stopped" : "never" });
    return { delivery: status };
  } catch (error) {
    const reason = error instanceof NoTranscript ? "No saved Claude conversation found for this session ID."
      : error instanceof NoWorker && !resume ? "No running Claude worker. Live-only delivery was requested."
      : error instanceof Error ? error.message : String(error);
    throw new Undelivered(error instanceof UnconfirmedSend ? "unknown" : "failed", reason, { cause: error });
  }
}
