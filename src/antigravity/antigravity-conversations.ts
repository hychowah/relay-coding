// Antigravity conversations as this app reads them: listing, snapshot, history and watch from agy's own files
// (antigravity-transcript.ts). Starts, attaches and sends nothing. server.ts checks the screen's input; this module
// trusts it.
import type { AgentConversations, ConversationPage, Listed } from "../agent-conversations.ts";
import { oneLine, Unreadable, watchAll } from "../agent-shared.ts";
import { pageBlocks } from "../blocks.ts";
import * as agy from "./antigravity-transcript.ts";
import { listingCache, page, present, replyRevision, watchTranscript, type TranscriptFile } from "../transcripts.ts";

// agy leaves a conversation's status as it was when it ends mid-turn, so a working status counts only this long after
// agy or the conversation last wrote.
const AGY_TURN = 15 * 60_000;
const CANNOT_SEND = "This app reads Antigravity conversations but does not send to them yet.";
const UNREADABLE = "Antigravity's conversation list could not be read.";

type About = Awaited<ReturnType<typeof agy.describe>>;

// agy's status says it works, and agy or the transcript wrote within the bound.
const runs = (summary: agy.Summary, file: TranscriptFile) => summary.working && Date.now() - Math.max(summary.modifiedAt, file.mtime) < AGY_TURN;

// Its row: agy's title, else its first prompt, bounded as every agent's title is; running while it runs, else idle.
function rowOf(summary: agy.Summary, file: TranscriptFile, prompt: string, replyRevision: number): Listed {
  const running = runs(summary, file);
  return { id: summary.id, title: oneLine(summary.title || prompt || "Antigravity conversation", 200), folder: summary.folder,
    lastWriteAt: file.mtime, replyRevision, activity: { status: running ? "running" : "idle", running } };
}

/** Antigravity conversations under agy's data folder `root`, for the agents table (agent-conversations.ts). */
export function createAntigravityConversations(root: string): AgentConversations {
  const listing = listingCache<About>();
  // A conversation in agy's list with its transcript here, or nothing. A list that cannot be read is not taken for one
  // without the conversation.
  async function find(id: string) {
    const { summaries, unreadable } = agy.summaries(root);
    if (unreadable) throw new Unreadable(UNREADABLE);
    const summary = summaries.find((entry) => entry.id === id);
    const [file] = summary ? await present([{ id, path: agy.transcriptPath(root, id) }]) : [];
    return summary && file && { summary, file };
  }

  return {
    // Every conversation in agy's list that has a transcript here.
    async candidates() {
      const { summaries, unreadable } = agy.summaries(root);
      const byId = new Map(summaries.map((summary) => [summary.id, summary]));
      const files = await present(summaries.map(({ id }) => ({ id, path: agy.transcriptPath(root, id) })));
      const described = listing();
      return { candidates: files.map((file) => {
        const summary = byId.get(file.id)!, mayRun = runs(summary, file);
        return { id: file.id, lastWriteAt: file.mtime, mayRun, look: async (accept?: (folder: string) => boolean) => {
          const listed = !!accept?.(summary.folder);
          if (!listed && !mayRun) return;
          const entry = await described(file, () => agy.describe(file.path, file.size));
          if (!entry) return;
          return { row: rowOf(summary, file, entry.about.prompt, listed ? await replyRevision(entry, file, agy.decoder) ?? 0 : 0), listed };
        } };
      }), ...(unreadable ? { warning: UNREADABLE } : {}) };
    },

    async read(id) {
      const found = await find(id);
      if (!found) return;
      const { summary, file } = found;
      const [newest, about] = await Promise.all([page(file, agy.decoder), agy.describe(file.path, file.size)]);
      const listed = rowOf(summary, file, about.prompt, newest.replyRevision);
      const shown: ConversationPage = { blocks: pageBlocks(newest.entries, summary.folder).blocks, cannotSend: CANNOT_SEND,
        model: null, effort: null, permissionMode: null, choices: { models: [], efforts: [], permissionModes: [] } };
      return { listed, startedAt: about.startedAt, before: newest.before, page: shown };
    },

    async history(id, before) {
      const found = await find(id);
      if (!found || before >= found.file.size) return;
      const { entries, before: earlier } = await page(found.file, agy.decoder, { before });
      return { blocks: pageBlocks(entries, found.summary.folder).blocks, before: earlier };
    },

    // agy writes the end of a turn only to its list, so the list's database and its log are watched as well, before the
    // transcript, whose watch's first call also covers a change made meanwhile.
    watch: (id, onChange) => watchAll([...agy.databaseFiles(root).map((path) => () => watchTranscript(async () => path, onChange)),
      () => watchTranscript(async () => agy.transcriptPath(root, id), onChange)]),
  };
}
