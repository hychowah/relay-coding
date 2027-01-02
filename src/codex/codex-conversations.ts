// Codex conversations as this app shows and acts on them, over the Codex client (codex.ts) and their rollouts
// (codex-transcript.ts), as claude-conversations.ts is for Claude Code: the listing, what waits on the user, what a page
// shows, its history and watch, and the policy a conversation loads in. server.ts checks the screen's input and
// routes; this module trusts it.
import { randomUUID } from "node:crypto";
import type { AgentConversations, Listed, SessionActivity } from "../agent-conversations.ts";
import { asks, oneLine, Unreadable, watchAll } from "../agent-shared.ts";
import { pageBlocks, type Entry, type Request } from "../blocks.ts";
import { DEFAULT_MODE, fromRecord, MODE_CHOICES, PERMISSION_MODES, type Codex, type LoadPolicy, type PermissionMode, type Policy } from "./codex.ts";
import * as codexTranscript from "./codex-transcript.ts";
import { RpcUnavailable } from "../json-rpc.ts";
import { QUESTION_DAYS, type ReplyQuestions } from "../reply-questions.ts";
import type { CodexTitles, DismissedFollowUps, DismissedQuestions } from "../store.ts";
import { askerOfReply, listingCache, messages, NO_REPLY, latestReply, page, present, titlesOf, watchTranscript, type LatestReply, type Listing, type TranscriptFile } from "../transcripts.ts";

export interface CodexConversations extends AgentConversations {
  /** The user's message; see Codex.send for what each failure means. */
  send(id: string, message: Parameters<Codex["send"]>[1]): Promise<void>;
  /** Replies to an open follow-up question in Codex's own reply form, or sets it aside here; "gone" when none is open by that id. */
  answerFollowUp(id: string, questionId: string, answer: { text: string } | { dismiss: true }): Promise<"done" | "gone">;
  setSettings(id: string, settings: { model?: string; effort?: string; permissionMode?: PermissionMode }): Promise<void>;
}

const CODEX_RECENT = 60_000;
const CODEX_TURN = 15 * 60_000;
const CODEX_ASKING = QUESTION_DAYS * 24 * 60 * 60_000; // how far back an unlisted Codex conversation's own question form still counts

/** A Codex conversation as its activity rule and page read it. Titles are untrusted text. */
interface Conversation {
  id: string;
  title: string;
  sent?: string;
  sender?: string;
  folder: string;
  startedAt: number; // ms, or zero
  lastWriteAt: number; // ms
  reply: LatestReply;
  running: boolean; // see codexRuns
  atRest: boolean; // its rollout says that no turn is open
  busy: boolean; // working now
  asking: boolean; // an unanswered synchronous question
  question?: string; // that question's call id, bounded
  followUps?: string[]; // the ids of the follow-up questions still open in the newest part of its rollout
}

/** A conversation, its newest page's entries, and its latest settings, turn start and open follow-up questions. */
interface Transcript extends Conversation { entries: Entry[]; latest: codexTranscript.Latest }

/** Every rollout that exists, newest first. */
const rollouts = async () => present(await codexTranscript.files());

/** The newest rollout of a conversation whose id the caller has checked. */
const find = async (id: string) => (await rollouts()).find((file) => file.id === id);

/** A conversation's folder, start and title, or none for a subagent's. `name` takes precedence over a prompt excerpt. */
async function describe(file: TranscriptFile, name: string | undefined) {
  const about = await codexTranscript.describe(file.path, file.size, name);
  return about && { ...about, title: oneLine(about.title, 200) };
}

// A Codex conversation runs while its rollout was written in the last minute, or, while its turn is open, in the last
// 15 minutes: a long command writes nothing until it ends.
const codexRuns = (file: TranscriptFile, turn?: codexTranscript.Turn) =>
  Date.now() - file.mtime < (turn === "working" ? CODEX_TURN : CODEX_RECENT);

function conversation(file: TranscriptFile, about: { folder: string; title: string; sent?: string; sender?: string; startedAt: number }, reply: LatestReply, turn?: codexTranscript.Turn,
  followUps?: string[]): Conversation {
  const runs = codexRuns(file, turn);
  return { id: file.id, title: about.title, ...(about.sent ? { sent: about.sent } : {}), ...(about.sender ? { sender: about.sender } : {}), folder: about.folder, startedAt: about.startedAt, lastWriteAt: file.mtime, reply,
    running: runs, atRest: turn === "idle", busy: runs && turn === "working", asking: typeof turn === "object",
    ...(typeof turn === "object" ? { question: turn.question } : {}), ...(followUps?.length ? { followUps } : {}) };
}

