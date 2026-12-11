import type { AgentConversations, ConversationPage, Listed } from "../agent-conversations.ts";
import { pageBlocks } from "../blocks.ts";
import * as claudeCode from "./claude.ts";
import type { ClaudePermissions, HeldPermission } from "./claude-permissions.ts";
import { changeSessionSetting, type ClaudeSetting } from "./claude-picker.ts";
import { keepRunningState, savedSelections, watchSavedSelections, type SavedSelections } from "./claude-retention.ts";
import * as claudeTranscript from "./claude-transcript.ts";
import type { MessageFile } from "../config.ts";
import { watchAll } from "../conversation-follow.ts";
import { withSendLog } from "../send-log.ts";
import type { DismissedQuestions } from "../store.ts";
import { oneLine, page, present, stillAsks, watchTranscript, type SessionActivity, type TranscriptFile } from "../transcripts.ts";

const SENDS_KEPT = 64;

type SettingOutcome = { kind: "applied" } | { kind: "missing" } | { kind: "unavailable"; reason: string };
type SendOutcome = { kind: "accepted"; delivery: Awaited<ReturnType<typeof claudeCode.send>> } | { kind: "question-closed" | "unconfirmed"; reason: string };

function claudeSettingsUnavailable(busy: boolean, blocked: boolean) {
  return blocked ? "Finish the Claude Code prompt before changing model or effort."
    : busy ? "Wait for Claude Code to finish its turn." : "";
}

/** Native Claude Code's picker accepts the preset aliases or Default and an explicit effort level. */
export const PICKER_MODELS = [{ id: "default", label: "Default" }, ...claudeCode.MODEL_CHOICES];

/** The session fields of a snapshot that only Claude Code has (docs/api.md). */
interface ClaudeSessionFields {
  claudeName?: string; // the name other Claude Code sessions reach it by
  namesakes?: claudeCode.Namesake[]; // the other running sessions listed under that name
  claudeSettings: { model: string | null; effort: string | null; lastUsed?: boolean };
  settingsUnavailable: string;
  keepRunningWhenIdle?: boolean;
  keepRunningUnavailable?: string;
  prompt?: claudeCode.PendingPrompt;
  permissionRequest?: HeldPermission;
}

/** A Claude Code conversation as its activity rule and page read it. Titles are untrusted text. */
interface Conversation {
  id: string;
  title: string;
  folder: string;
  lastWriteAt: number; // ms
  replyRevision: number; // byte position of the latest readable agent output, or zero
  running: boolean; // in Claude Code's list of running sessions
  busy: boolean; // working now
  blocked: boolean; // a prompt waits for an answer in its own terminal
  asking: boolean; // its latest reply asks the user something
  question?: string; // the position of its asking reply
  terminal: boolean; // running interactively in a terminal, which alone takes its input
}

/** A conversation and its newest page's entries. */
interface Transcript extends Conversation {
  prompt?: claudeCode.PendingPrompt;
  listedName?: ReturnType<typeof claudeCode.listedName>; // its name in Claude Code's list, from the same list read
  entries: claudeTranscript.ClaudeEntry[];
}

/** Every root transcript that exists, newest first. */
const transcriptFiles = async () => present(await claudeTranscript.files());

/** The newest transcript of a conversation whose id the caller has checked. */
const find = async (id: string) => (await present((await claudeTranscript.places(id)).map((path) => ({ id, path }))))[0];

/** A conversation's folder, start and title, or none for a subagent's. */
async function describe(file: TranscriptFile) {
  const about = await claudeTranscript.describe(file.path, file.size);
  return about && { ...about, title: oneLine(about.title, 200) };
}

function conversation(file: TranscriptFile, about: { folder: string; title: string }, running: claudeCode.Roster, replyRevision: number): Conversation {
  const live = running.get(file.id);
  return { id: file.id, title: oneLine(live?.name || about.title, 200), folder: about.folder, lastWriteAt: file.mtime, replyRevision,
    running: !!live, busy: !!live?.busy, blocked: !!live?.blocked, asking: !!live?.asking, terminal: !!live?.terminal,
    ...(live?.asking && replyRevision ? { question: claudeAsk(replyRevision) } : {}) };
}

// The position of Claude Code's latest reply names the reply that asks. Only its next reply changes it: Claude Code
// also appends titles, costs, modes and summaries to an idle transcript.
const claudeAsk = (replyRevision: number) => `reply:${replyRevision}`;

