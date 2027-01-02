// The user's one list, For you: everything that needs them, each matter once, in the order to deal with it. The screen's
// list, the number on You, the one on Graph and a hidden workspace's all come from here. What waits comes from the graph
// (session-graph.ts), from each asking session's own words (session-asks.ts) and, for messages to a session that no list
// has any more, from OpenCode's queue. Whether an answer may go is decided when it is sent, through decisions.ts.
import { createHash } from "node:crypto";
import type { Words } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import type { Decisions, Refusal } from "./decisions.ts";
import type { AskedQuestion, MailboxLog, ShownFile, Side } from "./mailbox-log.ts";
import { SENDS, type AskRefusal } from "./project-asks.ts";
import type { Sender } from "./writers.ts";
import { asksIn, type SessionAsk } from "./session-asks.ts";
import type { BesideGraph, Graph, GraphAsk, GraphSession, GraphWaiting, GraphWorkspace, Instead } from "./session-graph.ts";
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
  /** Sessions of one project that are quiet with open work, as the graph has them (`GraphWaiting`). No message answers it. */
  | Pick<Extract<GraphWaiting, { kind: "stopped" }>, "kind" | "sessions" | "asked" | "cutOff" | "again">
  /** Messages of other sessions whose session is gone. They can only be removed, with the queue's own `withdraw`. */
  | { kind: "undelivered"; name: string; reason: string; queued: { requestId: string; sender: Sender; text: string }[] };
/** One matter that needs the user. */
export type Decision = What & {
  id: string; // another matter has another, and so has a later state of the same: a new request, a later reply, another stop
  /** What Relay's agent and its link know the decision by: a digest of `id`, without the folder that an orchestrator's has,
      so that nobody can try out folders against it. */
  ref: string;
  session: Side; // the session it is about, or for a handover and for quiet ones its project
  about: Side[]; // the sessions it is about, as the graph has them: most often only `session`
  at: number; // since when it waits
  says: string; // one line, never empty, in the session's words or this app's
  blocks?: true; // other work waits for it
  later?: true; // the user put it off
  instead?: Instead; // its session gets no answer to it, and who does
  answering?: true; // the user's answer is on its way: listed, and not counted
};
/** `count` is how many need the user now. Absent while the mailbox cannot be read, when nobody can say. */
export interface ForYou { decisions: Decision[]; count?: number }
/** The graph as the screen gets it. `waiting` of a hidden workspace: how much waits for the user there.
    `tells`: a new decision shows on the graph by itself. */
export type ScreenGraph = Omit<Graph, "waiting" | "waitingHidden" | "workspaces"> & { workspaces: (GraphWorkspace & { waiting?: number })[]; forYou: ForYou; tells: boolean };

/** Messages that wait for a session that no list has any more, since `at`. `archived`: its agent still has it.
    `unsure`: the first may have arrived before. */
export interface Undelivered { session: Side; at: number; title?: string; archived: boolean; unsure: boolean; queued: { requestId: string; sender: Sender; text: string }[] }

/** What one asking session's words ask; none when they could not be read. */
export type Asking = ReturnType<typeof asksIn>;
interface Facts {
  waiting: GraphWaiting[];
  graph: Pick<Graph, "projects" | "quiet">;
  asking: ReadonlyMap<Side, Asking | undefined>;
  questions: AskedQuestion[]; // every one its session has not closed, settled here or not
  stands: Decisions["stands"];
  justAnswered: Decisions["justAnswered"];
  saved: Pick<ForYouChoices, "later" | "dismissed">;
  undelivered: Undelivered[];
}

/** A title can be a whole prompt. */
const short = (title: string) => title.length > 80 ? `${title.slice(0, 79)}…` : title;
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether `text` has all of `part` in it, word for word. Nothing less alike counts: it may be another matter. */
const saysToo = (text: string, part: string) => !!words(part) && ` ${words(text)} `.includes(` ${words(part)} `);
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

