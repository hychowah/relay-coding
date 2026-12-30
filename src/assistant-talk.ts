// What the user asks the page assistant: the message for one question, what counts of its answer, and the conversation
// the app keeps itself, so that it outlives the assistant's session. As with a check (assistant-report.ts), the sessions'
// text is untrusted data, each point of an answer names a text the question carried, and what fails is left out whole.
// A message it writes for a session is only offered: the user's press sends it.
import { MOST, questionInstructions } from "./assistant-writing.ts";
import { objectOf, reportFor, said, SHARE, type Carried, type ReportFacts } from "./assistant-report.ts";
import type { Agent } from "./config.ts";
import type { Side } from "./mailbox-log.ts";

export const TURNS_KEPT = 50, QUESTION = 2_000; // questions; characters of one
const EARLIER = 3; // answers a question is told of, so that it can go on from them
const EACH = { least: 900, most: 1_800 }; // bytes of a session in a question about all of them

type Conversation = { agent: Agent; id: string };
/** `session` wrote the text it rests on at `at`; `about` has every session it is about, that one first. */
export interface Point { text: string; session: Side; at: number; about: Side[] }
export interface TalkAnswer { lead: string; points: Point[]; message?: { session: Side; conversation: Conversation; text: string } }
/** One question. `waits`: it has not gone yet. `told`: every project its answer may speak of. `sent`: what became of the message it offers, and `went` who got it, by name, where that is not the session it was for. */
export interface Turn { id: string; at: number; question: string; about?: Side; waits?: true; told: Side[]; answer?: TalkAnswer; failed?: string; sent?: "sending" | "sent" | "unknown" | "dropped"; went?: string }

/** The message for `turn`, and what it carried. `facts`: of the one session it is about, or of all. */
export function questionFor(facts: ReportFacts, { id, question, about }: Turn, before: Turn[]): { text: string; carried: Carried } {
  const earlier = before.filter(({ answer }) => answer).slice(-EARLIER).map(({ question, answer }) => ({ question, answer: [answer!.lead, ...answer!.points.map(({ text }) => text)].join(" ") }));
  return reportFor(facts, id, { instructions: questionInstructions(id, question, !!about, earlier), share: about ? SHARE : EACH, cites: true });
}

/** A message for a session: its lines as they are, without characters that do not show or that turn the others around. */
function messageIn(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.replace(/\r\n/g, "\n").trim();
  return text && text.length <= MOST.message && !/^[/!]/.test(text) && !/[\p{C}\p{Zl}\p{Zp}\p{DI}]/u.test(text.replaceAll("\n", "")) ? text : undefined;
}

/** What counts of the assistant's reply to the question `id`, or why the reply is none. */
export function readTalk(reply: string, id: string, carried: Carried): TalkAnswer | { bad: string } {
  const read = objectOf(reply, id);
  if ("bad" in read) return read;
  const { value } = read;
  const lead = said(value.lead, MOST.lead), points: Point[] = [], keyOf = (label: unknown) => carried.sessions.find((one) => one.label === label);
  if (!lead) return { bad: "it was not in the right form" };
  for (const entry of Array.isArray(value.points) ? value.points : []) {
    if (points.length === MOST.points) break;
    const source = carried.sources.find(({ label }) => label === entry?.source), text = said(entry?.text, MOST.point), others = Array.isArray(entry?.about) ? entry.about.map((label: unknown) => keyOf(label)?.key) : [];
    if (source && text && !others.includes(undefined)) points.push({ text, session: source.session, at: source.at, about: [...new Set([source.session, ...others as Side[]])] });
  }
  const to = keyOf(value.message?.session), text = messageIn(value.message?.text);
  return { lead, points, ...(to && text ? { message: { session: to.key, conversation: to.conversation, text } } : {}) };
}

/** Where a question stands on the screen. `lost`: its answer never came, as when the assistant's session ended. */
export type ShownTurn = Omit<Turn, "waits" | "told"> & { state: "waits" | "asked" | "answered" | "failed" | "lost" };
/** `asked`: the one under way. `sending`: the ones whose message this server sends now; any other that says so was cut off. */
export const shownTurn = ({ waits, told: _, ...turn }: Turn, asked: string | undefined, sending: ReadonlySet<string>): ShownTurn => ({ ...turn,
  ...(turn.sent === "sending" && !sending.has(turn.id) ? { sent: "unknown" as const } : {}),
  state: turn.answer ? "answered" : turn.failed ? "failed" : waits ? "waits" : turn.id === asked ? "asked" : "lost" });
