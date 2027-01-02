// A project's orchestrator: starting one, and handing its role over to a new session, by the user's press or by itself.
// Both are one thing here, a takeover: a session is to become the orchestrator, in place of another or of none. A project
// has at most one, saved, and this file holds every rule of it. `next` reads the record and what the mailbox and the
// sessions say now, and answers what follows, so a restart, a late answer and a lost one need no rule of their own:
//
// 1. The next step is saved before its action. Only a refusal, which says that nothing happened, takes it back. So a
//    crash, a lost answer and an unclear one leave the same record, and nothing is done twice. One takeover never starts
//    a second session.
// 2. An action that did not work waits for the user. Nothing repeats itself.
// 3. Whether the app may act is worked out before each action, never kept: the user pressed for the whole takeover, or
//    automatic is on and the saved mode asks for approvals.
// 4. A time limit only changes what the user is offered. A release or a claim after it still counts.
//
// The mailbox alone says who holds the role, and the app never writes it: it asks sessions to release or claim. What is
// not known moves nothing. This module knows no agent: server.ts gives it what it may do to sessions.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UUID, phraseOf, type Agent, type StartOutcome } from "./config.ts";
import type { ConversationNow } from "./agent-conversations.ts";
import type { Role, Side } from "./mailbox-log.ts";
import type { OrchestratorStore } from "./store.ts";

/** What a project's new orchestrators start with. `model` and `effort` as the form names them; none is the agent's own. */
export interface OrchestratorChoices { agent: Agent; model?: string; effort?: string; permissionMode: string; message: string }

/**
 * `waiting`: nothing was sent; the old session is still at something. `asked`: the request to hand over went out, or may have.
 * `ready`: the new session may start, and none has. `claiming`: a start went out, or may have.
 * `stopping`: the new session holds the role, and the old one is left to stop.
 * `keeping`: the handover is off, and the old session was told to keep the role or take it back.
 * `ended`: another session has the role, so nothing more is done here; the user has still to see it.
 */
export const STEPS = ["waiting", "asked", "ready", "claiming", "stopping", "keeping", "ended"] as const;
export type Step = typeof STEPS[number];

export interface Takeover {
  id: string;
  by: "user" | "auto"; // whose word the whole takeover rests on
  from?: Side; // the orchestrator it replaces; none for a first start
  folder?: string; // where that one works, and the new one starts
  step: Step;
  at: number; // when the step began, or the user last had it repeated (ms)
  rev: number; // rises with each saved change, so a press names exactly what the user saw
  fresh?: true; // Start fresh: the new session replaces the old one, which did not release the role
  session?: Side; // the new session, only once its start was confirmed
  askNow?: true; // the user said not to wait for a review, or for their answer to its last reply
  tried?: true; // the stop of the old session went out
  problem?: string; // why the last action did not work, a phrase as StartOutcome's reasons are
  trustDirectory?: string; // the folder the user would have to trust for the start
}

/** What the lifecycle may do to sessions. Each call acts at most once, and none throws but `look`, `stop` and `stopIdle`. */
export interface OrchestratorSessions {
  /** Reads one, starting nothing. Undefined when it has no transcript here; throws when that cannot be told now. */
  look(session: Side): Promise<ConversationNow | undefined>;
  /** Whether a session with these choices can start for the project now, in `folder` while that is one of its worktrees,
      else in its main one: `refused` with the reason, or the start itself, which looks up nothing more of this app's. Starts no session; for OpenCode it may start this app's server. */
  prepare(project: string, folder: string | undefined, choices: OrchestratorChoices): Promise<{ refused: string } | { start(text: string, trustDirectory?: string): Promise<StartOutcome> }>;
  /** Sends one message, first waking a session that sleeps. `refused`: it has nothing of it. `unconfirmed`: it may have,
      or the message waits in this app's own queue, which a restart clears. */
  tell(session: Side, text: string): Promise<{ kind: "sent" } | { kind: "refused" | "unconfirmed"; reason: string }>;
  stop(session: Side): Promise<void>;
  /** Stops one unless it is in a turn by now, as the agent says at that moment. */
  stopIdle(session: Side): Promise<"stopped" | "working">;
}

const FULL = .8; // how full its context is when automatic hands an orchestrator over
const MINUTE = 60_000;
const LATE: Record<Step, number> = { waiting: 10 * MINUTE, asked: 10 * MINUTE, ready: Infinity, claiming: 5 * MINUTE, stopping: 5 * MINUTE, keeping: 10 * MINUTE, ended: Infinity };
const KEPT = MINUTE; // how long the old session must have held the role after it was told to keep it
const CONTEXT_EVERY = MINUTE; // how often automatic reads how full an orchestrator is

