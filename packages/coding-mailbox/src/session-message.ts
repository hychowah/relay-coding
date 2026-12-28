import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { deliverToAntigravity } from "./antigravity-delivery.ts";
import { deliverToClaude } from "./claude-delivery.ts";
import { deliverToCodex as codexDelivery, RpcUnconfirmed } from "../../../src/codex/codex-delivery.ts";

const sessionId = z.uuid().transform(id => id.toLowerCase());
export const SESSION_BODY_LIMIT = 32_000;
export const messageBody = z.string().min(1)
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
  body: messageBody.max(SESSION_BODY_LIMIT),
  inReplyTo: z.uuid().optional(),
});
const script = fileURLToPath(import.meta.url);

/**
 * The variables by which a provider tells its own child processes which session they run in. The mailbox reads its
 * sender from them once, at start, then removes them from its own environment, so the commands it runs for a
 * recipient (`claude agents --json`, `claude --bg --resume`, `claude stop`, `agy`) do not run as part of the
 * sender's session; the app's service, whose commands these are, never has them.
 */
const SESSION_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID"];
export function prepareMailboxEnvironment() {
  for (const name of SESSION_MARKERS) delete process.env[name];

  // GUI-launched MCP servers can inherit only the system PATH. Keep its search order.
  const userBin = join(homedir(), ".local", "bin");
  const searchPath = process.env.PATH ?? "/usr/bin:/bin";
  if (!searchPath.split(delimiter).includes(userBin)) {
    process.env.PATH = searchPath ? searchPath + delimiter + userBin : userBin;
  }
}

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

/**
 * Codex's shared app-server at the mailbox's socket, checked as the app checks it. A conversation a Codex program has
 * loaded keeps its own settings; with `resume`, a stopped one loads in the policy its rollout last recorded, or
 * nothing is sent.
 */
async function deliverToCodex(recipient: string, messageId: string, text: string, resume: boolean) {
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const path = process.env.CODING_MAILBOX_CODEX_SOCKET ?? join(home, "app-server-control", "app-server-control.sock");
  try {
    return { turnId: await codexDelivery(path, recipient, { text, messageId, resume }) };
  } catch (error) {
    const status = error instanceof RpcUnconfirmed ? "delivery_unknown" : "delivery_failed";
    throw new Error(`${status} for ${recipient} (message ${messageId}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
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
    prepareMailboxEnvironment();
    let body = "";
    let characters = 0;
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      characters += Array.from(chunk).length;
      if (characters > SESSION_BODY_LIMIT) throw new Error(`Message exceeds ${SESSION_BODY_LIMIT.toLocaleString("en-US")} characters.`);
      body += chunk;
    }
    console.log(JSON.stringify(await sendToSession(sender, { provider, sessionId: recipient, body, inReplyTo, resume: values.resume }, from)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
