// The user's one list, For you: everything that needs them, each matter once, in the order to deal with it. The screen's
// list, the number on You, the one on Graph and a hidden workspace's all come from here. What waits comes from the graph
// (session-graph.ts), from each asking session's own snapshot (session-asks.ts) and, for messages to a session that no list
// has any more, from OpenCode's queue, and what the page assistant said of it
// or found besides, from its notes (assistant-notes.ts). Whether an answer may go is decided when it is sent, through
// decisions.ts.
import type { Opened } from "./agent-conversations.ts";
import type { ShownNotes } from "./assistant-notes.ts";
import type { Explained, Quoted } from "./assistant-report.ts";
import { catchUpOf, type CatchUp } from "./catch-up.ts";
import { agentNames, type Agent } from "./config.ts";
import type { Decisions, Refusal } from "./decisions.ts";
import type { AskedQuestion, MailboxLog, ShownFile, Side } from "./mailbox-log.ts";
import { SENDS, type AskRefusal } from "./project-asks.ts";
import { asksIn, type SessionAsk } from "./session-asks.ts";
import { WHY_NOT, insteadFor, type Graph, type GraphAsk, type GraphSession, type GraphWaiting, type GraphWorkspace, type Instead } from "./session-graph.ts";
import type { ForYouChoices } from "./store.ts";

type Conversation = GraphSession["conversation"];
type What =
  /** Asked through the mailbox. `also`: what its reply asks at its end, when that is not in the question's own words. */
  | { kind: "question"; text: string; choices: string[]; files?: ShownFile[]; laterMessages: number; also?: string }
  /** `requestId`: the agent's own id of what it asks, by which its snapshot has it. */
  | { kind: "approval" | "form" | "follow-up" | "prompt" | "held"; requestId: string }
  | { kind: "reply"; asked: string }
  | { kind: "project"; ask: GraphAsk }
  | { kind: "handover" }
  /** With `instead` it cannot go on, and the user can only put it away: nobody else can go on for it. */
  | { kind: "stopped"; replyRevision: number }
  /** Messages of other sessions whose session is gone. They can only be removed, with the queue's own `withdraw`. */
  | { kind: "undelivered"; name: string; reason: string; queued: { requestId: string; sender: string; text: string }[] }
  /** What the assistant found: `quote` is in `text`, which the session wrote. Its answers are the assistant's (`explained`), and `about` has every session it is about. */
  | { kind: "found"; source: string; quote: string; text: string; about: Side[] };
/** One matter that needs the user. */
export type Decision = What & {
  id: string; // another matter has another, and so has a later state of the same: a new request, a later reply, another stop
  session: Side; // the session it is about, or for a handover its project
  at: number; // since when it waits
  says: string; // one line, never empty, in the session's words or this app's
  blocks?: true; // other work waits for it
  later?: true; // the user put it off
  instead?: Instead; // its session gets no answer to it, and who does
  answering?: true; // the user's answer is on its way: listed, and not counted
  explained?: Explained; // the assistant's words on it; untrusted, and never in place of what an approval asks
  what?: string; // while it is not explained: what its session is for, in the assistant's words
};
/** `count` is how many need the user now. Absent while the mailbox cannot be read, when nobody can say. */
export interface ForYou { decisions: Decision[]; count?: number }
/** The graph as the screen gets it. `waiting` of a hidden workspace: how much waits for the user there.
    `catchUp` is there while the assistant has a word on a session, and `asks` while the user can ask it something.
    `tells`: a new decision shows on the graph by itself. */
export type ScreenGraph = Omit<Graph, "waiting" | "waitingHidden" | "workspaces"> & { workspaces: (GraphWorkspace & { waiting?: number })[]; forYou: ForYou; catchUp?: CatchUp; asks?: true; tells: boolean };

/** Messages that wait for a session that no list has any more, since `at`. `archived`: its agent still has it.
    `unsure`: the first may have arrived before. */
export interface Undelivered { session: Side; at: number; title?: string; archived: boolean; unsure: boolean; queued: { requestId: string; from: Side; text: string }[] }

/** What one asking session's snapshot says; none when it could not be read. */
export type Asking = ReturnType<typeof asksIn>;
interface Facts {
  waiting: GraphWaiting[];
  graph: Pick<Graph, "projects" | "quiet">;
  asking: ReadonlyMap<Side, Asking | undefined>;
  questions: AskedQuestion[]; // every one its session has not closed, settled here or not
  stands: Decisions["stands"];
  justAnswered: Decisions["justAnswered"];
  saved: Pick<ForYouChoices, "later" | "dismissed">;
  notes: ShownNotes;
  undelivered: Undelivered[];
}
/** `covers`: by a decision's id, what the assistant found that is the same matter, and so is not listed. */
interface Listed { decisions: Decision[]; covers: Map<string, Quoted[]> }