const CLAIM = "Call claim_orchestrator for this repository, then read_open_messages.";
const REPLACE = "Call claim_orchestrator for this repository with replace set to true, because the user asked for it, then read_open_messages.";
/** Every text the app sends of its own, which the screen shows. `claim` and `replace` follow the user's start message. */
export const TEXTS = {
  message: "You are the orchestrator for this repository.",
  claim: CLAIM, replace: REPLACE,
  request: "Please hand over your role as this repository's orchestrator to a new session. Write down what it must know: the merge order, "
    + "held merges, what the user decided, and what you learned that is not written anywhere. Finish or stop what still runs in the background, because this session is stopped once the new "
    + "one has the role. If you have open questions to the user, include "
    + "them and close them with close_question. Then call release_orchestrator with that text and end your turn. If you do not have that tool, "
    + "say so and end your turn.",
  keep: "The handover is off. You stay this repository's orchestrator. If you already called release_orchestrator, call claim_orchestrator "
    + "again, then read_open_messages.",
  // A line for each session follows (quiet-sessions.ts).
  quiet: "These sessions of your project are quiet with work open. For each one, write to it if it should go on, or send it wait with resume "
    + "false if it may rest. If one is your own, deal with the messages you owe. If the user must do something, ask with ask_user. Without an "
    + "answer in two hours, the app asks the user.",
};
/** What of a received text this app wrote, if any: all of it, or what it `added` under the user's own start message (`words`). */
export function appText(text: string): { words?: undefined } | { words: string; added: string } | undefined {
  const said = text.trim(), { request, keep, claim, replace, quiet } = TEXTS;
  if ([request, keep, claim, replace].includes(said) || said.startsWith(`${quiet}\n`)) return {};
  const added = [claim, replace].find((line) => said.endsWith(`\n\n${line}`));
  return added === undefined ? undefined : { words: said.slice(0, -added.length).trim(), added };
}

/** What a takeover's next step rests on. `old`: the session it replaces, read only in the steps that need it; undefined
    when that cannot be told, or while it was not `looked` at yet. `reviewing`: whether the old session has a change in review, undefined likewise. */
interface Facts { now: number; role: Role; looked: boolean; old?: ConversationNow; reviewing?: boolean; auto: boolean; skipsApprovals: boolean }

// The mode matters only for a start still to come.
const permitted = ({ by, step }: Takeover, { auto, skipsApprovals }: Facts) => by === "user" || (auto && (!skipsApprovals || step === "stopping"));
const late = ({ step, at }: Takeover, now: number) => now - at >= LATE[step];

type WaitReason = "mailbox" | "role-missing" | "ended" | "session-unknown" | "turn" | "prompt" | "reply" | "review" | "review-unknown"
  | "automatic-off" | "permission-mode" | "problem" | "release" | "claim" | "holder" | "stop-attempted" | "keep";

/** `end`: the takeover goes. `done`: its session has the role. `kept`: it came to nothing, so automatic leaves the old session alone.
    `dropped`: automatic has no more reason for it, and nothing of it failed. */
type Next = { kind: "wait"; reason: WaitReason } | { kind: "step"; step: Step } | { kind: "act"; act: "ask" | "start" | "stop" } | { kind: "end"; how: "done" | "kept" | "dropped" };

/** What follows for a takeover, without the user. */
function next(takeover: Takeover, facts: Facts): Next {
  const { step, from, session, fresh, problem } = takeover, { role, old, now } = facts;
  const holder = role.kind === "held" ? role.by : undefined;
  const wait = (reason: WaitReason): Next => ({ kind: "wait", reason });
  const act = (act: "ask" | "start" | "stop"): Next => !permitted(takeover, facts) ? wait(facts.auto ? "permission-mode" : "automatic-off")
    : problem ? wait("problem") : { kind: "act", act };
  if (role.kind === "unreadable") return wait("mailbox");
  if (step === "ended") return wait("ended");
  // Nobody ever held it: true for a first start. Else the mailbox lost what it knew, which is no release.
  if (role.kind === "never" && from) return wait("role-missing");
  if (holder && holder !== from && (holder !== session || step === "keeping")) return from || session ? { kind: "step", step: "ended" } : { kind: "end", how: "done" };
  switch (step) {
    case "waiting":
      if (!holder) return { kind: "step", step: "ready" };
      if (takeover.by === "auto" && (!facts.auto || (old?.contextUsed !== undefined && old.contextUsed < FULL))) return { kind: "end", how: problem ? "kept" : "dropped" };
      if (!old) return wait("session-unknown");
      if (old.runs === "turn") return wait(old.needsUser ? "prompt" : "turn");
      if (!takeover.askNow && old.needsUser) return wait("reply");
      if (!takeover.askNow && facts.reviewing !== false) return wait(facts.reviewing ? "review" : "review-unknown");
      return act("ask");
    case "asked": return holder ? wait("release") : { kind: "step", step: "ready" };
    case "ready": return holder && !fresh ? { kind: "step", step: "ended" } : act("start");
    case "claiming":
      if (session && holder === session) return from ? { kind: "step", step: "stopping" } : { kind: "end", how: "done" };
      return holder && !fresh ? { kind: "step", step: "ended" } : wait("claim");
    case "stopping":
      if (holder === from) return { kind: "step", step: "ended" };
      if (!holder) return wait("holder");
      if (!old) return wait("session-unknown");
      if (old.runs === "nothing") return { kind: "end", how: "done" };
      if (old.runs === "turn") return wait(old.needsUser ? "prompt" : "turn");
      return takeover.tried ? wait("stop-attempted") : act("stop");
    case "keeping":
      if (holder !== from || now - takeover.at < KEPT) return wait("keep");
      if (!old) return wait("session-unknown");
      return old.runs === "turn" ? wait(old.needsUser ? "prompt" : "turn") : { kind: "end", how: "kept" };
  }
}