/**
 * Who else than its session gets the user's words on a decision: whoever the graph says when that session cannot get a
 * message. The one place that says so, for the card and again at the send.
 */
function insteadIn(projects: Graph["projects"], { kind, session: key }: Pick<Decision, "kind" | "session">): Instead | undefined {
  if (!SPOKEN.includes(kind)) return;
  const project = projects.find(({ orchestrator, sessions }) => orchestrator?.key === key || sessions.some((session) => session.key === key)), lead = project?.orchestrator;
  if (lead?.key === key) return lead.instead;
  return project?.sessions.find((session) => session.key === key)?.instead;
}
/** The decisions a message answers. The others are answered to a request that the session holds. */
const SPOKEN: What["kind"][] = ["question", "reply", "project"];

/** A decision as its source gives it; the rest is the same for every kind. */
type Matter = Omit<Decision, "ref" | "about">;
/** The list those facts make, for some of the graph's `waiting`. */
export function forYouOf({ waiting, graph, asking, questions, stands, justAnswered, saved, undelivered }: Facts): Decision[] {
  const blocking = blockers(graph.projects), isLost = (kind: What["kind"], session: Side) => { const instead = insteadIn(graph.projects, { kind, session }); return !!instead && !instead.to; };
  const found: Decision[] = [];
  const conversations = new Map([...graph.projects, ...graph.quiet].flatMap(({ key, orchestrator }) => orchestrator ? [[key, `${orchestrator.conversation.agent}:${orchestrator.conversation.id}`] as const] : []));
  const sideIn = (session: Side) => conversations.get(session) ?? session.replace(/^orchestrator:[^]*/, "orchestrator");
  const refOf = ({ id, session, ...of }: Pick<Decision, "id" | "session"> & What) => createHash("sha256")
    // The id of a need of another project is made with that project's name or folder, and the project can be a hidden one.
    .update(of.kind === "project" ? JSON.stringify([sideIn(session), of.ask.why, of.ask.rev, waiting.filter((one) => one.kind === "project" && one.session === session && one.ask.why === of.ask.why).findIndex((one) => one.kind === "project" && one.ask.id === of.ask.id)])
      : id.startsWith(`${session}:`) ? `${sideIn(session)}${id.slice(session.length)}` : id).digest("hex").slice(0, 16);
  const add = (decision: Matter & What) => {
    const about = decision.kind === "stopped" ? decision.sessions.map(({ key }) => key) : [decision.session], standing = stands(decision.id), instead = insteadIn(graph.projects, decision);
    // A mailbox question says how it stands itself (session-graph.ts).
    if (!saved.dismissed.has(decision.id)) found.push({ ...decision, about, ref: refOf(decision), ...(instead ? { instead } : {}), ...(about.some((side) => blocking.has(side)) ? { blocks: true as const } : {}), ...(saved.later.has(decision.id) ? { later: true as const } : {}), ...(standing === "answering" ? { answering: true as const } : {}) });
  };
  const listed = new Set(waiting.flatMap((item) => item.kind === "question" ? [item.id] : []));
  /** The questions the session asked in the turn its reply ended, because sessions write a question in their reply too. One
      from before the user last wrote is another matter. */
  const inTurn = (conversation: Conversation, answeredAt: number) => questions.filter(({ session, at }) => session === `${conversation.agent}:${conversation.id}` && at > answeredAt);
  const also = new Map<string, string>(), requests: (Matter & What)[] = [];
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
    else if (item.kind === "stopped") {
      const { id, sessions, asked, cutOff, again } = item, [one] = sessions, what = one && sessions.length === 1 ? `“${short(one.title)}” ${cutOff ? "was cut off" : "is quiet"}` : `${sessions.length} sessions ${cutOff ? "were cut off" : "are quiet"}`;
      add({ kind: "stopped", id, session, at, says: asked ? `${what}, and the orchestrator did not answer` : again ? `${what}, and the orchestrator could not be asked` : what, sessions, ...(asked ? { asked } : {}), ...(cutOff ? { cutOff } : {}), ...(again ? { again } : {}) });
    }
  }
  requests.forEach(add);
  for (const { session, at, title, archived, unsure, queued } of undelivered) add({ kind: "undelivered", id: `${session}:undelivered`, session, at, name: title ?? "OpenCode session",
    reason: `${archived ? "The session is archived, so it takes no messages." : "OpenCode does not have the session any more."}${unsure ? " The first message may have arrived before that." : ""} Remove deletes a message here. Its sender is not told.`,
    says: `${queued.length === 1 ? "A message" : `${queued.length} messages`} cannot reach ${title ? `“${short(title)}”` : "an OpenCode session"}, which is ${archived ? "archived" : "no longer"} in OpenCode`, queued });
  // What blocks other work, then by how long it waited; what the user put off comes last, in the order they did.
  const later = ({ id }: Decision) => saved.later.get(id) ?? 0;
  return found.sort((a, b) => later(a) - later(b) || Number(!!b.blocks) - Number(!!a.blocks) || a.at - b.at || (a.id < b.id ? -1 : 1));
}
const countOf = (decisions: Decision[]) => decisions.filter(({ answering }) => !answering).length;

