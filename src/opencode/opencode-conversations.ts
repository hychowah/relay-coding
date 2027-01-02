// OpenCode conversations as this app shows and acts on them: listing, snapshot, history and watch from OpenCode's own
// store (opencode-transcript.ts) with what this app's OpenCode server holds (opencode-drive.ts), and the send and a change of
// the settings, which are refused while another program works in the session. The store does not say what runs, so whether another program works
// is worked out from how the newest messages stand and when they were last written. server.ts routes start, stop and
// answers to the driver.
import { uptime } from "node:os";
import type { AgentConversations, ConversationPage, Listed, MessageQueue, SessionActivity } from "../agent-conversations.ts";
import { oneLine, watchAll } from "../agent-shared.ts";
import { pageBlocks } from "../blocks.ts";
import { isConversationId } from "../config.ts";
import { RpcUnavailable } from "../json-rpc.ts";
import type { ReplyQuestions } from "../reply-questions.ts";
import { NO_REPLY, replyTracker, watchTranscript, type LatestReply } from "../transcripts.ts";
import type { OpencodeQueued } from "../store.ts";
import { NotNow, type OpencodeDrive, type OpencodeLive, type OpencodeNext } from "./opencode-drive.ts";
import type { OpencodeModels } from "./opencode-models.ts";
import { MODE_CHOICES } from "./opencode-modes.ts";
import { createOpencodeQueue, mayHaveArrived, type OpencodeQueue } from "./opencode-queue.ts";
import * as opencode from "./opencode-transcript.ts";

export interface OpencodeConversations extends AgentConversations {
  /** The user's message, before any that waits in `queue`; refused while another program works in the session. See OpencodeDrive.send for what each failure means. */
  send(id: string, message: { text: string; requestId: string }): Promise<void>;
  /** Saves the user's choice for the next message; see OpencodeDrive.choose. Refused while the session works. */
  setSettings(id: string, change: Parameters<OpencodeDrive["choose"]>[1]): "done" | "missing" | { refused: string };
  /** The messages of other sessions, which go by the same rules. */
  queue: Omit<OpencodeQueue, "waiting" | "first" | "onChange">;
  /** The messages that stopped because OpenCode shows their session no more: no list and no page has it, so only this does.
      `archived`: OpenCode still has it, with that `title`. `unsure`: the first message may have arrived before. */
  undelivered(): { id: string; at: number; archived: boolean; title?: string; unsure: boolean; queued: { messageId: string; from: string; text: string }[] }[];
}

// An answer that is not finished counts as working only this long after the session or a subagent of it last wrote: an
// OpenCode that died leaves it so for ever.
const OPEN_TURN = 15 * 60_000;
// After a prompt or a step's tool calls the next answer follows at once. A denied approval ends a turn there, so this is short.
const NEXT_ANSWER = 60_000;
const OTHER_PROGRAM = "OpenCode is working on this session in another program. Send to it or stop it there.";
// OpenCode takes a model, an effort or a mode only with a message.
const WORKS = "Wait until OpenCode ends its turn.";
// `dropped` and `stuck` change what may run without asking, so they show at the message box too (settingsWarning).
const NOTES: Record<NonNullable<OpencodeNext["state"]> | "none", string> = {
  none: "A change goes out with your next message here. Until then the session keeps what it has, also in the terminal.",
  waiting: "Your choice goes out with your next message here. Until then the session keeps what it had, also in the terminal.",
  dropped: "Another program changed this session after you chose here, so your choice was dropped.",
  stuck: "OpenCode did not leave Ask first, so this session still asks. For another mode, start a new session.",
};
const WAS_GONE = "This session was archived or deleted while they waited. They wait until you choose Go on";
// Messages first read for a row's latest reply; the whole page only when none of them holds one.
const REPLY_WITHIN = 10;

