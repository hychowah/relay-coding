// Codex conversations as this app shows and acts on them, over the Codex client (codex.ts) and their rollouts
// (codex-transcript.ts), as claude-conversations.ts is for Claude Code: what waits on the user, what a page shows, and
// the policy a conversation loads in. server.ts checks the screen's input and routes; this module trusts it.
import { randomUUID } from "node:crypto";
import type { AgentConversations } from "./agent-conversations.ts";
import { pageBlocks, type Request } from "./blocks.ts";
import type { MessageFile } from "./config.ts";
import { CodexUnavailable, DEFAULT_MODE, fromRecord, PERMISSION_MODES, type Codex, type LoadPolicy, type PermissionMode } from "./codex.ts";
import { followUpReply } from "./codex-transcript.ts";
import type { DismissedFollowUps, DismissedQuestions } from "./store.ts";
import { codexLatest, stillAsks, type Conversation, type SessionActivity } from "./transcripts.ts";

export interface CodexConversations extends AgentConversations {
  /** The user's message; see Codex.send for what each failure means. */
  send(id: string, message: { text: string; files: MessageFile[]; requestId: string }): Promise<void>;
  /** Replies to an open follow-up question in Codex's own reply form, or sets it aside here; "gone" when none is open by that id. */
  answerFollowUp(id: string, questionId: string, answer: { text: string } | { dismiss: true }): Promise<"done" | "gone">;
  setSettings(id: string, settings: { model?: string; effort?: string; permissionMode?: PermissionMode }): Promise<void>;
}

/**
 * `workspaceMode` names the permission mode of the workspace a folder belongs to, if any. A conversation no Codex
 * program has loaded loads in the policy its rollout last recorded, as recorded; in its workspace's mode, else
 * Default, only when the rollout records none. One recorded in a way this app cannot pass on as it is is refused.
 */
export function createCodexConversations(codex: Codex, dismissedFollowUps: DismissedFollowUps, dismissed: DismissedQuestions,
  workspaceMode: (folder: string) => Promise<PermissionMode | undefined>): CodexConversations {
  const loadPolicy = (id: string): LoadPolicy => async () => {
    const latest = await codexLatest(id);
    const recorded = latest?.policy && fromRecord(latest.policy);
    if (recorded && "refused" in recorded) throw new CodexUnavailable(recorded.refused);
    if (recorded) return recorded.load;
    return PERMISSION_MODES[(latest && await workspaceMode(latest.folder)) ?? DEFAULT_MODE].policy;
  };

  /**
   * The rule for what a Codex conversation is doing, the same for the sidebar, the workspace counts and its page:
   * Codex's own status while this app's connection follows it, else its rollout's: waiting while its question, unless
   * the user set it aside, has no answer; else working, or idle. A follow-up question still open in the rollout,
   * which the user has not dismissed, waits for the user while the conversation does not work.
   * `followed`: this app's connection follows it, so the answer is Codex's own.
   */
  function activityOf(conversation: Conversation): SessionActivity & { followed: boolean } {
    const live = codex.live(conversation.id);
    const own: SessionActivity = live ? { status: live.status, ...(live.asking ? { asking: true } : {}) }
      : stillAsks(conversation, dismissed.get("codex", conversation.id)) ? { status: "waiting", asking: true }
      : { status: conversation.busy ? "running" : "idle" };
    const open = (conversation.followUps ?? []).some((question) => !dismissedFollowUps.has(conversation.id, question));
    return { ...(open && own.status !== "running" ? { status: "waiting" as const, asking: true } : own), followed: !!live };
  }

  return {
    // A conversation this app's connection follows shows as active however long its rollout has been quiet.
    activity(conversation) {
      const { followed, ...now } = activityOf(conversation);
      return { ...now, running: conversation.running || followed };
    },

    // The approvals this connection holds and the open follow-up questions go on their steps, by call id. The header
    // shows Codex's own names of the model and effort, and this app's name of the policy when it has one.
    async page(transcript) {
      const { id } = transcript, latest = transcript.codex, live = codex.live(id);
      const questions = (latest?.followUps ?? []).filter((question) => !dismissedFollowUps.has(id, question.id));
      const requests = new Map<string, Request>([...live?.requests ?? [], ...questions.map((question): [string, Request] => [question.id, { requestId: question.id,
        state: "pending", at: question.at, followUp: { id: question.id, text: question.text, options: question.options.map((label) => ({ label })) } }])]);
      const { followed, ...now } = activityOf(transcript);
      const turnStartedAt = live?.turnStartedAt ?? (now.status === "running" ? latest?.turnStartedAt : undefined);
      const model = latest?.model ?? null, models = await codex.models().catch(() => []);
      const { blocks, contextUsed } = pageBlocks(transcript.entries, transcript.folder, requests);
      return { blocks, contextUsed, activity: now, ...(turnStartedAt ? { turnStartedAt } : {}),
        ...(!followed && !questions.length && now.asking && transcript.question ? { asked: transcript.question } : {}),
        canSend: true, // no terminal of Codex's own takes a conversation's input alone
        model, effort: latest?.effort ?? null, permissionMode: latest?.policy ? fromRecord(latest.policy).named : null,
        choices: { models: models.map(({ id, label }) => ({ id, label })), efforts: models.find((entry) => entry.id === model)?.efforts ?? [],
          permissionModes: Object.entries(PERMISSION_MODES).map(([id, { label }]) => ({ id, label })) } };
    },

    send: (id, message) => codex.send(id, message, loadPolicy(id)),

    async answerFollowUp(id, questionId, answer) {
      const question = dismissedFollowUps.has(id, questionId) ? undefined : (await codexLatest(id))?.followUps.find((entry) => entry.id === questionId);
      if (!question) return "gone";
      if ("dismiss" in answer) dismissedFollowUps.add(id, question.id);
      else await codex.send(id, { text: followUpReply(question, answer.text), files: [], requestId: randomUUID() }, loadPolicy(id));
      return "done";
    },

    setSettings: (id, settings) => codex.setSettings(id, settings, loadPolicy(id)),
  };
}
