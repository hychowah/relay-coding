import type { AgentConversations, Listed, SessionActivity } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import { LOCAL_DEVICE, placeOf } from "./devices.ts";
import type { ConversationNames, ConversationPins, SessionCleanup } from "./store.ts";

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

/** Finishing never hides a turn, a prompt or an approval. An idle worker may still have a process. */
export const canFinish = (activity: SessionActivity) =>
  !activity.asking && (activity.status === "idle" || activity.status === "stopped");

/**
 * Recent and Finished each get their own cut. A manual choice brings a session to the front of its list,
 * without changing the transcript's age or the workspace order. Pins beyond the recent cut still show.
 * Activity counts include conversations outside either list. An agent with an uncertain roster stays visible.
 */
export function createSessionList(agents: Record<Agent, Pick<AgentConversations, "candidates">>, pins: ConversationPins, names: ConversationNames,
  cleanup: SessionCleanup, place: Placement) {
  const rowOf = (agent: Agent, { id, title, folder, lastWriteAt, replyRevision, activity: { running, status, asking } }: Listed): Row =>
    ({ agent, id, title: names.get(agent, id) ?? title, folder, running, lastWriteAt, replyRevision, status, asking, pinned: pins.has(agent, id) });
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const answers = await Promise.all((Object.entries(agents) as [Agent, Pick<AgentConversations, "candidates">][])
      .map(async ([agent, conversations]) => ({ agent, ...await conversations.candidates() })));
    const days = cleanup.days, cutoff = days === null ? -Infinity : Date.now() - days * 86_400_000;
    const candidates = answers.flatMap(({ agent, candidates, warning }) => candidates.map((candidate) => {
      const choice = cleanup.choice(agent, candidate.id);
      const at = Math.max(candidate.lastWriteAt, choice?.at ?? 0);
      return { agent, candidate, choice, at, warning };
    })).sort((a, b) => b.at - a.at);
    const rows: Row[] = [], finished: Row[] = [], live: Row[] = [];
    const latest = new Map<string, number>();
    for (const { agent, candidate, choice, at, warning } of candidates) {
      const pinned = pins.has(agent, candidate.id);
      const old = !warning && !pinned && at <= cutoff;
      const revision = warning ? undefined : choice?.finishedAtByte;
      // Once Finished fills up, an old transcript needs only the agent's usual activity check.
      const listable = pinned || (!old && rows.length < LISTED_SESSIONS)
        || ((old || revision !== undefined) && finished.length < LISTED_SESSIONS);
      const checkActivity = old && rows.length < LISTED_SESSIONS ? accept : undefined;
      let looked = await candidate.look((folder) => {
        latest.set(folder, Math.max(latest.get(folder) ?? 0, candidate.lastWriteAt));
        return listable && accept(folder);
      }, checkActivity);
      if (!looked) continue;
      // A waiting or working row still belongs in Recent even when older than a full Finished list.
      if (!looked.listed && checkActivity?.(looked.row.folder) && !canFinish(looked.row.activity)) {
        looked = await candidate.look(accept);
        if (!looked) continue;
      }
      const row = rowOf(agent, looked.row);
      if (!looked.listed) {
        live.push(row);
        continue;
      }
      const marked = canFinish(row) && revision !== undefined && looked.messages
        && !await looked.messages.since(revision).catch(() => true);
      if (marked || (old && canFinish(row))) {
        if (finished.length < LISTED_SESSIONS) finished.push(row);
      } else if (pinned || rows.length < LISTED_SESSIONS) rows.push(row);
      else live.push(row);
    }
    const warnings = answers.flatMap(({ warning }) => warning ? [warning] : []);
    return { rows, finished, days, ...await activityByWorkspace([...rows, ...live], latest, place), warning: warnings.length ? warnings.join(" ") : undefined };
  }
}
