import { agentNames } from "./config.ts";
import type { Conversation, SessionActivity } from "./transcripts.ts";
import type { ConversationNames, ConversationPins, DismissedQuestions } from "./store.ts";
import { conversationActivity, list } from "./transcripts.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
/** A conversation with its activity and this app's name and pin; `running` also holds while this app's Codex connection follows it. */
export type Row = SessionActivity & Pick<Conversation, "agent" | "id" | "folder" | "lastWriteAt" | "running" | "replyRevision"> & { title: string; pinned: boolean };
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
 * The sidebar's rows: `list`'s recent Claude Code and Codex conversations whose folder `accept`s, and pinned ones beyond
 * its cutoff, each with its activity and this app's name and pin. `counted` adds `list`'s other conversations that may
 * still run, in any folder, for the workspace activity counts. A Codex conversation's activity is `codexActivity`'s, the
 * rule its page uses too; `codexFollowed` says whether this app's Codex connection follows one, which lists it however
 * long it has been quiet. Throws nothing; `warning` says what could not be read.
 */
export function createSessionList(claudePath: string, pins: ConversationPins, names: ConversationNames,
  dismissed: DismissedQuestions, codexActivity: (conversation: Conversation) => SessionActivity & { followed: boolean },
  codexFollowed: (id: string) => boolean) {
  const rowOf = (conversation: Conversation): Row => {
    const { agent, id, title, folder, running, lastWriteAt, replyRevision } = conversation;
    const { followed, status, asking } = agent === "codex" ? codexActivity(conversation) : { ...conversationActivity(conversation, dismissed.get(agent, id)), followed: false };
    return { agent, id, title: names.get(agent, id) ?? title, folder, running: running || followed, lastWriteAt, replyRevision,
      status, asking, pinned: pins.has(agent, id) };
  };
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const { conversations, live, warning } = await list(claudePath, LISTED_SESSIONS, accept, (agent, id) => pins.has(agent, id), codexFollowed);
    const rows = conversations.map(rowOf);
    return { rows, counted: [...rows, ...live.map(rowOf)], warning };
  }
}
