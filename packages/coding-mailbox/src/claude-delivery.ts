// Load Relay from its installed checkout, independently of the caller's working directory.
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

export async function deliverToClaude(recipient: string, messageId: string, text: string, resume: boolean) {
  let submitted = false;
  try {
    const configured = process.env.CODING_MAILBOX_RELAY_DIR;
    if (configured && !isAbsolute(configured)) throw new Error("CODING_MAILBOX_RELAY_DIR must be an absolute path.");
    const src = configured ? pathToFileURL(join(configured, "src") + "/") : new URL("../../../src/", import.meta.url);
    const relay = await import(new URL("claude/claude.ts", src).href);
    const cli = process.env.CLAUDE_PATH || "claude";
    const receipt = { method: "none", resultingSessionId: null, outcome: "refused" };
    async function send(confirmed?: { pid: number }) {
      try {
        await relay.send(cli, recipient, receipt, { text, confirmed });
      } catch (error) {
        submitted = error instanceof relay.UnconfirmedSend;
        throw error;
      }
    }
    try {
      await send();
    } catch (error) {
      // Relay returns this roster refusal before it opens the delivery socket.
      if (submitted || receipt.method !== "none" || !(error instanceof Error) ||
          !error.message.startsWith("No running worker was found.")) throw error;
      if (!resume) throw new Error("No running Claude worker. Live-only delivery was requested.", { cause: error });
      const [transcript, files] = await Promise.all([
        import(new URL("claude/claude-transcript.ts", src).href),
        import(new URL("transcripts.ts", src).href),
      ]);
      const places: string[] = await transcript.places(recipient);
      const [latest] = await files.present(places.map(path => ({ id: recipient, path })));
      const saved = latest && await transcript.describe(latest.path, latest.size);
      if (!saved?.folder) throw new Error("No saved Claude conversation found for this session ID.");
      const confirmed = await relay.resume(cli, recipient, saved.folder);
      await send(confirmed);
    }
    submitted = true;
    if (receipt.resultingSessionId !== recipient || !["queued", "sent"].includes(receipt.outcome)) {
      throw new Error("Relay did not confirm the requested recipient.");
    }
    return { delivery: receipt.outcome };
  } catch (error) {
    throw new Error(`${submitted ? "delivery_unknown" : "delivery_failed"} for ${recipient} (message ${messageId}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
