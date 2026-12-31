// The user's words go to one receiver. Where a session cannot get them, its project's orchestrator does (session-graph.ts's
// `instead`), and which of the two that is can change between two tries. So a try that may have arrived at one of them
// keeps the same words, or another answer to the same decision, from the other, and so does one that arrived there from
// its own retry, whose page may not know.
//
// Each try is saved before it goes out, so this holds over a restart: a try whose end no save tells may have arrived. The
// record has no words, only hashes of them, and none once they arrived. A try counts for KEPT_DAYS, and longer while a
// queue of this run holds it; none goes sooner because of its number.
import { createHash } from "node:crypto";
import type { Side } from "./mailbox-log.ts";
import type { MessageTries, MessageTry } from "./store.ts";

/** `meant`: the session the words are for, `to` who gets them, and `decision` what they answer. */
export interface Words { meant: Side; to: Side; text: string; decision?: string }
const KEPT_DAYS = 7;

/** The user's words. In the session's place its orchestrator gets them under one line that names it, which can change between tries. */
const own = ({ meant, to, text }: Words) => meant === to ? text : text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : "";
const hashed = (text: string) => createHash("sha256").update(text).digest("base64url");
/** Hashes of the whole text, first, and of each part from after an empty line to the end, for `same`. One pass from the
    end takes them all, so a long text with many paragraphs stays cheap. */
function hashes(text: string): string[] {
  const reversed = Buffer.from(text).reverse(), hash = createHash("sha256"), parts: string[] = [];
  let done = 0;
  for (let at = reversed.indexOf("\n\n", 1); at > 0; at = reversed.indexOf("\n\n", at + 1)) {
    hash.update(reversed.subarray(done, at));
    done = at;
    parts.push(hash.copy().digest("base64url"));
  }
  return [hash.update(reversed.subarray(done)).digest("base64url"), ...parts];
}
/** Whether these are the hashes of the same words, also where a card put a line of its own above them. */
const same = (a: string[], b: string[]) => b.includes(a[0]!) || a.includes(b[0]!);

export function createOneReceiver(store: Pick<MessageTries, "all" | "set" | "keep" | "unreadable">) {
  // The tries of this run of the app. What a queue says of a request says nothing about a try from before a restart.
  const mine = new WeakSet<MessageTry>(), queued = new WeakSet<MessageTry>();
  return {
    /** Sends with `send`, or answers why nothing went: `elsewhere` when an earlier try may have arrived at another receiver,
        or this very request did; `unsaved` or `unreadable` when the record cannot be kept. `send` calls `delivered` once the
        words are there, however late. */
    async send<T extends { kind: "sent" | "queued" | "refused" | "unconfirmed" }>(words: Words, requestId: string, send: (delivered: () => void) => Promise<T>): Promise<T | "elsewhere" | "unsaved" | "unreadable"> {
      if (store.unreadable) return "unreadable";
      const { meant, to } = words, at = Date.now(), tries = store.all().filter((one) => at - one.at < KEPT_DAYS * 86_400_000 || queued.has(one));
      const now: MessageTry = { requestId, meant, to, at, words: hashes(own(words)), ...(words.decision ? { decision: hashed(words.decision) } : {}) };
      if (tries.some((one) => one.meant === meant && one.to !== to && (one.requestId === requestId || (!!one.words
        && (one.decision && now.decision ? one.decision === now.decision : same(one.words, now.words!)))))) return "elsewhere";
      // Nothing is awaited between the check and this.
      try { store.set([...tries, now]); } catch { return "unsaved"; }
      mine.add(now);
      // Every try of one request at one receiver is the same message there. What arrived keeps no words.
      const arrived = () => store.keep(store.all().map((one) => one.requestId === requestId && one.to === to && one.words ? { requestId, meant: one.meant, to, at: one.at } : one));
      const sent = await send(arrived);
      if (sent.kind === "sent") arrived();
      if (sent.kind === "queued") queued.add(now);
      // A refusal says nothing about an earlier try of the request. One that arrived meanwhile is another entry by now.
      if (sent.kind === "refused") store.keep(store.all().filter((one) => one !== now));
      return sent;
    },
    /** The user took the request out of the receiver's queue before anything was written. */
    withdrawn(to: Side, requestId: string) { store.keep(store.all().filter((one) => one.to !== to || one.requestId !== requestId || !one.words || !mine.has(one))); },
  };
}