/** A title can be a whole prompt. */
const short = (title: string) => title.length > 80 ? `${title.slice(0, 79)}…` : title;
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether `text` has all of `part` in it, word for word. Nothing less alike counts: it may be another matter. */
const saysToo = (text: string, part: string) => !!words(part) && ` ${words(text)} `.includes(` ${words(part)} `);
/** Whether one says what the other does. A single word in the other's text is no sign of that. */
const alike = (a: string, b: string) => [[a, b], [b, a]].some(([text, part]) => words(part!).length >= 8 && words(part!).includes(" ") && saysToo(text!, part!));
const line = (text: string, otherwise: string) => text.replace(/\s+/g, " ").trim().slice(0, 300) || otherwise;

/** What the graph calls the session that sent a message, or only its agent when the session is not there. */
function senderIn({ projects, quiet }: Pick<Graph, "projects" | "quiet">, from: Side) {
  const is = (session: GraphSession | undefined) => !!session && `${session.conversation.agent}:${session.conversation.id}` === from;
  const lead = [...projects, ...quiet].find(({ orchestrator }) => is(orchestrator)), session = projects.flatMap(({ sessions }) => sessions).find(is);
  return lead ? `the ${lead.name} orchestrator` : session?.title ? `“${short(session.title)}”` : `a ${agentNames[from.slice(0, from.indexOf(":")) as Agent]} session`;
}

/** The sessions that another one waits for, directly or through others. One of a circle waits for itself too. */
function blockers(projects: Graph["projects"]) {
  const waits = new Map(projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions]).flatMap(({ key, waitsFor }) => waitsFor ? [[key, waitsFor] as const] : []));
  const found = new Set(waits.values());
  for (const { key, messagesWaiting } of projects) if (messagesWaiting) found.add(key);
  return found;
}

/** Whether a session's work is over. A merged one that asks or stopped has another state, and keeps its stage until the user gives it new work. */
const overIn = ({ state, stage }: Pick<GraphSession, "state" | "stage">) => state === "closed" || stage === "merged" || state === "merged";
/**
 * Who else than its session gets the user's words on a decision: whoever the graph says when that session cannot get a
 * message, and for what the assistant found also when its work is over. The one place that says so, for the card and again at the send.
 */
function insteadIn(projects: Graph["projects"], { kind, session: key }: Pick<Decision, "kind" | "session">): Instead | undefined {
  if (!SPOKEN.includes(kind)) return;
  const project = projects.find(({ orchestrator, sessions }) => orchestrator?.key === key || sessions.some((session) => session.key === key)), lead = project?.orchestrator;
  if (lead?.key === key) return lead.instead;
  const session = project?.sessions.find((session) => session.key === key);
  if (!session || session.instead || kind !== "found" || !overIn(session)) return session?.instead;
  return insteadFor("over", lead && !lead.instead ? { conversation: lead.conversation, title: `${project!.name} orchestrator`, status: lead.status } : undefined);
}
/** The decisions a message answers. The others are answered to a request that the session holds. */
const SPOKEN: What["kind"][] = ["question", "reply", "project", "stopped", "found"];

/** The answers on the card of a session that stopped, in its order. */
const stoppedAnswers = ({ session, instead }: Pick<Decision, "session" | "instead">) => [...(instead ? [] : ["Continue"]), session.startsWith("orchestrator:") ? "Close" : "Mark as finished"];

