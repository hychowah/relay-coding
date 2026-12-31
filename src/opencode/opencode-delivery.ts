// One message into an OpenCode conversation for the coding mailbox: both ends of the private socket between the mailbox
// processes and this app, which stays the only sender (opencode-queue.ts). The mailbox learns nothing of OpenCode's server,
// its password or its database, and nothing here starts a process.
//
// The wire: the mailbox writes one line of JSON, a `Handed`, and gets one line back, a `Told`. The socket stands in the
// mailbox's own folder, which both sides know, and only this user can open that folder.
import { chmodSync, lstatSync, mkdirSync, rmSync, type Stats } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { isConversationId, UUID } from "../config.ts";
import { RpcUnavailable, RpcUnconfirmed } from "../json-rpc.ts";

// The failure a caller tells apart: the app may have the message. Any other failure sent nothing.
export { RpcUnconfirmed } from "../json-rpc.ts";

/** Whether `id` has the form of an OpenCode session's id, which is case-sensitive. */
export const isOpencodeId = (id: string): boolean => isConversationId("opencode", id);

/** A message as the mailbox hands it over. `from`: the session that sent it, as `provider:id`. `text`: all the recipient
    gets. Without `resume` it goes only to a server that runs. */
export interface MailboxMessage { messageId: string; from: string; text: string; resume: boolean }
type Handed = MailboxMessage & { id: string };
type Told = { delivery: Delivery } | { failed: string };
/** Another running app takes the mailbox's messages. */
export class AnotherApp extends Error {}
/** `sent`: OpenCode has the message. `queued`: this app saved it and sends it once the session can take it. */
export type Delivery = "sent" | "queued";

const WAIT = 60_000; // ms; the app answers within 25 seconds, also when OpenCode does not
const MOST = 512 * 1024; // bytes of one line: the mailbox's longest text, escaped
const socketIn = (mailboxDir: string) => join(mailboxDir, "opencode.sock");
const isOwn = (entry: Stats | undefined) => !!entry && entry.uid === process.getuid?.() && !(entry.mode & 0o077);
const isPrivate = (mailboxDir: string) => { const folder = lstatSync(mailboxDir, { throwIfNoEntry: false }); return !!folder?.isDirectory() && isOwn(folder); };

/** The first line that arrives, or nothing when the connection ends before it, or after more than `MOST`. */
function lineOf(socket: Socket): Promise<string | undefined> {
  return new Promise((done) => {
    const parts: Buffer[] = [];
    let length = 0;
    socket.on("data", (part: Buffer) => {
      const end = part.indexOf(10);
      parts.push(end < 0 ? part : part.subarray(0, end));
      length += part.length;
      if (end >= 0) done(Buffer.concat(parts).toString("utf8"));
      else if (length > MOST) done(undefined);
    });
    socket.on("close", () => done(undefined));
  });
}

/**
 * Hands `message` to the running app for the OpenCode conversation `id`, checked by the caller. Throws RpcUnavailable when
 * nothing was sent and nothing will be, and RpcUnconfirmed when the app may have the message. It is never handed over again.
 */
export async function deliverToOpencode(mailboxDir: string, id: string, message: MailboxMessage): Promise<Delivery> {
  const path = socketIn(mailboxDir), found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) throw new RpcUnavailable("The coding sessions app does not run, and only it sends to OpenCode sessions");
  if (!isPrivate(mailboxDir) || !found.isSocket() || !isOwn(found)) throw new RpcUnavailable("The coding sessions app's socket is not private to this user");
  const socket = connect(path);
  try {
    await new Promise<void>((open, failed) => {
      socket.once("connect", open);
      socket.once("error", () => failed(new RpcUnavailable("The coding sessions app does not run, and only it sends to OpenCode sessions")));
    });
    socket.on("error", () => socket.destroy());
    socket.setTimeout(WAIT, () => socket.destroy());
    const answer = lineOf(socket);
    socket.write(JSON.stringify({ id, ...message } satisfies Handed) + "\n");
    const line = await answer;
    let told: Told | undefined;
    try { told = line === undefined ? undefined : JSON.parse(line); } catch { /* as no answer */ }
    if (told && "failed" in told) throw new RpcUnavailable(told.failed);
    if (told?.delivery !== "sent" && told?.delivery !== "queued") throw new RpcUnconfirmed("The coding sessions app did not say whether it took the message");
    return told.delivery;
  } finally { socket.destroy(); }
}

function handedIn(line: string): Handed | undefined {
  let handed: Partial<Handed> | null;
  try { handed = JSON.parse(line); } catch { return; }
  const { id, messageId, from, text, resume } = handed ?? {};
  return typeof id === "string" && isOpencodeId(id) && typeof messageId === "string" && UUID.test(messageId) && typeof from === "string" && /^[a-z]+:[\w-]{1,64}$/.test(from)
    && typeof text === "string" && !!text.trim() && typeof resume === "boolean" ? { id, messageId, from, text, resume } : undefined;
}

/**
 * Takes the mailbox's messages at the socket in `mailboxDir`, each checked here, and answers what `take` did; a failure of
 * its own is told as a failure, because `take` saves a message before it does anything else. Throws, with a sentence, when it cannot
 * listen: another running app has the socket (`AnotherApp`), or the folder is not private.
 */
export async function listenForDeliveries(mailboxDir: string, take: (id: string, message: MailboxMessage) => Promise<Delivery>): Promise<{ close(): void }> {
  const path = socketIn(mailboxDir);
  mkdirSync(mailboxDir, { recursive: true, mode: 0o700 });
  if (!isPrivate(mailboxDir)) throw new Error("The coding mailbox's folder is not private to this user");
  const taken = await new Promise<boolean>((done) => {
    const other = connect(path);
    other.once("connect", () => { other.destroy(); done(true); });
    other.once("error", () => done(false));
  });
  if (taken) throw new AnotherApp("Another running coding sessions app takes the coding mailbox's messages to OpenCode sessions");
  rmSync(path, { force: true }); // left by an earlier run of this app
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(WAIT, () => socket.destroy());
    void lineOf(socket).then(async (line) => {
      if (line === undefined) return socket.destroy();
      const handed = handedIn(line);
      const told: Told = !handed ? { failed: "The coding sessions app does not know this form of message. Restart it, or this session" }
        : await take(handed.id, handed).then((delivery) => ({ delivery }), (error) => ({ failed: (error as Error).message }));
      socket.end(JSON.stringify(told) + "\n");
    });
  });
  await new Promise<void>((listening, failed) => { server.once("error", failed); server.listen(path, () => { server.off("error", failed); listening(); }); });
  chmodSync(path, 0o600);
  return { close: () => { server.close(); } };
}
