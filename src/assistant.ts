// The page assistant: one session without tools that now and then reads what the user's sessions wrote, and says what
// they may have missed. This file decides when it runs and keeps the one record of it; it knows no agent and starts,
// tells and stops it only through `sessions`. It is off until the user turns it on. A start and a check are each saved
// before they are made. One whose outcome is not known is never made again: a start waits for the user's press, and
// what a lost check carried goes with the next one. Its answer is only shown.
import { randomUUID } from "node:crypto";
import type { Side } from "./mailbox-log.ts";
import { phraseOf, type StartOutcome } from "./config.ts";
import { changedSince, type Look, type Mark } from "./assistant-facts.ts";
import { isDismissed, readAnswer, dismissalOf, reportFor, START_TEXT, type Answer, type Dismissed, type Finding, type ReportSession, type Source } from "./assistant-report.ts";
import type { AssistantStore } from "./store.ts";

export const ASSISTANT_AGENTS = ["claude", "codex"] as const; // those whose sessions were seen to run without tools
export type AssistantAgent = typeof ASSISTANT_AGENTS[number];
export interface AssistantSettings { agent: AssistantAgent; model?: string; effort?: string; minutes: number }
export const MINUTES = { usual: 5, most: 1440 };
/** Its session, with the choices it was started with. */
export interface AssistantSession { agent: AssistantAgent; id: string; startedAt: number; model?: string; effort?: string }
/** A check that was sent, or may have been. */
interface Check { id: string; at: number; sources: Source[]; sessions: ReportSession[] }
interface Problem { text: string; at: number; trustDirectory?: string }
export interface AssistantRecord {
  on?: boolean;
  settings?: AssistantSettings;
  session?: AssistantSession;
  starting?: number; // when a start began that has not ended as far as this app knows
  check?: Check;
  last?: { at: number; mark: Mark }; // the newest check that may have been sent
  covered?: number; // up to when the last good answer read
  answer?: Answer & { at: number; projects: Side[] }; // the projects it may speak of
  dismissed?: Dismissed[];
  problem?: Problem;
  ids?: string[]; // its sessions so far, the newest last
}

const HOUR = 60 * 60_000;
const FIRST = 24 * HOUR; // how far back the first check reads
const ARRIVES = 2 * 60_000; // ms in which a check that may have arrived shows in the session, and its reply begins
const FULL = 0.5; // of its context, at which a new session takes over
const DISMISSED_KEPT = 300, IDS_KEPT = 200;

export interface AssistantSessions {
  /** `wanted`, here and in `tell`, is asked right before anything is written; false writes nothing. */
  start(settings: AssistantSettings, text: string, wanted: () => boolean, trustDirectory?: string): Promise<StartOutcome>;
  /** `lost`: this session takes no message again. */
  tell(session: AssistantSession, text: string, wanted: () => boolean): Promise<{ kind: "sent" } | { kind: "refused" | "unconfirmed"; reason: string; lost?: true }>;
  /** Ends its turn and its process, at once. Throws a phrase when it may go on. */
  stop(session: AssistantSession): Promise<void>;
  /** Whether it runs a turn, and how full its context is; undefined when there is no such session. Throws when that cannot be told now. */
  look(session: AssistantSession): Promise<{ turn: boolean; contextUsed?: number } | undefined>;
  /** Whether the message with `check` is in the session, and what it replied, if anything. */
  reply(session: AssistantSession, check: string): Promise<{ arrived: boolean; text?: string }>;
}

export interface AssistantView {
  on: boolean; settings: AssistantSettings;
  session?: Pick<AssistantSession, "agent" | "id">;
  checking?: number; // since when a check runs
  starting?: true; // a start whose end is not known
  checked?: number; // the last good answer
  recap?: string; items: Finding[];
  problem?: Problem;
}