/**
 * What the user can press. `continue` gives their word for the whole takeover; every other press allows that one action.
 * `cancel`: the handover is off; `ask-now`: not to wait for the review, or for their answer to a reply that asks; `retry`: the step's own action once more;
 * `fresh`: start without a handover; `remind`: ask the new session to claim the role; `give-back`: ask the old one to
 * take it back; `stop`: stop the old session; `leave`: the app does nothing more; `dismiss`: seen.
 */
export const OFFERS = ["cancel", "ask-now", "continue", "retry", "fresh", "remind", "give-back", "stop", "leave", "dismiss"] as const;
export type Offer = typeof OFFERS[number];

/** Whether a press leads to a new session. Once the handover is off, `retry` only repeats the message about that. */
export const startsOne = (action: Offer, { step }: Pick<Takeover, "step">) => action === "continue" || action === "fresh" || (action === "retry" && step !== "keeping");

/** What is offered now: the one rule for what the screen draws and what a press may do. */
function offers(takeover: Takeover, facts: Facts): Offer[] {
  const { step, from, session, problem } = takeover, { role, old } = facts;
  const holder = role.kind === "held" ? role.by : undefined, passed = late(takeover, facts.now), allowed = permitted(takeover, facts);
  // Without the mailbox nobody can say what an action would meet; only looking away is safe.
  if (role.kind === "unreadable" || (role.kind === "never" && from)) return ["leave"];
  switch (step) {
    case "waiting": return [...(!allowed ? ["continue" as const] : problem ? ["retry" as const] : []),
      ...(allowed && !problem && !takeover.askNow && old && old.runs !== "turn" && (old.needsUser || facts.reviewing) ? ["ask-now" as const] : []),
      // A turn that a dead process left open never ends, and nobody can tell it from a long one but the user. So with a session that cannot be read.
      ...(passed && (old ? old.runs === "turn" : facts.looked) ? ["fresh" as const] : []), "cancel"];
    case "asked": return holder !== from ? [] : [...(passed || problem ? ["retry" as const, "fresh" as const] : []), "cancel"];
    case "ready": return !allowed && !problem ? ["continue", "give-back"] : problem ? ["retry", from ? "give-back" : "dismiss",
      // A refused Start fresh: the old session kept the role, and may never have been asked, so it need not hear of it.
      ...(from && holder === from ? ["leave" as const] : [])] : [];
    case "claiming": return passed || problem ? [...(session ? ["remind" as const] : []), ...(from ? ["give-back" as const] : []), "leave"] : [];
    case "stopping": return !allowed || takeover.tried || passed ? [...(holder === session ? ["stop" as const] : []), "leave"] : [];
    case "keeping": return passed || problem ? ["retry", "leave"] : [];
    case "ended": return from && holder && holder !== from ? ["stop", "leave"] : ["dismiss"];
  }
}

/** A takeover as the screen shows it. `needsUser`: it goes no further without them. A long turn is normal, so what is offered for one asks nothing of them. */
export interface TakeoverView {
  id: string; rev: number; step: Step; by: "user" | "auto"; at: number; from?: Side; session?: Side; fresh?: true; holder?: Side;
  problem?: string; trustDirectory?: string;
  late: boolean; reviewing: boolean; oldBusy: "working" | "asking" | "unknown" | null; // `unknown`: it has to be known now, and cannot be read
  /** Why the app may not go on by itself: automatic was turned off, or the saved mode skips approvals. */
  paused?: "off" | "mode";
  unknown?: true; // the mailbox cannot say who holds the role
  offers: Offer[]; needsUser: boolean;
}

