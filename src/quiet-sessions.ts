// The question about quiet sessions: when a session with open work has gone quiet, its project's orchestrator is asked
// first, once, and the user gets a card when it gave no answer. Which sessions are quiet, whether one was asked about for
// what it has to do now, what counts as an answer and whether the user is needed is all session-graph.ts's (`sessionsIn`),
// from what is saved here. This module only asks, and keeps these rules:
//
// 1. A question is saved before it goes out. One that was refused, or whose outcome is not known, counts as asked.
// 2. A project has one unanswered question at most. What goes quiet meanwhile comes into the next.
// 3. It saves when it first looked, and when a hidden project was shown again: what was quiet before is never due.
// 4. Only the user's press asks again. It forgets the old question, so the next check asks as if for the first time.
//
// A project without an orchestrator has nobody to ask, so its question goes to the user at once (`asked` is absent). So does
// one whose orchestrator could not be asked for hours, such as one whose own turn was cut off.
import { randomUUID } from "node:crypto";
import type { Side } from "./mailbox-log.ts";
import { TEXTS, type createOrchestrators } from "./orchestrator.ts";
import type { QuietStore } from "./store.ts";

/** One question about sessions of one project, by their keys in the graph. `asked`: the text that went to the orchestrator, or may have. */
export interface QuietQuestion { id: string; at: number; asked?: string; sessions: Side[] }
/** What is saved of one project. `from`: what was quiet before then is left alone (ms). `named`: when each session was last asked about. */
export interface QuietRecord { from: number; named: Record<Side, number>; question?: QuietQuestion }
/** What is saved, by project. Nothing for one that is hidden, or was when this last looked. */
export interface QuietRecords { of(project: string): QuietRecord | undefined }

/** What a look at all sessions found. `led`: the project has an orchestrator, or is getting one. `due`: what to ask about now.
    `stuck`: that orchestrator should have been asked hours ago and does nothing by itself, so if it still cannot be asked, the user is.
    `over`: nothing of the saved question is open any more. */
export interface QuietNow { hidden: ReadonlySet<string>; projects: Map<string, { led: boolean; stuck: boolean; due: { key: Side; since: number }[]; over: boolean }> }

const twoDigits = (value: number) => `${value}`.padStart(2, "0");
/** The message: the fixed text, which `appText` knows it by, and a line for each session. */
export function quietText(sessions: { key: Side; since: number }[]): string {
  const line = ({ key, since }: { key: Side; since: number }) => {
    const at = new Date(since);
    return `- ${key.startsWith("orchestrator:") ? "this session" : key}, quiet since ${at.getFullYear()}-${twoDigits(at.getMonth() + 1)}-${twoDigits(at.getDate())} ${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`;
  };
  return `${TEXTS.quiet}\n\n${sessions.map(line).join("\n")}`;
}

/** `look` reads the sessions and answers nothing while that cannot be told. Nothing happens, and `records` has nothing, before `begin`. */
export function createQuietSessions({ store, look, orchestrators, tell }: {
  store: QuietStore; look: () => Promise<QuietNow | undefined>;
  orchestrators: Pick<ReturnType<typeof createOrchestrators>, "whenFree">; tell: (session: Side, text: string) => Promise<{ kind: "sent" | "refused" | "unconfirmed" }>;
}) {
  const EVERY = 60_000; // ms between looks: the times this goes by are half an hour and more
  let begun = false, lookedAt = -Infinity, checking = false;
  const log = (id: string, sessions: number, outcome: string) => console.info(JSON.stringify({ event: "quiet-sessions", at: new Date().toISOString(), id, sessions, outcome }));

  async function ask(project: string, { led, stuck, due }: { led: boolean; stuck: boolean; due: { key: Side; since: number }[] }) {
    const save = (asked?: string) => store.ask(project, { id: randomUUID(), at: Date.now(), ...(asked ? { asked } : {}), sessions: due.map(({ key }) => key) });
    if (!led) return log(save().id, due.length, "for-the-user");
    let reached = false;
    await orchestrators.whenFree(project, async (holder) => {
      reached = true;
      const text = quietText(due), { id } = save(text), told = await tell(holder, text);
      log(id, due.length, told.kind);
    });
    if (!reached && stuck) log(save().id, due.length, "not-reached");
  }
  return {
    /** From now on this app asks. Not called in a second app on the same mailbox, which would ask every orchestrator again. */
    begin() { begun = true; },
    /** What the graph goes by; nothing while this app does not ask, or its record cannot be read: then nobody is asked and no card shows. */
    get records(): QuietRecords | undefined { return begun && !store.unreadable ? store : undefined; },
    /** Asks what is due. At most once a minute, and never throws. */
    async check() {
      if (!begun || store.unreadable || checking || Date.now() - lookedAt < EVERY) return;
      checking = true;
      lookedAt = Date.now();
      try {
        store.begin();
        const found = await look();
        if (!found) return;
        store.hide(found.hidden);
        await Promise.all([...found.projects].map(async ([project, { over, ...now }]) => {
          if (over) store.forget(store.of(project)!.question!.id);
          if (now.due.length && !store.of(project)?.question) await ask(project, now);
        }));
      } catch (error) { console.warn(`Quiet sessions could not be looked at: ${error instanceof Error ? error.constructor.name : "Error"}.`); }
      finally { checking = false; }
    },
    /** The user is done with the question: nothing in it is asked about again. */
    settle(id: string) { store.forget(id); },
    /** The user's press: what is still open in the question is asked about once more, as soon as the orchestrator is free. */
    askAgain(id: string) { store.forget(id, true); lookedAt = -Infinity; void this.check(); },
  };
}
