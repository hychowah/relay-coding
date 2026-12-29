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
export interface AssistantSession { agent: AssistantAgent; id: string; startedAt: number; model?: string; effort?: string;
  checks?: number; // that were sent, or may have been
  replied?: true; // to a check, so another session may follow it without the user
  told?: Side[]; // every project a check of its spoke of: they stay in its context
}
/** A check that was sent, or may have been. */
interface Check { id: string; at: number; sources: Source[]; sessions: ReportSession[] }
/** `unstopped`: a session of its own may still run, because a stop failed. */
interface Problem { text: string; at: number; trustDirectory?: string; unstopped?: true }
export interface AssistantRecord {
  on?: boolean;
  settings?: AssistantSettings;
  session?: AssistantSession;
  starting?: number; // when a start began that has not ended as far as this app knows
  left?: string; // the short id of what that start may have left running, when Claude Code named one
  waits?: true; // no session starts by itself: the last start was refused, or its session ended before it replied to a check
  check?: Check;
  last?: { at: number; mark: Mark }; // the newest check that may have been sent
  covered?: number; // up to when the last good answer read
  answer?: Answer & { at: number; projects: Side[] }; // the projects it may speak of
  dismissed?: Dismissed[];
  problem?: Problem;
}

const HOUR = 60 * 60_000;
const FIRST = 24 * HOUR; // how far back the first check reads
const ARRIVES = 2 * 60_000; // ms in which a check that may have arrived shows in the session, and its reply begins
// When a new session takes over: at this much of its context, or after this many checks, since every check reads the ones
// before it again and half of a large context is a great deal.
const FULL = 0.5, MOST_CHECKS = 4;
const DISMISSED_KEPT = 300;

export interface AssistantSessions {
  /** `wanted`, here and in `tell`, is asked right before anything is written; false writes nothing. */
  start(settings: AssistantSettings, text: string, wanted: () => boolean, trustDirectory?: string): Promise<StartOutcome>;
  /** `lost`: this session takes no message again. */
  tell(session: AssistantSession, text: string, wanted: () => boolean): Promise<{ kind: "sent" } | { kind: "refused" | "unconfirmed"; reason: string; lost?: true }>;
  /** Ends its turn and its process, at once. Throws a phrase when it may go on. */
  stop(session: AssistantSession): Promise<void>;
  /** Ends all that runs of the assistant, known here or not: Codex's own process, and its Claude Code sessions, with the one that has this short id. Throws a phrase when
      one may still run; `known`: something says that one may, so not being able to look is a failure too. */
  end(what: { short?: string; known: boolean }): Promise<void>;
  /** Whether it runs a turn, and how full its context is; undefined when there is no such session. Throws when that cannot be told now. */
  look(session: AssistantSession): Promise<{ turn: boolean; contextUsed?: number } | undefined>;
  /** Whether the message with `check` is in the session, and what it replied, if anything. */
  reply(session: AssistantSession, check: string): Promise<{ arrived: boolean; text?: string }>;
}

export interface AssistantView {
  on: boolean; settings: AssistantSettings;
  session?: Pick<AssistantSession, "agent" | "id">;
  checking?: number; // since when a check runs
  starting?: "now" | "unknown"; // a start under way, or one whose end is not known
  checked?: number; // the last good answer
  recap?: string; items: Finding[];
  problem?: Problem;
}

