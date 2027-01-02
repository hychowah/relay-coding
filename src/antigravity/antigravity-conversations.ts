// Antigravity conversations as this app shows and acts on them: listing, snapshot, history and watch from agy's own
// files (antigravity-transcript.ts) with what this app's `agy acp` process holds (antigravity-acp.ts) and the model
// list agy last gave (antigravity-models.ts, never waited for), the send, which supplies the conversation's folder and
// its workspace's mode and refuses while another program runs it, and a settings change for a conversation agy lists.
// server.ts checks the screen's input and routes start, stop and answers to the driver; this module trusts that input.
import type { AgentConversations, ConversationPage, Listed, SessionActivity } from "../agent-conversations.ts";
import { namesSender, oneLine, promptTitle, Unreadable, watchAll } from "../agent-shared.ts";
import { pageBlocks } from "../blocks.ts";
import { RpcUnavailable } from "../json-rpc.ts";
import { MODE_CHOICES, type AntigravityAcp, type AntigravityLive, type SettingsChange } from "./antigravity-acp.ts";
import { catalogOf, type AntigravityModels } from "./antigravity-models.ts";
import * as agy from "./antigravity-transcript.ts";
import type { ReplyQuestions } from "../reply-questions.ts";
import { listingCache, messages, NO_REPLY, latestReply, page, present, titlesOf, watchTranscript, type LatestReply, type TranscriptFile } from "../transcripts.ts";

export interface AntigravityConversations extends AgentConversations {
  /** The user's message, refused while another program runs the conversation; see AntigravityAcp.send for what each
      failure means. */
  send(id: string, message: Parameters<AntigravityAcp["send"]>[1]): ReturnType<AntigravityAcp["send"]>;
  /** The user's mode or model (null: stop choosing one) for a conversation agy lists with a transcript here, from its
      next prompt; "missing" otherwise. See AntigravityAcp.setSettings for when it is refused. */
  setSettings(id: string, change: SettingsChange): Promise<"done" | "missing" | { refused: string }>;
}

// agy leaves a conversation's status as it was when it ends mid-turn, so a working status counts only this long after
// agy or the conversation last wrote.
const AGY_TURN = 15 * 60_000;
const OTHER_PROGRAM = "Antigravity is working on this conversation in another program. Send to it or stop it there.";
const SETTINGS_NOTE = "A change applies from your next message. Changing to or from Always proceed restarts Antigravity for this "
  + "conversation, which ends anything it still runs in the background.";
// With no model recorded, agy keeps the conversation's own model and effort, so the page offers no effort to choose.
const OWN_MODEL_NOTE = " With Antigravity’s current model kept, there is no effort to choose here: choose a model first.";
const UNREADABLE = "Antigravity's conversation list could not be read.";

type About = Awaited<ReturnType<typeof agy.describe>>;

// agy's status says it works, and agy or the transcript wrote within the bound.
const listWorking = (summary: agy.Summary, file: TranscriptFile) => summary.working && Date.now() - Math.max(summary.modifiedAt, file.mtime) < AGY_TURN;

/**
 * Whether another program runs the conversation: agy's list says it works, that status was written after this app's
 * own turn or process for it last ended (`ownEndedAt`; a working status written at or before it is this app's own
 * turn, or one a service restart cut), and this app's process runs no turn. The one guard for the page's `cannotSend`
 * and for `send`.
 */
const otherProgram = (summary: agy.Summary, file: TranscriptFile, live: AntigravityLive | undefined) => listWorking(summary, file) && notOwn(summary, live);
const notOwn = (summary: agy.Summary, live: AntigravityLive | undefined) =>
  !(live?.ownEndedAt !== undefined && summary.modifiedAt <= live.ownEndedAt) && !live?.turnStartedAt;

/**
 * The rule for what an Antigravity conversation is doing, the same for its row, the workspace counts and its page: a
 * held question waits and asks; a held approval waits; a send in preparation or a turn runs; otherwise it runs while
 * another program does (`otherProgram`), else it is idle, and its latest reply may ask (`atRest`).
 */
function activityOf(summary: agy.Summary, file: TranscriptFile, live: AntigravityLive | undefined, atRest: () => Pick<SessionActivity, "asking" | "asked"> = () => ({})): SessionActivity {
  const requests = [...live?.requests.values() ?? []];
  if (requests.some((request) => request.followUp)) return { status: "waiting", asking: true };
  if (requests.length) return { status: "waiting" };
  return live?.preparing || live?.turnStartedAt || otherProgram(summary, file, live) ? { status: "running" } : { status: "idle", ...atRest(), ...(live?.process || (summary.working && notOwn(summary, live)) ? {} : { needsFolder: true as const }) };
}

