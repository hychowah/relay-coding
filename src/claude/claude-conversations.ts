import type { AgentConversations, ConversationPage, Listed, PendingPrompt, SessionActivity } from "../agent-conversations.ts";
import { oneLine, Unreadable, watchAll } from "../agent-shared.ts";
import { pageBlocks } from "../blocks.ts";
import * as claudeCode from "./claude.ts";
import { conversationContext, deliver, type ResumeRule } from "./claude-delivery.ts";
import type { ClaudePermissions } from "./claude-permissions.ts";
import { changeSessionSetting, type ClaudeSetting } from "./claude-picker.ts";
import { sessionPlan, type SessionPlan } from "./claude-plan.ts";
import { savedSelections, watchSavedSelections, type SavedSelections } from "./claude-saved-job.ts";
import * as claudeTranscript from "./claude-transcript.ts";
import { confirmSealed, startSealed, unfitClaude } from "./claude-sealed.ts";
import { ASSISTANT, readyAssistantFolder } from "../assistant-folder.ts";
import { phraseOf, type MessageFile, type StartOutcome } from "../config.ts";
import { withSendLog } from "../send-log.ts";
import { replyQuestion, type ReplyQuestions } from "../reply-questions.ts";
import type { ClaudeAsked } from "../store.ts";
import { answersSession, listingCache, messages, NO_REPLY, latestReply, page, present, watchTranscript, type LatestReply, type Listing, type TranscriptFile } from "../transcripts.ts";

const SENDS_KEPT = 64;

type SettingOutcome = { kind: "applied" } | { kind: "missing" } | { kind: "unavailable"; reason: string };
type SendOutcome = { kind: "accepted"; delivery: Awaited<ReturnType<typeof deliver>> } | { kind: "question-closed" | "unconfirmed"; reason: string };

function claudeSettingsUnavailable(busy: boolean, blocked: boolean) {
  return blocked ? "Finish the Claude Code prompt before changing model or effort."
    : busy ? "Wait for Claude Code to finish its turn." : "";
}

/** Native Claude Code's picker accepts the preset aliases or Default and an explicit effort level. */
export const PICKER_MODELS = [{ id: "default", label: "Default" }, ...claudeCode.MODEL_CHOICES];

/** The session fields of a snapshot that only Claude Code has (docs/api.md). */
type ClaudeSessionFields = {
  claudeName?: string; // the name other Claude Code sessions reach it by
  namesakes?: claudeCode.Namesake[]; // the other running sessions listed under that name
  claudeSettings: { model: string | null; effort: string | null; lastUsed?: { model: string; effort?: string } };
  settingsUnavailable: string;
  plan?: SessionPlan;
};

/** A Claude Code conversation as its activity rule and page read it. Titles are untrusted text. */
interface Conversation {
  id: string;
  title: string;
  folder: string;
  startedAt: number; // ms, or zero
  lastWriteAt: number; // ms
  reply: LatestReply;
  running: boolean; // in Claude Code's list of running sessions
  unlisted?: true; // that list could not be read, so nobody can say
  busy: boolean; // working now
  blocked: boolean; // a prompt waits for an answer in its own terminal
  asking: boolean; // Claude Code says its latest reply asks the user something, or said so before its process exited
  terminal: boolean; // running interactively in a terminal, which alone takes its input
}

/** A conversation and its newest page's entries. */
interface Transcript extends Conversation {
  prompt?: PendingPrompt;
  listedName?: ReturnType<typeof claudeCode.listedName>; // its name in Claude Code's list, from the same list read
  entries: claudeTranscript.ClaudeEntry[];
}

/** Every root transcript that exists, newest first. */
const transcriptFiles = async () => present(await claudeTranscript.files());

/** A conversation's folder, start and title, or none for a subagent's. */
async function describe(file: TranscriptFile) {
  const about = await claudeTranscript.describe(file.path, file.size);
  return about && { ...about, title: oneLine(about.title, 200) };
}

