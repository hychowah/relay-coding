import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { z } from "zod";
import { deliverToAntigravity } from "./antigravity-delivery.ts";
import { deliverToClaude } from "./claude-delivery.ts";

const sessionId = z.uuid().transform(id => id.toLowerCase());
export const messageBody = z.string().min(1).max(4000)
  // agy's schema validator cannot compile JS Unicode escapes. Validate the string at the MCP boundary.
  .refine(text => /^[^\u0000\uD800-\uDFFF]*$/u.test(text), "Message contains NUL or an unpaired surrogate")
  .refine(text => !!text.trim(), "Empty message");

const providerName = z.enum(["codex", "claude", "antigravity"]);
export type Provider = z.infer<typeof providerName>;
const names = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };

export const sessionInput = z.strictObject({
  sessionId,
  provider: providerName.default("codex").describe("Recipient provider. Defaults to codex."),
  resume: z.boolean().default(true).describe("Reopen the same saved session if stopped. Set false for live-only delivery."),
  body: messageBody,
  inReplyTo: z.uuid().optional(),
});
const script = fileURLToPath(import.meta.url);

export async function sendToSession(senderId: unknown, input: z.input<typeof sessionInput>, senderProvider: Provider = "codex", directory?: string) {
  const sender = sessionId.parse(senderId, { error: () => `${names[senderProvider]} did not supply a valid sender session ID.` });
  const { sessionId: recipient, provider, body, inReplyTo, resume } = sessionInput.parse(input);
  if (provider === senderProvider && recipient === sender) throw new Error("Choose another session as the recipient.");
  const messageId = randomUUID();
  const header = `Sent by ${names[senderProvider]} session ${sender}`;
  const reference = inReplyTo ? `Reply to ${inReplyTo} · Message ID ${messageId}` : `Message ID ${messageId}`;
  const replyHint = `To reply, use send_to_session with provider ${senderProvider}, sessionId ${sender} and inReplyTo ${messageId}.`;
  const fallback = `If the tool is unavailable, pass ${senderProvider}:${sender} and ${messageId} to the Node helper at ${script} with the reply on stdin.`;
  const hints = provider === "antigravity"
    ? ["Reply in plain text. The mailbox will return your final response to the sender."]
    : [replyHint, fallback];
  const text = [header, body, [reference, ...(inReplyTo ? [] : hints)].join("\n")].join("\n\n");
  const details = provider === "antigravity" ? await deliverToAntigravity(recipient, messageId, text, resume, inReplyTo ? undefined : { provider: senderProvider, sessionId: sender }, directory)
    : provider === "claude" ? await deliverToClaude(recipient, messageId, text, resume)
    : await deliverToCodex(recipient, messageId, text, resume);
  return { status: "accepted", messageId, senderProvider, sender, recipientProvider: provider, recipient, ...details };
}

function deliverToCodex(recipient: string, messageId: string, text: string, resume: boolean) {
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const path = process.env.CODING_MAILBOX_CODEX_SOCKET ?? join(home, "app-server-control", "app-server-control.sock");
  const socket = new WebSocket("ws://localhost", { createConnection: () => connect(path), perMessageDeflate: false });
  // A transport failure after turn/start was written cannot prove rejection.
  let submitted = false;
  return new Promise<{ turnId: string }>((resolve, reject) => {
    function fail(reason: string, definite = false) {
      const status = submitted && !definite ? "delivery_unknown" : "delivery_failed";
      reject(new Error(`${status} for ${recipient} (message ${messageId}): ${reason}`));
    }
    socket.on("error", error => fail(error.message));
    socket.on("close", () => fail("Codex closed the connection."));
    socket.on("open", () => socket.send(JSON.stringify({
      id: 1, method: "initialize", params: { clientInfo: { name: "coding-mailbox", version: "1.0.0" } },
    })));
    socket.on("message", raw => {
      try {
        const response = JSON.parse(raw.toString());
        if (response.method || ![1, 2, 3, 4].includes(response.id)) return;
        if (response.error) {
          // Only this refusal proves the initial turn never reached the addressed thread.
          if (response.id === 3 && resume && response.error.message === `thread not found: ${recipient}`) {
            submitted = false;
            socket.send(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: recipient } }));
            return;
          }
          return fail(response.error.message, true);
        }
        if (response.id === 1 || response.id === 2) {
          if (response.id === 1) socket.send(JSON.stringify({ method: "initialized" }));
          else if (response.result?.thread?.id !== recipient) return fail("Codex did not confirm the requested session.", true);
          submitted = true;
          socket.send(JSON.stringify({ id: response.id === 1 ? 3 : 4, method: "turn/start", params: {
            threadId: recipient, clientUserMessageId: messageId, input: [{ type: "text", text, text_elements: [] }],
          } }));
        } else if (submitted && typeof response.result?.turn?.id === "string") {
          resolve({ turnId: response.result.turn.id });
        } else {
          fail("Unexpected Codex response.");
        }
      } catch (error) {
        fail(String(error));
      }
    });
    const timeout = setTimeout(() => { fail("Timed out waiting for Codex."); socket.terminate(); }, 15_000);
    socket.once("close", () => clearTimeout(timeout));
  }).finally(() => socket.terminate());
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ options: { resume: { type: "boolean" }, from: { type: "string" } }, allowNegative: true, allowPositionals: true });
    if (!positionals.length || positionals.length > 2) throw new Error("Usage: node session-message.ts [--resume|--no-resume] [--from codex|claude|antigravity] [provider:]session-id [original-message-id], with the body on stdin.");
    const [address, inReplyTo] = positionals;
    const colon = address.indexOf(":");
    const provider = colon < 0 ? "codex" : providerName.parse(address.slice(0, colon));
    const recipient = address.slice(colon + 1);
    const identities = { codex: process.env.CODEX_THREAD_ID, claude: process.env.CLAUDE_CODE_SESSION_ID,
      antigravity: process.env.ANTIGRAVITY_CONVERSATION_ID };
    const hosts = Object.keys(identities).filter(name => identities[name as Provider]);
    if (!values.from && hosts.length > 1) throw new Error("Multiple providers are present. Select this shell’s provider with --from.");
    const from = providerName.parse(values.from ?? hosts[0] ?? "codex");
    const sender = identities[from];
    let body = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      body += chunk;
      if (body.length > 4000) throw new Error("Message exceeds 4,000 UTF-16 code units.");
    }
    console.log(JSON.stringify(await sendToSession(sender, { provider, sessionId: recipient, body, inReplyTo, resume: values.resume }, from)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
