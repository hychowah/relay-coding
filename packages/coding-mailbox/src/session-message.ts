import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { deliverToAntigravity } from "./antigravity-delivery.ts";
import { deliverToClaude } from "./claude-delivery.ts";
import { addressOf, atomically, logged, MESSAGE_KINDS, openLog, providerName, record, roleOf, Undelivered, type Address, type Message, type MessageKind, type Provider } from "./message-log.ts";
import { defaultDirectory } from "./private-store.ts";
import { addressOfRole, folderOf, holderOf, namedProject, roleTarget } from "./roles.ts";
import { deliverToCodex as codexDelivery, RpcUnconfirmed } from "../../../src/codex/codex-delivery.ts";
import { deliverToOpencode as opencodeDelivery, isOpencodeId } from "../../../src/opencode/opencode-delivery.ts";

export const SESSION_BODY_LIMIT = 32_000;
export const messageBody = z.string().min(1)
  // agy's schema validator cannot compile JS Unicode escapes. Validate the string at the MCP boundary.
  .refine(text => /^[^\u0000\uD800-\uDFFF]*$/u.test(text), "Message contains NUL or an unpaired surrogate")
  .refine(text => !!text.trim(), "Empty message");

const names = { codex: "Codex", claude: "Claude", antigravity: "Antigravity", opencode: "OpenCode" };

export const sessionInput = z.strictObject({
  // Checked in code: agy's schema validator takes only plain patterns.
  sessionId: z.string().refine(to => roleTarget(to) ?? (z.uuid().safeParse(to).success || isOpencodeId(to)),
    "Use a session UUID, an OpenCode session ID, or orchestrator:<project>").describe("The recipient's session UUID, for OpenCode its session ID (ses_…), or orchestrator:<project> for the orchestrator of a project, by its folder name or full path."),
  provider: providerName.default("codex").describe("Recipient provider. Defaults to codex. Not used for orchestrator:<project>."),
  resume: z.boolean().default(true).describe("Reopen the same saved session if stopped. Set false for live-only delivery."),
  body: messageBody.max(SESSION_BODY_LIMIT),
  inReplyTo: z.uuid().transform(id => id.toLowerCase()).optional().describe("The message ID this answers."),
  kind: z.enum(MESSAGE_KINDS).optional().describe("What this message is. Send finished work as hand-back, what a session must fix in its work as findings, and merged once the work is in. wait says you have the message and will deal with it later, and leaves it open. An orchestrator also sends wait when a session has nothing to do until the orchestrator writes again; with resume false it counts without waking the session. Tell an orchestrator what you found with note. Without it, a reply counts as answer and anything else as note."),
});
const script = fileURLToPath(import.meta.url);

/**
 * The variables by which a provider tells its own child processes which session they run in. The mailbox reads its
 * sender from them once, at start, then removes them from its own environment, so the commands it runs for a
 * recipient (`claude agents --json`, `claude --bg --resume`, `claude stop`, `agy`) do not run as part of the
 * sender's session; the app's service, whose commands these are, never has them.
 */
const SESSION_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID",
  // OpenCode's, with the password of the server it runs in its account's token and its sign-ins, which no other program may have.
  "AGENT", "OPENCODE", "OPENCODE_PID", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_CONSOLE_TOKEN", "OPENCODE_AUTH_CONTENT"];
export function prepareMailboxEnvironment() {
  for (const name of SESSION_MARKERS) delete process.env[name];

  // GUI-launched MCP servers can inherit only the system PATH. Keep its search order.
  const userBin = join(homedir(), ".local", "bin");
  const searchPath = process.env.PATH ?? "/usr/bin:/bin";
  if (!searchPath.split(delimiter).includes(userBin)) {
    process.env.PATH = searchPath ? searchPath + delimiter + userBin : userBin;
  }
}

/** The session a tool call or shell runs in, from the ID its provider gave the mailbox. */
export function callerAddress(provider: Provider, id: unknown): Address {
  try { return addressOf(provider, id as string); }
  catch { throw new Error(`${names[provider]} did not supply a valid sender session ID.`); }
}

const parts = (session: Address) => {
  const colon = session.indexOf(":");
  return { provider: session.slice(0, colon) as Provider, id: session.slice(colon + 1) };
};