/** The list those facts make, for some of the graph's `waiting`. */
export function forYouOf({ waiting, graph, asking, questions, stands, justAnswered, saved, notes, undelivered }: Facts): Listed {
  const blocking = blockers(graph.projects), isLost = (kind: What["kind"], session: Side) => { const instead = insteadIn(graph.projects, { kind, session }); return !!instead && !instead.to; };
  const found: Decision[] = [];
  const add = (decision: Decision) => {
    const standing = stands(decision.id), instead = insteadIn(graph.projects, decision);
    // A mailbox question says how it stands itself (session-graph.ts).
    if (!saved.dismissed.has(decision.id)) found.push({ ...decision, ...(instead ? { instead } : {}), ...(blocking.has(decision.session) ? { blocks: true as const } : {}), ...(saved.later.has(decision.id) ? { later: true as const } : {}), ...(standing === "answering" ? { answering: true as const } : {}) });
  };
  const listed = new Set(waiting.flatMap((item) => item.kind === "question" ? [item.id] : []));
  /** The questions the session asked in the turn its reply ended, because sessions write a question in their reply too. One
      from before the user last wrote is another matter. */
  const inTurn = (conversation: Conversation, answeredAt: number) => questions.filter(({ session, at }) => session === `${conversation.agent}:${conversation.id}` && at > answeredAt);
  const also = new Map<string, string>(), requests: Decision[] = [];
  for (const item of waiting) if (item.kind === "request") {
    const { session, at } = item, one = asking.get(session);
    for (const ask of one ? one.asks : [{ id: `unread:${at}`, kind: "prompt", text: "What it asks could not be read just now" } satisfies SessionAsk]) {
      const id = `${session}:${ask.id}`, base = { id, session, at: ask.at ?? at, says: ask.kind === "held" ? `${ask.text} ${senderIn(graph, ask.from!)}` : ask.text };
      if (ask.kind !== "reply") { requests.push({ ...base, kind: ask.kind, requestId: ask.id }); continue; }
      const turn = inTurn(item.conversation, one!.answeredAt), same = turn.filter(({ id }) => listed.has(id)), said = ({ text }: AskedQuestion) => saysToo(text, ask.text);
      // They may be two matters after all, so its words show with the question.
      if (same.length) { if (!same.some(said)) also.set(same.at(-1)!.id, ask.text); }
      // The user's answer is about to reach the session, or the question is listed as a need of another project (project-asks.ts).
      else if (!turn.some((question) => justAnswered(question.id) || (stands(question.id) !== "settled" && said(question)))) requests.push({ ...base, kind: "reply", asked: ask.id });
    }
  }
  for (const item of waiting) {
    const { session, at } = item;
    if (item.kind === "question") add({ kind: "question", id: item.id, session, at, says: line(item.text, "It asks you something"), text: item.text, choices: item.choices, ...(item.files ? { files: item.files } : {}), laterMessages: item.laterMessages, ...(also.has(item.id) ? { also: also.get(item.id)! } : {}) });
    else if (item.kind === "project") add({ kind: "project", id: `${item.ask.id}:${item.ask.rev}`, session, at, says: line(item.ask.why, "It needs another project"),
      // Nobody could take part in what the messages ask for.
      ask: isLost("project", session) ? { ...item.ask, offers: item.ask.offers.filter((offer) => !(SENDS as readonly string[]).includes(offer)) } : item.ask, ...(item.answering ? { answering: true } : {}) });
    else if (item.kind === "handover") add({ kind: "handover", id: `${item.id}:${item.rev}`, session, at, says: item.first ? "A new orchestrator needs you" : "A handover needs you" });
    else if (item.kind === "halted") {
      const title = `“${short(item.title || "Untitled session")}”`, over = !!insteadIn(graph.projects, { kind: "stopped", session });
      add({ kind: "stopped", id: `${session}:stopped:${item.replyRevision}`, session, at, says: over ? `${title} stopped with work left` : `Go on with ${title}?`, replyRevision: item.replyRevision });
    }
  }
  requests.forEach(add);
  for (const { session, at, title, archived, unsure, queued } of undelivered) add({ kind: "undelivered", id: `${session}:undelivered`, session, at, name: title ?? "OpenCode session",
    reason: `${archived ? "The session is archived, so it takes no messages." : "OpenCode does not have the session any more."}${unsure ? " The first message may have arrived before that." : ""} Remove deletes a message here. Its sender is not told.`,
    says: `${queued.length === 1 ? "A message" : `${queued.length} messages`} cannot reach ${title ? `“${short(title)}”` : "an OpenCode session"}, which is ${archived ? "archived" : "no longer"} in OpenCode`, queued: queued.map(({ requestId, from, text }) => ({ requestId, sender: senderIn(graph, from), text })) });
  // What the assistant found shows only while it is no matter that is here already, or that the user settled: its text is
  // the one that asks, or the words are the same, also as in another of its own. Two sessions never share a matter. Once the user wrote to the session, the next check says whether it still holds.
  // One that is only kept as one of its project's newest left by its age, and so did what was found there.
  const covers = new Map<string, Quoted[]>(), present = new Map(graph.projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions.filter(({ kept }) => !kept)]).map(({ key, conversation }) => [key, conversation]));
  for (const { id, session, conversation, at, source, quote, text, about, explained, checked } of notes.found) {
    const now = present.get(session), one = asking.get(session);
    if (now?.id !== conversation.id || now.agent !== conversation.agent) continue; // another session has the role now
    const known = found.find((other) => other.session === session && ((other.kind === "reply" && source === `reply:${session}:${one?.reply}`)
      || (other.kind === "found" ? [other.quote] : [other.says, ...(other.kind === "question" ? [other.text, other.also ?? ""] : other.kind === "project" ? [other.ask.why] : one?.asks.flatMap(({ id, whole }) => whole && other.id === `${session}:${id}` ? [whole] : []) ?? [])]).some((said) => alike(said, quote))));
    if (known) { covers.set(known.id, [...covers.get(known.id) ?? [], { source, quote }]); continue; }
    if ((one?.answeredAt ?? 0) > checked || questions.some((question) => question.session === `${conversation.agent}:${conversation.id}` && alike(question.text, quote))) continue;
    add({ kind: "found", id, session, at, says: explained.ask, source, quote, text, about, explained });
  }
  for (const decision of found) if (decision.kind !== "found") {
    const explained = notes.explained[decision.id], what = notes.accounts[decision.session]?.what;
    // One of a stopped session was written for the answers its card had then: whether it can go on may have changed since.
    if (explained && (decision.kind !== "stopped" || explained.leads.length === stoppedAnswers(decision).length)) decision.explained = explained; else if (what) decision.what = what;
  }
  // What blocks other work, then by how long it waited; what the user put off comes last, in the order they did.
  const later = ({ id }: Decision) => saved.later.get(id) ?? 0;
  return { decisions: found.sort((a, b) => later(a) - later(b) || Number(!!b.blocks) - Number(!!a.blocks) || a.at - b.at || (a.id < b.id ? -1 : 1)), covers };
}
const countOf = (decisions: Decision[]) => decisions.filter(({ answering }) => !answering).length;

