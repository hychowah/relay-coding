// What the page assistant said that still stands: an account of each session, a few words on each project, a summary, an
// explanation of each open decision and the decisions it found. Pure rules over the one record that assistant.ts saves:
// which sessions a check is due for, what a check and its answer change, and what may show while a project is hidden.
import type { Agent } from "./config.ts";
import type { Side } from "./mailbox-log.ts";
import { sameWords, type Account, type Answer, type Carried, type Explained, type Found, type Quoted } from "./assistant-report.ts";

/** What a session stands at, to tell whether it has anything new: a digest of its latest reply, its status and its stage,
    its newest message to another session, and its open decisions. That its process runs or stopped is not in it. */
export interface Stamp { basis: string; message: number; decisions: string[] }
/** `told`: every project the session that wrote it had been told of, since its words may speak of any of them. */
type Kept<T> = T & { told: Side[] };
/** `owed`: the check that carried this state brought no good answer, so the state goes along with the next. `at`: up to when the last good one read. */
interface SessionNote extends Stamp { owed?: true; at?: number; told?: Side[]; account?: Account }
export interface Notes {
  summary?: Kept<{ text: string }>;
  projects: Record<Side, Kept<{ what: string }>>;
  sessions: Record<Side, SessionNote>;
  explained: Record<string, Kept<Explained>>; // by the decision's id
  found: Kept<Found & { checked: number }>[]; // `checked`: when the check was sent that last said so
}
export const NO_NOTES: Notes = { projects: {}, sessions: {}, explained: {}, found: [] };

const WEEK = 7 * 24 * 60 * 60_000; // ms the account of a session that left the graph is kept
const kept = <T>(all: Record<string, T>, stays: (one: T, key: string) => boolean) => Object.fromEntries(Object.entries(all).filter(([key, one]) => stays(one, key)));

/** The notes whose writer knew of none of the projects `hides`. The user hides those now, so the others are neither shown nor sent. */
export function without(notes: Notes, hides: ReadonlySet<Side>): Notes {
  const free = ({ told }: { told?: Side[] }) => !told?.some((key) => hides.has(key));
  return { ...(notes.summary && free(notes.summary) ? { summary: notes.summary } : {}), projects: kept(notes.projects, free), sessions: kept(notes.sessions, free), explained: kept(notes.explained, free), found: notes.found.filter(free) };
}
/** Every project these notes may speak of. */
export const toldIn = ({ summary, projects, sessions, explained, found }: Notes): Side[] =>
  [...new Set([...(summary ? [summary] : []), ...Object.values(projects), ...Object.values(sessions), ...Object.values(explained), ...found].flatMap(({ told }) => told ?? []))];

const isNew = (now: Stamp, note?: SessionNote) => !note || note.basis !== now.basis || now.message > note.message || now.decisions.some((id) => !note.decisions.includes(id));
/** The sessions with something new, and those still owed an answer, which are no reason for a check by themselves. First
    those with a decision that is not explained, then those longest without a check. */
export function dueIn(notes: Notes, now: ReadonlyMap<Side, Stamp>): { fresh: Side[]; owed: Side[] } {
  const waits = (key: Side) => Number(now.get(key)!.decisions.some((id) => !notes.explained[id]));
  const all = [...now.keys()].sort((a, b) => waits(b) - waits(a) || (notes.sessions[a]?.at ?? 0) - (notes.sessions[b]?.at ?? 0));
  const fresh = all.filter((key) => isNew(now.get(key)!, notes.sessions[key]));
  return { fresh, owed: all.filter((key) => notes.sessions[key]?.owed && !fresh.includes(key)) };
}

/** Once a check is sent: what it carried is not told again by itself. What is over is dropped: `now` has every session of the graph. */
export function sent(notes: Notes, carried: Carried, now: ReadonlyMap<Side, Stamp>, at: number): Notes {
  const open = new Set([...now.values()].flatMap(({ decisions }) => decisions));
  const sessions = kept(notes.sessions, (note, key) => now.has(key) || (note.at ?? 0) > at - WEEK);
  for (const { key } of carried.sessions) sessions[key] = { ...sessions[key], ...now.get(key)!, owed: true };
  return { ...notes, sessions, explained: kept(notes.explained, (_, id) => open.has(id)), found: notes.found.filter(({ session }) => now.has(session)) };
}

/** Once a pause called that check off: what it carried is new again. */
export function calledOff(notes: Notes, carried: Carried): Notes {
  const sessions = { ...notes.sessions };
  for (const { key } of carried.sessions) if (sessions[key]) sessions[key] = { ...sessions[key], basis: "" };
  return { ...notes, sessions };
}

/** With the good answer to the check sent `at`. A session it carried has only the decisions found now; the others keep theirs. */
export function answered(notes: Notes, { summary, projects, accounts, explained, found }: Answer, carried: Carried, at: number, told: Side[]): Notes {
  // The same words keep their id, so what the user did with the card holds. No two get one id.
  const given = new Set(found.map(({ id }) => id));
  const idOf = (one: Found) => {
    const id = notes.found.some((before) => before.id === one.id) ? one.id : notes.found.find((before) => !given.has(before.id) && sameWords(before, one))?.id ?? one.id;
    given.add(id);
    return id;
  };
  const keep = <T extends object>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).map(([key, one]) => [key, { ...one, told }])), sessions = { ...notes.sessions };
  for (const { key } of carried.sessions) {
    const { owed: _, ...note } = sessions[key]!, account = accounts[key] ?? note.account;
    sessions[key] = { ...note, at, told, ...(account ? { account } : {}) };
  }
  return {
    ...(summary ? { summary: { text: summary, told } } : notes.summary ? { summary: notes.summary } : {}), sessions,
    projects: { ...notes.projects, ...keep(Object.fromEntries(Object.entries(projects).map(([key, what]) => [key, { what }]))) }, explained: { ...notes.explained, ...keep(explained) },
    found: [...notes.found.filter(({ session }) => !carried.sessions.some(({ key }) => key === session)), ...found.map((one) => ({ ...one, id: idOf(one), checked: at, told }))],
  };
}

/** What the screen gets of the notes (for-you.ts, catch-up.ts): the account of each session, each explanation by its
    decision's id, and what the assistant found. `current`: it is on and
    can run, so its accounts are kept up to date. `session`: its conversation while it is on. */
export interface ShownNotes { current?: true; session?: { agent: Agent; id: string }; summary?: string; projects: Record<Side, string>; accounts: Record<Side, Account>; explained: Record<string, Explained>; found: Notes["found"] }
export const shownOf = (notes: Notes, dismissed: Quoted[]): ShownNotes => ({
  ...(notes.summary ? { summary: notes.summary.text } : {}),
  projects: Object.fromEntries(Object.entries(notes.projects).map(([key, { what }]) => [key, what])),
  accounts: Object.fromEntries(Object.entries(notes.sessions).flatMap(([key, { account }]) => account ? [[key, account]] : [])),
  explained: Object.fromEntries(Object.entries(notes.explained).map(([id, { told: _, ...explained }]) => [id, explained])),
  found: notes.found.filter((one) => !dismissed.some((quoted) => sameWords(quoted, one))),
});