/** `look` says what the sessions stand at, `changed` tells the screens to read again. */
export function createAssistant({ store, look, hidden, sessions, changed = () => {} }: { store: Pick<AssistantStore, "read" | "save" | "unreadable">;
  look: () => Promise<Look | undefined>; /** The keys of the projects the user hides now. */ hidden: () => Promise<ReadonlySet<Side>>; sessions: AssistantSessions; changed?: () => void }) {
  let lookedAt = 0, working: Promise<unknown> = Promise.resolve(), busy = 0, starting = false, halted = false; // halted: paused, which could not be saved
  const isOn = () => !!store.read().on && !halted && !store.unreadable;
  const settingsOf = (record = store.read()): AssistantSettings => record.settings ?? { agent: "claude", minutes: MINUTES.usual };
  /** Changes the record; an undefined field goes. Throws, with nothing changed, when it cannot be saved. */
  function keep(change: Partial<AssistantRecord>) { store.save({ ...store.read(), ...change }); changed(); }
  const problem = (text: string, more: Partial<Problem> = {}): Problem => ({ text, at: Date.now(), ...more });
  /** One thing at a time. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    busy++;
    const done = working.then(work).finally(() => { busy--; });
    working = done.catch(() => {});
    return done;
  }

  /** Stops the session; answers whether nothing of it goes on. */
  async function stop(session: AssistantSession) {
    try { await sessions.stop(session); return true; }
    catch (error) { keep({ problem: problem(`The assistant’s session could not be stopped: ${phraseOf(error)}`) }); return false; }
  }
  // Pause may come while a start or a message is under way: what it left running stops then.
  const stopIfOff = async () => { const { session } = store.read(); if (!isOn() && session) await stop(session); };

  /** Starts the session, once: it is saved first, and one whose end is not known stays saved. */
  async function start(trustDirectory?: string): Promise<StartOutcome> {
    const settings = settingsOf(), { agent, model, effort } = settings;
    keep({ starting: Date.now(), session: undefined, check: undefined, problem: undefined });
    starting = true;
    const outcome = await sessions.start(settings, START_TEXT, isOn, trustDirectory).catch((error): StartOutcome => ({ kind: "unknown", reason: phraseOf(error) }));
    starting = false;
    if (outcome.kind === "started") keep({ starting: undefined, ids: [...(store.read().ids ?? []), outcome.conversationId].slice(-IDS_KEPT), session: { agent, id: outcome.conversationId, startedAt: Date.now(), ...(model ? { model } : {}), ...(effort ? { effort } : {}) } });
    else if (outcome.kind === "refused") keep({ starting: undefined, problem: !isOn() ? undefined : problem(outcome.reason, outcome.trustDirectory ? { trustDirectory: outcome.trustDirectory } : {}) });
    else keep({ problem: problem(`It is not known whether the assistant’s session started: ${outcome.reason}`) });
    await stopIfOff();
    return outcome;
  }

  /** Reads what became of the check that was sent. */
  async function settle(session: AssistantSession, check: Check) {
    const now = await sessions.look(session), found = now ? await sessions.reply(session, check.id) : { arrived: false };
    // Pause, or a new session, ended it meanwhile: its answer no longer counts.
    if (store.read().check?.id !== check.id || now?.turn) return;
    if (found.text === undefined) {
      if (now && Date.now() - check.at < ARRIVES) return;
      return keep({ check: undefined, ...(now ? {} : { session: undefined }), problem: problem(!now ? "The assistant’s session is gone" : found.arrived ? "The assistant ended its turn without an answer"
        : "It is not known whether the last check reached the assistant, so it is not sent again") });
    }
    const answer = readAnswer(found.text, check.id, check.sources, check.sessions);
    if ("bad" in answer) return keep({ check: undefined, problem: problem(`The assistant’s last answer was left out: ${answer.bad}`) });
    keep({ check: undefined, problem: undefined, covered: check.at, answer: { ...answer, at: Date.now(), projects: [...new Set(check.sessions.map(({ project }) => project.key))] } });
  }

  const suits = ({ agent, model, effort }: AssistantSession, settings: AssistantSettings) => agent === settings.agent && model === settings.model && effort === settings.effort;

  async function advance() {
    if (!isOn()) return;
    const { check, session } = store.read();
    if (check && session) return settle(session, check);
    if (store.read().starting !== undefined) return; // only the user's press tries again
    const { last } = store.read(), now = Date.now();
    if (now - Math.max(last?.at ?? 0, lookedAt) < settingsOf().minutes * 60_000) return;
    const stands = session && await sessions.look(session);
    if (stands?.turn) return; // its first turn, or the user asked it something
    if (session && !stands && now - session.startedAt < ARRIVES) return; // its record may take a moment
    const seen = await look();
    if (!seen || !isOn()) return;
    lookedAt = now;
    if (!changedSince(last?.mark, seen.mark)) return;
    // What it was told of a project the user hides since is in its context, and may be in its recap.
    const { answer: said } = store.read(), hides = await hidden(), tells = said?.projects.some((key) => hides.has(key));
    if (!isOn()) return;
    if (said && tells) keep({ answer: { ...said, recap: "", projects: [], items: said.items.filter(({ session: { project } }) => !hides.has(project.key)) } });
    if (!session || !stands || tells || !suits(session, settingsOf()) || (stands.contextUsed ?? 0) >= FULL) {
      if (session && stands && !await stop(session)) return;
      if (!isOn()) return;
      // The new session gets its check once its first turn is over.
      if ((await start()).kind === "started") lookedAt = 0;
      return;
    }
    const { covered, answer, dismissed = [] } = store.read(), id = randomUUID();
    const facts = await seen.facts(covered ?? now - FIRST);
    const { text, sources } = reportFor({ ...facts, earlier: answer?.items.filter((item) => !isDismissed(item, dismissed)) ?? [], recap: answer?.recap }, id);
    // Between here and the message nothing is waited for, so a pause has either stopped it or stops the session after it.
    if (!isOn()) return;
    keep({ check: { id, at: now, sources, sessions: facts.sessions }, last: { at: now, mark: seen.mark } });
    const told = await sessions.tell(session, text, isOn).catch((error) => ({ kind: "unconfirmed" as const, reason: phraseOf(error) }));
    // Nothing was sent, so what it carried is still to be told. It is tried again after the usual time.
    if (told.kind === "refused" && store.read().check?.id === id) {
      keep({ check: undefined, last, problem: problem(`The assistant’s check was not sent: ${told.reason}`) });
      if ("lost" in told && told.lost && await stop(session)) keep({ session: undefined });
    }
    await stopIfOff();
  }

  return {
    get unavailable() { return store.unreadable ? "The assistant’s record could not be read, so it stays off. Move assistant.json out of this app’s data folder to begin anew." : undefined; },
    get settings() { return settingsOf(); },
    /** Whether a conversation is or was its session. */
    owns: (id: string) => !!store.read().ids?.includes(id),
    /** What the screen shows: nothing of a project the user hides now. */
    async view(): Promise<AssistantView> {
      const hides = await hidden();
      const record = store.read(), { session, check, answer, dismissed = [], problem } = record;
      return { on: isOn(), settings: settingsOf(record), ...(session ? { session: { agent: session.agent, id: session.id } } : {}), ...(check ? { checking: check.at } : {}),
        ...(record.starting !== undefined && !starting ? { starting: true as const } : {}), ...(answer ? { checked: answer.at, ...(answer.projects.some((key) => hides.has(key)) ? {} : { recap: answer.recap }) } : {}),
        items: answer?.items.filter((item) => !hides.has(item.session.project.key) && !isDismissed(item, dismissed)) ?? [], ...(problem ? { problem } : {}) };
    },
    /** The user's choices. They hold from the next check. */
    set(settings: AssistantSettings) { keep({ settings }); },
    /** The user turns it on, or presses to try a start again. Answers how a start it needed ended. */
    async on(trustDirectory?: string): Promise<StartOutcome | undefined> {
      keep({ on: true, problem: undefined });
      halted = false;
      return inTurn(async () => {
        const { session } = store.read();
        if (!isOn()) return;
        lookedAt = 0;
        if (session && suits(session, settingsOf())) return;
        if (session && !await stop(session)) return;
        if (!isOn()) return;
        return start(trustDirectory);
      });
    },
    /** The user's pause: nothing more is sent, and what runs stops now, also when it cannot be saved, which it then
        throws. What a check under way carried goes with the next, which comes once it is on again, change or not. */
    async pause() {
      const { session, check, last } = store.read();
      halted = true;
      try { keep({ on: false, check: undefined, last: check ? undefined : last, problem: undefined }); }
      finally { if (session) await stop(session); }
    },
    dismiss(id: string) {
      const { answer, dismissed = [] } = store.read(), found = answer?.items.find((item) => item.id === id);
      if (!found) return false;
      keep({ dismissed: [...dismissed, dismissalOf(found)].slice(-DISMISSED_KEPT) });
      return true;
    },
    /** What the server's timer calls. While something is still under way, it does nothing. */
    async check() {
      if (busy) return;
      await inTurn(advance).catch((error) => { console.warn(`The assistant's check failed: ${phraseOf(error)}`); });
    },
  };
}