type About = NonNullable<Awaited<ReturnType<typeof describe>>>;

/**
 * What says which model and thinking effort a Claude Code conversation runs with: its job's saved choice, which follows
 * every change Claude Code makes, also in its terminal (null: not known), and in `lastUsed` what the latest reply that
 * names a model ran with. How the two read together is the screen's (`modelAndEffort`, src/view/ui.js).
 */
function claudeSettings(saved: SavedSelections | undefined, model: string | undefined, entries: claudeTranscript.ClaudeEntry[]): ClaudeSessionFields["claudeSettings"] {
  const effort = entries.findLast((entry) => entry.model)?.effort; // of that same reply, never an earlier one's
  return { model: saved?.model || null, effort: saved?.effort || null, ...(model ? { lastUsed: { model, ...(effort ? { effort } : {}) } } : {}) };
}

/**
 * Claude Code conversations for one app instance, for the agents table (agent-conversations.ts): the listing, snapshot,
 * history and watch from Claude Code's own transcripts and list of running sessions, and the checked screen actions on
 * them. `assistantFolder` holds the page assistant's, which have no tools. `questions` says whether a reply asks; `asked` keeps what Claude Code said of one; `permissions` holds the tool
 * permission requests for the screen.
 */
export function createClaudeConversations(claudePath: string, attachmentRoot: string, questions: ReplyQuestions, asked: Pick<ClaudeAsked, "get" | "set">,
  permissions: Pick<ClaudePermissions, "held" | "watch">, assistantFolder: string, onWork?: (id: string) => void) {
  // A sidebar refresh can pass many older transcripts looking for one workspace. Keep only their display metadata
  // between listings. Claude Code's list of running sessions is applied anew on every listing.
  const listing = listingCache<About>();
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
  // `resume` says when a stopped conversation runs again first, without the message. `deliver` (claude-delivery.ts)
  // decides the rest, also the restart of an idle worker left on an earlier Claude Code build.
  // `clearStaleClaim`: the user confirmed clearing a stale record that would turn the resume into a copy.
  function send(id: string, requestId: string, { text, answerTo, files, resume = "never", clearStaleClaim, wanted }:
    { wanted?: () => boolean; text: string; answerTo?: string; files: MessageFile[]; resume?: ResumeRule; clearStaleClaim?: boolean }): Promise<SendOutcome> {
    const key = JSON.stringify([id, requestId]);
    const existing = sends.get(key);
    if (existing) return existing;
    const sending: Promise<SendOutcome> = inTurn(id, async () => {
      if (await isAssistant(id)) {
        if (files.length) throw new Error("The assistant takes no files");
        await confirmSealed(claudePath, id);
      }
      return withSendLog(id, (receipt) => deliver(claudePath, id, { text, answerTo,
        resume, clearStaleClaim, wanted, attachments: files.length ? { root: attachmentRoot, files } : undefined, receipt }));
    }).then<SendOutcome, SendOutcome>(
      (delivery) => { if (answerTo) claudeCode.forgetList(); onWork?.(id); return { kind: "accepted", delivery }; },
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

  /** Whether it is a session of the page assistant, which has no tools: nothing reaches one that may have some. */
  const isAssistant = async (id: string) => (await conversationContext(id, false))?.folder === assistantFolder;

  /** Starts the page assistant's session, which has no tools. */
  async function startAssistant(text: string, choice: { model?: string; effort?: string; acceptedDirectory?: string; wanted: () => boolean }): Promise<StartOutcome> {
    try { readyAssistantFolder(assistantFolder); } catch (error) { return { kind: "refused", reason: (error as Error).message }; }
    return startSealed(claudePath, assistantFolder, text, { ...choice, name: ASSISTANT });
  }

  /**
   * The user's Resume, in turn with sends, stops and settings: runs a stopped conversation again without a prompt.
   * `clearStaleClaim`: the user confirmed clearing a stale record that would turn the resume into a copy.
   */
  function resume(id: string, clearStaleClaim = false): Promise<{ kind: "running" } | { kind: "missing" }> {
    return inTurn(id, async () => {
      const context = await conversationContext(id, false);
      if (!context) return { kind: "missing" as const };
      if (context.folder === assistantFolder) await confirmSealed(claudePath, id);
      await claudeCode.resume(claudePath, id, context.folder, { clearStaleClaim });
      onWork?.(id);
      return { kind: "running" as const };
    });
  }

  /** Stops every session of the page assistant that runs in the background, whichever it is, and the one with the short id of
      an unconfirmed start, which the list may not show. It tries each, then throws a phrase when one may still run; a list
      that could not be read counts only when `known` says that one may. Without a `claude` command there is nothing to stop. */
  async function stopAssistants({ short, known }: { short?: string; known: boolean }) {
    const stops = new Set(short ? [short] : []), failures: string[] = [];
    try {
      for (const [id, running] of await claudeCode.roster(claudePath, true))
        if (!running.terminal && await isAssistant(id).catch(() => false)) stops.add(running.id);
    } catch (error) {
      if (((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
      if (known) failures.push(phraseOf(error));
    }
    for (const id of stops) await claudeCode.halt(claudePath, id).catch((error) => { failures.push(phraseOf(error)); });
    if (failures.length) throw new Error(failures.join("; "));
  }

  /** `idleOnly`: a stop this app makes by itself, which ends no turn (`working`). */
  function stop(id: string, idleOnly = false) {
    return inTurn(id, () => claudeCode.stop(claudePath, id, idleOnly));
  }

  /**
   * The user's model or effort choice, in turn with sends, stops and resumes: a stopped conversation is resumed without
   * a prompt first, and an idle background worker then changes it in Claude Code's own picker, for this session only.
   */
  function setSetting(id: string, setting: ClaudeSetting): Promise<SettingOutcome> {
    return inTurn(id, async () => {
      const context = await conversationContext(id, false);
      if (!context) return { kind: "missing" };
      if (context.folder === assistantFolder) return { kind: "unavailable", reason: "The assistant's settings are in You." };
      const worker = await claudeCode.resume(claudePath, id, context.folder, { onResumed: () => onWork?.(id) });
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

  function conversation(file: TranscriptFile, about: { folder: string; title: string; startedAt: number }, running: claudeCode.Roster | undefined, reply: LatestReply): Conversation {
    const live = running?.get(file.id);
    return { id: file.id, title: oneLine(live?.name || about.title, 200), folder: about.folder, startedAt: about.startedAt, lastWriteAt: file.mtime, reply,
      running: !!live, ...(running ? {} : { unlisted: true as const }), busy: !!live?.busy, blocked: !!live?.blocked,
      asking: !!live?.asking || keptAsking(file.id, reply), terminal: !!live?.terminal };
  }

  // Claude Code says in its list that a reply asks. Whether it still does once the process has exited is not known
  // (docs/development.md), so each look at a conversation keeps its word for that reply (`keepAsking`).
  const keptAsking = (id: string, { replyRevision }: LatestReply) => !!replyRevision && asked.get("claude", id) === replyQuestion(replyRevision);
  function keepAsking({ id, mtime }: TranscriptFile, live: claudeCode.Running | undefined, reply: LatestReply) {
    if (!live?.asking || live.busy || keptAsking(id, reply)) return;
    // Nothing to keep when the reply's own text asks, or when it is only an error, after which Claude Code says so too.
    if (reply.answered || reply.endsAsking || !reply.hasText) return;
    if (mtime >= live.listedAt) return; // the list may mean the reply before
    try { asked.set("claude", id, replyQuestion(reply.replyRevision)); } catch { console.warn("What a Claude Code session asks could not be saved."); }
  }

  // Claude Code's word counts by whom the reply answers, which a long turn's newest page cannot say. That reply's turn is
  // then read back once. One that cannot be read counts as the user's.
  const answers = new Map<string, { replyRevision: number; toSession: Promise<boolean | undefined> }>();
  async function addressed(file: TranscriptFile, live: claudeCode.Running | undefined, reply: LatestReply): Promise<LatestReply> {
    const { replyRevision, answered, endsAsking, hasText } = reply;
    if (!replyRevision || !hasText || reply.toSession !== undefined || answered || endsAsking || live?.busy || !(live?.asking || keptAsking(file.id, reply))) return reply;
    let known = answers.get(file.id);
    if (known?.replyRevision !== replyRevision) {
      const own = known = { replyRevision, toSession: answersSession(file, () => claudeTranscript.decoder()).catch(() => {
        if (answers.get(file.id) === own) answers.delete(file.id);
        return undefined;
      }) };
      answers.set(file.id, own);
    }
    const toSession = await known.toSession;
    return toSession === undefined ? reply : { ...reply, toSession };
  }

  // Claude Code's rule, from its list of running sessions: a prompt in its own terminal blocks a conversation; else it
  // works, or it is idle while listed and stopped when not. At rest, its latest reply may ask.
  function activity(conversation: Conversation) {
    const { blocked, busy, running, unlisted } = conversation;
    const now: SessionActivity = blocked ? { status: "blocked" } : busy ? { status: "running" }
      : { status: running ? "idle" : "stopped", ...questions.of("claude", conversation, { said: conversation.asking, running }) };
    return { ...now, running, ...(running || unlisted ? {} : { needsFolder: true as const }) };
  }

  const rowOf = (conversation: Conversation, now = activity(conversation)): Listed => {
    const { id, title, folder, startedAt, lastWriteAt, reply } = conversation;
    return { id, title, folder, startedAt, lastWriteAt, ...reply, activity: now };
  };

  // A listed transcript's row for the sidebar, described through this listing's cache.
  async function look(file: TranscriptFile, running: claudeCode.Roster | undefined, described: Listing<About>,
    accept: (folder: string) => boolean) {
    const entry = await described(file, () => describe(file));
    if (!entry) return;
    const { about } = entry;
    const listed = accept(about.folder), live = running?.get(file.id);
    if (!listed && !live && !questions.mayAsk("claude", file.id, file.mtime)) return;
    // One not listed needs its reply only at rest, to tell whether it asks.
    const reply = !listed && (live?.busy || live?.blocked) ? NO_REPLY : await latestReply(entry, file, () => claudeTranscript.decoder());
    keepAsking(file, live, reply);
    const row = rowOf(conversation(file, about, running, await addressed(file, live, reply)));
    if (!listed) return live || row.activity.asking ? { row, listed } : undefined;
    return { row, listed, messages: messages(entry, file, () => claudeTranscript.decoder()) };
  }

  // Claude Code's part of a conversation's snapshot. Its model and effort come from its job's saved choice and its latest
  // reply, in `claudeSettings`, and change through Claude Code's own picker.
  async function pageOf(transcript: Transcript): Promise<ConversationPage> {
    const { id } = transcript;
    const saved = transcript.terminal ? undefined : await savedSelections(claudePath, id);
    const { blocks, contextUsed, lastUsedModel } = pageBlocks(transcript.entries, transcript.folder);
    const waits = { prompt: transcript.prompt, permissionRequest: permissions.held(id) };
    const own: ClaudeSessionFields = {
      // The name other Claude Code sessions reach it by, and the other running sessions listed under that name.
      ...(transcript.listedName ? { claudeName: transcript.listedName.name,
        ...(transcript.listedName.namesakes.length ? { namesakes: transcript.listedName.namesakes } : {}) } : {}),
      claudeSettings: claudeSettings(saved, lastUsedModel, transcript.entries),
      settingsUnavailable: claudeSettingsUnavailable(transcript.busy, transcript.blocked),
      plan: await sessionPlan(id),
    };
    return { blocks, contextUsed,
      // An interactive Claude Code session takes input only in its own terminal.
      ...(transcript.terminal ? { cannotSend: "To type here, run /bg in its terminal." } : {}),
      model: null, effort: null, permissionMode: null, // the header shows `claudeSettings`
      choices: { models: PICKER_MODELS, efforts: claudeCode.EFFORT_LEVELS, permissionModes: [] }, waits, own };
  }

  const conversations: AgentConversations = {
    // Every root transcript, and Claude Code's list of running sessions: a conversation in it may run wherever it is.
    async candidates() {
      const [files, running] = await Promise.all([transcriptFiles(),
        claudeCode.roster(claudePath).catch(() => undefined)]);
      const described = listing(files);
      return { candidates: files.map((file) => ({ id: file.id, lastWriteAt: file.mtime,
          look: (accept: (folder: string) => boolean) => look(file, running, described, accept) })),
        ...(!running ? { warning: "Claude Code could not say which of its conversations are running (claude agents --json failed)." } : {}) };
    },

    async read(id) {
      const list = claudeCode.roster(claudePath).catch(() => undefined);
      const file = await claudeTranscript.newest(id);
      const about = file && await describe(file);
      if (!file || !about) return;
      // The page keeps its entries' own type, which answering a question prompt needs.
      const newest = await page(file, () => claudeTranscript.decoder(attachmentRoot));
      const running = await list, live = running?.get(id);
      keepAsking(file, live, newest);
      const listed = conversation(file, about, running, await addressed(file, live, newest));
      const prompt = listed.blocked ? await claudeCode.pendingPrompt(id, live, claudeTranscript.questionTurn(newest.entries)) : undefined;
      const now = activity(listed);
      return { listed: rowOf(listed, now), before: newest.before,
        page: await pageOf({ ...listed, prompt, listedName: running && claudeCode.listedName(running, id), entries: newest.entries }) };
    },

    // Its own fresh list says what runs, and without it nobody can say; a session it does not name has no process.
    async now(id) {
      const running = await claudeCode.rosterFor(claudePath, id).catch((error) => { throw new Unreadable(`${(error as Error).message}.`); }), live = running.get(id);
      const file = await claudeTranscript.newest(id), about = file && await describe(file);
      if (!file || !about) return;
      const newest = await page(file, () => claudeTranscript.decoder(attachmentRoot));
      keepAsking(file, live, newest);
      const listed = conversation(file, about, running, await addressed(file, live, newest));
      return { folder: about.folder, runs: listed.busy || listed.blocked ? "turn" : listed.running ? "process" : "nothing",
        needsUser: listed.blocked || !!activity(listed).asking, contextUsed: pageBlocks(newest.entries, about.folder).contextUsed };
    },

    async history(id, before) {
      const file = await claudeTranscript.newest(id);
      const about = file && await describe(file);
      if (!file || !about || before >= file.size) return;
      const { entries, before: earlier } = await page(file, () => claudeTranscript.decoder(attachmentRoot), { before });
      return { blocks: pageBlocks(entries, about.folder).blocks, before: earlier };
    },

    // Claude Code saves a job's choices only while it runs in the background, so a terminal session's job stays quiet.
    // The saved settings' watch starts first, then the watch of the tool permission request held for the screen, so
    // the transcript watch's first call also covers a change made meanwhile.
    watch: (id, onChange) => watchAll([() => watchSavedSelections(claudePath, id, onChange), () => permissions.watch(id, onChange),
      () => watchTranscript(async () => (await claudeTranscript.newest(id))?.path, onChange)]),
  };

  return { ...conversations, isAssistant, startAssistant, unfitAssistant: () => unfitClaude(claudePath), send, resume, stop, stopAssistants, setSetting };
}