/** A conversation's folder and latest settings, from its rollout, for an action on it. */
async function codexLatest(id: string) {
  const file = await find(id);
  const about = file && await describe(file, undefined);
  return file && about ? { folder: about.folder, ...await codexTranscript.latest(file.path, file.size) } : undefined;
}

/**
 * The policy a conversation no Codex program has loaded loads in, as its rollout last recorded it (`fromRecord`):
 * `load`, never looser than recorded; `refused`, why this app cannot pass it on as it is; or `unrecorded`, with the
 * conversation's folder when it has a rollout here, when the rollout records none.
 */
export async function recordedPolicy(id: string): Promise<{ load: Policy } | { refused: string } | { unrecorded: true; folder?: string }> {
  const latest = await codexLatest(id);
  const recorded = latest?.policy && fromRecord(latest.policy);
  if (recorded) return "refused" in recorded ? { refused: recorded.refused } : { load: recorded.load };
  return { unrecorded: true, ...(latest ? { folder: latest.folder } : {}) };
}

/** Whether the conversation ran in a private app-server, as its rollout records: a `device`'s, or the page `assistant`'s,
    which this app no longer has. The shared one must not load it (codex-remote.ts, codex-delivery.ts). The assistant's first
    ones show only by their folder, `assistantFolder`, for a caller that knows it. */
export async function ranPrivately(id: string, assistantFolder?: string) {
  const file = await find(id);
  if (!file) return;
  const origin = await codexTranscript.privateOrigin(file.path, file.size);
  return origin ?? (assistantFolder && (await describe(file, undefined))?.folder === assistantFolder ? "assistant" : undefined);
}

type About = NonNullable<Awaited<ReturnType<typeof describe>>>;
/** What a listing keeps of a rollout beside its description: its turn, its open follow-up questions and who asked for its latest reply, once read. */
interface Kept { turn?: codexTranscript.Turn; followUps?: string[]; asker?: Promise<LatestReply["askedBy"]> }

/**
 * `workspaceMode` names the permission mode of the workspace a folder belongs to, if any. A conversation no Codex
 * program has loaded loads in the policy its rollout last recorded, as recorded; in its workspace's mode, else
 * Default, only when the rollout records none. One recorded in a way this app cannot pass on as it is is refused. A conversation
 * in `assistantFolder` is none of this app's (assistant-folder.ts).
 */
