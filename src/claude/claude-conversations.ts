import type { ConversationPage } from "../agent-conversations.ts";
import { pageBlocks } from "../blocks.ts";
import * as claudeCode from "./claude.ts";
import type { ClaudePermissions, HeldPermission } from "./claude-permissions.ts";
import { changeSessionSetting, type ClaudeSetting } from "./claude-picker.ts";
import { keepRunningState, savedSelections, type SavedSelections } from "./claude-retention.ts";
import type { MessageFile } from "../config.ts";
import { withSendLog } from "../send-log.ts";
import type { DismissedQuestions } from "../store.ts";
import { claudeSendContext, stillAsks, type Conversation, type SessionActivity, type Transcript } from "../transcripts.ts";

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
 * Claude Code conversations for one app instance: what each is doing and what its page shows, for the agents table
 * (agent-conversations.ts), and the checked screen actions on them. `dismissed` holds what the user set aside with
 * Not waiting; `permissions` the tool permission requests held for the screen.
 */
export function createClaudeConversations(claudePath: string, attachmentRoot: string, dismissed: Pick<DismissedQuestions, "get">,
  permissions: Pick<ClaudePermissions, "held">) {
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
      const context = await claudeSendContext(id, !!answerTo);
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
      const context = await claudeSendContext(id, false);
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
      const context = await claudeSendContext(id, false);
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

  // Claude Code's part of a conversation's snapshot. Its model and effort come from its job's saved choice and its
  // latest reply, in `claudeSettings`, and change through Claude Code's own picker.
  async function page(transcript: Transcript): Promise<ConversationPage> {
    const { id } = transcript;
    const saved = transcript.terminal ? undefined : await savedSelections(claudePath, id);
    const { blocks, contextUsed, lastUsedModel } = pageBlocks(transcript.entries, transcript.folder);
    const { running, ...now } = activity(transcript);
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

  return { activity, page, send, resume, stop, setSetting };
}