// Its row: agy's title, else its preview, else its first prompt, bounded as every agent's title is. A preview begins as that
// prompt does, so where that is not all the user's own, the prompt's words go before the preview too, and where
// it could not be read nobody can say whose words the preview has.
function titled({ title, isPreview }: agy.Summary, prompt: string): Pick<Listed, "title" | "sent" | "sender"> {
  const first = promptTitle(prompt), own = isPreview && (!prompt || first.sent || namesSender(prompt)) ? "" : title;
  return { ...first, title: oneLine(own || first.title || "Antigravity conversation", 200) };
}
function rowOf(summary: agy.Summary, file: TranscriptFile, { prompt, startedAt }: About, reply: LatestReply, activity: SessionActivity): Listed {
  return { id: summary.id, ...titled(summary, prompt), folder: summary.folder,
    startedAt, lastWriteAt: file.mtime, ...reply, activity: { ...activity, running: activity.status !== "idle" } };
}

/**
 * Antigravity conversations under agy's data folder `root`, for the agents table (agent-conversations.ts), with `acp`'s
 * live state and the model list `models` keeps. `workspaceMode` names the permission mode of the workspace a folder
 * belongs to, if any, as the workspace records it; the driver's `next` decides what a conversation with no recorded
 * mode sends in.
 */
