// How each decision of the user's stands (for-you.ts lists them), and the one gate that lets a message that answers one
// go: never two for the same decision, from any page. A question of the coding mailbox is settled for good by an answer
// that arrived or by a dismissal; the mailbox itself is never written, so that is kept in this app's data. Anything else
// a message answers ends by itself once the session goes on, so it is only held for a while.
import type { Agent } from "./config.ts";
import type { MailboxLog } from "./mailbox-log.ts";
import type { SettledQuestions } from "./store.ts";

type Conversation = { agent: Agent; id: string };
/** `answering`: an answer is being sent, or waits in an Antigravity queue of this app's that still sends. */
export type Standing = "open" | "answering" | "settled";
/** Why nothing was done: how the question stands, or `gone` (its session closed it, it is another session's, or there is
    no mailbox) or `unreadable` (the mailbox or `settled` could not be read now, so nobody can say). */
export type Refusal = Exclude<Standing, "open"> | "gone" | "unreadable";

interface Answer { conversation: Conversation; requestId: string; sending: boolean; arrivedAt?: number }
const PASSES = 2 * 60_000; // ms in which a session shows that it goes on after a message it has

/** `queued`: whether the conversation's queue in this app still holds the request and will send it. */
export function createDecisions({ mailbox, settled, queued }: { mailbox: Pick<MailboxLog, "question">;
  settled: Pick<SettledQuestions, "has" | "add" | "remove" | "addDelivered" | "unreadable">; queued: (conversation: Conversation, requestId: string) => boolean }) {
  // The request that carries a question's answer. One no longer under way or queued has failed, been withdrawn or halted, or not
  // been confirmed, and the question is open again: the user checks the chat, as after any message.
  const answers = new Map<string, Answer>();
  // What a finish set aside, which its Undo may put back: never a question whose answer arrived, however late, or it could be answered twice.
  const setAside = new Set<string>();

  function stands(id: string): Standing {
    if (settled.has(id)) return "settled";
    const answer = answers.get(id);
    if (!answer) return "open";
    if (answer.sending || queued(answer.conversation, answer.requestId) || Date.now() - (answer.arrivedAt ?? 0) < PASSES) return "answering";
    answers.delete(id);
    return "open";
  }
  function refusal(id: string, conversation?: Conversation): Refusal | undefined {
    const standing = stands(id);
    if (standing === "settled") return standing;
    if (settled.unreadable) return "unreadable"; // it may be answered already
    const found = mailbox.question(id);
    if (found && "unavailable" in found) return found.missing ? "gone" : "unreadable";
    if (!found || (conversation && found.session !== `${conversation.agent}:${conversation.id}`)) return "gone";
    return standing === "open" ? undefined : standing;
  }

  return {
    stands,
    /** Whether an answer to it arrived so lately that the session may not show that it goes on. */
    justAnswered: (id: string) => Date.now() - (answers.get(id)?.arrivedAt ?? 0) < PASSES,
    /**
     * Sends the user's answer with `send`, or answers why not. `send` calls `delivered` once the session has the answer,
     * however late, and that settles the question. The request that already waits in the queue may be sent again.
     * `conversation` asked it, and `to` gets the answer, where that is another.
     */
    async answer<T>(id: string, conversation: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>, to = conversation): Promise<{ sent: T } | { refused: Refusal }> {
      const refused = refusal(id, conversation), under = answers.get(id);
      if (refused && !(refused === "answering" && !under!.sending && under!.requestId === requestId)) return { refused };
      const answer: Answer = { conversation: to, requestId, sending: true };
      answers.set(id, answer);
      try { return { sent: await send(() => { answer.arrivedAt = Date.now(); setAside.delete(id); settled.addDelivered(id); }) }; }
      finally { answer.sending = false; }
    },
    /**
     * Sends the message for a decision that is no mailbox question and that the caller just found in the list. One that
     * arrived holds the decision for PASSES: a session that then still stands as it did asks again.
     */
    async reply<T>(id: string, conversation: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>): Promise<{ sent: T } | { refused: Refusal }> {
      const under = answers.get(id);
      if (stands(id) !== "open" && !(under && !under.sending && under.arrivedAt === undefined && under.requestId === requestId)) return { refused: "answering" };
      const answer: Answer = { conversation, requestId, sending: true };
      answers.set(id, answer);
      try { return { sent: await send(() => { answer.arrivedAt = Date.now(); answers.set(id, answer); }) }; }
      finally { answer.sending = false; }
    },
    /** Takes the question off the user's list and sends nothing. Throws when that cannot be saved. */
    dismiss(id: string): { refused: Refusal } | undefined {
      const refused = refusal(id);
      if (refused) return { refused };
      settled.add(id);
    },
    /** Dismisses these questions of a conversation the user finishes, or none and answers why. One that is over already does
        not matter. Throws when that cannot be saved. */
    setAside(ids: string[], conversation: Conversation): { refused: Refusal } | undefined {
      const open: string[] = [];
      for (const id of ids) {
        const refused = refusal(id, conversation);
        if (refused === "answering" || refused === "unreadable") return { refused };
        if (!refused) open.push(id);
      }
      settled.add(...open);
      for (const id of open) setAside.add(id);
    },
    /** Takes `setAside` back for those of these questions it dismissed since this app started. Throws when that cannot be saved. */
    putBack(ids: string[]) {
      const back = ids.filter((id) => setAside.has(id));
      settled.remove(...back);
      for (const id of back) setAside.delete(id);
    },
  };
}
export type Decisions = ReturnType<typeof createDecisions>;
