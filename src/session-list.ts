import { agentNames, type Agent } from "./config.ts";
import type { Conversation, SessionActivity } from "./transcripts.ts";
import type { ConversationNames, ConversationPins, DismissedQuestions } from "./store.ts";
import { CODEX_ASKING, conversationActivity, list } from "./transcripts.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
export type Row = SessionActivity & { replyRevision?: number; conversation: { agent: Agent; id: string }; title: string; path: string; agent: Agent; active: boolean; lastUsedAt: number; pinned: boolean; unlisted?: boolean };
export const listed = ({ conversation, title, path, agent, active, lastUsedAt, status, asking, pinned, replyRevision }: Row) => ({
    conversation, title, folder: lastName(path), agent: agentNames[agent], active, lastUsedAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}) });

// A row's own identity, the same in every listing: its conversation's agent and id.
const activityKey = (row: Row) => `${row.conversation.agent}:${row.conversation.id}`;

/**
 * Which rows in each workspace are working or waiting for the user (a reply, an approval or a prompt), by workspace id,
 * each as an opaque key that stays the same from one listing to the next. `place` answers the workspace id of each
 * folder it can, asked once with all the folders of such rows.
 */
export async function activityByWorkspace(rows: Row[], place: (folders: string[]) => Promise<Map<string, string>>) {
  const needsUser = (row: Row) => row.asking || row.status === "waiting" || row.status === "blocked";
  const live = rows.filter((row) => needsUser(row) || row.status === "running");
  const places = await place([...new Set(live.map((row) => row.path))]);
  const workspaces = new Map<string, { id: string; working: string[]; waiting: string[] }>();
  for (const row of live) {
    const id = places.get(row.path);
    if (!id) continue;
    const entry = workspaces.get(id) ?? { id, working: [], waiting: [] };
    entry[needsUser(row) ? "waiting" : "working"].push(activityKey(row));
    workspaces.set(id, entry);
  }
  return [...workspaces.values()];
}

/**
 * The sidebar's rows: the recent Claude Code and Codex conversations whose folder `accept`s, pinned ones beyond the
 * cutoff, each with this app's name and pin; `counted` adds the conversations that may still run, in any folder, for
 * the workspace activity counts. A Codex conversation's activity is `codexActivity`'s, the rule its page uses too;
 * `codexFollowed` says whether this app's Codex connection follows one, which lists it however long it has been quiet.
 * Throws nothing; `warning` says what could not be read.
 */
export function createSessionList(claudePath: string, pins: ConversationPins, names: ConversationNames,
  dismissed: DismissedQuestions, codexActivity: (conversation: Conversation) => SessionActivity & { followed: boolean },
  codexFollowed: (id: string) => boolean) {
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const { conversations, live, warning } = await list(claudePath, LISTED_SESSIONS, accept, (agent, id) => pins.has(agent, id), codexFollowed);
    const listable = new Set(conversations);
    const rows: Row[] = [...conversations, ...live].map((conversation) => {
      const { agent, id, title, folder, running, lastWriteAt } = conversation;
      const { followed, ...activity } = agent === "codex" ? codexActivity(conversation) : { ...conversationActivity(conversation, dismissed.get(agent, id)), followed: false };
      return { replyRevision: conversation.replyRevision, status: activity.status, asking: activity.asking, conversation: { agent, id },
        pinned: pins.has(agent, id), title: names.get(agent, id) ?? title, path: folder, agent, active: running || followed, lastUsedAt: lastWriteAt,
        ...(listable.has(conversation) ? {} : { unlisted: true }) };
    });
    const visible: Row[] = [];
    for (const row of rows.filter((row) => !row.unlisted && accept(row.path)).sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
      if (visible.length >= LISTED_SESSIONS && !row.pinned) continue;
      visible.push(row);
    }
    // A shown row counts as the sidebar shows it. A hidden Codex conversation counts while it runs or is followed, or
    // for CODEX_ASKING after its last write while it asks, whichever cutoff hid it.
    const shown = new Set(visible);
    const counted = rows.filter((row) => shown.has(row) || row.conversation.agent !== "codex" || row.active
      || Date.now() - row.lastUsedAt < CODEX_ASKING);
    return { rows: visible, counted, warning };
  }
}
