// The catch-up: where every session on the graph stands, for someone who comes back. The state of each is worked out here
// from what the app knows, never by the assistant, whose saved accounts (assistant-notes.ts) only give the words. Pure,
// over the same reading as the graph and the list For you, so the three never disagree.
import type { ShownNotes } from "./assistant-notes.ts";
import type { Account } from "./assistant-report.ts";
import type { Decision } from "./for-you.ts";
import type { Side } from "./mailbox-log.ts";
import type { Graph, GraphSession } from "./session-graph.ts";

/**
 * `needs`: something waits for the user; `stuck`: it waits for sessions that wait for it, or for one that stopped, and
 * nothing will change that; `stopped`: work is left and nothing wakes it; `nearly`: its change was handed back;
 * `moving`: it works; `waiting`: it is at rest; `done`: its change is in, or the user closed it.
 */
export type LineState = "needs" | "stuck" | "stopped" | "nearly" | "moving" | "waiting" | "done";
/** `fresh`: something changed since the user was last here. Without an `account` the screen shows the title and what the session said. */
export interface CatchUpLine { state: LineState; fresh?: true; account?: Omit<Account, "source"> }
/** `summary` and `projects` are the assistant's words, untrusted. `lines` has every session of the graph, by key. `current`:
    the assistant runs. Without it the words may be old, and only a catch-up that is open already goes on showing them. */
export interface CatchUp { current?: true; summary?: string; projects: Record<Side, string>; lines: Record<Side, CatchUpLine> }

const AT_REST = ["halted", "later", "closed"];

/** What the sessions stand at, or nothing while the assistant has no word on any of them. One that the graph only keeps
    as one of its project's newest (`kept`) has no line: nothing goes on there. */
export function catchUpOf({ projects, away }: Pick<Graph, "projects" | "away">, decisions: Decision[], { current, summary, projects: names, accounts }: ShownNotes): CatchUp | undefined {
  const sessions = new Map(projects.flatMap(({ orchestrator, sessions }) => [...orchestrator ? [orchestrator] : [], ...sessions.filter(({ kept }) => !kept)]).map((session) => [session.key, session]));
  if (![...sessions.keys()].some((key) => accounts[key])) return;
  // What the assistant found is its word, and a stop has a state of its own.
  const needed = new Set(decisions.flatMap(({ session, kind, answering }) => kind === "found" || kind === "stopped" || answering ? [] : [session]));
  const isStuck = (session: GraphSession) => {
    const passed = new Set<Side>();
    for (let at: GraphSession | undefined = session; at?.state === "waiting"; at = at.waitsFor === undefined ? undefined : sessions.get(at.waitsFor)) {
      if (passed.has(at.key)) return true;
      passed.add(at.key);
      if (at.waitsFor !== undefined && AT_REST.includes(sessions.get(at.waitsFor)?.state ?? "")) return true;
    }
    return false;
  };
  const stateOf = (session: GraphSession): LineState => {
    const { key, state, stage } = session;
    if (state === "asking" || needed.has(key)) return "needs";
    if (state === "merged" || state === "closed") return "done";
    if (state === "halted" || state === "later") return "stopped";
    if (isStuck(session)) return "stuck";
    if (stage === "handed-back" || stage === "in-review") return "nearly";
    return state === "working" ? "moving" : "waiting";
  };
  return { ...(current ? { current } : {}), ...(summary ? { summary } : {}), projects: Object.fromEntries(projects.flatMap(({ key }) => names[key] ? [[key, names[key]]] : [])),
    lines: Object.fromEntries([...sessions.values()].map((session) => {
      const { source: _, ...account } = accounts[session.key] ?? {} as Partial<Account>;
      return [session.key, { state: stateOf(session), ...(!away || Math.max(session.since, session.lastUsedAt) > away.from ? { fresh: true } : {}), ...(accounts[session.key] ? { account: account as CatchUpLine["account"] } : {}) }];
    })) };
}
