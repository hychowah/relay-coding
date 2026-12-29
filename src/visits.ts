// When the user was last at the app, over all their devices and tabs, and what happened while they were away. The one
// place that says what counts as away. A page holds an update stream open only while it is visible, so the open streams
// say who looks. The recap of an absence is worked out once, when the user is back, and kept as it was then: sessions
// go on, and what they are now says nothing of the time before.
import { randomUUID } from "node:crypto";
import type { ConversationNow } from "./agent-conversations.ts";
import type { Agent } from "./config.ts";
import type { Happened } from "./session-graph.ts";
import type { VisitStore } from "./store.ts";

type Conversation = { agent: Agent; id: string };
/** The session the user last had on screen or wrote to. `was`: what it was doing about a minute after they left. */
export interface LastSession { conversation: Conversation; was?: "asking" | "working" | "resting" }
export interface Absence {
  id: string; from: number; to: number; last?: LastSession;
  happened?: Happened; // none until it could be worked out
  opened?: true; // a page showed it by itself, which happens once
}
export interface VisitRecord { seenAt?: number; last?: LastSession; absence?: Absence }

const AWAY = 15 * 60_000; // ms without the app on any screen
const MINUTE = 60_000; // how often a visit is saved, so what a crash can lose; and how long after it the last session is looked at

/**
 * `look` says what runs in a conversation, `happened` what sessions did in an absence, or undefined when that cannot be
 * told now, and it is then asked again while the user is here. Neither starts anything.
 */
export function createVisits({ store, look, happened }: { store: Pick<VisitStore, "read" | "save">;
  look: (conversation: Conversation) => Promise<ConversationNow | undefined>; happened: (absence: Absence) => Promise<Happened | undefined> }) {
  let record: VisitRecord = store.read(), savedAt = 0, looked = record.last?.was !== undefined, working: Promise<void> | undefined;
  const pages = new Set<(id: string) => void>();
  function keep(change: Partial<VisitRecord>) {
    record = { ...record, ...change };
    savedAt = Date.now();
    // Unsaved, it holds until a restart. Nothing rests on it but what the user is shown.
    try { store.save(record); } catch { console.warn("When the user was last here could not be saved."); }
  }
  /** Someone looks at the app now. A long gap before it was an absence, also one in which the computer slept. */
  function seen() {
    const now = Date.now(), { seenAt, last } = record;
    if (seenAt !== undefined && now - seenAt >= AWAY) keep({ seenAt: now, absence: { id: randomUUID(), from: seenAt, to: now, ...(last ? { last } : {}) } });
    else if (seenAt === undefined || now - savedAt >= MINUTE) keep({ seenAt: now });
    else record.seenAt = now;
  }
  const offer = (page: (id: string) => void) => { const { absence } = record; if (absence?.happened?.changed.length && !absence.opened) page(absence.id); };
  async function workOut() {
    const { absence } = record;
    if (!absence || absence.happened) return;
    await (working ??= (async () => {
      const found = await happened(absence).catch(() => undefined);
      if (!found || record.absence?.id !== absence.id) return;
      keep({ absence: { ...absence, happened: found } });
      pages.forEach(offer);
    })().finally(() => { working = undefined; }));
  }

  return {
    /** A page is visible, until the result is called. `offers` gets the id of an absence whose recap no page has opened yet. */
    opened(offers: (id: string) => void): () => void {
      seen();
      if (record.last?.was) keep({ last: { conversation: record.last.conversation } });
      pages.add(offers);
      offer(offers);
      void workOut();
      return () => {
        if (!pages.has(offers)) return;
        seen();
        pages.delete(offers);
        looked = false;
        keep({});
      };
    },
    /** The user has this conversation on screen, or wrote to it. */
    at({ agent, id }: Conversation) {
      const last = record.last?.conversation;
      if (last?.agent !== agent || last.id !== id) keep({ last: { conversation: { agent, id } } });
    },
    /** What the timer does: notes that the user is still here, or, just after they left, what their last session was doing. */
    async check(): Promise<void> {
      if (pages.size) { seen(); return workOut(); }
      const { last, seenAt = 0 } = record, gone = Date.now() - seenAt;
      if (!last || looked || gone < MINUTE || gone >= AWAY) return;
      looked = true;
      const now = await look(last.conversation).catch(() => undefined);
      if (now && !pages.size && record.last === last) keep({ last: { ...last, was: now.needsUser ? "asking" : now.runs === "turn" ? "working" : "resting" } });
    },
    /** The latest absence, once it is known what happened in it. It stands until the next one. */
    absence: () => record.absence?.happened ? record.absence as Absence & { happened: Happened } : undefined,
    /** Whether the page that asks may open this recap by itself: the first one to ask, once. A page whose user opened it asks too, so that it opens by itself nowhere else. */
    claim(id: string): boolean {
      const { absence } = record;
      if (absence?.id !== id || !absence.happened || absence.opened) return false;
      keep({ absence: { ...absence, opened: true } });
      return true;
    },
  };
}
