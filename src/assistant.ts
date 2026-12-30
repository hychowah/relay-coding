// The page assistant: one session without tools that now and then reads what the user's sessions wrote, and says what
// they are and what needs the user (assistant-notes.ts keeps that). This file decides when it runs and keeps the one record of it; it knows no agent and starts,
// tells and stops it only through `sessions`. It is off until the user turns it on. A start and a check are each saved
// before they are made. One whose outcome is not known is never made again: a start waits for the user's press, and
// what a lost check carried goes with the next one. A question of the user's (assistant-talk.ts) goes the same way, before a
// check that is due, and a lost one is the user's to ask again. Its answer is text: only the user's press sends words of it.
import { randomUUID } from "node:crypto";
import type { Side } from "./mailbox-log.ts";
import { phraseOf, type StartOutcome } from "./config.ts";
import type { Look } from "./assistant-facts.ts";
import { answered, calledOff, dueIn, NO_NOTES, sent as noted, shownOf, toldIn, without, type Notes, type ShownNotes } from "./assistant-notes.ts";
import { readAnswer, reportFor, sameWords, type Carried, type Quoted } from "./assistant-report.ts";
import { START_TEXT } from "./assistant-writing.ts";
import { questionFor, readTalk, shownTurn, TURNS_KEPT, type ShownTurn, type Turn } from "./assistant-talk.ts";
import type { AssistantStore } from "./store.ts";

export const ASSISTANT_AGENTS = ["claude", "codex"] as const; // those whose sessions were seen to run without tools
export type AssistantAgent = typeof ASSISTANT_AGENTS[number];
export interface AssistantSettings { agent: AssistantAgent; model?: string; effort?: string; minutes: number }
export const MINUTES = { usual: 5, most: 1440 };
/** For someone who never chose a model: explaining well needs more than the smallest one. */
export const USUAL: AssistantSettings = { agent: "claude", model: "sonnet", minutes: MINUTES.usual };
/** Its session, with the choices it was started with. */
export interface AssistantSession { agent: AssistantAgent; id: string; startedAt: number; model?: string; effort?: string;
  checks?: number; // that were sent, or may have been, with the user's questions
  replied?: true; // to a check or a question, so another session may follow it without the user
  told?: Side[]; // every project a check or question of its spoke of: they stay in its context
}
/** A check that was sent, or may have been. `question`: it is the user's question with this id. */
interface Check { id: string; at: number; carried: Carried; question?: true }
/** `unstopped`: a session of its own may still run, because a stop failed. `passing`: one check brought nothing, and the next goes on. */
interface Problem { text: string; at: number; trustDirectory?: string; unstopped?: true; passing?: true }
export interface AssistantRecord {
  on?: boolean;
  settings?: AssistantSettings;
  session?: AssistantSession;
  starting?: number; // when a start began that has not ended as far as this app knows
  left?: string; // the short id of what that start may have left running, when Claude Code named one
  waits?: true; // no session starts by itself: the last start was refused, or its session ended before it replied to a check
  check?: Check;
  last?: number; // when the newest check was sent, or may have been
  answered?: number; // when the last good answer came
  notes: Notes;
  dismissed?: Quoted[]; // what the user dismissed or answered, by the words it was about
  problem?: Problem;
  turns?: Turn[]; // what the user asked, the newest last
}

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
  /** Why the agent cannot be used without tools here now, by what is known without starting it: the version this app was not checked with, or none that could be read. */
  unfit(agent: AssistantAgent): Promise<{ version?: string } | undefined>;
}

export interface AssistantView {
  on: boolean; settings: AssistantSettings;
  session?: Pick<AssistantSession, "agent" | "id">;
  checking?: number; // since when a check runs
  starting?: "now" | "unknown"; // a start under way, or one whose end is not known
  checked?: number; // the last good answer
  summary?: string;
  problem?: Problem;
  talk: ShownTurn[];
  unfit?: { version?: string; other?: Pick<AssistantSettings, "agent" | "model"> }; // with a problem, when its agent cannot run now; `other` can, with its usual model
}

