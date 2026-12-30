// The user's one list, For you: everything that needs them, each matter once, in the order to deal with it. The screen's
// list, the number on You, the one on Graph and a hidden workspace's all come from here. What waits comes from the graph
// (session-graph.ts) and from each asking session's own snapshot (session-asks.ts); whether an answer may go is
// decided when it is sent, through decisions.ts.
import type { Opened } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import type { Decisions, Refusal } from "./decisions.ts";
import type { AskedQuestion, MailboxLog, ShownFile, Side } from "./mailbox-log.ts";
import type { AskRefusal } from "./project-asks.ts";
import { asksIn, type SessionAsk } from "./session-asks.ts";
import type { Graph, GraphAsk, GraphSession, GraphWaiting, GraphWorkspace } from "./session-graph.ts";
import type { ForYouChoices } from "./store.ts";

type Conversation = GraphSession["conversation"];
type What =
  /** Asked through the mailbox. `also`: what its reply asks at its end, when that is not in the question's own words. */
  | { kind: "question"; text: string; choices: string[]; files?: ShownFile[]; laterMessages: number; also?: string }
  /** `requestId`: the agent's own id of what it asks, by which its snapshot has it. */
  | { kind: "approval" | "form" | "follow-up" | "prompt"; requestId: string }
  | { kind: "reply"; asked: string }
  | { kind: "project"; ask: GraphAsk }
  | { kind: "handover" }
  | { kind: "stopped"; replyRevision: number };
/** One matter that needs the user. */
export type Decision = What & {
  id: string; // another matter has another, and so has a later state of the same: a new request, a later reply, another stop
  session: Side; // the session it is about, or for a handover its project
  at: number; // since when it waits
  says: string; // one line, never empty, in the session's words or this app's
  blocks?: true; // other work waits for it
  later?: true; // the user put it off
  answering?: true; // the user's answer is on its way: listed, and not counted
};
/** `count` is how many need the user now. Absent while the mailbox cannot be read, when nobody can say. */
export interface ForYou { decisions: Decision[]; count?: number }
/** The graph as the screen gets it. `waiting` of a hidden workspace: how much waits for the user there. */
export type ScreenGraph = Omit<Graph, "waiting" | "waitingHidden" | "workspaces"> & { workspaces: (GraphWorkspace & { waiting?: number })[]; forYou: ForYou };

/** What one asking session's snapshot says; none when it could not be read. */
export type Asking = ReturnType<typeof asksIn>;
interface Facts {
  waiting: GraphWaiting[];
  graph: Pick<Graph, "projects">;
  asking: ReadonlyMap<Side, Asking | undefined>;
  questions: AskedQuestion[]; // every one its session has not closed, settled here or not
  stands: Decisions["stands"];
  justAnswered: Decisions["justAnswered"];
  saved: Pick<ForYouChoices, "later" | "dismissed">;
}

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether `text` has all of `part` in it, word for word. Nothing less alike counts: it may be another matter. */
const saysToo = (text: string, part: string) => !!words(part) && ` ${words(text)} `.includes(` ${words(part)} `);
const line = (text: string, otherwise: string) => text.replace(/\s+/g, " ").trim().slice(0, 300) || otherwise;

/** A title can be a whole prompt. */
const short = (title: string) => title.length > 80 ? `${title.slice(0, 79)}…` : title;

/** The sessions that another one waits for, directly or through others. One of a circle waits for itself too. */
function blockers(projects: Graph["projects"]) {
  const waits = new Map(projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions]).flatMap(({ key, waitsFor }) => waitsFor ? [[key, waitsFor] as const] : []));
  const found = new Set(waits.values());
  for (const { key, messagesWaiting } of projects) if (messagesWaiting) found.add(key);
  return found;
}

