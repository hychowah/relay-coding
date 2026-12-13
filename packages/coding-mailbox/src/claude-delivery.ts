// A mailbox message into a Claude Code conversation, through the app's own delivery operation, as the screen sends.
import { deliver, NoTranscript, NoWorker, UnconfirmedSend } from "../../../src/claude/claude-delivery.ts";

/**
 * Delivers to a running background worker. With `resume`, a conversation that Claude Code's list shows stopped is
 * resumed under its own id first, without the message, and the message goes only to the worker that resume confirmed.
 * Either way an idle worker left on an earlier Claude Code build is restarted once, as the screen's Send does.
 */
export async function deliverToClaude(recipient: string, messageId: string, text: string, resume: boolean) {
  try {
    const { status } = await deliver(process.env.CLAUDE_PATH || "claude", recipient, { text, resume: resume ? "if-stopped" : "never" });
    return { delivery: status };
  } catch (error) {
    const reason = error instanceof NoTranscript ? "No saved Claude conversation found for this session ID."
      : error instanceof NoWorker && !resume ? "No running Claude worker. Live-only delivery was requested."
      : error instanceof Error ? error.message : String(error);
    const status = error instanceof UnconfirmedSend ? "delivery_unknown" : "delivery_failed";
    throw new Error(`${status} for ${recipient} (message ${messageId}): ${reason}`, { cause: error });
  }
}
