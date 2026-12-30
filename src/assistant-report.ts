// What one check of the page assistant (assistant.ts) sends, and what counts of its answer. Everything in it from the
// user's sessions is untrusted: it goes as JSON strings, marked as data, within one size. Of the answer, an entry counts
// whole or not at all: it names something this check carried, a decision of its own quotes a text of it word for word,
// and the words of an answer go only to the session that wrote that text. What counts is only ever shown as text.
import { createHash } from "node:crypto";
import { oneLine } from "./agent-shared.ts";
import { instructionsFor, MOST } from "./assistant-writing.ts";
import type { Agent } from "./config.ts";
import type { Side } from "./mailbox-log.ts";

/** The largest message of a check, in bytes of UTF-8, with the instructions. */
export const CHECK_BYTES = 60 * 1024;
const TEXT = 4_000; // characters of one text
export const SHARE = { least: 2_500, most: 16_000 }; // bytes one session takes
const NEWEST = 700; // bytes the newest text of a session has at least, whatever else it has
const REPLY = 64 * 1024, DECISIONS_EACH = 12; // characters of an answer; decisions of a session

type Conversation = { agent: Agent; id: string };
/** A text of a session: a status it wrote, a message to another one, a reply in its own conversation, or what the user
    wrote there. `id` is the same in every check, and a session's
    status keeps its own when it is written anew. */
export interface ReportText { id: string; kind: "status" | "message" | "reply" | "user"; session: Side; to?: string; at: number; text: string }
/** A decision the app shows the user. `answers`: what its card offers; `own`: the assistant may write two, as for a reply that only asks. */
export interface ReportDecision { id: string; at: number; kind: string; text: string; answers: string[]; own?: true; explained?: true }

/** What the assistant said a session is. `gets` and `says` are its line in a catch-up, and `source` is the id of the text it rests on. */
export interface Account { source?: string; what: string; now: string; next?: string; gets: string; says: string }
/** What it said about a decision. `leads`: what each answer leads to, in their order, null where that is not known.
    `answers`: two of its own, where the app has none. */
export interface Explained { ask: string; why: string; leads: (string | null)[]; suggested?: number; more?: string; answers?: string[] }
/** A text the assistant quoted, by the text's id. */
export interface Quoted { source: string; quote: string }
/** A decision the assistant found. Its answers go to `session`, whose text it quotes. `text`: the part around the quote. */
export interface Found extends Quoted { id: string; kind: ReportText["kind"]; session: Side; conversation: Conversation; at: number; text: string; about: Side[]; explained: Explained & { answers: string[] } }

/** A session a check tells of. `said`: the account it has. */
export interface ReportSession { key: Side; conversation: Conversation; title: string; project: { key: Side; name: string }; state: string; stage?: string; waitsFor?: string;
  said?: Account; decisions: ReportDecision[]; found: Found[]; texts: ReportText[] }
/** `sessions` in the order they are to be told; `projects`: the words they have, by key. */
export interface ReportFacts { sessions: ReportSession[]; projects: Record<Side, string>; summary?: string }

/** What a check carried, under the labels its answer names. It is saved with the check. */
export interface Carried {
  sessions: { label: string; key: Side; conversation: Conversation }[]; // each told whole, but for its older texts
  projects: { label: string; key: Side }[];
  decisions: { label: string; id: string; kind: string; answers: number; own?: true }[];
  sources: (ReportText & { label: string })[];
}
export interface Answer { summary?: string; projects: Record<Side, string>; accounts: Record<Side, Account>; explained: Record<string, Explained>; found: Found[] }

