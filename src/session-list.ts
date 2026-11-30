import { agentNames, type Agent } from "./config.ts";
import type { SessionActivity } from "./conversation.ts";
import { outsideOf, type Hapi, type ListedSession } from "./hapi.ts";
import type { ConversationNames, ConversationPins } from "./store.ts";
import { conversationActivity, list } from "./transcripts.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
type Row = SessionActivity & { replyRevision?: number; sessionId?: string; agentSessionId?: string; conversation?: { agent: Agent; id: string }; title: string; path: string; agent: string; active: boolean; lastUsedAt: number; pinned: boolean };
export const listed = ({ sessionId, conversation, title, path, agent, active, lastUsedAt, status, asking, pinned, replyRevision }: Row) => ({
    ...(conversation ? { conversation } : { sessionId }), title, folder: lastName(path), agent: agentNames[agent as Agent] ?? agent, active, lastUsedAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(pinned ? { pinned } : {}) });

/** How many rows in each workspace are working or waiting for the user (a reply, an approval or a prompt), by workspace id. */
export async function activityByWorkspace(rows: Row[], workspaceOf: (folder: string) => Promise<string | undefined>) {
  const tallies = new Map<string, { id: string; working: number; waiting: number }>();
  for (const row of rows) {
    const waiting = row.asking || row.status === "waiting" || row.status === "blocked";
    const id = (waiting || row.status === "running") && await workspaceOf(row.path);
    if (!id) continue;
    const tally = tallies.get(id) ?? { id, working: 0, waiting: 0 };
    tally[waiting ? "waiting" : "working"]++;
    tallies.set(id, tally);
  }
  return [...tallies.values()];
}

/** Reconcile hapi sessions and native transcripts once, retaining pins and live attachments. */
export function createSessionList(hapi: Hapi, claudePath: string, pins: ConversationPins, names: ConversationNames,
  rememberAttachment: (id: string, sessionId: string) => void) {
  return async function sessions(accept: (folder: string) => boolean = () => true) {
    const [own, { conversations, older, warning }] = await Promise.all([hapi.sessions(),
      list(claudePath, LISTED_SESSIONS, accept, (agent, id) => pins.has(agent, id))]);
    const isAttachment = async (sessionId: string) => outsideOf((await hapi.summary(sessionId).catch(() => null))?.metadata);
    const outside = new Map(conversations.map((conversation) => [`${conversation.agent}:${conversation.id}`, conversation]));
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
      if (!session.archived) rows.push(conversation ? { ...session, active: session.active || conversation.running,
        lastUsedAt: Math.max(session.lastUsedAt, conversation.lastWriteAt) } : session);
    }));
    for (const conversation of outside.values()) {
      const { agent, id, title, folder, running, lastWriteAt } = conversation;
      const attached = attachments.get(`${agent}:${id}`);
      // The Codex conversation screen takes status from its live hapi attachment. Claude Code takes it from its daemon.
      const activity = agent === "codex" && attached ? attached : conversationActivity(conversation);
      rows.push({ replyRevision: conversation.replyRevision, status: activity.status, asking: activity.asking, conversation: { agent, id },
        pinned: pins.has(agent, id), title: names.get(agent, id) ?? title, path: folder, agent, active: running || !!attached, lastUsedAt: lastWriteAt });
    }
    const visible: Row[] = [];
    for (const row of rows.filter((row) => accept(row.path)).sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
      if (visible.length >= LISTED_SESSIONS && !row.pinned) continue;
      // An older, unpinned transcript must not reappear as its more recent hapi attachment.
      if (row.sessionId && older.has(`${row.agent}:${row.agentSessionId}`) && await isAttachment(row.sessionId)) continue;
      visible.push(row);
    }
    return { rows: visible, warning };
  }
}