/** The folder for a resume and the transcript turn needed to check a direct reply. */
async function sendContext(id: string, answering: boolean) {
  const file = await find(id);
  const about = file && await describe(file);
  if (!file || !about) return;
  return { folder: about.folder, questionTurn: answering ? claudeTranscript.questionTurn((await page(file, () => claudeTranscript.decoder())).entries) : undefined };
}

// A sidebar refresh can pass many older transcripts looking for one workspace. Keep only their display metadata
// between listings. Claude Code's list of running sessions is applied anew on every listing.
interface Description { size: number; mtime: number; about: Awaited<ReturnType<typeof describe>>; replyRevision?: number }

/**
 * The model and thinking effort the header shows for a Claude Code conversation: its job's saved choice, which
 * follows every change Claude Code makes, also in its terminal. With no saved model, `lastUsed` marks the model of
 * the latest reply instead. Null: nothing reports it.
 */
function claudeSettings({ saved, lastUsedModel }: { saved?: SavedSelections; lastUsedModel?: string }) {
  const selected = saved?.model || null;
  return { model: selected ?? lastUsedModel ?? null, effort: saved?.effort || null, ...(!selected && lastUsedModel ? { lastUsed: true } : {}) };
}

/**
 * Claude Code conversations for one app instance, for the agents table (agent-conversations.ts): the listing, snapshot,
 * history and watch from Claude Code's own transcripts and list of running sessions, and the checked screen actions on
 * them. `dismissed` holds what the user set aside with Not waiting; `permissions` the tool permission requests held
 * for the screen.
 */
