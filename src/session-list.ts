import { agentNames, type Agent } from "./config.ts";
import type { SessionActivity } from "./conversation.ts";
import { outsideOf, type Hapi, type ListedSession } from "./hapi.ts";
import type { ConversationNames, ConversationPins, DismissedQuestions } from "./store.ts";
import { CODEX_ASKING, conversationActivity, list } from "./transcripts.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
export type Row = SessionActivity & { replyRevision?: number; sessionId?: string; agentSessionId?: string; conversation?: { agent: Agent; id: string }; title: string; path: string; agent: string; active: boolean; lastUsedAt: number; pinned: boolean; unlisted?: boolean; key?: string };
export const listed = ({ sessionId, conversation, title, path, agent, active, lastUsedAt, status, asking, pinned, replyRevision }: Row) => ({
    ...(conversation ? { conversation } : { sessionId }), title, folder: lastName(path), agent: agentNames[agent as Agent] ?? agent, active, lastUsedAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}) });

// A row's own identity, the same in every listing: a hapi session's id, else its conversation's agent and id. Not the
// agent session id, which a hapi session gets only after it starts. One limit: a hapi-started session's transcript may
// list as its own conversation until hapi reports that id, and that key then ends while the session runs.
// A Codex conversation with a live hapi attachment carries that session's key: a listing that leaves the conversation
// out lists the attachment as a plain hapi row instead.
const activityKey = (row: Row) => row.key ?? (row.sessionId ? `hapi:${row.sessionId}` : `${row.conversation!.agent}:${row.conversation!.id}`);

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
 * Reconcile hapi sessions and native transcripts once, retaining pins and live attachments. `rows` is what the sidebar
 * lists; `counted` also has every other hapi session and possibly running conversation, in any folder, for activity counts.
 */
export function createSessionList(hapi: Hapi, claudePath: string, pins: ConversationPins, names: ConversationNames,
  dismissed: DismissedQuestions, rememberAttachment: (id: string, sessionId: string) => void) {
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const [own, { conversations, live, older, warning }] = await Promise.all([hapi.sessions(),
      list(claudePath, LISTED_SESSIONS, accept, (agent, id) => pins.has(agent, id))]);
    const isAttachment = async (sessionId: string) => outsideOf((await hapi.summary(sessionId).catch(() => null))?.metadata);
    const keyOf = (conversation: { agent: string; id: string }) => `${conversation.agent}:${conversation.id}`;
    const listable = new Set(conversations.map(keyOf));
    const outside = new Map([...live, ...conversations].map((conversation) => [keyOf(conversation), conversation]));
    const attachments = new Map<string, ListedSession>();
    const rows: Row[] = [];
    await Promise.all(own.map(async (session: ListedSession) => {
      const key = `${session.agent}:${session.agentSessionId}`, conversation = outside.get(key);
      if (conversation && await isAttachment(session.sessionId)) {
        if (session.active) {
          attachments.set(key, session);
          if (conversation.agent === "claude") rememberAttachment(conversation.id, session.sessionId);
        }
        return;
      }
      outside.delete(key);
      // A conversation the sidebar does not list leaves its hapi session as it is.
      if (!session.archived) rows.push(conversation && listable.has(key) ? { ...session, active: session.active || conversation.running,
        lastUsedAt: Math.max(session.lastUsedAt, conversation.lastWriteAt) } : session);
    }));
    for (const conversation of outside.values()) {
      const { agent, id, title, folder, running, lastWriteAt } = conversation;
      const attached = attachments.get(`${agent}:${id}`);
      // The Codex conversation screen takes status from its live hapi attachment. Claude Code takes it from its daemon.
      const activity = agent === "codex" && attached ? attached : conversationActivity(conversation, dismissed.get(agent, id));
      rows.push({ replyRevision: conversation.replyRevision, status: activity.status, asking: activity.asking, conversation: { agent, id },
        pinned: pins.has(agent, id), title: names.get(agent, id) ?? title, path: folder, agent, active: running || !!attached, lastUsedAt: lastWriteAt,
        ...(listable.has(keyOf(conversation)) ? {} : { unlisted: true }), ...(agent === "codex" && attached ? { key: `hapi:${attached.sessionId}` } : {}) });
    }
    const visible: Row[] = [];
    for (const row of rows.filter((row) => !row.unlisted && accept(row.path)).sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
      if (visible.length >= LISTED_SESSIONS && !row.pinned) continue;
      // An older, unpinned transcript must not reappear as its more recent hapi attachment.
      if (row.sessionId && older.has(`${row.agent}:${row.agentSessionId}`) && await isAttachment(row.sessionId)) continue;
      visible.push(row);
    }
    // A shown row counts as the sidebar shows it. A hidden Codex conversation outside hapi counts while it runs or is
    // attached, or for CODEX_ASKING after its last write while it asks, whichever cutoff hid it.
    const shown = new Set(visible);
    const counted = rows.filter((row) => shown.has(row) || row.conversation?.agent !== "codex" || row.active
      || Date.now() - row.lastUsedAt < CODEX_ASKING);
    return { rows: visible, counted, warning };
  }
}