/**
 * The text a recipient sees: who sent it, the message, and its ID with how to reply. `role`: the address of the role the
 * sender holds, which takes the reply, so a reply after a handover reaches the next orchestrator. `kind` only when the
 * sender set one. `start`: it is the first message of a session started for it, so its message ID is that session's
 * start ID.
 * `plainReply`: the recipient's own answer is returned to the sender without a tool. `noHelper`: the shell helper is not
 * offered, because it could not tell who sends there.
 */
export function envelope(from: Address, body: string, { messageId, role, inReplyTo, kind, start, plainReply, noHelper }:
  { messageId: string; role?: string; inReplyTo?: string; kind?: MessageKind; start?: boolean; plainReply?: boolean; noHelper?: boolean }) {
  const { provider, id } = parts(from);
  const reference = [...(inReplyTo ? [`Reply to ${inReplyTo}`] : []), `Message ID ${messageId}`, ...(kind ? [`Kind ${kind}`] : [])].join(" · ");
  const hints = plainReply ? ["Reply in plain text. The mailbox will return your final response to the sender."]
    : [`To reply, use send_to_session with ${role ? `sessionId ${role}` : `provider ${provider}, sessionId ${id}`} and inReplyTo ${messageId}.`,
      ...(noHelper ? [] : [`If the tool is unavailable, pass ${role ?? from} and ${messageId} to the Node helper at ${script} with the reply on stdin.`])];
  const started = `Start ID ${messageId}. Before any other work, call post_status with this startId. If it answers with an error, stop and report it.`;
  return [`Sent by ${names[provider]} session ${id}`, body, [reference, ...(start ? [started] : []), ...(inReplyTo && !start ? [] : hints)].join("\n")].join("\n\n");
}

/**
 * Sends one message from a session to another, or to the orchestrator of a project, and logs it in the mailbox in
 * `directory`. The answer is a receipt: `accepted`, or `waiting` when the project has no orchestrator now, whose next
 * one then finds the message, or `recorded` for a live-only `wait` that did not arrive: that the session has nothing to do
 * is a fact in the log, whether or not the session hears of it. Throws `delivery_failed` or `delivery_unknown` with the
 * reason. A log that cannot be written changes nothing but `notLogged` in the receipt, except for a message to an
 * orchestrator, which needs it.
 */
export async function sendToSession(from: Address, input: z.input<typeof sessionInput>, directory: string) {
  const { sessionId, provider, body, inReplyTo, kind, resume } = sessionInput.parse(input);
  const messageId = randomUUID();
  let db: DatabaseSync | Error;
  try { db = openLog(directory); } catch (error) { db = error as Error; }
  try {
    const message = { id: messageId, from, kind: kind ?? (inReplyTo ? "answer" : "note"), replyTo: inReplyTo, body } satisfies Message;
    const sender = parts(from), senderRole = await roleHeld(db, from);
    const receipt = { messageId, senderProvider: sender.provider, sender: sender.id };
    const named = roleTarget(sessionId);
    let to: Address, role: string | undefined;
    if (named === undefined) to = addressOf(provider, sessionId);
    else {
      if (db instanceof Error) throw new Undelivered("failed", db.message, { cause: db });
      const { project, main, session } = await holderOrWait(db, named, message);
      if (!session) return { status: "waiting", ...receipt, recipient: addressOfRole(db, { project, main }) };
      [to, role] = [session, project];
    }
    if (to === from) throw new Undelivered("failed", "Choose another session as the recipient.");
    const recipient = parts(to);
    const plainReply = recipient.provider === "antigravity";
    const text = envelope(from, body, { messageId, role: senderRole, inReplyTo, kind, plainReply, noHelper: recipient.provider === "opencode" });
    const details = await logged<object>(db, { ...message, to, role }, () => {
      switch (recipient.provider) {
        case "antigravity": return deliverToAntigravity(recipient.id, messageId, text, resume, inReplyTo ? undefined : { provider: sender.provider, sessionId: sender.id, role: senderRole }, directory);
        case "claude": return deliverToClaude(recipient.id, text, resume);
        case "codex": return deliverToCodex(recipient.id, messageId, text, resume);
        case "opencode": return deliverToOpencode(recipient.id, { messageId, from, text, resume }, directory);
      }
    }).catch((error) => {
      if (kind === "wait" && !resume && error instanceof Undelivered && error.outcome === "failed" && !error.notLogged) return { status: "recorded", reason: `Recorded, not delivered: ${error.message}` };
      throw error;
    });
    return { status: "accepted", ...receipt, recipientProvider: recipient.provider, recipient: recipient.id, ...details };
  } catch (error) {
    if (!(error instanceof Undelivered)) throw error;
    const unlogged = error.notLogged ? ` This message is not logged as it went: ${error.notLogged}` : "";
    throw new Error(`delivery_${error.outcome} for ${isOpencodeId(sessionId) ? sessionId : sessionId.toLowerCase()} (message ${messageId}): ${error.message}${unlogged}`, { cause: error });
  } finally {
    if (!(db instanceof Error)) db.close();
  }
}