export function createCodexConversations(codex: Codex, dismissedFollowUps: DismissedFollowUps, dismissed: DismissedQuestions, questions: ReplyQuestions,
  workspaceMode: (folder: string) => Promise<PermissionMode | undefined>,
  place: (id: string, folder: string, onDevice: boolean) => string, suggestions: CodexTitles, assistantFolder: string): CodexConversations {
  const ours = async (file: TranscriptFile, name: string | undefined) => { const about = await describe(file, name); return about && about.folder !== assistantFolder ? about : undefined; };
  // A screen rename overrides this whole choice. A name supplied by Codex wins over our generated title.
  async function titles() {
    const indexed = await codexTranscript.titles();
    return (id: string) => indexed.get(id) ?? suggestions.get("codex", id);
  }
  // A conversation's folder as a place key (devices.ts), where `codex` runs it (codex-remote.ts).
  const placed = (id: string, about: { folder: string; onDevice: boolean }) => place(id, about.folder, about.onDevice);
  // A sidebar refresh can pass many older rollouts looking for one workspace. Keep only their display metadata between
  // listings, described again when the chosen title changes.
  const listing = listingCache<About, Kept>();
  const loadPolicy = (id: string): LoadPolicy => async () => {
    const recorded = await recordedPolicy(id);
    if ("refused" in recorded) throw new RpcUnavailable(recorded.refused);
    if ("load" in recorded) return recorded.load;
    return PERMISSION_MODES[(recorded.folder !== undefined && await workspaceMode(place(id, recorded.folder, false))) || DEFAULT_MODE].policy;
  };

  /**
   * The rule for what a Codex conversation is doing, the same for the sidebar, the workspace counts and its page:
   * Codex's own status while this app's connection follows it, else its rollout's: waiting while its question, unless
   * the user set it aside, has no answer; else working, or idle. A follow-up question still open in the rollout,
   * which the user has not dismissed, waits for the user while the conversation does not work. Idle, with no question of
   * those forms, its latest reply may ask.
   * `followed`: this app's connection follows it, so the answer is Codex's own.
   */
  function activityOf(conversation: Conversation): SessionActivity & { followed: boolean } {
    const live = codex.live(conversation.id), asking = asks(conversation, dismissed.get("codex", conversation.id));
    const own: SessionActivity = live ? { status: live.status, ...(live.asking ? { asking: true } : {}) }
      : asking.asking ? { status: "waiting", ...asking }
      : { status: conversation.busy ? "running" : "idle" };
    // With no turn, whatever its follow-up questions still ask.
    const rest = own.status === "idle" && (live || conversation.atRest) ? { needsFolder: true as const } : {};
    const open = (conversation.followUps ?? []).some((question) => !dismissedFollowUps.has(conversation.id, question));
    if (open && own.status !== "running") return { status: "waiting", asking: true, ...rest, followed: !!live };
    const reply = own.status === "idle" && !own.asking ? questions.of("codex", conversation, { running: !!live }) : {};
    return { ...own, ...reply, ...rest, followed: !!live };
  }

  // A conversation this app's connection follows shows as active however long its rollout has been quiet.
  const rowOf = (conversation: Conversation, { followed, ...now } = activityOf(conversation)): Listed => {
    const { id, title, sent, sender, folder, startedAt, lastWriteAt, reply } = conversation;
    return { id, title, ...(sent ? { sent } : {}), ...(sender ? { sender } : {}), folder, startedAt, lastWriteAt, ...reply, activity: { ...now, running: conversation.running || followed } };
  };

  // A listed rollout's row for the sidebar, described through this listing's cache. `followed`: this app's connection
  // follows it.
  async function look(file: TranscriptFile, indexedTitle: string | undefined, followed: boolean, mayRun: boolean,
    described: Listing<About, Kept>, accept: (folder: string) => boolean) {
    const entry = await described(file, () => ours(file, indexedTitle), indexedTitle);
    if (!entry) return;
    const about = { ...entry.about, folder: placed(file.id, entry.about) };
    const listed = accept(about.folder);
    if (!listed && !mayRun) return;
    // A failed read is kept as nothing, so the next look reads it again.
    entry.turn ??= await codexTranscript.turn(file.path, file.size).catch(() => undefined);
    entry.followUps ??= await codexTranscript.followUps(file.path, file.size).then((questions) => questions.map((question) => question.id), () => undefined);
    const followUps = entry.followUps ?? [];
    const decoder = () => codexTranscript.decoder(entry.about.byScript);
    const reply = listed || followed || questions.mayAsk("codex", file.id, file.mtime) ? await latestReply(entry, file, decoder) : NO_REPLY;
    const row = rowOf(conversation(file, about, reply, entry.turn, followUps));
    if (!listed) return followed || codexRuns(file, entry.turn) || typeof entry.turn === "object" || followUps.length || row.activity.asking ? { row, listed } : undefined;
    // A long turn is read back once. One that cannot be read counts as the user's, and is read again at the next look.
    const answeredScript = async () => (reply.askedBy ?? await (entry.asker ??= askerOfReply(file, decoder).catch(() => { entry.asker = undefined; return undefined; }))) === "script";
    return { row, listed, messages: { ...messages(entry, file, decoder), ...(reply.endsTurn ? { answeredScript } : {}) } };
  }

  // The approvals this connection holds and the open follow-up questions go on their steps, by call id.
  function blocksOf({ id, latest, entries, folder }: Transcript) {
    const live = codex.live(id);
    const questions = latest.followUps.filter((question) => !dismissedFollowUps.has(id, question.id));
    const requests = new Map<string, Request>([...live?.requests ?? [], ...questions.map((question): [string, Request] => [question.id, { requestId: question.id,
      state: "pending", at: question.at, followUp: { id: question.id, text: question.text, options: question.options.map((label) => ({ label })) } }])]);
    return pageBlocks(entries, folder, requests);
  }

  // The header shows Codex's own names of the model and effort, and this app's name of the policy when it has one.
  async function pageOf(transcript: Transcript, { status }: SessionActivity) {
    const { id, latest } = transcript, live = codex.live(id);
    const turnStartedAt = live?.turnStartedAt ?? (status === "running" ? latest.turnStartedAt : undefined);
    const model = latest.model ?? null, models = await codex.models().catch(() => []);
    const { blocks, contextUsed } = blocksOf(transcript);
    return { blocks, contextUsed, ...(turnStartedAt ? { turnStartedAt } : {}),
      model, effort: latest.effort ?? null, permissionMode: latest.policy ? fromRecord(latest.policy).named : null,
      choices: { models: models.map(({ id, label }) => ({ id, label })), efforts: models.find((entry) => entry.id === model)?.efforts ?? [],
        permissionModes: MODE_CHOICES } };
  }

  /** Its row and its newest page, for `read` and `words`. */
  async function opened(id: string) {
    const file = await find(id);
    const about = file && await ours(file, (await titles())(id));
    if (!file || !about) return;
    const newest = await page(file, () => codexTranscript.decoder(about.byScript));
    const latest = await codexTranscript.latest(file.path, file.size);
    const listed = conversation(file, { ...about, folder: placed(id, about) }, newest, await codexTranscript.turn(file.path, file.size),
      latest.followUps.map((question) => question.id));
    // The page shows paths in the conversation's folder relative to it, as Codex wrote them on its device.
    return { listed, now: activityOf(listed), before: newest.before, transcript: { ...listed, folder: about.folder, entries: newest.entries, latest } };
  }

  return {
    // Every rollout. A conversation waiting for an answer stops writing, so an older one may still ask. One this app's
    // connection follows may run however long it has been quiet.
    async candidates() {
      const [files, title] = await Promise.all([rollouts(), titles()]);
      const described = listing(files);
      return { candidates: files.map((file) => {
        const followed = codex.live(file.id) !== undefined, mayRun = followed || Date.now() - file.mtime < CODEX_ASKING || questions.mayAsk("codex", file.id, file.mtime);
        return { id: file.id, lastWriteAt: file.mtime,
          look: (accept: (folder: string) => boolean) => look(file, title(file.id), followed, mayRun, described, accept) };
      }) };
    },

    async read(id) {
      const found = await opened(id);
      return found && { listed: rowOf(found.listed, found.now), before: found.before, page: await pageOf(found.transcript, found.now) };
    },

    async words(id) {
      const found = await opened(id);
      return found && { listed: rowOf(found.listed, found.now), before: found.before, page: { blocks: blocksOf(found.transcript).blocks } };
    },

    // Codex's own status while this app's connection follows it, else the rollout: a turn it opened and did not end
    // counts however long it has been quiet. A stop ends a turn, and Codex keeps no process for a conversation at rest.
    async now(id) {
      try {
        const file = await find(id), about = file && await ours(file, undefined);
        if (!file || !about) return;
        const [newest, turn, latest] = await Promise.all([page(file, codexTranscript.decoder), codexTranscript.turn(file.path, file.size), codexTranscript.latest(file.path, file.size)]);
        const folder = placed(id, about), live = codex.live(id);
        const { status, asking } = activityOf(conversation(file, { ...about, folder }, newest, turn, latest.followUps.map((question) => question.id)));
        return { folder, runs: (live ? live.status !== "idle" : turn !== "idle") ? "turn" : "nothing",
          needsUser: !!asking || status === "waiting", contextUsed: pageBlocks(newest.entries, about.folder).contextUsed };
      } catch { throw new Unreadable("Codex's record of this conversation could not be read."); }
    },

    async titles(ids) {
      const wanted = new Set(ids), [files, name] = await Promise.all([codexTranscript.files(), titles()]);
      return titlesOf(await present(files.filter(({ id }) => wanted.has(id))), async (file) => (await ours(file, name(file.id)))?.title);
    },

    async history(id, before) {
      const file = await find(id);
      const about = file && await ours(file, undefined);
      if (!file || !about || before >= file.size) return;
      const { entries, before: earlier } = await page(file, () => codexTranscript.decoder(about.byScript), { before });
      return { blocks: pageBlocks(entries, about.folder).blocks, before: earlier };
    },

    async startGone(id) {
      const file = await find(id);
      return !!file && codexTranscript.startGone(file.path, file.size);
    },

    // Codex's status, approvals and saved title on this app's connection, then the rollout.
    watch: (id, onChange) => watchAll([() => codex.watch(id, onChange), () => watchTranscript(async () => (await find(id))?.path, onChange)]),

    send: (id, message) => codex.send(id, message, loadPolicy(id)),

    async answerFollowUp(id, questionId, answer) {
      const question = dismissedFollowUps.has(id, questionId) ? undefined : (await codexLatest(id))?.followUps.find((entry) => entry.id === questionId);
      if (!question) return "gone";
      if ("dismiss" in answer) dismissedFollowUps.add(id, question.id);
      else await codex.send(id, { text: codexTranscript.followUpReply(question, answer.text), files: [], requestId: randomUUID() }, loadPolicy(id));
      return "done";
    },

    setSettings: (id, settings) => codex.setSettings(id, settings, loadPolicy(id)),
  };
}
