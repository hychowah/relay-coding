// Codex conversations as this app shows and acts on them, over the Codex client (codex.ts) and their rollouts
// (codex-transcript.ts), as claude-conversations.ts is for Claude Code: what waits on the user, what a page shows, and
// the policy a conversation loads in. server.ts checks the screen's input and routes; this module trusts it.
import { randomUUID } from "node:crypto";
import type { Request } from "./blocks.ts";
import type { CodexModel, MessageFile } from "./config.ts";
import { modeNamed, PERMISSION_MODES, recordedPolicy, type Codex, type LoadPolicy, type PermissionMode } from "./codex.ts";
import { followUpReply } from "./codex-transcript.ts";
import type { DismissedFollowUps, DismissedQuestions } from "./store.ts";
import { codexLatest, conversationActivity, type Conversation, type SessionActivity, type Transcript } from "./transcripts.ts";

/** The settings a conversation's header shows: Codex's own names, and this app's name of its policy when it has one. */
export interface CodexSettings { model: string | null; effort: string | null; permissionMode: PermissionMode | null }

/** What a Codex conversation's page shows beyond its transcript. */
export interface CodexPage {
  activity: SessionActivity;
  followed: boolean; // this app's connection follows it, so `activity` is Codex's own
  requests: Map<string, Request>; // the approvals this connection holds and the open follow-up questions, by call id
  turnStartedAt?: number;
  settings: CodexSettings;
  models: CodexModel[];
  setAside?: string; // what Not waiting would set aside: the question the page shows as waiting for the user
}

export interface CodexConversations {
  /**
   * The rule for what a Codex conversation is doing, the same for the sidebar, the workspace counts and its page:
   * Codex's own status while this app's connection follows it, else its rollout's. A follow-up question still open
   * in the rollout, which the user has not dismissed, waits for the user while the conversation does not work.
   */
  activity(conversation: Conversation): SessionActivity & { followed: boolean };
  page(transcript: Transcript): Promise<CodexPage>;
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
    if (latest?.policy) return recordedPolicy(latest.policy);
    return PERMISSION_MODES[(latest && await workspaceMode(latest.folder)) ?? "default"].policy;
  };

  function activity(conversation: Conversation) {
    const live = codex.live(conversation.id);
    const own: SessionActivity = live ? { status: live.status, ...(live.asking ? { asking: true } : {}) } : conversationActivity(conversation, dismissed.get("codex", conversation.id));
    const open = (conversation.followUps ?? []).some((question) => !dismissedFollowUps.has(conversation.id, question));
    return { ...(open && own.status !== "running" ? { status: "waiting" as const, asking: true } : own), followed: !!live };
  }

  return {
    activity,

    async page(transcript) {
      const { id } = transcript, latest = transcript.codex, live = codex.live(id);
      const questions = (latest?.followUps ?? []).filter((question) => !dismissedFollowUps.has(id, question.id));
      const requests = new Map<string, Request>([...live?.requests ?? [], ...questions.map((question): [string, Request] => [question.id, { requestId: question.id,
        state: "pending", tool: "request_user_input", input: {}, at: question.at, followUp: { id: question.id, text: question.text, options: question.options.map((label) => ({ label })) } }])]);
      const { followed, ...now } = activity(transcript);
      const turnStartedAt = live?.turnStartedAt ?? (now.status === "running" ? latest?.turnStartedAt : undefined);
      let named: PermissionMode | null = null;
      try { named = latest?.policy ? modeNamed(recordedPolicy(latest.policy)) : null; } catch { /* A policy it cannot name. */ }
      return { activity: now, followed, requests, ...(turnStartedAt ? { turnStartedAt } : {}),
        settings: { model: latest?.model ?? null, effort: latest?.effort ?? null, permissionMode: named },
        models: await codex.models().catch(() => []),
        ...(!followed && !questions.length && now.asking && transcript.question ? { setAside: transcript.question } : {}) };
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
