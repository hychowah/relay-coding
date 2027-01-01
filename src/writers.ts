// Who wrote a message that a conversation received. An agent's record takes every message as the user's, so this is decided
// here once, from the words and what the record says beside them: for the screen, which senders.ts gives the names, and for the
// reply tracker (transcripts.ts), which asks for whom a reply is. It reads no file and no mailbox.
//
// The words are untrusted: only a sender's whole form at the start of a message counts, and never words further down. What
// a made-up form can do at worst is show a message as another session's. It can never make anyone's message the user's.
import { MESSAGE_KINDS, oneLine, peerMessage, scriptMessage, sessionMessage, type MessageKind } from "./agent-shared.ts";
import type { Origin } from "./blocks.ts";
import type { Agent } from "./config.ts";
import type { Side } from "./mailbox-log.ts";
import { appText } from "./orchestrator.ts";

/** Who wrote a received message, ready to draw as text. Only `user` may be drawn as "You". */
export type Sender =
  /** `added`: what this app put under their words. */
  | { by: "user"; added?: string }
  /** Another session. `agent` is absent when nothing says it, and `agentName` also when `name` has it already. `conversation`:
      it was found here and can be opened. */
  | { by: "session"; name: string; agent?: Agent; agentName?: string; conversation?: { agent: Agent; id: string }; kind?: MessageKind }
  /** A script, by the name it gives itself. */
  | { by: "script"; name: string }
  /** This app's own text, or with `name` another app of the user's that started the session. */
  | { by: "app"; name?: string }
  /** The agent's own program, such as a notice. */
  | { by: "program" }
  /** `script`: a script started the session and the message names no sender. `mixed`: several senders' messages came as one,
      or more words follow the end of another session's. */
  | { by: "unknown"; why: "script" | "mixed" };

/** What the message itself says: a sender, or the session it claims to be from, which still needs its name. */
export type Written = { words?: string } & ({ sender: Sender } | { claim: { session: Side; messageId?: string }; kind?: MessageKind });

/** The whole rule, from a message's words and what its agent's record says beside them (`Origin`). */
export function writerOf(text: string, origin?: Origin): Written {
  // The first sender's form does not speak for the rest.
  if (origin === "mixed") return { sender: { by: "unknown", why: "mixed" } };
  const message = sessionMessage(text);
  // Its last part ends what its sender sent, so nobody can tell who wrote what follows.
  if (message?.more) return { sender: { by: "unknown", why: "mixed" } };
  if (message) {
    const kind = MESSAGE_KINDS.find((known) => known === message.kind);
    return { words: message.body, claim: { session: message.from, ...(message.messageId ? { messageId: message.messageId } : {}) }, ...(kind ? { kind } : {}) };
  }
  const peer = peerMessage(text);
  if (peer) return { sender: { by: "session", name: `Another ${peer.from} session` } };
  const script = scriptMessage(text);
  if (script) return { words: script.body, sender: { by: "script", name: oneLine(script.from, 80) } };
  const own = appText(text);
  if (own && !own.words) return { sender: { by: "app" } };
  if (origin === "program") return { sender: { by: "program" } };
  if (origin) return { sender: { by: "unknown", why: "script" } };
  return own ? { words: own.words, sender: { by: "user", added: own.added } } : { sender: { by: "user" } };
}

/** For whom a turn is done: the user, another session, or a script. */
export type Asker = "user" | "session" | "script";
/** Who asked with a message, by that same rule. Only a message through the mailbox counts as a session's, and only a script's as a
    script's. All else counts as the user's, so that nothing they wait for is lost: what may hold their words, and also Claude Code's own
    messages between sessions, its notices and this app's texts, which can come in the middle of what the user asked for. */
export function askerOf(text: string, origin?: Origin): Asker {
  const written = writerOf(text, origin);
  if ("claim" in written) return "session";
  const { sender } = written;
  return sender.by === "script" || sender.by === "unknown" && sender.why === "script" ? "script" : "user";
}