export function createAntigravityConversations(root: string, acp: AntigravityAcp, models: AntigravityModels, questions: ReplyQuestions,
  workspaceMode: (folder: string) => Promise<string | undefined>): AntigravityConversations {
  const listing = listingCache<About>();
  const decode = () => agy.decoder(acp.attachmentRoot);
  const activity = (summary: agy.Summary, file: TranscriptFile, live: AntigravityLive | undefined, reply: LatestReply) =>
    activityOf(summary, file, live, () => questions.of("antigravity", { id: file.id, lastWriteAt: file.mtime, reply }));
  // A conversation in agy's list with its transcript here, or nothing. A list that cannot be read is not taken for one
  // without the conversation.
  async function find(id: string) {
    const { summaries, unreadable } = agy.summaries(root);
    if (unreadable) throw new Unreadable(UNREADABLE);
    const summary = summaries.find((entry) => entry.id === id);
    const [file] = summary ? await present([{ id, path: agy.transcriptPath(root, id) }]) : [];
    return summary && file && { summary, file };
  }

  /** Its row and its newest page, for `read` and `words`. */
  async function opened({ summary, file }: NonNullable<Awaited<ReturnType<typeof find>>>) {
    const live = acp.live(summary.id);
    const [newest, about] = await Promise.all([page(file, decode), agy.describe(file.path, file.size, acp.attachmentRoot)]);
    return { live, listed: rowOf(summary, file, about, newest, activity(summary, file, live, newest)), before: newest.before,
      page: { blocks: pageBlocks(newest.entries, summary.folder, live?.requests).blocks, ...(live?.messageQueue ? { waits: { messageQueue: live.messageQueue } } : {}) } };
  }

  return {
    // Every conversation in agy's list that has a transcript here. One may run while the activity rule says it is not
    // idle.
    async candidates() {
      const { summaries, unreadable } = agy.summaries(root);
      const byId = new Map(summaries.map((summary) => [summary.id, summary]));
      const files = await present(summaries.map(({ id }) => ({ id, path: agy.transcriptPath(root, id) })));
      const described = listing(files);
      return { candidates: files.map((file) => {
        const summary = byId.get(file.id)!, live = acp.live(file.id);
        const mayRun = activityOf(summary, file, live).status !== "idle";
        return { id: file.id, lastWriteAt: file.mtime, look: async (accept: (folder: string) => boolean) => {
          const listed = accept(summary.folder);
          if (!listed && !mayRun && !questions.mayAsk("antigravity", file.id, file.mtime)) return;
          const entry = await described(file, () => agy.describe(file.path, file.size, acp.attachmentRoot));
          if (!entry) return;
          const reply = !listed && mayRun ? NO_REPLY : await latestReply(entry, file, decode);
          const row = rowOf(summary, file, entry.about, reply, activity(summary, file, acp.live(file.id), reply));
          return listed || mayRun || row.activity.asking ? { row, listed, messages: messages(entry, file, decode) } : undefined;
        } };
      }), ...(unreadable ? { warning: UNREADABLE } : {}) };
    },

    // The held requests show as steps of their own at the end of the page; the mode, model and effort are the ones the
    // next send uses, its recorded agy entry split into model and effort (one agy does not list shows as itself, with no
    // effort). The choices are the list agy last gave, never waited for, and the efforts of the recorded model.
    async read(id) {
      const found = await find(id);
      if (!found) return;
      const { summary, file } = found, [{ live, listed, before, page: said }, workspace] = await Promise.all([opened(found), workspaceMode(summary.folder)]);
      const { unreadable } = acp, next = unreadable ? undefined : acp.next(id, workspace), catalog = catalogOf(models.kept());
      const parts = next?.model === undefined ? undefined : catalog.parts(next.model);
      const shown: ConversationPage = { ...said,
        ...(live?.turnStartedAt ? { turnStartedAt: live.turnStartedAt } : {}),
        ...(unreadable ? { cannotSend: `${unreadable}.` } : otherProgram(summary, file, live) ? { cannotSend: OTHER_PROGRAM } : {}),
        model: parts?.model ?? next?.model ?? null, effort: parts?.effort ?? null, permissionMode: next?.mode ?? null,
        choices: { models: catalog.models.map(({ id, label }) => ({ id, label })),
          efforts: catalog.models.find((model) => model.id === parts?.model)?.efforts ?? [], permissionModes: MODE_CHOICES },
        own: { settingsNote: SETTINGS_NOTE + (next && next.model === undefined ? OWN_MODEL_NOTE : "") } };
      return { listed, before, page: shown };
    },

    async words(id) {
      const found = await find(id);
      if (!found) return;
      const { listed, before, page } = await opened(found);
      return { listed, before, page };
    },

    // As its activity, but a turn agy's list says another program runs counts however long it has been quiet. A stop
    // ends a turn; the process this app keeps for a conversation at rest closes by itself.
    async now(id) {
      const found = await find(id);
      if (!found) return;
      const { summary, file } = found, newest = await page(file, decode), live = acp.live(id), { status, asking } = activity(summary, file, live, newest);
      const open = !!live?.requests.size || !!live?.preparing || !!live?.turnStartedAt || (summary.working && notOwn(summary, live));
      return { folder: summary.folder, runs: open ? "turn" : "nothing", needsUser: !!asking || status === "waiting" };
    },

    async titles(ids) {
      const { summaries, unreadable } = agy.summaries(root), wanted = new Set(ids);
      if (unreadable) throw new Unreadable(UNREADABLE);
      const byId = new Map(summaries.flatMap((summary) => wanted.has(summary.id) ? [[summary.id, summary]] : []));
      return titlesOf(await present([...byId.keys()].map((id) => ({ id, path: agy.transcriptPath(root, id) }))), async (file) => {
        const summary = byId.get(file.id)!;
        return titled(summary, summary.title && !summary.isPreview ? "" : (await agy.describe(file.path, file.size, acp.attachmentRoot)).prompt).title;
      });
    },

    async history(id, before) {
      const found = await find(id);
      if (!found || before >= found.file.size) return;
      const { entries, before: earlier } = await page(found.file, decode, { before });
      return { blocks: pageBlocks(entries, found.summary.folder).blocks, before: earlier };
    },

    async startGone(id) {
      const found = await find(id);
      return !!found && agy.startGone(found.file.path, found.file.size);
    },

    // What this app's process holds, then agy's list: agy writes the end of a turn only to its list, so the list's
    // database and its log are watched as well, before the transcript, whose watch's first call also covers a change
    // made meanwhile.
    watch: (id, onChange) => watchAll([() => acp.watch(id, onChange),
      ...agy.databaseFiles(root).map((path) => () => watchTranscript(async () => path, onChange)),
      () => watchTranscript(async () => agy.transcriptPath(root, id), onChange)]),

    send(id, message) {
      return acp.send(id, message, async () => {
        const found = await find(id);
        if (!found) throw new RpcUnavailable("This conversation has no transcript here");
        const { summary, file } = found;
        if (otherProgram(summary, file, acp.live(id))) throw new RpcUnavailable(OTHER_PROGRAM);
        return async () => ({ folder: summary.folder, workspaceMode: await workspaceMode(summary.folder) });
      });
    },

    async setSettings(id, change) {
      if (!await find(id)) return "missing";
      return acp.setSettings(id, change);
    },
  };
}