/** `look` says what the sessions stand at, `changed` tells the screens to read again. */
export function createAssistant({ store, look, hidden, hiddenMark, sessions, changed = () => {} }: { store: Pick<AssistantStore, "read" | "save" | "unreadable">;
  look: () => Promise<Look | undefined>; /** The keys of the projects the user hides now. Throws a phrase when that cannot be told: then nothing is sent or shown. */ hidden: () => Promise<ReadonlySet<Side>>; /** Another value whenever the user hid or showed one. */ hiddenMark: () => unknown; sessions: AssistantSessions; changed?: () => void }) {
  const sending = new Set<string>(); // the questions whose message is on its way to a session
  let lookedAt = 0, working: Promise<unknown> = Promise.resolve(), busy = 0, starting = false, halted = false, pressed = false, pauses = 0, failures = 0; // pressed: the user wants a check now; halted: paused, which could not be saved; failures: starts that ended without a session, but for a pause
  const isOn = () => !!store.read().on && !halted && !store.unreadable;
  const settingsOf = (record = store.read()): AssistantSettings => record.settings ?? USUAL;
  /** Changes the record; an undefined field goes. Throws, with nothing changed, when it cannot be saved. */
  function keep(change: Partial<AssistantRecord>) { store.save({ ...store.read(), ...change }); changed(); }
  /** The questions with this one changed. */
  const turnsWith = (id: string, change: Partial<Turn>) => (store.read().turns ?? []).map((turn) => turn.id === id ? { ...turn, ...change } : turn);
  const waiting = () => store.read().turns?.find(({ waits }) => waits);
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
      if (check.question) return keep({ check: undefined, turns: turnsWith(check.id, { failed: found.arrived ? "The assistant ended its turn without an answer" : "It is not known whether the question reached the assistant, so it is not sent again" }) });
      return keep({ check: undefined, problem: problem(found.arrived ? "The assistant ended its turn without an answer"
        : "It is not known whether the last check reached the assistant, so it is not sent again", { passing: true }) });
    }
    if (check.question) {
      const talk = readTalk(found.text, check.id, check.carried);
      return keep({ check: undefined, session: { ...latest, replied: true }, turns: turnsWith(check.id, "bad" in talk ? { failed: `The assistant’s answer was left out: ${talk.bad}` } : { answer: talk, told: latest.told ?? [] }) });
    }
    const answer = readAnswer(found.text, check.id, check.carried);
    if ("bad" in answer) return keep({ check: undefined, session: { ...latest, replied: true }, problem: problem(`The assistant’s last answer was left out: ${answer.bad}`, { passing: true }) });
    // Its words may speak of all the session was ever told of.
    keep({ check: undefined, session: { ...latest, replied: true }, problem: undefined, answered: Date.now(), notes: answered(store.read().notes, answer, check.carried, check.at, latest.told ?? []) });
  }

  const suits = ({ agent, model, effort }: AssistantSession, settings: AssistantSettings) => agent === settings.agent && model === settings.model && effort === settings.effort;

  /** Answers whether there was nothing to tell. */
  async function advance(): Promise<boolean | void> {
    if (!isOn()) return;
    const { check, session } = store.read();
    if (check && session) return settle(session, check);
    if (store.read().starting !== undefined || store.read().waits) return; // only the user's press tries again
    const { last } = store.read(), now = Date.now(), asked = waiting(), before = pauses;
    if (!asked && !pressed && now - Math.max(last ?? 0, lookedAt) < settingsOf().minutes * 60_000) return;
    const stands = session && await sessions.look(session);
    if (stands?.turn) return; // its first turn, or the user asked it something
    if (session && !stands && now - session.startedAt < ARRIVES) return; // its record may take a moment
    const hides = await hiddenNow(); // while that cannot be told, the panel says so
    const seen = hides && await look();
    if (!seen || !isOn()) return;
    if (!asked) lookedAt = now;
    // What was written by one that was told of a project the user hides now counts for nothing, so its sessions are told anew.
    const { notes: all, dismissed = [] } = store.read(), notes = without(all, hides), hiding = (keys: Side[] = []) => keys.some((key) => hides.has(key));
    const { fresh, owed } = dueIn(notes, seen.now), due = [...fresh, ...owed];
    if (!asked && !(pressed ? due : fresh).length) { pressed = false; return true; }
    // A choice of the user's never repeats by itself; the other reasons might, one session after another (`retire`).
    const chosen = session && (hiding(session.told) || !suits(session, settingsOf()));
    const over = !session || chosen ? undefined : !stands ? "The assistant’s session is gone" : (stands.contextUsed ?? 0) >= FULL ? "The assistant’s session was half full"
      : !asked && (session.checks ?? 0) >= MOST_CHECKS ? `The assistant’s session had ${MOST_CHECKS} checks` : undefined;
    if (!session || chosen || over) {
      if (session && !(over ? await retire(session, over) : await stop(session))) return;
      if (!isOn()) return;
      // The new session gets its check once its first turn is over.
      if ((await start()).kind === "started") lookedAt = 0;
      return;
    }
    const id = asked?.id ?? randomUUID(), standing = { ...notes, found: notes.found.filter((one) => !dismissed.some((quoted) => sameWords(quoted, one))) };
    if (asked?.about && !seen.now.has(asked.about)) return keep({ turns: turnsWith(id, { waits: undefined, failed: "That session is not on the graph now" }) });
    const earlier = asked ? (store.read().turns ?? []).filter((turn) => turn.answer && !hiding(turn.told)) : [];
    const { facts, projects } = asked ? await seen.facts(...toAsk(asked, seen.now, standing)) : await seen.facts(due, standing), { text, carried } = asked ? questionFor(facts, asked, earlier) : reportFor(facts, id);
    const told = [...new Set([...(session.told ?? []), ...projects, ...toldIn(standing), ...earlier.flatMap((turn) => turn.told)])];
    // The user may have hidden one while the texts were read.
    const mark = hiddenMark(), hidesNow = await hiddenNow();
    if (!hidesNow || told.some((key) => hidesNow.has(key))) return;
    // Between here and the message nothing is waited for, so a pause has either stopped it or stops the session after it.
    if (!isOn() || pauses !== before) return;
    const asking = { session: { ...session, told, checks: (session.checks ?? 0) + 1 } };
    if (asked) keep({ check: { id, at: now, carried, question: true }, turns: turnsWith(id, { waits: undefined, told }), ...asking });
    else { pressed = false; keep({ check: { id, at: now, carried }, last: now, notes: noted(standing, carried, seen.now, now), ...asking }); }
    // Hiding a project while the message is on its way calls it off, and so does a pause, also once it is on again.
    const wanted = () => isOn() && pauses === before && hiddenMark() === mark;
    const sent = await sessions.tell(session, text, wanted).catch((error) => ({ kind: "unconfirmed" as const, reason: phraseOf(error) }));
    // Nothing was sent, so what it carried is still to be told. It is tried again after the usual time.
    if (sent.kind === "refused" && store.read().check?.id === id) {
      const why = `The assistant’s ${asked ? "question" : "check"} was not sent: ${sent.reason}`;
      // One that only a hidden project called off goes anew, without that project.
      if (asked) keep({ check: undefined, session, turns: turnsWith(id, wanted() ? { failed: why } : { waits: true, told: asked.told }) });
      else keep({ check: undefined, last, notes: all, session, problem: wanted() ? problem(why) : undefined });
      if ("lost" in sent && sent.lost) {
        await retire(session, why);
        // A copy of it that Claude Code made may run.
        await sessions.end({ known: true }).catch(() => keep({ problem: { ...(store.read().problem ?? problem(why)), unstopped: true } }));
      }
    }
    await stopIfOff();
  }

  /** The sessions a question is told of, those with a decision first, and the notes for it. Of the one it is about, also what an earlier check read. */
  function toAsk({ about }: Turn, now: Look["now"], notes: Notes): [Side[], Notes] {
    if (about) return [[about], { ...notes, sessions: { ...notes.sessions, ...(notes.sessions[about] ? { [about]: { ...notes.sessions[about], at: undefined } } : {}) } }];
    return [[...now.keys()].sort((a, b) => Number(now.get(b)!.decisions.length > 0) - Number(now.get(a)!.decisions.length > 0)), notes];
  }

  return {
    get unavailable() { return store.unreadable ? "The assistant’s record could not be read, so it stays off. Move assistant.json out of this app’s data folder to begin anew." : undefined; },
    get settings() { return settingsOf(); },
    get isOn() { return isOn(); },
    /** What the screen shows: nothing of a project the user hides now. */
    async view(): Promise<AssistantView> {
      let hides: ReadonlySet<Side> | undefined, blocked: Problem | undefined;
      try { hides = await hidden(); } catch (error) { blocked = problem(phraseOf(error)); }
      const record = store.read(), { session, check, problem: said, turns = [] } = record, shown = said?.unstopped ? said : blocked ?? said, settings = settingsOf(record), { summary } = hides ? without(record.notes, hides) : NO_NOTES;
      const unfit = isOn() && shown ? await sessions.unfit(settings.agent) : undefined, others = unfit ? ASSISTANT_AGENTS.filter((agent) => agent !== settings.agent) : [];
      let other: AssistantAgent | undefined;
      for (const agent of others) if (!other && !await sessions.unfit(agent)) other = agent;
      return { on: isOn(), settings, ...(session ? { session: { agent: session.agent, id: session.id } } : {}), ...(check && !check.question ? { checking: check.at } : {}),
        ...(record.starting !== undefined ? { starting: starting ? "now" as const : "unknown" as const } : {}), ...(record.answered ? { checked: record.answered } : {}), ...(summary ? { summary: summary.text } : {}),
        talk: hides ? turns.filter(({ told }) => !told.some((key) => hides.has(key))).map((turn) => shownTurn(turn, check?.id, sending)) : [],
        ...(shown ? { problem: shown } : {}), ...(unfit ? { unfit: { ...unfit, ...(other ? { other: { agent: other, ...(other === USUAL.agent ? { model: USUAL.model } : {}) } } : {}) } } : {}) };
    },
    /** What For you shows of what it said: nothing written by one that knew of a project the user hides now. */
    async notes(): Promise<ShownNotes> {
      const hides = await hiddenNow(), { notes, dismissed = [], problem } = store.read();
      return { ...(isOn() ? { on: true as const } : {}), ...(isOn() && (!problem || problem.passing) ? { current: true as const } : {}), ...shownOf(hides ? without(notes, hides) : NO_NOTES, dismissed) };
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
      const { check: under, last, notes, turns } = store.read(), check = under?.question ? undefined : under;
      halted = true;
      pressed = false;
      pauses++;
      try { keep({ on: false, check: undefined, last: check ? undefined : last, problem: undefined, ...(turns ? { turns: turns.map((turn) => turn.waits || turn.id === under?.id ? { ...turn, waits: undefined, failed: "You paused the assistant before it answered" } : turn) } : {}), ...(check ? { notes: calledOff(notes, check.carried) } : {}) }); }
      finally { await stopAll(); }
    },
    /** The user dismissed or answered what these words are about: it does not come back, also not with a later check. Throws when that cannot be saved. */
    settle(matters: Quoted[]) {
      keep({ dismissed: [...store.read().dismissed ?? [], ...matters.map(({ source, quote }) => ({ source, quote }))].slice(-DISMISSED_KEPT) });
    },
    /** The user wants a check now, whatever the time and also of what an earlier one brought no answer on. `nothing`: no session has
        anything new. `soon`: something is still in the way, such as its first turn; the timer sends the check after it. */
    async checkNow(): Promise<"nothing" | "running" | "soon" | void> {
      const { check } = store.read();
      if (check && !check.question) return "running";
      pressed = true;
      if (await inTurn(advance)) return "nothing";
      if (pressed) return "soon";
    },
    /** Whether a question waits for its answer. */
    get asking() { return isOn() && (!!waiting() || !!store.read().check?.question); },
    /** The user asks something, about one session or all. It goes once a check under way has ended: one question at a time. Throws when it cannot be saved. */
    ask(question: string, about?: { key: Side; project: Side }): "off" | "busy" | void {
      if (!isOn()) return "off";
      if (this.asking) return "busy";
      keep({ turns: [...store.read().turns ?? [], { id: randomUUID(), at: Date.now(), question, waits: true as const, told: about ? [about.project] : [], ...(about ? { about: about.key } : {}) }].slice(-TURNS_KEPT) });
    },
    /** Lets the message an answer offered go to its session, once from all pages: saved before `send`, which answers what
        became of it; undefined when nothing went. Answers `gone` when there is none to send any more, or it is another session's.
        `went`: who gets it in place of that session. */
    async sendMessage<T>(id: string, { agent, id: to }: { agent: string; id: string }, send: () => Promise<{ how?: "sent" | "unknown"; sent: T }>, went?: string): Promise<{ sent: T } | { refused: "gone" }> {
      const hides = await hiddenNow(), turn = store.read().turns?.find((one) => one.id === id), message = turn?.answer?.message;
      if (!message || !hides || turn.sent || turn.told.some((key) => hides.has(key)) || message.conversation.agent !== agent || message.conversation.id !== to) return { refused: "gone" };
      keep({ turns: turnsWith(id, { sent: "sending", went }) });
      sending.add(id);
      let how: "sent" | "unknown" | undefined = "unknown";
      try {
        const { sent, how: ended } = await send();
        how = ended;
        return { sent };
      } finally {
        sending.delete(id);
        // Unsaved, it counts as one whose outcome is not known.
        try { keep({ turns: turnsWith(id, { sent: how }) }); } catch { changed(); }
      }
    },
    /** The user does not want that message. */
    dropMessage(id: string): boolean {
      const turn = store.read().turns?.find((one) => one.id === id);
      if (!turn?.answer?.message || turn.sent) return false;
      keep({ turns: turnsWith(id, { sent: "dropped" }) });
      return true;
    },
    /** What the server's timer calls. While something is still under way, it does nothing. */
    async check() {
      if (busy) return;
      await inTurn(advance).catch((error) => { console.warn(`The assistant's check failed: ${phraseOf(error)}`); });
    },
  };
}