/** OpenCode conversations in the store under OpenCode's data folder `root`, for the agents table (agent-conversations.ts), with `drive`'s live state. */
export function createOpencodeConversations(root: string, drive: OpencodeDrive, models: Pick<OpencodeModels, "kept">, questions: ReplyQuestions, queued: OpencodeQueued): OpencodeConversations {
  // Nothing written before this computer started still runs.
  const recent = (at: number, within: number) => Date.now() - at < Math.min(within, uptime() * 1000);
  /** The turn is not this app's: that one runs in its server, or ended with it. */
  const notOwn = ({ id, prompt }: opencode.Session, live: OpencodeLive | undefined) => !live?.running && !(prompt && drive.sent(id, prompt));
  /** Whether another program works in the session. The one guard for the page's `cannotSend` and for `send`. */
  function otherProgram(session: opencode.Session, live: OpencodeLive | undefined) {
    const { id, turn, lastWriteAt } = session;
    if (turn === "ended" || !notOwn(session, live)) return false;
    if (turn === "between") return recent(lastWriteAt, NEXT_ANSWER);
    return recent(lastWriteAt, OPEN_TURN) || recent(opencode.subagentsWroteAt(root, id), OPEN_TURN);
  }
  /** A turn runs here or in another program, or a message is on its way. While the server is still asked after a restart of
      this app, a turn of this app's that has not ended counts too. */
  const works = (session: opencode.Session, live: OpencodeLive | undefined, elsewhere: boolean) =>
    !!live || elsewhere || (drive.finding() && session.turn !== "ended" && !notOwn(session, live));
  /** A held question waits and asks, a held approval waits; what `works` runs; else its latest reply may ask. */
  function activityOf(session: opencode.Session, live: OpencodeLive | undefined, elsewhere: boolean, reply: LatestReply): SessionActivity {
    const { id, lastWriteAt } = session, requests = [...live?.requests.values() ?? []];
    if (requests.some(({ followUp }) => followUp)) return { status: "waiting", asking: true };
    if (requests.length) return { status: "waiting" };
    return works(session, live, elsewhere) ? { status: "running" } : { status: "idle", ...questions.of("opencode", { id, lastWriteAt, reply }), needsFolder: true };
  }
  /** Asked twice: before a server is started for the message, and right before OpenCode gets it. */
  const send = (id: string, message: { text: string; requestId: string }, yields = () => {}) => drive.send(id, message, () => {
    yields();
    const session = opencode.session(root, id);
    if (!session) throw new RpcUnavailable("This session is no longer in OpenCode, or it is archived");
    if (otherProgram(session, drive.live(id))) throw new NotNow(OTHER_PROGRAM);
  });
  const queue = createOpencodeQueue({ store: queued, drive, send });
  /** As the page shows what waits; `error`: why it stopped. */
  function queueShown(id: string): MessageQueue | undefined {
    const waiting = queue.waiting(id);
    return waiting && { queued: waiting.queued.map(({ messageId, from, text }) => ({ requestId: messageId, from, text })), canHold: true,
      ...(waiting.sending ? { sending: waiting.queued[0]!.messageId } : {}), ...(waiting.stopped ? { error: waiting.stopped.reason, stoppedAt: waiting.stopped.at } : {}) };
  }
  const rowOf = ({ id, title, sent, sender, folder, startedAt, lastWriteAt, turn }: opencode.Session, reply: LatestReply, activity: SessionActivity): Listed =>
    ({ id, title: oneLine(title || "OpenCode conversation", 200), ...(sent ? { sent } : {}), ...(sender ? { sender } : {}), folder, startedAt, lastWriteAt, ...reply, ...(turn !== "ended" ? { cutOff: true as const } : {}), activity: { ...activity, running: activity.status !== "idle", ...(queue.waiting(id)?.stopped ? { held: true as const } : {}) } });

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

  /** Its row and its newest page, for `read` and `words`. */
  function opened(session: opencode.Session) {
    const { id } = session, live = drive.live(id), elsewhere = otherProgram(session, live), { entries, before } = opencode.page(root, id), reply = replyOf(entries), messageQueue = queueShown(id);
    return { live, elsewhere, listed: rowOf(session, reply, activityOf(session, live, elsewhere, reply)), before,
      page: { blocks: pageBlocks(entries, session.folder, live?.requests).blocks, ...(messageQueue ? { waits: { messageQueue } } : {}) } };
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
        const live = drive.live(id);
        let elsewhere = false;
        try { elsewhere = otherProgram(session, live); } catch { /* Its subagents could not be read now, so nothing shows that it works. */ }
        const working = works(session, live, elsewhere);
        if (!listed && !working && !queue.waiting(id)?.stopped && !questions.mayAsk("opencode", id, lastWriteAt)) return;
        const reply = !listed && working ? NO_REPLY : latestReply(session), row = rowOf(session, reply, activityOf(session, live, elsewhere, reply));
        return listed || working || row.activity.asking || row.activity.held ? { row, listed, messages: { end: lastMessageAt,
          since: async (after: number) => lastMessageAt > after && opencode.page(root, id).entries.some((entry) =>
            entry.position > after && (entry.unread || entry.parts.some((part) => part.type === "user"))),
          firstPrompt: async (time: number, from: number, counts: (text: string) => boolean) => opencode.firstPromptAfter(root, id, time, from, counts) } } : undefined;
      } })) };
    },

    async read(id) {
      const session = opencode.session(root, id);
      if (!session) return;
      const { live, elsewhere, listed, before, page } = opened(session), next = drive.next(id);
      const shown: ConversationPage = { ...page, ...(drive.unreadable ? { cannotSend: `${drive.unreadable}.` } : elsewhere ? { cannotSend: OTHER_PROGRAM } : {}),
        model: next?.model ?? null, effort: next?.effort ?? null, permissionMode: next?.mode ?? null,
        // The list itself comes from /api/choices: it is long, and a page is read again at every change.
        choices: { models: [], efforts: models.kept()?.models.find((model) => model.id === next?.model)?.efforts ?? [], permissionModes: MODE_CHOICES.map(({ id, label }) => ({ id, label })) },
        own: { ...(drive.unreadable ? { settingsUnavailable: `${drive.unreadable}.` } : works(session, live, elsewhere) ? { settingsUnavailable: WORKS } : {}), settingsNote: NOTES[next?.state ?? "none"], ...(next?.state === "waiting" ? { settingsWaiting: true } : next?.state ? { settingsWarning: true } : {}) } };
      return { listed, before, page: shown };
    },

    async words(id) {
      const session = opencode.session(root, id);
      if (!session) return;
      const { listed, before, page } = opened(session);
      return { listed, before, page };
    },

    async now(id) {
      const session = opencode.session(root, id);
      if (!session) return;
      const live = drive.live(id), elsewhere = otherProgram(session, live) || (session.turn === "open" && notOwn(session, live));
      const { status, asking } = activityOf(session, live, elsewhere, replyOf(opencode.page(root, id).entries));
      return { folder: session.folder, runs: status === "idle" ? "nothing" : "turn", needsUser: !!asking || status === "waiting" };
    },

    async titles(ids) {
      return new Map([...opencode.titles(root, ids)].map(([id, title]) => [id, oneLine(title || "OpenCode conversation", 200)]));
    },

    async history(id, before) {
      const session = opencode.session(root, id);
      if (!session) return;
      const { entries, before: earlier } = opencode.page(root, id, { before });
      return entries.length || earlier !== null ? { blocks: pageBlocks(entries, session.folder).blocks, before: earlier } : undefined;
    },

    // What this app's server holds, then the store. Every OpenCode session writes to the same files, so there only a change of this one's mark counts.
    watch(id, onChange) {
      let last: string | undefined | null = null;
      const look = () => {
        let mark: string | undefined;
        try { mark = opencode.session(root, id)?.mark; } catch (error) { mark = (error as Error).message; }
        if (mark === last) return;
        last = mark;
        onChange();
      };
      return watchAll([() => drive.onChange(id, onChange), () => queue.onChange(id, onChange), ...opencode.databaseFiles(root).map((path) => () => watchTranscript(async () => path, look))]);
    },

    setSettings(id, change) {
      const session = opencode.session(root, id), live = drive.live(id);
      if (!session) return "missing";
      return works(session, live, otherProgram(session, live)) ? { refused: WORKS.slice(0, -1) } : drive.choose(id, change);
    },

    send: (id, message) => queue.first(id, () => send(id, message)),
    queue: { ...queue, remove(id, messageId) {
      let gone = false;
      try { gone = !opencode.session(root, id); } catch { /* The next try says why it cannot be read. */ }
      return queue.remove(id, messageId, gone ? WAS_GONE : undefined);
    } },
    undelivered: () => queued.ids().flatMap((id) => {
      const waiting = queue.waiting(id);
      if (!waiting?.stopped) return [];
      try {
        if (opencode.session(root, id)) return [];
        const title = opencode.archivedTitle(root, id);
        return [{ id, at: waiting.stopped.at, archived: title !== undefined, ...(title ? { title: oneLine(title, 200) } : {}), unsure: mayHaveArrived(waiting.stopped), queued: waiting.queued }];
      } catch { return []; } // nobody can say now whether it is gone
    }),
  };
}
