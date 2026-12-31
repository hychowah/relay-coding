// The messages other sessions sent to OpenCode conversations through the coding mailbox: each saved before anything else,
// sent once when its session can take it, and kept in sight of the user when it cannot go on. The driver
// (opencode-drive.ts) sends and proves; this decides only when, and who goes first.
//
// The user goes first: while they send, nothing from here starts, and what is being prepared gives way right before it
// would go out. A text is removed from the file as soon as its fate is known, and no reason or log holds a piece of it.
import { RpcUnavailable, RpcUnconfirmed } from "../json-rpc.ts";
import type { OpencodeQueued, OpencodeWaiting } from "../store.ts";
import type { Delivery, MailboxMessage } from "./opencode-delivery.ts";
import { NotNow, type OpencodeDrive } from "./opencode-drive.ts";

export interface OpencodeQueue {
  /** From now on messages go out, first what an earlier run of this app left. Before it nothing does: another running app may
      have the same messages. */
  begin(): void;
  /** Saves the message and sends it, now or when the session's turn ends, also after a restart. `sent`: OpenCode has it.
      Throws RpcUnavailable when nothing was sent and nothing will be. */
  take(id: string, message: MailboxMessage): Promise<Delivery>;
  /** What waits for this conversation, oldest first; none when nothing does. `sending`: the first is on its way. */
  waiting(id: string): (OpencodeWaiting & { sending: boolean }) | undefined;
  /** Runs the user's own send before anything that waits. */
  first<T>(id: string, press: () => Promise<T>): Promise<T>;
  /** Nothing more goes out until the user lets it. Throws when that cannot be saved. */
  hold(id: string): void;
  /** The user lets it go on. A message that may have arrived is only looked for; it is never sent again by this. */
  goOn(id: string): void;
  /** The user takes a message out, unsent. False when it is on its way or gone. Throws when it cannot be saved, as `goOn`.
      With `rest`, what a stop for that message held back stays stopped, for this reason. */
  remove(id: string, messageId: string, rest?: string): boolean;
  onChange(id: string, listener: () => void): () => void;
}

const MOST = 20; // messages that wait in one conversation
// `answer`: how long the sender waits for more than "queued". `again`: another program's rest ends without an event.
// `unsure`: how long a message that may have arrived is looked for before the user has to say.
const WAITS = { answer: 25_000, again: 10_000, unsure: 5 * 60_000 }; // ms
const HELD = "You held these messages, or this session was stopped. They wait until you choose Go on";
const UNSURE = "It is not known whether the first message arrived. Look at the conversation. Go on looks for it once more and does not send it again";
const NOT_THERE = "The first message did not arrive. Go on sends it";
/** Saved stops are known by this text, so another wording has to know this one too. */
const FORGOTTEN = "This app lost its record of what it sent, so the first message may have arrived already. Look at the conversation. Go on sends it";
const DROPPED = "Another program changed the model, effort or mode of this session after you chose here. Look at the settings. Go on sends with what the session has now";
const STUCK = "OpenCode did not leave Ask first, as you chose. Look at the settings. Go on sends with what the session has now";

/** Whether the first message may have arrived, as far as the stop says. */
export const mayHaveArrived = ({ reason, look }: NonNullable<OpencodeWaiting["stopped"]>) => !!look || reason === FORGOTTEN;