/** What the assistant is told of a decision (assistant-facts.ts): the whole of what is asked and the answers its card has,
    in the card's order. `own`: the card has none, and the assistant may write two. A handover shows its own messages instead. */
export interface KnownDecision { id: string; session: Side; at: number; kind: Decision["kind"]; text: string; answers: string[]; own?: true }
export interface Known { graph: Omit<ScreenGraph, "forYou">; decisions: KnownDecision[] }
function knownOf(decision: Decision, asking: Asking | undefined): KnownDecision {
  const { id, session, at, kind, says } = decision, ask = "requestId" in decision ? asking?.asks.find((one) => one.id === decision.requestId) : undefined;
  const known = (text: string, answers: string[] = []): KnownDecision => ({ id, session, at, kind, text, answers });
  switch (decision.kind) {
    case "question": return known(decision.text, decision.choices);
    case "project": return known(`It needs a change in another project: ${decision.ask.why}`);
    case "stopped": return known(decision.instead ? `It stopped with work left. It cannot go on, because ${WHY_NOT[decision.instead.why]}.` : "It stopped with work left, and nothing wakes it.", stoppedAnswers(decision));
    case "approval": return known(ask?.whole ?? says, ["Approve", "Deny"]);
    case "reply": return { ...known(says), own: true };
    default: return known(ask?.whole ?? says, ask?.options);
  }
}

/** Why nothing was done with a decision. `ask`: what the rules of a need of another project say (project-asks.ts). */
/** `moved`: the answer would go to another session than the card said. */
export type NotDone = { refused: Refusal | "moved" } | { ask: AskRefusal };

/**
 * `read` is one conversation's snapshot, `notWaiting` sets a reply's question aside, `answered` does so once another session got the answer and never throws, `dismissFollowUp` one of Codex's, and
 * `dismissAsk` ends a need of another project. `notes` are the assistant's, without what is of a hidden project, and
 * `settle` keeps what it says of these words off the list for good. Listing starts and sends nothing.
 */