/** `look` says what the sessions stand at, `changed` tells the screens to read again. */
export function createAssistant({ store, look, hidden, hiddenMark, sessions, changed = () => {} }: { store: Pick<AssistantStore, "read" | "save" | "unreadable">;
  look: () => Promise<Look | undefined>; /** The keys of the projects the user hides now. Throws a phrase when that cannot be told: then nothing is sent or shown. */ hidden: () => Promise<ReadonlySet<Side>>; /** Another value whenever the user hid or showed one. */ hiddenMark: () => unknown; sessions: AssistantSessions; changed?: () => void }) {
  let lookedAt = 0, working: Promise<unknown> = Promise.resolve(), busy = 0, starting = false, halted = false, pauses = 0, failures = 0; // halted: paused, which could not be saved; failures: starts that ended without a session, but for a pause
  const isOn = () => !!store.read().on && !halted && !store.unreadable;
  const settingsOf = (record = store.read()): AssistantSettings => record.settings ?? { agent: "claude", minutes: MINUTES.usual };
  /** Changes the record; an undefined field goes. Throws, with nothing changed, when it cannot be saved. */
  function keep(change: Partial<AssistantRecord>) { store.save({ ...store.read(), ...change }); changed(); }
  const problem = (text: string, more: Partial<Problem> = {}): Problem => ({ text, at: Date.now(), ...more });
  const hiddenNow = () => hidden().catch(() => undefined);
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
    catch (error) { keep({ problem: problem(`The assistant’s session could not be stopped: ${phraseOf(error)}`, { unstopped: true }) }); return false; }
  }
  // Pause may come while a start or a message is under way: what it left running stops then.
  const stopIfOff = async () => { if (!isOn()) await stopAll(); };
  async function stopAll() {
    const { session, starting: unknown, left } = store.read();
    const stopped = !session || await stop(session);
    try { await sessions.end({ short: unknown === undefined ? undefined : left, known: unknown !== undefined }); }
    catch (error) { if (stopped) mayRun(error); return; }
    if (left) keep({ left: undefined });
  }
  const mayRun = (error: unknown) => keep({ problem: problem(`A session of the assistant may still run, because it could not be stopped: ${phraseOf(error)}`, { unstopped: true }) });
  /** Ends a session that takes no more checks; `why` is a phrase. Answers whether a new one may start now. One that never
      replied to a check may only be the first of many, so then the user's press starts the next. */
  async function retire({ id }: AssistantSession, why: string): Promise<boolean> {
    const { session } = store.read();
    if (session?.id !== id || !await stop(session)) return false;
    keep({ session: undefined, check: undefined, ...(session.replied || !isOn() ? {} : { waits: true, problem: problem(`${why}. It had not answered a check, so no new session starts until you press Try again`) }) });
    return !!session.replied && isOn();
  }

  /** Starts the session, once: it is saved first, and one whose end is not known stays saved. */
  async function start(trustDirectory?: string): Promise<StartOutcome> {
    const settings = settingsOf(), { agent, model, effort } = settings, before = pauses;
    keep({ starting: Date.now(), left: undefined, waits: undefined, session: undefined, check: undefined, problem: undefined });
    starting = true;
    const outcome = await sessions.start(settings, START_TEXT, isOn, trustDirectory).catch((error): StartOutcome => ({ kind: "unknown", reason: phraseOf(error) }));
    starting = false;
    if (outcome.kind === "unknown" || (outcome.kind === "refused" && pauses === before)) failures++;
    if (outcome.kind === "started") keep({ starting: undefined, session: { agent, id: outcome.conversationId, startedAt: Date.now(), ...(model ? { model } : {}), ...(effort ? { effort } : {}) } });
    else if (outcome.kind === "refused") keep({ starting: undefined, ...(pauses === before ? { waits: true } : {}), problem: pauses !== before ? undefined : problem(outcome.reason, outcome.trustDirectory ? { trustDirectory: outcome.trustDirectory } : {}) });
    else keep({ left: outcome.short, problem: problem(`It is not known whether the assistant’s session started: ${outcome.reason}`) });
    await stopIfOff();
    return outcome;
  }

  /** Reads what became of the check that was sent. */
  async function settle(session: AssistantSession, check: Check) {
    const now = await sessions.look(session), found = now ? await sessions.reply(session, check.id) : { arrived: false };
    // Pause, or a new session, ended it meanwhile: its answer no longer counts.
    if (store.read().check?.id !== check.id || now?.turn) return;
    if (!now) return void await retire(session, "The assistant’s session is gone");
    const { session: latest = session } = store.read();
    if (found.text === undefined) {
      if (Date.now() - check.at < ARRIVES) return;
      return keep({ check: undefined, problem: problem(found.arrived ? "The assistant ended its turn without an answer"
        : "It is not known whether the last check reached the assistant, so it is not sent again") });
    }
    const answer = readAnswer(found.text, check.id, check.sources, check.sessions);
    if ("bad" in answer) return keep({ check: undefined, session: { ...latest, replied: true }, problem: problem(`The assistant’s last answer was left out: ${answer.bad}`) });
    // Its recap may speak of all the session was ever told of.
    keep({ check: undefined, session: { ...latest, replied: true }, problem: undefined, covered: check.at, answer: { ...answer, at: Date.now(), projects: latest.told ?? [] } });
  }

  const suits = ({ agent, model, effort }: AssistantSession, settings: AssistantSettings) => agent === settings.agent && model === settings.model && effort === settings.effort;

  async function advance() {
    if (!isOn()) return;
    const { check, session } = store.read();
    if (check && session) return settle(session, check);
    if (store.read().starting !== undefined || store.read().waits) return; // only the user's press tries again
    const { last } = store.read(), now = Date.now();
    if (now - Math.max(last?.at ?? 0, lookedAt) < settingsOf().minutes * 60_000) return;
    const stands = session && await sessions.look(session);
    if (stands?.turn) return; // its first turn, or the user asked it something
    if (session && !stands && now - session.startedAt < ARRIVES) return; // its record may take a moment
    const hides = await hiddenNow(); // while that cannot be told, the panel says so
    const seen = hides && await look();
    if (!seen || !isOn()) return;
    lookedAt = now;
    if (!changedSince(last?.mark, seen.mark)) return;
    // What it was told of a project the user hides since is in its context, and may be in its recap.
    const { answer: said } = store.read(), hiding = (keys: Side[] = []) => keys.some((key) => hides.has(key));
    if (said && hiding(said.projects)) {
      const items = said.items.filter(({ about }) => !hiding(about)).map((item) => ({ ...item, text: "" }));
      keep({ answer: { ...said, recap: "", projects: [...new Set(items.flatMap(({ about }) => about))], items } });
    }
    // A choice of the user's never repeats by itself; the other reasons might, one session after another (`retire`).
    const chosen = session && (hiding(session.told) || !suits(session, settingsOf()));
    const over = !session || chosen ? undefined : !stands ? "The assistant’s session is gone" : (stands.contextUsed ?? 0) >= FULL ? "The assistant’s session was half full"
      : (session.checks ?? 0) >= MOST_CHECKS ? `The assistant’s session had ${MOST_CHECKS} checks` : undefined;
    if (!session || chosen || over) {
      if (session && !(over ? await retire(session, over) : await stop(session))) return;
      if (!isOn()) return;
      // The new session gets its check once its first turn is over.
      if ((await start()).kind === "started") lookedAt = 0;
      return;
    }
    const { covered, answer, dismissed = [] } = store.read(), id = randomUUID();
    const facts = await seen.facts(covered ?? now - FIRST);
    const { text, sources } = reportFor({ ...facts, earlier: answer?.items.filter((item) => !isDismissed(item, dismissed)) ?? [], recap: answer?.recap }, id);
    const told = [...new Set([...(session.told ?? []), ...facts.sessions.map(({ project }) => project.key), ...(answer?.projects ?? [])])];
    // The user may have hidden one while the texts were read.
    const mark = hiddenMark(), before = pauses, hidesNow = await hiddenNow();
    if (!hidesNow || told.some((key) => hidesNow.has(key))) return;
    // Between here and the message nothing is waited for, so a pause has either stopped it or stops the session after it.
    if (!isOn()) return;
    keep({ check: { id, at: now, sources, sessions: facts.sessions }, last: { at: now, mark: seen.mark }, session: { ...session, told, checks: (session.checks ?? 0) + 1 } });
    // Hiding a project while the message is on its way calls it off, and so does a pause, also once it is on again.
    const wanted = () => isOn() && pauses === before && hiddenMark() === mark;
    const sent = await sessions.tell(session, text, wanted).catch((error) => ({ kind: "unconfirmed" as const, reason: phraseOf(error) }));
    // Nothing was sent, so what it carried is still to be told. It is tried again after the usual time.
    if (sent.kind === "refused" && store.read().check?.id === id) {
      const why = `The assistant’s check was not sent: ${sent.reason}`;
      keep({ check: undefined, last, session, problem: wanted() ? problem(why) : undefined });
      if ("lost" in sent && sent.lost) {
        await retire(session, why);
        // A copy of it that Claude Code made may run.
        await sessions.end({ known: true }).catch(() => keep({ problem: { ...(store.read().problem ?? problem(why)), unstopped: true } }));
      }
    }
    await stopIfOff();
  }

  return {
    get unavailable() { return store.unreadable ? "The assistant’s record could not be read, so it stays off. Move assistant.json out of this app’s data folder to begin anew." : undefined; },
    get settings() { return settingsOf(); },
    /** What the screen shows: nothing of a project the user hides now. */
    async view(): Promise<AssistantView> {
      let hides: ReadonlySet<Side> = new Set(), blocked: Problem | undefined;
      try { hides = await hidden(); } catch (error) { blocked = problem(phraseOf(error)); }
      const hiding = (keys: Side[]) => !!blocked || keys.some((key) => hides.has(key));
      const record = store.read(), { session, check, answer, dismissed = [], problem: said } = record, shown = said?.unstopped ? said : blocked ?? said;
      return { on: isOn(), settings: settingsOf(record), ...(session ? { session: { agent: session.agent, id: session.id } } : {}), ...(check ? { checking: check.at } : {}),
        ...(record.starting !== undefined ? { starting: starting ? "now" as const : "unknown" as const } : {}), ...(answer ? { checked: answer.at, ...(hiding(answer.projects) ? {} : { recap: answer.recap }) } : {}),
        // What it says in its own words may speak of anything it was told of; a quote is only of its own text.
        items: answer?.items.filter((item) => !hiding(item.about) && !isDismissed(item, dismissed)).map((item) => hiding(answer.projects) ? { ...item, text: "" } : item) ?? [], ...(shown ? { problem: shown } : {}) };
    },
    /** The user's choices. They hold from the next check. */
    set(settings: AssistantSettings) {
      const { problem: said } = store.read();
      keep({ settings, ...(said?.trustDirectory && settings.agent !== settingsOf().agent ? { problem: undefined } : {}) }); // only Claude Code asks for trust
    },
    /** The user turns it on, or presses to try a start again. Answers how a start it needed ended. */
    async on(trustDirectory?: string): Promise<StartOutcome | undefined> {
      const failed = failures;
      keep({ on: true, problem: undefined, waits: undefined });
      halted = false;
      return inTurn(async () => {
        const { session, starting: unknown, left } = store.read();
        // A start that was under way at the press ended without a session: only a press made after that tries again.
        if (!isOn() || failures !== failed) return;
        lookedAt = 0;
        if (session && suits(session, settingsOf())) return;
        if (session && !await stop(session)) return;
        // What an unknown start left would run beside the new one. The press tries again also when it cannot be ended.
        let leftover: unknown;
        if (unknown !== undefined) await sessions.end({ short: left, known: true }).catch((error) => { leftover = error; });
        if (!isOn()) return;
        const outcome = await start(trustDirectory);
        if (leftover && outcome.kind === "started" && isOn()) mayRun(leftover);
        return outcome;
      });
    },
    /** The user's pause: nothing more is sent, and what runs stops now, also when it cannot be saved, which it then
        throws. What a check under way carried goes with the next, which comes once it is on again, change or not. */
    async pause() {
      const { check, last } = store.read();
      halted = true;
      pauses++;
      try { keep({ on: false, check: undefined, last: check ? undefined : last, problem: undefined }); }
      finally { await stopAll(); }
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
