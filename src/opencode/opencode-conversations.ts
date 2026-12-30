// OpenCode conversations as this app shows them, from OpenCode's own store only (opencode-transcript.ts): listing,
// snapshot, history and watch. It starts, attaches and sends nothing. The store does not say what runs, so the activity
// is worked out from how the newest messages stand and when they were last written.
import type { AgentConversations, ConversationPage, Listed, SessionActivity } from "../agent-conversations.ts";
import { oneLine, watchAll } from "../agent-shared.ts";
import { pageBlocks } from "../blocks.ts";
import { isConversationId } from "../config.ts";
import type { ReplyQuestions } from "../reply-questions.ts";
import { NO_REPLY, replyTracker, watchTranscript, type LatestReply } from "../transcripts.ts";
import * as opencode from "./opencode-transcript.ts";

// An answer that is not finished counts as working only this long after the session or a subagent of it last wrote: an
// OpenCode that died leaves it so for ever.
const OPEN_TURN = 15 * 60_000;
// After a prompt or a step's tool calls the next answer follows at once. A denied approval ends a turn there, so this is short.
const NEXT_ANSWER = 60_000;
const READ_ONLY = "This app only shows OpenCode sessions for now. Continue it in OpenCode.";
// Messages first read for a row's latest reply; the whole page only when none of them holds one.
const REPLY_WITHIN = 10;

/** OpenCode conversations in the store under OpenCode's data folder `root`, for the agents table (agent-conversations.ts). */
export function createOpencodeConversations(root: string, questions: ReplyQuestions): AgentConversations {
  const recent = (at: number, within: number) => Date.now() - at < within;
  function works({ id, turn, lastWriteAt }: opencode.Session) {
    if (turn === "between") return recent(lastWriteAt, NEXT_ANSWER);
    return turn === "open" && (recent(lastWriteAt, OPEN_TURN) || recent(opencode.subagentsWroteAt(root, id), OPEN_TURN));
  }
  const activityOf = (session: opencode.Session, working: boolean, reply: LatestReply): SessionActivity =>
    working ? { status: "running" } : { status: "idle", ...questions.of("opencode", { id: session.id, lastWriteAt: session.lastWriteAt, reply }) };
  const rowOf = ({ id, title, folder, startedAt, lastWriteAt }: opencode.Session, reply: LatestReply, activity: SessionActivity): Listed =>
    ({ id, title: oneLine(title || "OpenCode conversation", 200), folder, startedAt, lastWriteAt, ...reply, activity: { ...activity, running: activity.status === "running" } });

  const replyOf = (entries: opencode.Positioned[]) => {
    const tracker = replyTracker();
    for (const entry of entries) tracker.take(entry, entry.position);
    // A message is a whole step, written long after its start, and also after a prompt that waited behind it.
    return { ...tracker.reply(), lastEntryAt: entries.reduce((last, { writtenAt }) => Math.max(last, writtenAt), 0) };
  };
  // Each row's latest reply, kept while its session's mark stays the same.
  const replies = new Map<string, { mark: string; reply: LatestReply }>();
  function latestReply({ id, mark }: opencode.Session): LatestReply {
    const kept = replies.get(id);
    if (kept?.mark === mark) return kept.reply;
    try {
      let { entries, before } = opencode.page(root, id, { limit: REPLY_WITHIN }), reply = replyOf(entries);
      if (!reply.replyRevision && before !== null) reply = replyOf(opencode.page(root, id).entries);
      replies.set(id, { mark, reply });
      return reply;
    } catch { return NO_REPLY; } // read again at the next look
  }

  return {
    async candidates() {
      let sessions: opencode.Session[];
      try { sessions = opencode.sessions(root).filter(({ id }) => isConversationId("opencode", id)); }
      catch (error) { return { candidates: [], warning: (error as Error).message }; }
      const listed = new Set(sessions.map(({ id }) => id));
      for (const id of replies.keys()) if (!listed.has(id)) replies.delete(id);
      return { candidates: sessions.map((session) => ({ id: session.id, lastWriteAt: session.lastWriteAt, look: async (accept: (folder: string) => boolean) => {
        const { id, lastWriteAt, lastMessageAt } = session, listed = accept(session.folder);
        let working = false;
        try { working = works(session); } catch { /* Its subagents could not be read now, so nothing shows that it works. */ }
        if (!listed && !working && !questions.mayAsk("opencode", id, lastWriteAt)) return;
        const reply = !listed && working ? NO_REPLY : latestReply(session), row = rowOf(session, reply, activityOf(session, working, reply));
        return listed || working || row.activity.asking ? { row, listed, messages: { end: lastMessageAt,
          since: async (after: number) => lastMessageAt > after && opencode.page(root, id).entries.some((entry) =>
            entry.position > after && (entry.unread || entry.parts.some((part) => part.type === "user"))),
          firstPrompt: async (time: number, from: number, counts: (text: string) => boolean) => opencode.firstPromptAfter(root, id, time, from, counts) } } : undefined;
      } })) };
    },

    async read(id) {
      const session = opencode.session(root, id);
      if (!session) return;
      const { entries, before } = opencode.page(root, id), reply = replyOf(entries);
      const shown: ConversationPage = { blocks: pageBlocks(entries, session.folder).blocks, cannotSend: READ_ONLY,
        model: session.model ?? null, effort: session.effort ?? null, permissionMode: null, choices: { models: [], efforts: [], permissionModes: [] } };
      return { listed: rowOf(session, reply, activityOf(session, works(session), reply)), before, page: shown };
    },

    async now(id) {
      const session = opencode.session(root, id);
      if (!session) return;
      const working = session.turn === "open" || works(session);
      const { asking } = activityOf(session, working, replyOf(opencode.page(root, id).entries));
      return { folder: session.folder, runs: working ? "turn" : "nothing", needsUser: !!asking };
    },

    async history(id, before) {
      const session = opencode.session(root, id);
      if (!session) return;
      const { entries, before: earlier } = opencode.page(root, id, { before });
      return entries.length || earlier !== null ? { blocks: pageBlocks(entries, session.folder).blocks, before: earlier } : undefined;
    },

    // Every OpenCode session writes to the same files, so only a change of this one's mark counts.
    watch(id, onChange) {
      let last: string | undefined | null = null;
      const look = () => {
        let mark: string | undefined;
        try { mark = opencode.session(root, id)?.mark; } catch (error) { mark = (error as Error).message; }
        if (mark === last) return;
        last = mark;
        onChange();
      };
      return watchAll(opencode.databaseFiles(root).map((path) => () => watchTranscript(async () => path, look)));
    },
  };
}