/** Why nothing was done with a decision. `ask`: what the rules of a need of another project say (project-asks.ts). */
/** `moved`: the answer would go to another session than the card said. */
export type NotDone = { refused: Refusal | "moved" | "stuck" } | { ask: AskRefusal };

/**
 * `wordsOf` is one conversation's `words` (agent-conversations.ts), `notWaiting` sets a reply's question aside, `answered` does so once another session got the answer and never throws, `dismissFollowUp` one of Codex's, and
 * `dismissAsk` ends a need of another project, `settleQuiet` a question about quiet sessions, and `askQuiet` puts it to the orchestrator again or says why not. Listing starts and sends nothing. `quietly` is the graph, and `wordsOf` a
 * conversation, read with nothing saved.
 */
export function createForYou({ graph, quietly, wordsOf, undelivered, mailbox, decisions, store, notWaiting, answered, dismissFollowUp, dismissAsk, settleQuiet, askQuiet }: {
  graph: () => Promise<Graph>; quietly: () => Promise<{ graph: Graph; beside: BesideGraph }>; wordsOf: (conversation: Conversation, quiet: boolean) => Promise<Pick<Words, "listed" | "page"> | undefined>; undelivered: () => Promise<Undelivered[]>; mailbox: Pick<MailboxLog, "read">;
  decisions: Decisions; store: ForYouChoices;
  notWaiting: (conversation: Conversation, asked: string) => void; answered: (conversation: Conversation, asked: string) => void; dismissFollowUp: (conversation: Conversation, requestId: string) => Promise<void>;
  dismissAsk: (press: { id: string; rev: number; session: Side }) => Promise<AskRefusal | undefined>; settleQuiet: (id: string) => void; askQuiet: (id: string) => Promise<"stuck" | "unreadable" | undefined>;
}) {
  async function look(drawn?: Graph) {
    const { waiting, waitingHidden, workspaces, ...shown } = drawn ?? await graph(), log = mailbox.read();
    const everything = [...waiting, ...[...waitingHidden.values()].flat()], asking = new Map<Side, Asking | undefined>(), conversations = new Map<Side, Conversation>();
    for (const { key, conversation } of shown.projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions])) conversations.set(key, conversation);
    await Promise.all(everything.map(async (item) => {
      if (item.kind !== "request" || asking.has(item.session)) return;
      const { session, conversation } = item;
      asking.set(session, undefined);
      const opened = await wordsOf(conversation, !!drawn).catch(() => undefined);
      if (opened) asking.set(session, asksIn(opened, agentNames[conversation.agent]));
    }));
    const facts = { graph: shown, asking, questions: "unavailable" in log ? [] : log.questions, stands: decisions.stands, justAnswered: decisions.justAnswered, saved: store };
    const listed = forYouOf({ ...facts, waiting, undelivered: await undelivered() });
    const answer: ScreenGraph = { ...shown, tells: store.tells, forYou: { decisions: listed, ...(shown.incomplete ? {} : { count: countOf(listed) }) },
      workspaces: workspaces.map((workspace) => { const there = countOf(forYouOf({ ...facts, waiting: waitingHidden.get(workspace.key) ?? [], undelivered: [] })); return { ...workspace, ...(there ? { waiting: there } : {}) }; }) };
    return { answer, asking, conversations };
  }
  /** The decision as it stands now, or why there is none. */
  async function find(id: string) {
    const found = await look(), decision = found.answer.forYou.decisions.find((one) => one.id === id);
    return decision ? { ...found, decision, conversation: found.conversations.get(decision.session) } : { refused: found.answer.incomplete ? "unreadable" as const : "gone" as const };
  }

  type Found = Exclude<Awaited<ReturnType<typeof find>>, { refused: unknown }>;
  const isSame = (one: Conversation | undefined, other: Conversation) => one?.agent === other.agent && one.id === other.id;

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
      case "stopped": return void settleQuiet(id);
      case "undelivered": return { refused: "gone" }; // off the list it would keep its texts for good, out of sight
      // Only Codex's question can be set aside with nothing said; Antigravity waits for its own.
      case "follow-up": if (conversation!.agent === "codex") { await dismissFollowUp(conversation!, decision.requestId); return; } break;
    }
    store.dismiss(id);
  }

  return {
    read: async (): Promise<ScreenGraph> => (await look()).answer,
    /** What `read` answers at that moment, and what the graph leaves out, for the reading operations. Nothing that is seen is saved. */
    async quietly(): Promise<{ graph: ScreenGraph; beside: BesideGraph }> {
      const { graph, beside } = await quietly();
      return { graph: (await look(graph)).answer, beside };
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
      return setAside(decision, found);
    },
    /** Has the orchestrator asked once more about the quiet sessions of this decision. Throws when that cannot be saved. */
    async askAgain(id: string): Promise<NotDone | undefined> {
      const found = await find(id);
      if ("refused" in found) return { refused: found.refused! };
      if (found.decision.kind !== "stopped" || !found.decision.again) return { refused: "gone" };
      const refused = await askQuiet(id);
      return refused && { refused };
    },
    /** Sends the message that answers the decision with `send`, once from all pages, or answers why not. `asker` is the session
        it is about, as the user saw it, and `to` who gets the message, by the decision's `instead`. */
    async answer<T>(id: string, asker: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>, to = asker): Promise<{ sent: T } | { refused: Refusal | "moved" }> {
      // A mailbox question, by its own id, has its own rules for when it may go: the list only says who gets the answer and what else it settles.
      const own = !id.includes(":"), found = await find(id).catch((error) => { if (!own) throw error; return { refused: "unreadable" as const }; });
      if ("refused" in found) return own && isSame(to, asker) ? decisions.answer(id, asker, requestId, send) : { refused: own && decisions.stands(id) === "settled" ? "settled" : found.refused! };
      const { decision, conversation } = found, receiver = decision.instead ? decision.instead.to?.conversation : conversation;
      if (!own && !isSame(conversation, asker)) return { refused: "gone" };
      if (!["question", "reply"].includes(decision.kind)) return { refused: "gone" };
      if (decision.instead || !own ? !isSame(receiver, to) : !isSame(to, asker)) return { refused: "moved" };
      const sends = (delivered: () => void) => send(() => {
        delivered();
        // Its session writes nothing more, so the reply that asked would ask for good.
        if (decision.instead) replyDone(decision, found, answered);
      });
      return own ? decisions.answer(id, asker, requestId, sends, to) : decisions.reply(id, to, requestId, sends);
    },
  };
}