/** The address of the role `from` holds, which takes the replies to it. None when the mailbox cannot be read. */
async function roleHeld(db: DatabaseSync | Error, from: Address) {
  try {
    if (db instanceof Error) return;
    const project = roleOf(db, from);
    return project && addressOfRole(db, { project, main: await folderOf(project) });
  } catch { /* Replies go to the session. */ }
}

/** The project `name` means and its orchestrator. While it has none, the message is left waiting for the next one. */
async function holderOrWait(db: DatabaseSync, name: string, message: Message): Promise<{ project: string; main: string; session?: Address }> {
  try {
    const { project, main } = await namedProject(db, name, message.from);
    // In one transaction, so a session that claims the role now either gets the message or finds it.
    return atomically(db, () => {
      const session = holderOf(db, project);
      if (!session) record(db, { ...message, role: project }, "waiting");
      return { project, main, session };
    });
  } catch (error) { throw new Undelivered("failed", (error as Error).message, { cause: error }); }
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
    throw new Undelivered(error instanceof RpcUnconfirmed ? "unknown" : "failed", error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** The app sends it, because it alone knows whether the session works, and holds it until its turn ends (`queued`). */
async function deliverToOpencode(recipient: string, message: { messageId: string; from: Address; text: string; resume: boolean }, directory: string) {
  try { return { delivery: await opencodeDelivery(directory, recipient, message) }; }
  catch (error) { throw new Undelivered(error instanceof RpcUnconfirmed ? "unknown" : "failed", (error as Error).message, { cause: error }); }
}

if (import.meta.main) {
  try {
    // Its shells inherit the markers of the program OpenCode was started from, which would make another session the sender.
    if (process.env.OPENCODE || process.env.OPENCODE_PID) throw new Error("This helper cannot tell which OpenCode session it runs in, so it sends nothing. Use the send_to_session tool.");
    const { values, positionals } = parseArgs({ options: { resume: { type: "boolean" }, from: { type: "string" }, kind: { type: "string" } }, allowNegative: true, allowPositionals: true });
    if (!positionals.length || positionals.length > 2) throw new Error("Usage: node session-message.ts [--resume|--no-resume] [--from codex|claude|antigravity] [--kind <kind>] [provider:]session-id|orchestrator:<project> [original-message-id], with the body on stdin.");
    const [address, inReplyTo] = positionals;
    const colon = address.indexOf(":");
    const toRole = roleTarget(address) !== undefined;
    const provider = colon < 0 || toRole ? "codex" : providerName.parse(address.slice(0, colon));
    const recipient = toRole ? address : address.slice(colon + 1);
    const kind = z.enum(MESSAGE_KINDS).optional().parse(values.kind, { error: () => `Use one of these kinds: ${MESSAGE_KINDS.join(", ")}.` });
    const identities = { codex: process.env.CODEX_THREAD_ID, claude: process.env.CLAUDE_CODE_SESSION_ID,
      antigravity: process.env.ANTIGRAVITY_CONVERSATION_ID, opencode: undefined };
    const hosts = Object.keys(identities).filter(name => identities[name as Provider]);
    if (!values.from && hosts.length > 1) throw new Error("Multiple providers are present. Select this shell’s provider with --from.");
    const from = providerName.parse(values.from ?? hosts[0] ?? "codex");
    const sender = callerAddress(from, identities[from]);
    prepareMailboxEnvironment();
    let body = "";
    let characters = 0;
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      characters += Array.from(chunk).length;
      if (characters > SESSION_BODY_LIMIT) throw new Error(`Message exceeds ${SESSION_BODY_LIMIT.toLocaleString("en-US")} characters.`);
      body += chunk;
    }
    console.log(JSON.stringify(await sendToSession(sender, { provider, sessionId: recipient, body, inReplyTo, kind, resume: values.resume }, defaultDirectory())));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
