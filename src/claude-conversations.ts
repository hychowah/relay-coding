import * as claudeCode from "./claude.ts";
import { changeSessionSetting, type ClaudeSetting } from "./claude-picker.ts";
import type { MessageFile } from "./config.ts";
import { withSendLog } from "./send-log.ts";
import { claudeSendContext } from "./transcripts.ts";

const SENDS_KEPT = 64;

type SettingOutcome = { kind: "applied" } | { kind: "missing" } | { kind: "unavailable"; reason: string };
type SendOutcome = { kind: "accepted"; delivery: Awaited<ReturnType<typeof claudeCode.send>> } | { kind: "question-closed" | "unconfirmed"; reason: string };

export function claudeSettingsUnavailable(busy: boolean, blocked: boolean) {
  return blocked ? "Finish the Claude Code prompt before changing model or effort."
    : busy ? "Wait for Claude Code to finish its turn." : "";
}

/** Coordinates checked screen actions on Claude Code conversations for one app instance. */
export function createClaudeConversations(claudePath: string, attachmentRoot: string) {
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

  return { send, resume, stop, setSetting };
}
