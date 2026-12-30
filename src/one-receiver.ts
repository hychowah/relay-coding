// The user's words go to one receiver. Where a session cannot get them, its project's orchestrator does (session-graph.ts's
// `instead`), and which of the two that is can change between two tries. So a try that may have arrived at one of them
// keeps the same words, or another answer to the same decision, from the other, and so does one that arrived there from
// its own retry, whose page may not know. Held while this app runs.
import type { Side } from "./mailbox-log.ts";

/** `meant`: the session the words are for, `to` who gets them, and `decision` what they answer. */
export interface Words { meant: Side; to: Side; text: string; decision?: string }
interface Try extends Words { requestId: string; arrived?: true }
const KEPT = 500;

/** The user's words. In the session's place its orchestrator gets them under one line that names it, which can change between tries. */
const own = ({ meant, to, text }: Words) => meant === to ? text : text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : "";
/** Whether these are the same words, also where a card put a line of its own above them. */
const same = (a: string, b: string) => a === b || (!!a && b.endsWith(`\n\n${a}`)) || (!!b && a.endsWith(`\n\n${b}`));

export function createOneReceiver() {
  let tries: Try[] = [];
  return {
    /** Sends with `send`, or answers `elsewhere` when an earlier try may have arrived at another receiver, or this very
        request did. `send` calls `delivered` once the words are there, however late. */
    async send<T extends { kind: "sent" | "queued" | "refused" | "unconfirmed" }>(words: Words, requestId: string, send: (delivered: () => void) => Promise<T>): Promise<T | "elsewhere"> {
      if (tries.some((one) => one.meant === words.meant && one.to !== words.to && (one.requestId === requestId || (!one.arrived
        && (one.decision && words.decision ? one.decision === words.decision : same(own(one), own(words))))))) return "elsewhere";
      const now: Try = { ...words, requestId };
      tries = [...tries, now].slice(-KEPT);
      // Every try of one request at one receiver is the same message there.
      const arrived = () => { for (const one of tries) if (one.requestId === requestId && one.to === words.to) one.arrived = true; };
      const sent = await send(arrived);
      if (sent.kind === "sent") arrived();
      // A refusal says nothing about an earlier try of the request.
      if (sent.kind === "refused" && !now.arrived) tries = tries.filter((one) => one !== now);
      return sent;
    },
    /** The user took the request out of the receiver's queue before anything was written. */
    withdrawn(to: Side, requestId: string) { tries = tries.filter((one) => one.to !== to || one.requestId !== requestId || one.arrived); },
  };
}
