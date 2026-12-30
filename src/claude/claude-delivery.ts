// What the coding mailbox may ask of Claude Code: one message into a conversation, and a new session; and the app's checked
// file read, with Claude Code's daemon control key kept out, for a file a session shows the user.
//
// One message into a Claude Code conversation, the one way both the screen's send and the coding mailbox deliver:
// the conversation's folder from its transcript, a resume only as the caller allows, delivery through the daemon's
// socket only to the worker Claude Code's list shows (after a resume, only to the worker that resume confirmed), and
// the one restart of an idle worker left on an earlier Claude Code build.
//
// What stays with the caller: sends to one conversation must not overlap, so the caller runs them one at a time (the
// screen in its queue per conversation; the mailbox's sends are not ordered against the screen's, a known gap), and
// it keeps its own de-duplication of requests and its record of sends. Claude Code's commands run in this process's
// environment, so a caller that runs inside a Claude Code session removes that session's markers first (the mailbox
// does, at start).
import { localFiles } from "../code-browser.ts";
import type { MessageFile, StartOutcome } from "../config.ts";
import type { SendReceipt } from "../send-log.ts";
import { page } from "../transcripts.ts";
import { viewerFile } from "../viewer-file.ts";
import * as claudeCode from "./claude.ts";
import * as claudeTranscript from "./claude-transcript.ts";

// The failures the mailbox tells apart (the screen imports its own from claude.ts and claude-claims.ts).
export { NoWorker, UnconfirmedSend } from "./claude.ts";
export { startedSealed } from "./claude-sealed.ts";
/** No transcript here names the conversation, so nothing was resumed or sent. */
export class NoTranscript extends Error {}

/**
 * When a delivery may resume a stopped conversation, under its own id and without the message:
 * - `never`: it delivers only to a worker Claude Code's list shows (the screen's Send);
 * - `if-stopped`: it resumes only once Claude Code's list shows no worker (the mailbox's default);
 * - `first`: it resumes before it delivers, which leaves a running worker as it is (the screen's Resume and send).
 * With `never` and `if-stopped`, a worker the daemon refuses as another Claude Code build, idle and not just resumed,
 * is stopped and resumed once, and the message goes to the worker that resume confirmed. With `first`, the message
 * goes only to the worker the resume answered, so one refused as another build stays refused, also when it was
 * already running.
 */
export type ResumeRule = "never" | "if-stopped" | "first";

export interface DeliveryRequest {
  text: string; // exactly as it goes to Claude Code; the caller checked it is not a command
  resume: ResumeRule;
  clearStaleClaim?: boolean; // the user confirmed clearing a stale record that would turn the resume into a copy
  answerTo?: string; // the id of the question it answers, as the screen showed it
  attachments?: { root: string; files: MessageFile[] };
  wanted?: () => boolean; // asked right before a resume and before the message is written: false delivers nothing
  receipt?: SendReceipt; // the screen's send record, filled in as delivery goes
}

/** `viewerFile` (viewer-file.ts) on this computer, for a relative path under `root`, a real path the caller checked. */
export const readViewerFile = (root: string, path: string) => viewerFile(localFiles(() => [claudeCode.daemonControlKeyPath()]), root, path);
export { hasViewerKind } from "../viewer-file.ts";

/** A conversation's folder, for a resume, and, when `answering`, the transcript turn that checks a direct reply. */
export async function conversationContext(id: string, answering: boolean) {
  const file = await claudeTranscript.newest(id);
  const about = file && await claudeTranscript.describe(file.path, file.size);
  if (!file || !about) return;
  return { folder: about.folder, questionTurn: answering ? claudeTranscript.questionTurn((await page(file, () => claudeTranscript.decoder())).entries) : undefined };
}

/**
 * Delivers one message to the conversation `id`, checked by the caller, as `request.resume` allows. Answers `queued`
 * when it waits behind a turn or a prompt, else `sent`. Throws UnconfirmedSend when the message was written to the
 * daemon without a clear answer, so Claude Code may have it and it must not be sent again; any other failure
 * delivered nothing: NoTranscript, NoWorker (no worker, and no resume allowed), QuestionAlreadySubmitted, StaleClaim,
 * or another error whose message says why.
 */
export async function deliver(claudePath: string, id: string, request: DeliveryRequest) {
  const { text, resume, clearStaleClaim = false, answerTo, attachments, wanted = () => true } = request;
  const receipt: SendReceipt = request.receipt ?? { method: "none", resultingSessionId: null, outcome: "refused" };
  const context = await conversationContext(id, !!answerTo);
  if (!context) throw new NoTranscript("this conversation has no transcript here");
  const send = (confirmed?: claudeCode.Running) =>
    claudeCode.send(claudePath, id, receipt, { text, answerTo, questionTurn: context.questionTurn, attachments, confirmed, wanted });
  const resumed = async () => {
    if (!wanted()) throw new Error(claudeCode.NOT_WANTED);
    return claudeCode.resume(claudePath, id, context.folder, { clearStaleClaim });
  };
  try {
    if (resume === "first") return await send(await resumed());
    if (resume === "never") return await send();
    return await send().catch(async (error) => {
      // Claude Code's list showed no worker, before anything was written.
      if (!(error instanceof claudeCode.NoWorker)) throw error;
      return send(await resumed());
    });
  } catch (error) {
    // Claude Code was updated under an idle worker: restart it once on the current build, then deliver to it.
    if (!(error instanceof claudeCode.SkewedWorker) || !error.restartable) throw error;
    return send(await claudeCode.restartOnCurrentBuild(claudePath, id, context.folder));
  }
}

/**
 * Starts a background session in `folder`, a worktree the caller checked, with `text` as its first message, for the
 * coding mailbox's orchestrators. Always in mode `auto`, and a folder Claude Code does not trust yet is refused: a
 * looser mode and trust are the user's own choices on the screen. `started` only once Claude Code's list shows the
 * session. After `unknown` one may be running, so it is not started again.
 */
export function startSession(claudePath: string, { folder, name, text }: { folder: string; name: string; text: string }): Promise<StartOutcome> {
  return claudeCode.start(claudePath, folder, text, { permissionMode: "auto", name });
}