/** The list those facts make, for some of the graph's `waiting`. */
export function forYouOf({ waiting, graph, asking, questions, stands, justAnswered, saved }: Facts): Decision[] {
  const blocking = blockers(graph.projects);
  const found: Decision[] = [];
  const add = (decision: Decision) => {
    const standing = stands(decision.id);
    // A mailbox question says how it stands itself (session-graph.ts).
    if (!saved.dismissed.has(decision.id)) found.push({ ...decision, ...(blocking.has(decision.session) ? { blocks: true as const } : {}), ...(saved.later.has(decision.id) ? { later: true as const } : {}), ...(standing === "answering" ? { answering: true as const } : {}) });
  };
  const listed = new Set(waiting.flatMap((item) => item.kind === "question" ? [item.id] : []));
  /** The questions the session asked in the turn its reply ended, because sessions write a question in their reply too. One
      from before the user last wrote is another matter. */
  const inTurn = (conversation: Conversation, answeredAt: number) => questions.filter(({ session, at }) => session === `${conversation.agent}:${conversation.id}` && at > answeredAt);
  const also = new Map<string, string>(), requests: Decision[] = [];
  for (const item of waiting) if (item.kind === "request") {
    const { session, at } = item, one = asking.get(session);
    for (const ask of one ? one.asks : [{ id: `unread:${at}`, kind: "prompt", text: "What it asks could not be read just now" } satisfies SessionAsk]) {
      const id = `${session}:${ask.id}`, base = { id, session, at, says: ask.text };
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
    else if (item.kind === "project") add({ kind: "project", id: `${item.ask.id}:${item.ask.rev}`, session, at, says: line(item.ask.why, "It needs another project"), ask: item.ask, ...(item.answering ? { answering: true } : {}) });
    else if (item.kind === "handover") add({ kind: "handover", id: `${item.id}:${item.rev}`, session, at, says: item.first ? "A new orchestrator needs you" : "A handover needs you" });
    else if (item.kind === "halted") add({ kind: "stopped", id: `${session}:stopped:${item.replyRevision}`, session, at, says: `Go on with “${short(item.title || "Untitled session")}”?`, replyRevision: item.replyRevision });
  }
  requests.forEach(add);
  // What blocks other work, then by how long it waited; what the user put off comes last, in the order they did.
  const later = ({ id }: Decision) => saved.later.get(id) ?? 0;
  return found.sort((a, b) => later(a) - later(b) || Number(!!b.blocks) - Number(!!a.blocks) || a.at - b.at || (a.id < b.id ? -1 : 1));
}
const countOf = (decisions: Decision[]) => decisions.filter(({ answering }) => !answering).length;

/** Why nothing was done with a decision. `ask`: what the rules of a need of another project say (project-asks.ts). */
export type NotDone = { refused: Refusal } | { ask: AskRefusal };

/**
 * `read` is one conversation's snapshot, `notWaiting` sets a reply's question aside, `dismissFollowUp` one of Codex's, and
 * `dismissAsk` ends a need of another project. Listing starts and sends nothing.
 */
export function createForYou({ graph, read, mailbox, decisions, store, notWaiting, dismissFollowUp, dismissAsk }: {
  graph: () => Promise<Graph>; read: (conversation: Conversation) => Promise<Pick<Opened, "listed" | "page"> | undefined>; mailbox: Pick<MailboxLog, "read">;
  decisions: Decisions; store: ForYouChoices;
  notWaiting: (conversation: Conversation, asked: string) => void; dismissFollowUp: (conversation: Conversation, requestId: string) => Promise<void>;
  dismissAsk: (press: { id: string; rev: number; session: Side }) => Promise<AskRefusal | undefined>;
}) {
  async function look() {
    const { waiting, waitingHidden, workspaces, ...shown } = await graph(), log = mailbox.read();
    const everything = [...waiting, ...[...waitingHidden.values()].flat()], asking = new Map<Side, Asking | undefined>(), conversations = new Map<Side, Conversation>();
    for (const { key, conversation } of shown.projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions])) conversations.set(key, conversation);
    await Promise.all(everything.map(async (item) => {
      if (item.kind !== "request" || asking.has(item.session)) return;
      asking.set(item.session, undefined);
      const opened = await read(item.conversation).catch(() => undefined);
      if (opened) asking.set(item.session, asksIn(opened, agentNames[item.conversation.agent]));
    }));
    const facts = { graph: shown, asking, questions: "unavailable" in log ? [] : log.questions, stands: decisions.stands, justAnswered: decisions.justAnswered, saved: store };
    const listed = forYouOf({ ...facts, waiting });
    const answer: ScreenGraph = { ...shown, forYou: { decisions: listed, ...(shown.incomplete ? {} : { count: countOf(listed) }) },
      workspaces: workspaces.map((workspace) => { const there = countOf(forYouOf({ ...facts, waiting: waitingHidden.get(workspace.key) ?? [] })); return { ...workspace, ...(there ? { waiting: there } : {}) }; }) };
    return { answer, asking, conversations };
  }
  /** The decision as it stands now, or why there is none. */
  async function find(id: string) {
    const found = await look(), decision = found.answer.forYou.decisions.find((one) => one.id === id);
    return decision ? { ...found, decision, conversation: found.conversations.get(decision.session) } : { refused: found.answer.incomplete ? "unreadable" as const : "gone" as const };
  }

  return {
    read: async (): Promise<ScreenGraph> => (await look()).answer,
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
      const { decision, conversation, asking } = found;
      if (decision.answering) return { refused: "answering" };
      switch (decision.kind) {
        case "question": {
          const refused = decisions.dismiss(id);
          if (refused) return refused;
          // The reply that asked the same, or showed on this card, goes with it, unless another question still stands for it.
          const reply = asking.get(decision.session)?.asks.find(({ kind }) => kind === "reply");
          if (reply && conversation && !found.answer.forYou.decisions.some((one) => one.id !== id && one.session === decision.session && (one.kind === "reply" || one.kind === "question"))) notWaiting(conversation, reply.id);
          return;
        }
        case "reply": return void notWaiting(conversation!, decision.asked);
        case "project": {
          const ask = await dismissAsk({ id: decision.ask.id, rev: decision.ask.rev, session: `${conversation!.agent}:${conversation!.id}` });
          return ask && { ask };
        }
        // Only Codex's question can be set aside with nothing said; Antigravity waits for its own.
        case "follow-up": if (conversation!.agent === "codex") { await dismissFollowUp(conversation!, decision.requestId); return; } break;
      }
      store.dismiss(id);
    },
    /** Sends the message that answers the decision with `send`, once from all pages, or answers why not. */
    async answer<T>(id: string, conversation: Conversation, requestId: string, send: (delivered: () => void) => Promise<T>): Promise<{ sent: T } | { refused: Refusal }> {
      if (!id.includes(":")) return decisions.answer(id, conversation, requestId, send); // a mailbox question, by its own id
      const found = await find(id);
      if ("refused" in found) return { refused: found.refused! };
      const { kind } = found.decision, own = found.conversation;
      if (own?.agent !== conversation.agent || own.id !== conversation.id || (kind !== "reply" && kind !== "stopped")) return { refused: "gone" };
      return decisions.reply(id, conversation, requestId, send);
    },
  };
}
export type ForYouList = ReturnType<typeof createForYou>;
