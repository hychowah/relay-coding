// The questions sessions ask the user through the coding mailbox: how each one stands, and the user's answer or
// dismissal. The one place that decides whether a question can be answered now. The mailbox itself is never written, so
// what the user settled is kept in this app's data.
import type { Agent } from "./config.ts";
import type { MailboxLog } from "./mailbox-log.ts";
import type { SettledQuestions } from "./store.ts";

type Conversation = { agent: Agent; id: string };
/** `answering`: an answer is being sent, or waits in an Antigravity queue of this app's that still sends. */
export type Standing = "open" | "answering" | "settled";
/** Why nothing was done: how the question stands, or `gone` (its session closed it, it is another session's, or there is
    no mailbox) or `unreadable` (the mailbox could not be read now, so nobody can say). */
export type Refusal = Exclude<Standing, "open"> | "gone" | "unreadable";

/** `queued`: whether the conversation's queue in this app still holds the request and will send it. */
export function createMailboxQuestions({ mailbox, settled, queued }: { mailbox: Pick<MailboxLog, "question">;
  settled: Pick<SettledQuestions, "has" | "add" | "remove" | "addDelivered">; queued: (conversation: Conversation, requestId: string) => boolean }) {
  // The request that carries a question's answer. One no longer under way or queued has failed, been withdrawn or halted, or not
  // been confirmed, and the question is open again: the user checks the chat, as after any message.
  const answers = new Map<string, { conversation: Conversation; requestId: string; sending: boolean }>();
  // What a finish set aside, which its Undo may put back: never a question whose answer arrived, however late, or it could be answered twice.
  const setAside = new Set<string>();

  function stands(id: string): Standing {
    if (settled.has(id)) return "settled";
    const answer = answers.get(id);
    if (!answer) return "open";
    if (answer.sending || queued(answer.conversation, answer.requestId)) return "answering";
    answers.delete(id);
    return "open";
  }
  function refusal(id: string, conversation?: Conversation): Refusal | undefined {
    const standing = stands(id);
    if (standing === "settled") return standing;
    const found = mailbox.question(id);
    if (found && "unavailable" in found) return found.missing ? "gone" : "unreadable";
    if (!found || (conversation && found.session !== `${conversation.agent}:${conversation.id}`)) return "gone";
    return standing === "open" ? undefined : standing;
  }

  return {
    stands,
    /**
     * Sends the user's answer with `send`, or answers why not. `send` calls `delivered` once the session has the answer,
     * however late, and that settles the question. The request that already waits in the queue may be sent again.
     */
    async answer<T>(id: string, conversation: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>): Promise<{ sent: T } | { refused: Refusal }> {
      const refused = refusal(id, conversation), under = answers.get(id);
      if (refused && !(refused === "answering" && !under!.sending && under!.requestId === requestId)) return { refused };
      const answer = { conversation, requestId, sending: true };
      answers.set(id, answer);
      try { return { sent: await send(() => { answers.delete(id); setAside.delete(id); settled.addDelivered(id); }) }; }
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
export type MailboxQuestions = ReturnType<typeof createMailboxQuestions>;