export function createClaudeConversations(claudePath: string, attachmentRoot: string, dismissed: Pick<DismissedQuestions, "get">,
  permissions: Pick<ClaudePermissions, "held" | "watch">) {
  let descriptions = new Map<string, Description>();
  const sends = new Map<string, Promise<SendOutcome>>();
  const settledSends = new Set<string>();
  const turns = new Map<string, Promise<void>>();

  // Send, resume, stop and settings share one queue per conversation, even when an earlier action fails.
  function inTurn<T>(id: string, work: () => Promise<T>) {
    const done = (turns.get(id) ?? Promise.resolve()).then(work);
    const settled = done.then(() => {}, () => {});
    turns.set(id, settled);
    settled.then(() => { if (turns.get(id) === settled) turns.delete(id); });
    return done;
  }

  // Reuse pending, accepted and unconfirmed sends so a retry cannot deliver the same request twice.
  // The user's Resume and send (`resume`) first resumes a stopped conversation without the message. The message
  // goes only through the socket, to the worker the resume confirmed; a copy or a failed resume sends nothing.
  // A send that the daemon refuses because an idle worker runs an earlier Claude Code build restarts it the same way.
  // `clearStaleClaim`: the user confirmed clearing a stale record that would turn the resume into a copy.
  function send(id: string, requestId: string, { text, answerTo, files, resume, clearStaleClaim }:
    { text: string; answerTo?: string; files: MessageFile[]; resume?: boolean; clearStaleClaim?: boolean }): Promise<SendOutcome> {
    const key = JSON.stringify([id, requestId]);
    const existing = sends.get(key);
    if (existing) return existing;
    const sending: Promise<SendOutcome> = inTurn(id, () => withSendLog(id, async (receipt) => {
      const context = await sendContext(id, !!answerTo);
      if (!context) throw new Error("this conversation has no transcript here");
      const deliver = (confirmed?: claudeCode.Running) => claudeCode.send(claudePath, id, receipt, { text, answerTo,
        questionTurn: context.questionTurn, attachments: files.length ? { root: attachmentRoot, files } : undefined, confirmed });
      try {
        return await deliver(resume ? await claudeCode.resume(claudePath, id, context.folder, { clearStaleClaim }) : undefined);
      } catch (error) {
        // Claude Code was updated under an idle worker: restart it once on the current build, then deliver to it.
        if (!(error instanceof claudeCode.SkewedWorker) || !error.restartable) throw error;
        return deliver(await claudeCode.restartOnCurrentBuild(claudePath, id, context.folder));
      }
    })).then<SendOutcome, SendOutcome>(
      (delivery) => ({ kind: "accepted", delivery }),
      (error) => {
        if (error instanceof claudeCode.UnconfirmedSend) return { kind: "unconfirmed", reason: error.message };
        if (sends.get(key) === sending) sends.delete(key);
        if (error instanceof claudeCode.QuestionAlreadySubmitted) return { kind: "question-closed", reason: error.message };
        throw error;
      },
    );
    sends.set(key, sending);
    // Limit outcome history without evicting a send that can still deliver.
    sending.then(() => {
      if (sends.get(key) !== sending) return;
      settledSends.add(key);
      if (settledSends.size > SENDS_KEPT) {
        const oldest = settledSends.values().next().value!;
        settledSends.delete(oldest);
        sends.delete(oldest);
      }
    }, () => {});
    return sending;
  }

  /**
   * The user's Resume, in turn with sends, stops and settings: runs a stopped conversation again without a prompt.
   * `clearStaleClaim`: the user confirmed clearing a stale record that would turn the resume into a copy.
   */
  function resume(id: string, clearStaleClaim = false): Promise<{ kind: "running" } | { kind: "missing" }> {
    return inTurn(id, async () => {
      const context = await sendContext(id, false);
      if (!context) return { kind: "missing" as const };
      await claudeCode.resume(claudePath, id, context.folder, { clearStaleClaim });
      return { kind: "running" as const };
    });
  }

  function stop(id: string) {
    return inTurn(id, () => claudeCode.stop(claudePath, id));
  }

  /**
   * The user's model or effort choice, in turn with sends, stops and resumes: a stopped conversation is resumed without
   * a prompt first, and an idle background worker then changes it in Claude Code's own picker, for this session only.
   */
  function setSetting(id: string, setting: ClaudeSetting): Promise<SettingOutcome> {
    return inTurn(id, async () => {
      const context = await sendContext(id, false);
      if (!context) return { kind: "missing" };
      const worker = await claudeCode.resume(claudePath, id, context.folder);
      // `claude attach` takes the short id, so it must reach this conversation's own worker, as a send does.
      const how = claudeCode.standing(worker, id);
      if (how === "unclear") return { kind: "unavailable", reason: "Claude Code could not uniquely identify this background session." };
      if (how === "terminal") return { kind: "unavailable", reason: "Change settings in the Claude Code terminal." };
      const reason = claudeSettingsUnavailable(worker.busy, worker.blocked);
      if (reason) return { kind: "unavailable", reason };
      await changeSessionSetting(claudePath, worker, context.folder, setting);
      return { kind: "applied" };
    });
  }

  // Claude Code's rule, from its list of running sessions: a prompt in its own terminal blocks a conversation; else it
  // works, or it is idle while listed and stopped when not. A reply that asks, unless the user set it aside, adds `asking`.
  function activity(conversation: Conversation) {
    const { blocked, busy, running } = conversation;
    const asking = stillAsks(conversation, dismissed.get("claude", conversation.id));
    const now: SessionActivity = blocked ? { status: "blocked" } : busy ? { status: "running" }
      : { status: running ? "idle" : "stopped", ...(asking ? { asking: true } : {}) };
    return { ...now, running };
  }

  const rowOf = (conversation: Conversation, now = activity(conversation)): Listed => {
    const { id, title, folder, lastWriteAt, replyRevision } = conversation;
    return { id, title, folder, lastWriteAt, replyRevision, activity: now };
  };

  // A listed transcript's row for the sidebar. `known` holds the previous listing's display metadata, `scanned` this
  // listing's.
  async function look(file: TranscriptFile, running: claudeCode.Roster, known: Map<string, Description>, scanned: Map<string, Description>,
    accept?: (folder: string) => boolean) {
    const cached = known.get(file.path);
    const entry: Description = cached && cached.size === file.size && cached.mtime === file.mtime
      ? cached : { size: file.size, mtime: file.mtime, about: await describe(file).catch(() => undefined) };
    const { about } = entry;
    if (!about) return;
    scanned.set(file.path, entry);
    const listed = !!accept?.(about.folder);
    if (!listed && !running.has(file.id)) return;
    const readReply = async () => entry.replyRevision ??= await page(file, () => claudeTranscript.decoder(), { bodies: false })
      .then((page) => page.replyRevision, () => undefined);
    // Only an asking conversation needs its reply here, to tell whether the user set that reply aside.
    if (!listed) return { row: rowOf(conversation(file, about, running, running.get(file.id)?.asking ? await readReply() ?? 0 : 0)), listed };
    await readReply();
    return { row: rowOf(conversation(file, about, running, entry.replyRevision ?? 0)), listed };
  }

  // Claude Code's part of a conversation's snapshot, with `activity`'s answer for it. Its model and effort come from its
  // job's saved choice and its latest reply, in `claudeSettings`, and change through Claude Code's own picker.
  async function pageOf(transcript: Transcript, { running, ...now }: ReturnType<typeof activity>): Promise<ConversationPage> {
    const { id } = transcript;
    const saved = transcript.terminal ? undefined : await savedSelections(claudePath, id);
    const { blocks, contextUsed, lastUsedModel } = pageBlocks(transcript.entries, transcript.folder);
    const own: ClaudeSessionFields = {
      // The name other Claude Code sessions reach it by, and the other running sessions listed under that name.
      ...(transcript.listedName ? { claudeName: transcript.listedName.name,
        ...(transcript.listedName.namesakes.length ? { namesakes: transcript.listedName.namesakes } : {}) } : {}),
      claudeSettings: claudeSettings({ saved, lastUsedModel }),
      settingsUnavailable: claudeSettingsUnavailable(transcript.busy, transcript.blocked),
      ...await keepRunningState(claudePath, id),
      prompt: transcript.prompt, permissionRequest: permissions.held(id),
    };
    return { blocks, contextUsed, activity: now, ...(now.asking && transcript.question ? { asked: transcript.question } : {}),
      // An interactive Claude Code session takes input only in its own terminal.
      ...(transcript.terminal ? { cannotSend: "To type here, run /bg in its terminal." } : {}),
      model: null, effort: null, permissionMode: null, // the header shows `claudeSettings`
      choices: { models: PICKER_MODELS, efforts: claudeCode.EFFORT_LEVELS, permissionModes: [] }, own };
  }

  const conversations: AgentConversations = {
    // Every root transcript, and Claude Code's list of running sessions: a conversation in it may run wherever it is.
    async candidates() {
      const [files, running] = await Promise.all([transcriptFiles(),
        claudeCode.roster(claudePath).then((map) => ({ map }), () => ({ map: new Map() as claudeCode.Roster, failed: true }))]);
      const known = descriptions, scanned = new Map<string, Description>();
      descriptions = scanned;
      return { candidates: files.map((file) => ({ id: file.id, lastWriteAt: file.mtime, mayRun: running.map.has(file.id),
          look: (accept?: (folder: string) => boolean) => look(file, running.map, known, scanned, accept) })),
        ...("failed" in running ? { warning: "Claude Code could not say which of its conversations are running (claude agents --json failed)." } : {}) };
    },

    async read(id) {
      const asked: Promise<claudeCode.Roster> = claudeCode.roster(claudePath).catch(() => new Map());
      const file = await find(id);
      const about = file && await describe(file);
      if (!file || !about) return;
      // The page keeps its entries' own type, which answering a question prompt needs.
      const newest = await page(file, () => claudeTranscript.decoder(attachmentRoot));
      const running = await asked;
      const listed = conversation(file, about, running, newest.replyRevision);
      const prompt = listed.blocked ? await claudeCode.pendingPrompt(id, running.get(id), claudeTranscript.questionTurn(newest.entries)) : undefined;
      const now = activity(listed);
      return { listed: rowOf(listed, now), startedAt: about.startedAt, before: newest.before,
        page: await pageOf({ ...listed, prompt, listedName: claudeCode.listedName(running, id), entries: newest.entries }, now) };
    },

    async history(id, before) {
      const file = await find(id);
      const about = file && await describe(file);
      if (!file || !about || before >= file.size) return;
      const { entries, before: earlier } = await page(file, () => claudeTranscript.decoder(attachmentRoot), { before });
      return { blocks: pageBlocks(entries, about.folder).blocks, before: earlier };
    },

    // Claude Code saves a job's choices only while it runs in the background, so a terminal session's job stays quiet.
    // The saved settings' watch starts first, then the watch of the tool permission request held for the screen, so
    // the transcript watch's first call also covers a change made meanwhile.
    watch: (id, onChange) => watchAll([() => watchSavedSelections(claudePath, id, onChange), () => permissions.watch(id, onChange),
      () => watchTranscript(async () => (await find(id))?.path, onChange)]),
  };

  return { ...conversations, send, resume, stop, setSetting };
}