export function createForYou({ graph, read, undelivered, mailbox, decisions, store, notWaiting, answered, dismissFollowUp, dismissAsk, notes, settle }: {
  graph: () => Promise<Graph>; read: (conversation: Conversation) => Promise<Pick<Opened, "listed" | "page"> | undefined>; undelivered: () => Undelivered[]; mailbox: Pick<MailboxLog, "read">;
  decisions: Decisions; store: ForYouChoices;
  notWaiting: (conversation: Conversation, asked: string) => void; answered: (conversation: Conversation, asked: string) => void; dismissFollowUp: (conversation: Conversation, requestId: string) => Promise<void>;
  dismissAsk: (press: { id: string; rev: number; session: Side }) => Promise<AskRefusal | undefined>;
  notes: () => Promise<ShownNotes>; settle: (matters: Quoted[]) => void;
}) {
  const NONE: ShownNotes = { projects: {}, accounts: {}, explained: {}, found: [] };
  // What the assistant found before the user last wrote there, by `foundAs`, for as long as its notes have it.
  let past = new Set<string>();
  const foundAs = ({ id, checked }: { id: string; checked: number }) => `${id} ${checked}`;
  async function look(noted = notes) {
    const { waiting, waitingHidden, workspaces, ...shown } = await graph(), log = mailbox.read(), said = await noted();
    const everything = [...waiting, ...[...waitingHidden.values()].flat()], asking = new Map<Side, Asking | undefined>(), conversations = new Map<Side, Conversation>();
    for (const { key, conversation } of shown.projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions])) conversations.set(key, conversation);
    const reads = [...everything.flatMap((item) => item.kind === "request" ? [item] : []), ...said.found.filter(({ session }) => conversations.has(session))];
    await Promise.all(reads.map(async ({ session, conversation }) => {
      if (asking.has(session)) return;
      asking.set(session, undefined);
      const opened = await read(conversation).catch(() => undefined);
      if (opened) asking.set(session, asksIn(opened, agentNames[conversation.agent]));
    }));
    if (noted === notes) past = new Set(said.found.filter((one) => past.has(foundAs(one)) || (asking.get(one.session)?.answeredAt ?? 0) > one.checked).map(foundAs));
    const facts = { graph: shown, asking, questions: "unavailable" in log ? [] : log.questions, stands: decisions.stands, justAnswered: decisions.justAnswered, saved: store };
    const { decisions: listed, covers } = forYouOf({ ...facts, waiting, notes: said, undelivered: undelivered() });
    const catchUp = catchUpOf(shown, listed, said);
    const answer: ScreenGraph = { ...shown, ...(catchUp ? { catchUp } : {}), ...(said.on ? { asks: said.on } : {}), tells: store.tells, forYou: { decisions: listed, ...(shown.incomplete ? {} : { count: countOf(listed) }) },
      workspaces: workspaces.map((workspace) => { const there = countOf(forYouOf({ ...facts, waiting: waitingHidden.get(workspace.key) ?? [], notes: NONE, undelivered: [] }).decisions); return { ...workspace, ...(there ? { waiting: there } : {}) }; }) };
    return { answer, asking, conversations, covers };
  }
  /** The decision as it stands now, or why there is none. */
  async function find(id: string) {
    const found = await look(), decision = found.answer.forYou.decisions.find((one) => one.id === id);
    return decision ? { ...found, decision, conversation: found.conversations.get(decision.session) } : { refused: found.answer.incomplete ? "unreadable" as const : "gone" as const };
  }

  type Found = Exclude<Awaited<ReturnType<typeof find>>, { refused: unknown }>;
  const isSame = (one: Conversation | undefined, other: Conversation) => one?.agent === other.agent && one.id === other.id;

  /** The decision is over by the user's hand: what the assistant found of the same matter, now or in a later check, is too.
      The user's act stands whether or not this can be saved. */
  function over(decision: Decision, { covers, asking }: { covers: Map<string, Quoted[]>; asking: Map<Side, Asking | undefined> }) {
    const one = asking.get(decision.session), asked = one?.asks.find(({ kind }) => kind === "reply");
    const replied = asked && one?.reply && (decision.kind === "reply" || (decision.kind === "question" && (decision.also || saysToo(decision.text, asked.text))));
    const matters = [...(decision.kind === "found" ? [decision] : []), ...covers.get(decision.id) ?? [], ...(replied ? [{ source: `reply:${decision.session}:${one.reply}`, quote: asked.text }] : [])];
    try { if (matters.length) settle(matters); } catch (error) { console.warn(`What the assistant said of a settled decision could not be saved: ${(error as Error).message}`); }
  }

  /** Sets aside the reply that a decision is, or that asked the same or showed on its card, unless another question still stands for it. */
  function replyDone(decision: Decision, { answer, asking, conversation }: Pick<Found, "answer" | "asking" | "conversation">, set = notWaiting) {
    if (decision.kind === "reply") return set(conversation!, decision.asked);
    const reply = decision.kind === "question" && asking.get(decision.session)?.asks.find(({ kind }) => kind === "reply");
    if (reply && conversation && !answer.forYou.decisions.some((one) => one.id !== decision.id && one.session === decision.session && (one.kind === "reply" || one.kind === "question"))) set(conversation, reply.id);
  }

  /** Dismisses it where it comes from. */
  async function setAside(decision: Decision, { answer, asking, conversation }: Pick<Found, "answer" | "asking" | "conversation">): Promise<NotDone | undefined> {
    const { id } = decision;
    switch (decision.kind) {
      case "question": {
        const refused = decisions.dismiss(id);
        if (refused) return refused;
        return void replyDone(decision, { answer, asking, conversation });
      }
      case "reply": return void replyDone(decision, { answer, asking, conversation });
      case "project": {
        const ask = await dismissAsk({ id: decision.ask.id, rev: decision.ask.rev, session: `${conversation!.agent}:${conversation!.id}` });
        return ask && { ask };
      }
      case "undelivered": return { refused: "gone" }; // off the list it would keep its texts for good, out of sight
      // Only Codex's question can be set aside with nothing said; Antigravity waits for its own.
      case "follow-up": if (conversation!.agent === "codex") { await dismissFollowUp(conversation!, decision.requestId); return; } break;
    }
    store.dismiss(id);
  }

  return {
    read: async (): Promise<ScreenGraph> => (await look()).answer,
    /** Those of the assistant's findings after which the user has not written to the session, as the last reading saw it. */
    unanswered: <F extends { id: string; checked: number }>(found: readonly F[]) => found.filter((one) => !past.has(foundAs(one))),
    /** The graph and the decisions this app knows by itself, for the assistant. */
    async known(): Promise<Known> {
      const { answer: { forYou, ...graph }, asking } = await look(async () => NONE);
      return { graph, decisions: forYou.decisions.flatMap((decision) => decision.kind === "handover" || decision.kind === "undelivered" ? [] : [knownOf(decision, asking.get(decision.session))]) };
    },
    /** To the end of the list. Throws when that cannot be saved. */
    async later(id: string): Promise<NotDone | undefined> {
      const found = await find(id);
      if ("refused" in found) return { refused: found.refused! };
      store.putOff(id, found.answer.forYou.decisions.map((one) => one.id));
    },
    /** Off the list for good, with nothing sent. What a session asks anew comes back. Throws when that cannot be saved. */
    async dismiss(id: string): Promise<NotDone | undefined> {
      const found = await find(id);
      if ("refused" in found) return { refused: found.refused! };
      const { decision } = found;
      if (decision.answering) return { refused: "answering" };
      if (decision.kind === "found") return void settle([decision, ...found.covers.get(id) ?? []]);
      const refused = await setAside(decision, found);
      if (!refused) over(decision, found);
      return refused;
    },
    /** Sends the message that answers the decision with `send`, once from all pages, or answers why not. `asker` is the session
        it is about, as the user saw it, and `to` who gets the message, by the decision's `instead`. */
    async answer<T>(id: string, asker: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>, to = asker): Promise<{ sent: T } | { refused: Refusal | "moved" }> {
      // A mailbox question, by its own id, has its own rules for when it may go: the list only says who gets the answer and what else it settles.
      const own = !id.includes(":"), found = await find(id).catch((error) => { if (!own) throw error; return { refused: "unreadable" as const }; });
      if ("refused" in found) return own && isSame(to, asker) ? decisions.answer(id, asker, requestId, send) : { refused: own && decisions.stands(id) === "settled" ? "settled" : found.refused! };
      const { decision, conversation } = found, receiver = decision.instead ? decision.instead.to?.conversation : conversation;
      if (!own && !isSame(conversation, asker)) return { refused: decision.kind === "found" ? "moved" : "gone" };
      if (!["question", "reply", "stopped", "found"].includes(decision.kind)) return { refused: "gone" };
      if (decision.instead || !own ? !isSame(receiver, to) || (decision.kind === "stopped" && !!decision.instead) : !isSame(to, asker)) return { refused: "moved" };
      const sends = (delivered: () => void) => send(() => {
        delivered();
        over(decision, found);
        // Its session writes nothing more, so the reply that asked would ask for good.
        if (decision.instead) replyDone(decision, found, answered);
      });
      return own ? decisions.answer(id, asker, requestId, sends, to) : decisions.reply(id, to, requestId, sends);
    },
  };
}
