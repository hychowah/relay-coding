import type { AgentConversations, Candidate, Listed, SessionActivity } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import { LOCAL_DEVICE, placeOf } from "./devices.ts";
import type { ConversationNames, ConversationPins } from "./store.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
/** A conversation with its activity and this app's name and pin; `running` is its agent's answer: its row shows as active. */
type Row = SessionActivity & Pick<Listed, "id" | "folder" | "lastWriteAt" | "replyRevision">
  & { agent: Agent; running: boolean; title: string; pinned: boolean };
// `onDevice` marks a conversation in a folder on another device, which the coding mailbox cannot reach (mentions.js).
export const listed = ({ agent, id, title, folder, running, lastWriteAt, status, asking, pinned, replyRevision }: Row) => ({
    conversation: { agent, id }, title, folder: lastName(folder), agentName: agentNames[agent], active: running, lastUsedAt: lastWriteAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}),
    ...(placeOf(folder).device !== LOCAL_DEVICE ? { onDevice: true } : {}) });

// A row's own identity, the same in every listing: its conversation's agent and id.
const activityKey = (row: Row) => `${row.agent}:${row.id}`;

/** Visible workspaces in menu order, with their worktrees refreshed for the sessions' folders. */
type Placement = (folders: string[]) => Promise<{ id: string; folders: string[] }[]>;
async function activityByWorkspace(rows: Row[], latest: Map<string, number>, place: Placement) {
  const needsUser = (row: Row) => row.asking || row.status === "waiting" || row.status === "blocked";
  const live = rows.filter((row) => needsUser(row) || row.status === "running");
  const spaces = await place([...latest.keys()]);
  // A repository and an added worktree can list the same session. Both move up, but count each live session once.
  const workspaceOrder = spaces.map(({ id, folders }) => ({
    id, at: folders.reduce((last, folder) => Math.max(last, latest.get(folder) ?? 0), 0),
  })).sort((a, b) => b.at - a.at).map(({ id }) => id);
  const workspaces = new Map<string, { id: string; working: string[]; waiting: string[] }>();
  for (const row of live) {
    const id = spaces.find((space) => space.folders.includes(row.folder))?.id;
    if (!id) continue;
    const entry = workspaces.get(id) ?? { id, working: [], waiting: [] };
    entry[needsUser(row) ? "waiting" : "working"].push(activityKey(row));
    workspaces.set(id, entry);
  }
  return { activity: [...workspaces.values()], workspaceOrder };
}

/**
 * The sidebar's rows: the LISTED_SESSIONS most recently written conversations of every agent whose folder `accept`s,
 * and pinned ones beyond that cut, newest first, each with its activity as its agent answers it and this app's name and
 * pin. Menu order includes idle sessions beyond that cut. Activity also counts conversations that may still run or ask,
 * in any folder. `place` supplies the menu IDs and worktree lookup. `warning` says what could not be read.
 */
export function createSessionList(agents: Record<Agent, Pick<AgentConversations, "candidates">>, pins: ConversationPins, names: ConversationNames,
  place: Placement) {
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
    const latest = new Map<string, number>();
    for (const { agent, candidate } of candidates) {
      const listable = rows.length < LISTED_SESSIONS || pins.has(agent, candidate.id);
      const looked = await candidate.look((folder) => {
        if (!latest.has(folder)) latest.set(folder, candidate.lastWriteAt);
        return listable && accept(folder);
      });
      if (looked) (looked.listed ? rows : live).push(rowOf(agent, looked.row));
    }
    const warnings = answers.flatMap(({ warning }) => warning ? [warning] : []);
    return { rows, ...await activityByWorkspace([...rows, ...live], latest, place), warning: warnings.length ? warnings.join(" ") : undefined };
  }
}