function viewOf(takeover: Takeover, facts: Facts): TakeoverView {
  const { id, rev, step, by, at, from, session, fresh, problem, trustDirectory } = takeover, { role, old } = facts, offered = offers(takeover, facts);
  const unknown = role.kind === "unreadable" || (role.kind === "never" && !!from);
  return { id, rev, step, by, at, late: late(takeover, facts.now), reviewing: !!facts.reviewing, oldBusy: old?.needsUser ? "asking" : old?.runs === "turn" ? "working" : !old && facts.looked && from && step === "waiting" ? "unknown" : null,
    offers: offered, needsUser: offered.some((offer) => offer !== "cancel" && offer !== "ask-now" && !(offer === "fresh" && step === "waiting")) && !unknown,
    ...(from ? { from } : {}), ...(session ? { session } : {}), ...(fresh ? { fresh } : {}), ...(role.kind === "held" ? { holder: role.by } : {}),
    ...(problem ? { problem: `${problem}.` } : {}), ...(trustDirectory ? { trustDirectory } : {}), ...(unknown ? { unknown: true as const } : {}),
    ...(permitted(takeover, facts) || !["waiting", "ready", "stopping"].includes(step) ? {} : { paused: facts.auto ? "mode" as const : "off" as const }) };
}

/** Why nothing was done: `stale`, what the user saw is no longer so; `unavailable`, nothing can be told or saved now. */
export type Refusal = { refused: string; why: "stale" | "unavailable" };
const STALE: Refusal = { refused: "This has changed meanwhile. Look at it again.", why: "stale" };
const OTHER_MODE: Refusal = { refused: "The saved permission mode has changed meanwhile. Look at it again.", why: "stale" };
const UNREADABLE: Refusal = { refused: "The saved handovers could not be read (orchestrators.json in the data folder), so the app starts and stops no orchestrator.", why: "unavailable" };
const NO_MAILBOX: Refusal = { refused: "The coding mailbox could not be read just now. Try again.", why: "unavailable" };

/** File errors include paths in their messages. Keep only a short code or the error's class, never its mutable name. */
function errorLabel(cause: unknown): string {
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(code)) return code;
  const name = cause instanceof Error ? cause.constructor?.name : undefined;
  return typeof name === "string" && /^[A-Z][A-Za-z0-9]{0,31}$/.test(name) ? name : "Error";
}

/**
 * The orchestrators this app starts and hands over. `check` moves everything that can move on by itself; the server
 * calls it from a timer, and nothing here waits for a screen. What concerns one project runs one after another.
 */