/** `send` sends as the user's own message goes, and calls `yields` again right before the text goes out. */
export function createOpencodeQueue({ store, drive, send, waits: given = {} }: { store: OpencodeQueued; drive: Pick<OpencodeDrive, "arrived" | "forgotten" | "beforeRecord" | "startRecord" | "awake" | "live" | "next" | "choose" | "onChange" | "unreadable">;
  send: (id: string, message: { text: string; requestId: string }, yields: () => void) => Promise<void>; waits?: Partial<typeof WAITS> }): OpencodeQueue {
  const waits = { ...WAITS, ...given };
  const going = new Map<string, Promise<void>>(), presses = new Map<string, number>(), unsureSince = new Map<string, number>();
  /** The senders that still wait for an answer, by message. */
  const senders = new Map<string, { sent: () => void; failed: (error: unknown) => void }>();
  const listeners = new Map<string, Set<() => void>>(), following = new Map<string, () => void>();
  const changed = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };
  let timer: NodeJS.Timeout | undefined, begun = false;
  /** The sessions to hold once the queue can be read. */
  const toHold = new Set<string>();
  /** Whether what waited at the start may go: the driver has its record of what it sent, or each queue was stopped for want of it. */
  let checked = false;
  drive.beforeRecord(check);

  /** Saves what waits, and follows the session for as long as something does. Throws when it cannot be saved. */
  function keep(id: string, kept: OpencodeWaiting) {
    store.set(id, kept.queued.length ? kept : undefined);
    follow(id);
    changed(id);
  }
  function follow(id: string) {
    if (!store.get(id)) { following.get(id)?.(); following.delete(id); }
    else if (!following.has(id)) following.set(id, drive.onChange(id, () => void go(id)));
    if (!following.size) { clearInterval(timer); timer = undefined; }
    else timer ??= setInterval(() => { for (const id of following.keys()) void go(id); }, waits.again).unref();
  }
  /** Once in a run, before any queue changes or sends, and before the driver writes a new record, which would hide that the
      old one is gone. Without that record each first message may have gone out, so all that waits is stopped and saved
      so. Throws while that cannot be, and does nothing while the record cannot be read, as nothing is sent then. */
  function check() {
    if (checked) return;
    const damaged = drive.unreadable; // one look: a file removed after it is seen as gone at the next
    if (drive.forgotten) {
      if (store.unreadable) throw new RpcUnavailable(`${store.unreadable}. Nothing was sent`);
      for (const id of store.ids()) {
        const { queued, stopped } = store.get(id)!;
        if (stopped?.reason === FORGOTTEN) continue;
        // A stop of the user's own was about no message, and outlasts the first one.
        try { keep(id, { queued, stopped: { reason: FORGOTTEN, at: Date.now(), ...(!stopped || stopped.about ? { about: queued[0]!.messageId } : {}) } }); }
        catch { throw new RpcUnavailable("This app could not save that messages wait for you, so it sent nothing"); }
      }
      // So that the next start does not ask again.
      if (store.ids().length) try { drive.startRecord(); } catch { /* It asks once more. */ }
    } else if (damaged) return;
    checked = true;
  }
  /** Whether a queue may be looked at and sent from now. */
  function ready(): boolean {
    try {
      check();
      if (!store.unreadable) for (const id of toHold) { hold(id); toHold.delete(id); }
    } catch (error) {
      console.warn(`Messages to OpenCode sessions wait: ${(error as Error).message}`);
      return false;
    }
    return checked && !drive.unreadable;
  }
  /** `about` a message: taking that one out ends it. */
  function stop(id: string, reason: string, about: string, look?: true) {
    const kept = store.get(id);
    if (!kept) return;
    try { keep(id, { queued: kept.queued, stopped: { reason, at: Date.now(), about, ...(look ? { look } : {}) } }); }
    catch { console.warn("That messages to an OpenCode session stopped could not be saved."); }
  }
  /** Takes a message out, with its text, and what stopped the queue when that was about it. Throws when it cannot be saved. */
  function drop(id: string, messageId: string, rest?: string) {
    const { stopped: before, queued } = store.get(id)!;
    // Without `about` it stands in for a stop that was about no message, as the user's own (`check`). With the first message
    // out its reason no longer fits, but the queue stays stopped.
    const stopped = before?.reason === FORGOTTEN && !before.about && queued[0]!.messageId === messageId ? { reason: rest ?? HELD, at: before.at } : before;
    keep(id, { queued: queued.filter((one) => one.messageId !== messageId), ...(!stopped ? {} : stopped.about !== messageId ? { stopped } : rest ? { stopped: { reason: rest, at: stopped.at } } : {}) });
    unsureSince.delete(messageId);
  }
  /** The message's fate is known. When that cannot be saved it is found again at the next try, by its id. */
  function done(id: string, messageId: string): boolean {
    try { drop(id, messageId); return true; } catch { console.warn("That a message to an OpenCode session was dealt with could not be saved."); return false; }
  }
  /** The first message had arrived after all, found before the driver's record of it makes way for two later ones. */
  function clear(id: string) {
    const head = store.get(id)?.queued[0];
    if (head && !going.has(id) && drive.arrived(id, head.messageId)) done(id, head.messageId);
  }
  /** Why the session does not have what the user chose for it: a notice of theirs, which no other session's message may use up. */
  function overruled(id: string) {
    try { const state = drive.next(id)?.state; return state === "dropped" ? DROPPED : state === "stuck" ? STUCK : undefined; }
    catch { return undefined; } // the send says why it cannot be read
  }

  /** One try for the first message. `look`: it may have arrived, so it is only looked for. */
  async function attempt(id: string, look: boolean) {
    const { messageId, text } = store.get(id)!.queued[0]!;
    const notice = look ? undefined : overruled(id);
    if (notice) return stop(id, notice, messageId);
    try {
      await send(id, { text, requestId: messageId }, () => { if (look || presses.has(id) || store.get(id)?.stopped) throw new NotNow("The user goes first"); });
      senders.get(messageId)?.sent();
      done(id, messageId);
    } catch (error) {
      if (error instanceof RpcUnconfirmed) {
        const since = unsureSince.get(messageId) ?? Date.now();
        unsureSince.set(messageId, since);
        if (look || Date.now() - since >= waits.unsure) stop(id, UNSURE, messageId, true);
      } else if (look) stop(id, NOT_THERE, messageId); // the driver goes past its look only when nothing arrived
      else if (error instanceof NotNow) { /* It waits. */ }
      else {
        // What OpenCode says of a refusal may quote the text. Only a sender that was told nothing yet can still hear of it.
        const reason = error instanceof RpcUnavailable ? error.message : "OpenCode refused the message", sender = senders.get(messageId);
        // Still in the file, it is tried again.
        if (sender) sender.failed(done(id, messageId) ? new RpcUnavailable(reason) : new RpcUnconfirmed("The coding sessions app could not note that the message was refused, and may try it again"));
        else stop(id, `The first message did not go in: ${reason}`, messageId);
      }
    }
  }
  /** Tries the first message when nothing stands against it. One at a time in a conversation. */
  function go(id: string, look = false): Promise<void> {
    // Not even a look: until the driver's records are readable again it says of no message that it did not arrive.
    if (!ready()) return going.get(id) ?? Promise.resolve();
    clear(id);
    const under = going.get(id), kept = store.get(id);
    if (!begun || under || !kept || presses.has(id) || (!look && (kept.stopped || drive.live(id)))) return under ?? Promise.resolve();
    // The map has it before the driver says a word, which comes back here.
    let begin = () => {};
    const work = new Promise<void>((started) => { begin = started; }).then(() => attempt(id, look))
      .catch(() => { console.warn("A message to an OpenCode session could not be tried."); }).finally(() => { going.delete(id); changed(id); });
    going.set(id, work);
    begin();
    changed(id);
    return work;
  }

  function hold(id: string) {
    if (store.unreadable) { toHold.add(id); throw new Error(store.unreadable); }
    const kept = store.get(id);
    if (kept && !kept.stopped) keep(id, { queued: kept.queued, stopped: { reason: HELD, at: Date.now() } });
  }

  return {
    begin() {
      begun = true;
      // The user's own first send waits for this try, so it cannot hide a message that had arrived before this app could note it.
      const goAll = () => {
        for (const id of store.ids()) { follow(id); void go(id); }
      };
      if (!store.unreadable) return goAll();
      const look = setInterval(() => { if (!store.unreadable) { clearInterval(look); goAll(); } }, waits.again).unref();
    },
    async take(id, { messageId, from, text, resume }) {
      if (store.unreadable) throw new RpcUnavailable("The coding sessions app could not read the messages that already wait, so it did not take this one");
      ready();
      const kept = store.get(id), queued = kept?.queued ?? [];
      if (kept?.stopped) throw new RpcUnavailable("Messages to this session are stopped until the user lets them go on");
      if (queued.length >= MOST) throw new RpcUnavailable(`${MOST} messages already wait for this session`);
      if (!resume && !drive.awake()) throw new RpcUnavailable("This session sleeps, and this is live-only delivery");
      try { keep(id, { ...kept, queued: [...queued, { messageId, from, text }] }); }
      catch { throw new RpcUnavailable("The coding sessions app could not save the message, so it did not send it"); }
      if (kept) return "queued";
      let late: NodeJS.Timeout | undefined;
      try {
        return await new Promise<Delivery>((answer, failed) => {
          late = setTimeout(() => { senders.delete(messageId); answer("queued"); }, waits.answer);
          senders.set(messageId, { sent: () => answer("sent"), failed });
          // Not sent and not refused: it waits.
          void go(id).then(() => answer("queued"));
        });
      } finally { clearTimeout(late); senders.delete(messageId); }
    },
    waiting(id) { const kept = store.get(id); return kept && { ...kept, sending: going.has(id) }; },
    async first(id, press) {
      presses.set(id, (presses.get(id) ?? 0) + 1);
      try {
        await going.get(id);
        if (ready()) clear(id);
        return await press();
      } finally {
        const left = presses.get(id)! - 1;
        if (left) presses.set(id, left); else presses.delete(id);
        void go(id); // clears first, also while another press waits
      }
    },
    hold,
    goOn(id) {
      const before = store.get(id)?.stopped;
      ready();
      const { stopped, queued } = store.get(id) ?? {};
      if (!stopped || !queued || stopped !== before) return; // stopped for another reason now, which the user has not seen
      if (stopped.look) return void go(id, true);
      const next = overruled(id) ? drive.next(id) : undefined;
      if (next) drive.choose(id, { effort: next.effort }); // what the session has: this ends the notice, which the user saw
      keep(id, { queued });
      void go(id);
    },
    remove(id, messageId, rest) {
      ready();
      const kept = store.get(id);
      if (!kept?.queued.some((one) => one.messageId === messageId) || (going.has(id) && kept.queued[0]!.messageId === messageId)) return false;
      drop(id, messageId, rest);
      void go(id);
      return true;
    },
    onChange(id, listener) {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(listener));
      return () => { set.delete(listener); if (!set.size) listeners.delete(id); };
    },
  };
}