/** `text` within `max` characters: its beginning and its end, where a question often stands. */
export function clip(text: string, max = TEXT) {
  if (text.length <= max) return text;
  const end = Math.floor(max * 0.4);
  return `${text.slice(0, max - end - 7)}\n[...]\n${text.slice(-end)}`;
}
/** The part of `text` around `quote`, which is in it but for its spaces. */
function around(text: string, quote: string) {
  const flat = plain(text), at = flat.indexOf(quote), from = Math.max(0, at - 300);
  return flat.slice(from, at + quote.length + 300);
}
/** One line of data. `<` goes as its JSON escape: a transcript reader would take a tag in it for a command's output, and the agent for one of its own. */
const lineOf = (data: object) => JSON.stringify(data).replaceAll("<", "\\u003c");
const bytes = (text: string) => Buffer.byteLength(text) + 1;
const timeOf = (at: number) => new Date(at).toISOString().slice(0, 16) + "Z";

/** One message of data, at most CHECK_BYTES: a check's, or with `instructions` of its own a question's (assistant-talk.ts), where a session takes `share` and, with `cites`, a decision is a source too. A session that does not fit is not in `carried`, and is to go with a later one. */
export function reportFor({ sessions, projects, summary }: ReportFacts, check: string, { instructions = instructionsFor(check), share: each = SHARE, cites = false } = {}): { text: string; carried: Carried } {
  const head = `${instructions}\nDATA\n${summary ? `${lineOf({ yourLastSummary: summary })}\n` : ""}`, carried: Carried = { sessions: [], projects: [], decisions: [], sources: [] }, lines: string[] = [];
  let told = 0; // the decisions before this session, explained ones too: no two have one label
  let left = CHECK_BYTES - bytes(head);
  const share = Math.min(each.most, Math.max(each.least, Math.floor(left / Math.max(1, sessions.length))));
  for (const { key, conversation, title, project, state, stage, waitsFor, said, decisions, found, texts } of sessions) {
    const mine: string[] = [], add: Carried = { sessions: [], projects: [], decisions: [], sources: [] };
    let room = share, mineTold = 0;
    const put = (line: string) => { mine.push(line); room -= bytes(line); };
    /** The line of `text`, cut until it takes at most `most` bytes; none when hardly anything would be left. */
    const cut = (text: string, most: number, line: (text: string) => object) => {
      for (let size = Math.min(TEXT, text.length); ; size = Math.floor(size * 0.8)) {
        const shorter = clip(text, size), written = lineOf(line(shorter));
        if (bytes(written) <= most) return { text: shorter, written };
        if (size < 100) return;
      }
    };
    let place = carried.projects.find((one) => one.key === project.key);
    if (!place) {
      place = { label: `P${carried.projects.length + 1}`, key: project.key };
      add.projects.push(place);
      put(lineOf({ project: place.label, name: oneLine(project.name, 80), ...(projects[project.key] ? { yourWords: projects[project.key] } : {}) }));
    }
    const label = `S${carried.sessions.length + 1}`;
    add.sessions.push({ label, key, conversation });
    put(lineOf({ session: label, project: place.label, title: oneLine(title, 300), state, ...(stage ? { stage } : {}), ...(waitsFor ? { waitsFor: oneLine(waitsFor, 150) } : {}), ...(said ? { yourAccount: { ...said, source: undefined } } : {}) }));
    const labelText = () => `T${carried.sources.length + add.sources.length + 1}`;
    /** False when there is no room for it. */
    const tell = (text: ReportText, most: number) => {
      const name = labelText(), line = cut(text.text, most, (shorter) => ({ source: name, session: text.session === key ? label : "another session", kind: text.kind, ...(text.to ? { to: oneLine(text.to, 80) } : {}), at: timeOf(text.at), text: shorter }));
      if (line) { put(line.written); add.sources.push({ ...text, text: line.text, label: name }); }
      return !!line;
    };
    // The other session of a message may have brought it already.
    const news = texts.filter((text) => !carried.sources.some(({ id, at }) => id === text.id && at === text.at)).sort((a, b) => b.at - a.at);
    // First what the session wrote last: a check that carries the session without it would count as having told it.
    const newest = news.find(({ kind }) => kind !== "user") ?? news[0];
    if (newest) tell(newest, Math.max(NEWEST, Math.floor(room / 2)));
    const some = decisions.slice(0, DECISIONS_EACH), each = Math.max(400, Math.floor(room / 2 / Math.max(1, some.length)));
    for (const { id, at, kind, text, answers, own, explained } of some) {
      const name = `D${told + mineTold + 1}`, line = cut(text, each, (shorter) => ({ decision: name, session: label, kind, text: shorter, answers: answers.map((answer) => oneLine(answer, 200)), ...(explained ? { explained } : {}) }));
      if (!line) continue;
      put(line.written);
      mineTold++;
      if (cites) add.sources.push({ label: name, id, kind: "message", session: key, at, text: line.text });
      if (!explained) add.decisions.push({ label: name, id, kind, answers: answers.length, ...(own ? { own } : {}) });
    }
    for (const { source, kind, at, text, quote, explained } of found) {
      const name = labelText(), lineWith = (text: string) => lineOf({ source: name, session: label, kind, at: timeOf(at), text, yourDecision: { ask: explained.ask, quote } });
      // Every one goes, since the answer drops those it does not give again; with little room, only its quote.
      const shown = bytes(lineWith(text)) <= room ? text : quote;
      put(lineWith(shown));
      add.sources.push({ label: name, id: source, kind, session: key, at, text: shown });
    }
    for (const text of news) if (text !== newest && !tell(text, room)) break;
    const size = mine.reduce((sum, line) => sum + bytes(line), 0);
    if (size > left) continue;
    left -= size;
    told += mineTold;
    lines.push(...mine);
    for (const part of ["sessions", "projects", "decisions", "sources"] as const) (carried[part] as object[]).push(...add[part]);
  }
  return { text: head + lines.join("\n"), carried };
}