export function createOrchestrators({ store, mailbox, sessions, reviewing, defaults, skipsApprovals }: {
  store: OrchestratorStore; sessions: OrchestratorSessions;
  mailbox: { role(project: string): Role };
  /** Whether `lead` has a change in review; undefined when nobody can say now. */
  reviewing: (lead: Side) => boolean | undefined;
  /** The choices of a project the user has saved none for. */
  defaults: (project: string) => Promise<OrchestratorChoices | undefined>;
  skipsApprovals: (choices: OrchestratorChoices) => boolean;
}) {
  const turns = new Map<string, Promise<unknown>>(), contextRead = new Map<string, number>(), checking = new Set<string>();
  const seen = new Map<string, Pick<Facts, "old" | "reviewing">>(); // the last look, so a page's read starts none
  const observations = new Map<string, string>();

  /** Log a wait once, again when it runs late, and once after a restart. A postponed stop can change
      the saved revision on every check. No path, message or error text belongs in the journal. */
  function record(takeover: Takeover | undefined, action: Offer | "handover" | "check" | "step" | "prepare" | "ask" | "start" | "keep" | "end",
    outcome: "accepted" | "saved" | "waiting" | "sent" | "unconfirmed" | "started" | "unknown" | "refused" | "stopped" | "idle" | "failed" | "done" | "kept" | "dropped",
    reason?: WaitReason | Refusal["why"] | "turn-began" | "exception" | "changed", cause?: unknown) {
    try {
      const at = Date.now(), id = takeover && UUID.test(takeover.id) ? takeover.id : undefined;
      const error = reason === "exception" ? errorLabel(cause) : undefined;
      const overdue = takeover && late(takeover, at);
      if (takeover && (outcome === "waiting" || action === "check" || reason === "changed")) {
        const key = [takeover.step, action, outcome, reason, error, overdue, !!takeover.problem].join();
        if (observations.get(takeover.id) === key) return;
        observations.set(takeover.id, key);
      } else if (takeover) observations.delete(takeover.id);
      console.info(JSON.stringify({ event: "orchestrator", at: new Date(at).toISOString(), id, rev: takeover?.rev,
        by: takeover?.by, step: takeover?.step, action, outcome, reason, error, late: overdue, problem: !!takeover?.problem }));
    } catch { /* A log failure must never change what is sent, started or stopped. */ }
  }

  function inTurn<T>(project: string, work: () => Promise<T>): Promise<T> {
    const done = (turns.get(project) ?? Promise.resolve()).then(work), settled = done.then(() => {}, () => {});
    turns.set(project, settled);
    void settled.then(() => { if (turns.get(project) === settled) turns.delete(project); });
    return done;
  }
  // The default choices as last worked out, so that nothing has to wait between an action's permission and its save.
  const fallback = new Map<string, OrchestratorChoices>();
  const choicesNow = (project: string) => store.get(project).choices ?? fallback.get(project);
  async function choicesOf(project: string) {
    const usual = store.get(project).choices ? undefined : await defaults(project);
    if (usual) fallback.set(project, usual);
    return choicesNow(project);
  }

  /** Reads what the takeover's step rests on, then answers the facts. */
  async function factsOf(project: string, { step, from }: Takeover): Promise<Facts> {
    const old = from && ["waiting", "stopping", "keeping", "ended"].includes(step) ? await sessions.look(from).catch(() => undefined) : undefined;
    seen.set(project, { old, reviewing: from && step === "waiting" ? reviewing(from) : undefined });
    await choicesOf(project);
    return factsNow(project);
  }
  /** The facts by the last look; the role, automatic and the choices as they are now. */
  function factsNow(project: string): Facts {
    const choices = choicesNow(project);
    return { now: Date.now(), role: mailbox.role(project), looked: seen.has(project), ...seen.get(project), auto: !!store.get(project).auto, skipsApprovals: !choices || skipsApprovals(choices) };
  }
  /** Whether it is still the saved one: turning automatic off removes one at any moment, and it must not come back. */
  const stands = (project: string, { id, rev }: Takeover) => { const now = store.get(project).takeover; return now?.id === id && now.rev === rev; };
  const change = (project: string, takeover: Takeover, fields: Partial<Takeover>) => {
    const changed = { ...takeover, ...fields, rev: takeover.rev + 1 };
    store.set(project, { takeover: changed });
    if (fields.step) record(changed, "step", "saved");
    return changed;
  };
  /** To another step, without what the last one left. */
  const toStep = (project: string, takeover: Takeover, step: Step, fields: Partial<Takeover> = {}) =>
    change(project, takeover, { step, at: Date.now(), problem: undefined, trustDirectory: undefined, ...fields });
  function end(project: string, takeover: Takeover, how: "done" | "kept" | "dropped") {
    const { from, session } = takeover;
    const last = store.get(project).takeover; // A stop by hand may already have saved a newer revision.
    store.set(project, { takeover: undefined, ...(how === "done" && from && session ? { previous: { by: session, of: from } } : {}),
      ...(how === "kept" && from ? { declined: from } : {}) });
    record(last, "end", how);
    seen.delete(project);
  }

  const NO_SPACE = "No workspace here lists this project";
  const CHANGED = "This has changed meanwhile";
  /** For a press that leads to a start: refuses it unless the mode the user saw is still the project's, else saves the
      choices they saw, so that a start hours later does not take a workspace's changed default. They saw none where no
      workspace lists the project. */
  function asSeen(project: string, mode: string | undefined): Refusal | undefined {
    const choices = choicesNow(project);
    if (mode === undefined) return { refused: `${NO_SPACE}.`, why: "stale" };
    if (choices?.permissionMode !== mode) return OTHER_MODE;
    if (!store.get(project).choices) store.set(project, { choices });
  }
  /** The start with the project's saved choices, once it is known that it can be made. */
  async function prepared(project: string, { folder }: Takeover) {
    const choices = await choicesOf(project);
    if (!choices) return { refused: NO_SPACE };
    const start = await sessions.prepare(project, folder, choices);
    return "refused" in start ? start : { ...start, choices };
  }

  // The old session gives up the role only for one that can start. `pressed`: the user had it asked again.
  async function ask(project: string, takeover: Takeover, pressed = false) {
    const ready = await prepared(project, takeover);
    const facts = pressed ? factsNow(project) : await factsOf(project, takeover);
    if (!stands(project, takeover)) return;
    // The role, the session or automatic may have changed meanwhile.
    if (pressed) { if (facts.role.kind !== "held" || facts.role.by !== takeover.from) return; }
    else {
      const then = next(takeover, facts);
      // A refusal counts also when a turn began meanwhile: the look can start an agent's server, so it is not repeated unasked.
      if (then.kind === "wait") {
        if (!("refused" in ready)) return record(takeover, "check", "waiting", then.reason);
      } else if (then.kind !== "act" || then.act !== "ask") return;
    }
    if ("refused" in ready) {
      record(change(project, takeover, { problem: ready.refused }), "prepare", "refused");
      return;
    }
    // Once a request went out, a refused repeat does not make it unsent.
    const first = takeover.step === "waiting", asked = toStep(project, takeover, "asked");
    const told = await sessions.tell(takeover.from!, TEXTS.request);
    record(asked, "ask", told.kind);
    if (told.kind !== "sent") change(project, asked, { ...(first && told.kind === "refused" ? { step: "waiting" } : {}), problem: told.reason });
  }
  /** `pressed`: the user's word for this one start, with the folder they trust; `fresh` when it replaces a holder, `first`
      when it replaces none and is not saved yet. */
  async function start(project: string, takeover: Takeover, pressed?: { trustDirectory?: string; fresh?: true; first?: true }): Promise<StartOutcome> {
    const ready = await prepared(project, takeover), fresh = takeover.fresh ?? pressed?.fresh;
    if (!pressed?.first && !stands(project, takeover)) return { kind: "refused", reason: CHANGED };
    if ("refused" in ready) {
      record(toStep(project, takeover, "ready", { problem: ready.refused, ...(fresh ? { fresh } : {}) }), "prepare", "refused");
      return { kind: "refused", reason: ready.refused };
    }
    // Between here and the start nothing is waited for: who holds the role, automatic and the choices are as they are now.
    const facts = factsNow(project), { role } = facts;
    const free = role.kind === "released" || (role.kind === "never" && !takeover.from) || (role.kind === "held" && !!fresh && role.by === takeover.from);
    if (!free || !isDeepStrictEqual(choicesNow(project), ready.choices) || !(pressed || permitted(takeover, facts))) {
      record(pressed?.first ? undefined : takeover, "start", "refused", "changed");
      return { kind: "refused", reason: CHANGED };
    }
    const starting = toStep(project, takeover, "claiming", fresh ? { fresh } : {});
    const outcome = await ready.start(`${ready.choices.message}\n\n${fresh ? REPLACE : CLAIM}`, pressed?.trustDirectory);
    record(starting, "start", outcome.kind);
    if (outcome.kind === "started") change(project, starting, { session: `${ready.choices.agent}:${outcome.conversationId}` });
    else change(project, starting, { problem: outcome.reason, ...(outcome.kind === "refused" ? { step: "ready", trustDirectory: outcome.trustDirectory } : {}) });
    return outcome;
  }
  // By itself it ends no turn: one that began since the last look puts the stop off, which counts as not tried.
  async function stop(project: string, takeover: Takeover, pressed = false) {
    const trying = change(project, takeover, { tried: true, problem: undefined });
    // At rest there is nothing to stop, and an agent may refuse a stop then.
    try {
      if (seen.get(project)?.old?.runs === "nothing") { record(trying, "stop", "idle"); return true; }
      if (pressed) await sessions.stop(takeover.from!);
      else if (await sessions.stopIdle(takeover.from!) === "working") {
        record(change(project, trying, { tried: undefined }), "stop", "waiting", "turn-began");
        return false;
      }
      record(trying, "stop", "stopped");
      return true;
    }
    catch (error) { record(change(project, trying, { problem: phraseOf(error) }), "stop", "failed"); return false; }
  }
  async function keep(project: string, takeover: Takeover) {
    const keeping = toStep(project, takeover, "keeping"), told = await sessions.tell(takeover.from!, TEXTS.keep);
    record(keeping, "keep", told.kind);
    if (told.kind !== "sent") change(project, keeping, { problem: told.reason });
  }

  /** Moves a project's takeover on until it has to wait. */
  async function advance(project: string) {
    for (let moves = 0; moves < 8; moves++) {
      const takeover = store.get(project).takeover;
      if (!takeover) return;
      const facts = await factsOf(project, takeover), then = next(takeover, facts);
      if (!stands(project, takeover)) return;
      if (then.kind === "wait") return record(takeover, "check", "waiting", then.reason);
      if (then.kind === "end") return end(project, takeover, then.how);
      if (then.kind === "step") toStep(project, takeover, then.step);
      else {
        await { ask, start, stop }[then.act](project, takeover);
        if (then.act === "stop" && !store.get(project).takeover?.tried) return; // a turn began, so the next check looks again
      }
    }
  }

  /** Begins an automatic handover once the orchestrator's context is nearly full. */
  async function watchContext(project: string) {
    const role = mailbox.role(project), { declined } = store.get(project);
    if (role.kind !== "held" || role.by === declined || Date.now() - (contextRead.get(project) ?? -Infinity) < CONTEXT_EVERY) return;
    contextRead.set(project, Date.now());
    const now = await sessions.look(role.by).catch(() => undefined);
    if (!now || (now.contextUsed ?? 0) < FULL || !store.get(project).auto) return;
    const takeover: Takeover = { id: randomUUID(), rev: 0, by: "auto", from: role.by, folder: now.folder, step: "waiting", at: Date.now() };
    store.set(project, { takeover });
    record(takeover, "handover", "saved");
  }

  /** Saves with a reason for the screen when it cannot. */
  async function saved<T extends Refusal | StartOutcome | { ok: true } | void>(project: string, action: Offer | "check" | "handover" | "start", work: () => Promise<T>): Promise<T | Refusal> {
    try {
      const result = await work();
      if (result && "refused" in result) record(undefined, action, "refused", result.why);
      return result;
    } catch (error) {
      record(store.get(project).takeover, action, "failed", "exception", error);
      return { refused: "The handover could not be saved, so nothing more was done.", why: "unavailable" };
    }
  }

  return {
    /** Why this app starts and stops no orchestrator, if so. */
    get unavailable() { return store.unreadable ? UNREADABLE.refused : undefined; },

    /** Moves on what can move by itself. A project whose last check still waits or runs gets no second one. Never throws. */
    async check() {
      if (store.unreadable) return;
      await Promise.all(store.projects.filter((project) => !checking.has(project) && (store.get(project).takeover || store.get(project).auto)).map(async (project) => {
        checking.add(project);
        await inTurn(project, () => saved(project, "check", async () => {
          if (!store.get(project).takeover) await watchContext(project);
          await advance(project);
        }));
        checking.delete(project);
      }));
    },

    /** Runs `work` with the session that holds the role, unless its project has a takeover or it is in a turn or asks the
        user something: what is sent would count as the answer to that. Nothing else here moves the project meanwhile. */
    whenFree: (project: string, work: (holder: Side) => Promise<void>): Promise<void> => inTurn(project, async () => {
      const holder = () => { const role = mailbox.role(project); return !store.unreadable && !store.get(project).takeover && role.kind === "held" ? role.by : undefined; };
      const by = holder(), now = by && await sessions.look(by).catch(() => undefined);
      if (by && now && now.runs !== "turn" && !now.needsUser && holder() === by) await work(by);
    }),

    /** Whether anything is saved for the project, so that what the user turns off or presses there still counts. */
    knows: (project: string) => store.projects.includes(project),

    /** The project's settings, who holds the role, and the takeover under way. Starts nothing. */
    async read(project: string) {
      const { takeover, auto, previous } = store.get(project), role = mailbox.role(project);
      return { choices: await choicesOf(project), auto: !!auto, role, ...(takeover ? { takeover: viewOf(takeover, factsNow(project)) } : {}),
        // Only while the session it brought in still leads.
        ...(previous && role.kind === "held" && role.by === previous.by ? { previous: previous.of } : {}) };
    },

    /** Every takeover under way, by project. Starts nothing. */
    async underWay(): Promise<Map<string, TakeoverView>> {
      const views = await Promise.all(store.projects.map(async (project) => {
        if (store.get(project).takeover) await choicesOf(project);
        const { takeover } = store.get(project);
        return takeover ? [[project, viewOf(takeover, factsNow(project))] as const] : [];
      }));
      return new Map(views.flat());
    },

    /** Saves the choices new orchestrators of the project start with. */
    choose(project: string, choices: OrchestratorChoices): Refusal | undefined {
      if (store.unreadable) return UNREADABLE;
      store.set(project, { choices });
    },
    /** Turns automatic on or off, at once also for a takeover that is under way. */
    automatic(project: string, auto: boolean): Refusal | undefined {
      if (store.unreadable) return UNREADABLE;
      const { takeover } = store.get(project), unsent = !auto && takeover?.by === "auto" && takeover.step === "waiting";
      store.set(project, { auto: auto || undefined, ...(auto ? { declined: undefined } : {}), ...(unsent ? { takeover: undefined } : {}) });
      if (unsent) record(takeover, "end", "dropped", "automatic-off");
      contextRead.delete(project);
    },

    /** The user's Start orchestrator, for a project whose role is free: saves the choices and starts one session. A refused start leaves nothing. */
    start: (project: string, choices: OrchestratorChoices, trustDirectory?: string): Promise<StartOutcome | Refusal> => inTurn(project, () => saved(project, "start", async (): Promise<StartOutcome | Refusal> => {
      if (store.unreadable) return UNREADABLE;
      if (store.get(project).takeover) return STALE;
      const role = mailbox.role(project);
      if (role.kind === "unreadable") return NO_MAILBOX;
      if (role.kind === "held") return { ...STALE, refused: "This project already has an orchestrator." };
      const takeover: Takeover = { id: randomUUID(), rev: 0, by: "user", step: "ready", at: Date.now() };
      // Saved only as it goes out: one that never did would go out later by itself.
      store.set(project, { choices });
      const outcome = await start(project, takeover, { trustDirectory, first: true });
      if (outcome.kind === "refused") {
        const last = store.get(project).takeover;
        store.set(project, { takeover: undefined });
        if (last) record(last, "end", "dropped");
      }
      return outcome;
    })),

    /** The user's Hand over, for the orchestrator and the permission mode they saw. */
    handOver: (project: string, session: Side, permissionMode?: string): Promise<{ ok: true } | Refusal> => inTurn(project, () => saved(project, "handover", async (): Promise<{ ok: true } | Refusal> => {
      if (store.unreadable) return UNREADABLE;
      const role = mailbox.role(project);
      if (role.kind === "unreadable") return NO_MAILBOX;
      if (store.get(project).takeover || role.kind !== "held" || role.by !== session) return STALE;
      const old = await sessions.look(session).catch(() => undefined);
      if (!old) return { refused: "The orchestrator’s session could not be read just now. Try again.", why: "unavailable" };
      await choicesOf(project);
      const other = asSeen(project, permissionMode);
      if (other) return other;
      const takeover: Takeover = { id: randomUUID(), rev: 0, by: "user", from: session, folder: old.folder, step: "waiting", at: Date.now() };
      store.set(project, { takeover });
      record(takeover, "handover", "saved");
      await advance(project);
      return { ok: true };
    })),

    /** One press on what a takeover offers. `id` and `rev` name the state the user saw, `permissionMode` the mode a new
        session would have got, none where no workspace lists the project. */
    press: (project: string, { id, rev, action, trustDirectory, permissionMode }: { id: string; rev: number; action: Offer; trustDirectory?: string; permissionMode?: string }): Promise<{ ok: true } | Refusal> => inTurn(project, () => saved(project, action, async (): Promise<{ ok: true } | Refusal> => {
      if (store.unreadable) return UNREADABLE;
      const takeover = store.get(project).takeover;
      if (!takeover || takeover.id !== id || takeover.rev !== rev) return STALE;
      const { step } = takeover;
      // Nothing started, so whoever holds the role by now, the user's word ends it, and nothing starts.
      if ((action === "cancel" && step === "waiting") || (action === "leave" && ["waiting", "asked", "ready"].includes(step))) {
        record(takeover, action, "accepted");
        end(project, takeover, "kept");
        return { ok: true };
      }
      const facts = await factsOf(project, takeover), then = next(takeover, facts);
      if (!stands(project, takeover)) return STALE;
      // The mailbox or the session moved it on before the page or the timer saw it: the press was meant for what was.
      if (then.kind === "step" || then.kind === "end") {
        await advance(project);
        return action === "cancel" && facts.role.kind === "released" ? { ...STALE, refused: "The old session already gave up the role, so the handover goes on." } : STALE;
      }
      // Nothing holds the request back any more, as when the user has just marked the question as not waiting.
      if (action === "ask-now" && then.kind === "act" && then.act === "ask") {
        record(takeover, action, "accepted");
        await advance(project);
        return { ok: true };
      }
      if (!offers(takeover, facts).includes(action)) return STALE;
      const other = startsOne(action, takeover) && asSeen(project, permissionMode);
      if (other) return other;
      record(takeover, action, "accepted");
      switch (action) {
        case "cancel":
          if (step === "asked") await keep(project, takeover);
          else end(project, takeover, "kept");
          break;
        case "ask-now": change(project, takeover, { askNow: true }); break;
        case "continue": change(project, takeover, { by: "user", problem: undefined }); break;
        case "retry":
          if (step === "waiting") change(project, takeover, { problem: undefined });
          else if (step === "asked") await ask(project, takeover, true);
          else if (step === "ready") await start(project, takeover, { trustDirectory });
          else await keep(project, takeover);
          break;
        case "fresh":
          await start(project, takeover, { fresh: true });
          if (!store.get(project).takeover) return STALE; // automatic was turned off meanwhile, which removed it
          break;
        case "remind": {
          const reminded = toStep(project, takeover, "claiming"), told = await sessions.tell(takeover.session!, takeover.fresh ? REPLACE : CLAIM);
          record(reminded, "remind", told.kind);
          if (told.kind !== "sent") change(project, reminded, { problem: told.reason });
          break;
        }
        case "give-back": await keep(project, takeover); break;
        case "stop": if (await stop(project, takeover, true) && step === "ended") end(project, takeover, "kept"); break;
        case "leave": case "dismiss": end(project, takeover, step === "stopping" ? "done" : "kept"); break;
      }
      await advance(project);
      return { ok: true };
    })),
  };
}
