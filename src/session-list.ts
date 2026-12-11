import type { AgentConversations, Candidate, Listed } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import type { SessionActivity } from "./transcripts.ts";
import type { ConversationNames, ConversationPins } from "./store.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
/** A conversation with its activity and this app's name and pin; `running` is its agent's answer: its row shows as active. */
export type Row = SessionActivity & Pick<Listed, "id" | "folder" | "lastWriteAt" | "replyRevision">
  & { agent: Agent; running: boolean; title: string; pinned: boolean };
export const listed = ({ agent, id, title, folder, running, lastWriteAt, status, asking, pinned, replyRevision }: Row) => ({
    conversation: { agent, id }, title, folder: lastName(folder), agentName: agentNames[agent], active: running, lastUsedAt: lastWriteAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}) });

// A row's own identity, the same in every listing: its conversation's agent and id.
const activityKey = (row: Row) => `${row.agent}:${row.id}`;

/**
 * Which rows in each workspace are working or waiting for the user (a reply, an approval or a prompt), by workspace id,
 * each as an opaque key that stays the same from one listing to the next. `place` answers the workspace id of each
 * folder it can, asked once with all the folders of such rows.
 */
export async function activityByWorkspace(rows: Row[], place: (folders: string[]) => Promise<Map<string, string>>) {
  const needsUser = (row: Row) => row.asking || row.status === "waiting" || row.status === "blocked";
  const live = rows.filter((row) => needsUser(row) || row.status === "running");
  const places = await place([...new Set(live.map((row) => row.folder))]);
  const workspaces = new Map<string, { id: string; working: string[]; waiting: string[] }>();
  for (const row of live) {
    const id = places.get(row.folder);
    if (!id) continue;
    const entry = workspaces.get(id) ?? { id, working: [], waiting: [] };
    entry[needsUser(row) ? "waiting" : "working"].push(activityKey(row));
    workspaces.set(id, entry);
  }
  return [...workspaces.values()];
}

/**
 * The sidebar's rows: the LISTED_SESSIONS most recently written conversations of every agent whose folder `accept`s,
 * and pinned ones beyond that cut, newest first, each with its activity as its agent answers it and this app's name and
 * pin. `counted` adds the other conversations that may still run or ask, in any folder, for the workspace activity
 * counts. A conversation neither listable nor able to run is passed over before any transcript is read. Throws nothing;
 * `warning` says what could not be read.
 */
export function createSessionList(agents: Record<Agent, Pick<AgentConversations, "candidates">>, pins: ConversationPins, names: ConversationNames) {
  const rowOf = (agent: Agent, { id, title, folder, lastWriteAt, replyRevision, activity: { running, status, asking } }: Listed): Row =>
    ({ agent, id, title: names.get(agent, id) ?? title, folder, running, lastWriteAt, replyRevision, status, asking, pinned: pins.has(agent, id) });
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const answers = await Promise.all((Object.entries(agents) as [Agent, Pick<AgentConversations, "candidates">][])
      .map(async ([agent, conversations]) => ({ agent, ...await conversations.candidates() })));
    // Newest first; the agents table's order breaks a tie.
    const candidates: { agent: Agent; candidate: Candidate }[] = answers
      .flatMap(({ agent, candidates }) => candidates.map((candidate) => ({ agent, candidate })))
      .sort((a, b) => b.candidate.lastWriteAt - a.candidate.lastWriteAt);
    const rows: Row[] = [], live: Row[] = [];
    for (const { agent, candidate } of candidates) {
      const listable = rows.length < LISTED_SESSIONS || pins.has(agent, candidate.id);
      if (!listable && !candidate.mayRun) continue;
      const looked = await candidate.look(listable ? accept : undefined);
      if (looked) (looked.listed ? rows : live).push(rowOf(agent, looked.row));
    }
    const warnings = answers.flatMap(({ warning }) => warning ? [warning] : []);
    return { rows, counted: [...rows, ...live], warning: warnings.length ? warnings.join(" ") : undefined };
  }
}