const plain = (text: string) => text.replace(/\s+/g, " ").trim();
/** The words alone, without Markdown's marks and the addresses of its links. */
const bare = (text: string) => ` ${text.replace(/\[([^\][]*)\]\([^()\s]*\)/g, "$1").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
/** A record from before had the time of a status in its id. */
const sourceOf = ({ source }: Quoted) => source.replace(/^(status:.*):\d{12,}$/, "$1");
/** Whether two quotes are of the same words. */
export const sameWords = (a: Quoted, b: Quoted) => sourceOf(a) === sourceOf(b) && [[a.quote, b.quote], [b.quote, a.quote]].some(([text, part]) => text!.includes(part!) || (!!bare(part!).trim() && bare(text!).includes(bare(part!))));

/** The model's text on one line, or undefined when it is none, too long, or has characters that do not show or that turn the others around. */
export function said(value: unknown, most: number): string | undefined {
  if (typeof value !== "string") return;
  const text = plain(value);
  return text && text.length <= most && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text) ? text : undefined;
}
/** Words for a button, which it sends exactly as they are. */
function words(value: unknown): string | undefined {
  const text = said(value, MOST.answer);
  return text && !/[\r\n]/.test((value as string).trim()) && !/\p{DI}/u.test(text) && !/^[/!]/.test(text) ? text : undefined;
}
const none = (value: unknown) => value === undefined || value === null || value === "";

/** What the entry says of a decision with `count` answers, `offers` where the entry brings its own. */
function explainedIn(entry: any, count: number, own: boolean): Explained | undefined {
  const ask = said(entry?.ask, MOST.ask), why = said(entry?.why, MOST.why);
  if (!ask || !why || ask.split(" ").length > MOST.askWords) return;
  let answers: string[] | undefined, leading: unknown[] = none(entry.leads) ? [] : entry.leads;
  if (own && !none(entry.answers)) {
    if (!Array.isArray(entry.answers) || entry.answers.length !== 2) return;
    const both = entry.answers.map((one: any) => words(one?.text));
    if (!both[0] || !both[1] || both[0].toLowerCase() === both[1].toLowerCase()) return;
    answers = both as string[];
    leading = entry.answers.map((one: any) => one.leads);
  } else if (!none(entry.answers)) return;
  const places = answers?.length ?? count;
  if (!Array.isArray(leading) || leading.length !== places) return;
  const leads = leading.map((lead) => none(lead) ? null : said(lead, MOST.leads));
  if (leads.includes(undefined)) return;
  const more = none(entry.more) ? undefined : said(entry.more, MOST.more), { suggested } = entry;
  if (!none(entry.more) && !more) return;
  if (!none(suggested) && !(Number.isInteger(suggested) && suggested >= 0 && suggested < places)) return;
  return { ask, why, leads: leads as (string | null)[], ...(none(suggested) ? {} : { suggested }), ...(more ? { more } : {}), ...(answers ? { answers } : {}) };
}

/** The JSON object of a reply to the check or question `id`, or why there is none. */
export function objectOf(reply: string, id: string): { value: any } | { bad: string } {
  if (reply.length > REPLY) return { bad: "it was too long" };
  let value: any;
  try { value = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)); } catch { /* no object */ }
  if (typeof value?.check !== "string") return { bad: "it was not in the right form" };
  return value.check === id ? { value } : { bad: "it was about something else" };
}

/** What counts of the assistant's reply to `check`, or why the reply is none. */
export function readAnswer(reply: string, check: string, carried: Carried): Answer | { bad: string } {
  const read = objectOf(reply, check);
  if ("bad" in read) return read;
  const { value } = read;
  const lists = ["projects", "accounts", "explains", "decisions"].map((name) => value?.[name] ?? []);
  if (!lists.every(Array.isArray)) return { bad: "it was not in the right form" };
  const [projects, accounts, explains, decisions] = lists as any[][], by = <T extends { label: string }>(list: T[], label: unknown) => list.find((one) => one.label === label);
  const summary = said(value.summary, MOST.summary), answer: Answer = { ...(summary ? { summary } : {}), projects: {}, accounts: {}, explained: {}, found: [] };
  for (const entry of projects!) {
    const project = by(carried.projects, entry?.project), what = said(entry?.what, MOST.project);
    if (project && what) answer.projects[project.key] ??= what;
  }
  for (const entry of accounts!) {
    const session = by(carried.sessions, entry?.session), source = by(carried.sources, entry?.source);
    const what = said(entry?.what, MOST.what), now = said(entry?.now, MOST.what), next = none(entry?.next) ? undefined : said(entry.next, MOST.next), gets = said(entry?.gets, MOST.gets), says = said(entry?.says, MOST.says);
    if (session && source?.session === session.key && what && now && gets && says && (none(entry.next) || next)) answer.accounts[session.key] ??= { source: source.id, what, now, ...(next ? { next } : {}), gets, says };
  }
  for (const entry of explains!) {
    const decision = by(carried.decisions, entry?.decision), explained = decision && explainedIn(entry, decision.answers, !!decision.own);
    // An approval is the user's alone to weigh.
    if (explained && !(decision.kind === "approval" && explained.suggested !== undefined)) answer.explained[decision.id] ??= explained;
  }
  for (const entry of decisions!) {
    if (answer.found.length === MOST.own) break;
    const source = by(carried.sources, entry?.source), session = carried.sessions.find(({ key }) => key === source?.session), quote = typeof entry?.quote === "string" ? plain(entry.quote) : "";
    if (!source || !session || source.kind === "user" || quote.length < MOST.quoteLeast || quote.length > MOST.quote || !plain(source.text).includes(quote)) continue;
    const explained = explainedIn(entry, 0, true), about = none(entry.about) ? [] : entry.about;
    if (!explained?.answers || !Array.isArray(about)) continue;
    const others = about.map((label: unknown) => by(carried.sessions, label)?.key);
    if (others.includes(undefined)) continue;
    const found: Found = { id: `found:${createHash("sha256").update(JSON.stringify([source.id, quote])).digest("hex").slice(0, 32)}`, source: source.id, quote, kind: source.kind, session: session.key, conversation: session.conversation,
      at: source.at, text: around(source.text, quote), about: [...new Set([session.key, ...others as Side[]])], explained: explained as Found["explained"] };
    if (!answer.found.some((one) => sameWords(one, found))) answer.found.push(found);
  }
  return answer;
}
