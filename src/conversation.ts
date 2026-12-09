// hapi's messages as the screen's blocks. hapi web's own normalizer and reducer (bundled by build.ts)
// read the Claude Code and Codex formats; this module only maps hapi's block shapes onto blocks.ts.
import { getContextBudgetTokens, normalizeDecryptedMessage, reduceChatBlocks, renderEventLabel } from "../build/hapi-chat.js";
import { outputText, stepBlock, type Block, type FollowUp, type Request } from "./blocks.ts";
import { claudeModelId } from "./claude.ts";

/** What the mapping needs to know about the session: its agent, folder (paths are shown relative to it) and model. */
export interface About { agent: string; folder: string; model?: string | null }

/** Hapi gives each optional Codex question its own request and answer key, even in a batch. */
export function followUpQuestion(requestId: string, tool: string, input: any): FollowUp | undefined {
  if (tool !== "request_user_input" || !requestId.startsWith("codex-async-question:") || input?.isBlocking !== false
    || !Array.isArray(input.questions) || input.questions.length !== 1) return;
  const q = input.questions[0];
  if (typeof q?.id !== "string" || !q.id || typeof q.question !== "string" || !q.question.trim() || !Array.isArray(q.options)) return;
  const options: FollowUp["options"] = [];
  for (const option of q.options) {
    if (typeof option?.label !== "string" || !option.label.trim()) return;
    options.push({ label: option.label, ...(typeof option.description === "string" && option.description ? { description: option.description } : {}) });
  }
  return { id: q.id, text: q.question, options };
}

/**
 * hapi's approval requests for a session (its agent state), by tool call id: the answered ones, and the ones it still
 * waits on, as hapi web's reducer reads them.
 */
export function hapiRequests(agentState: any): Map<string, Request> {
  const requests = new Map<string, Request>();
  const completed = agentState?.completedRequests ?? {}, pending = agentState?.requests ?? {};
  for (const [id, entry] of Object.entries<any>(completed))
    requests.set(entry?.toolCallId ?? id, { requestId: id, state: String(entry?.status), tool: entry?.tool, input: entry?.arguments, at: entry?.createdAt ?? Date.now() });
  for (const [id, request] of Object.entries<any>(pending)) if (!completed[id])
    requests.set(request?.toolCallId ?? id, { requestId: id, state: "pending", tool: request?.tool, input: request?.arguments, at: request?.createdAt ?? Date.now(),
      followUp: followUpQuestion(id, request?.tool, request?.arguments ?? {}) });
  return requests;
}

interface ConversationBlocks {
  blocks: Block[];
  contextUsed?: number;
  sidechains?: { parentId: string; blocks: Block[] }[];
  /** The model of the latest main-thread reply that names one. */
  lastUsedModel?: string;
}

/** Screen blocks, current context usage, children whose parent call is on another page, and the last used model. */
export function toBlocks(messages: unknown[], agentState: { requests?: Record<string, unknown> } | null | undefined, about: About): ConversationBlocks {
  const normalized = messages.map(normalizeDecryptedMessage).filter(Boolean);
  const { blocks, latestUsage } = reduceChatBlocks(normalized, agentState);
  const window = latestUsage && (latestUsage.contextWindow ?? getContextBudgetTokens(latestUsage.model ?? about.model, about.agent));
  // The latest snapshot also supplies pending approvals and follow-ups whose tool calls sit in earlier pages.
  if (normalized.length && Object.keys(agentState?.requests ?? {}).length) {
    const shown = new Set<string>();
    const collect = (items: any[]) => {
      for (const item of items) if (item.kind === "tool-call") {
        if (item.tool.permission) shown.add(item.tool.permission.id);
        collect(item.children);
      }
    };
    collect(blocks);
    for (const card of reduceChatBlocks([], agentState).blocks) {
      const permission = card.tool?.permission;
      if (permission?.status === "pending" && !shown.has(permission.id))
        blocks.push(card);
    }
  }
  const sidechains = detachedSidechains(normalized, about);
  const lastUsedModel = latestModel(normalized);
  return { blocks: screenBlocks(blocks, about), ...(sidechains.length ? { sidechains } : {}), ...(lastUsedModel ? { lastUsedModel } : {}),
    ...(window ? { contextUsed: Math.min(1, Math.round(latestUsage.contextSize / window * 100) / 100) } : {}) };
}

// A failed request's reply names no real model (`<synthetic>`), so the search goes on to an earlier reply.
function latestModel(messages: any[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const model = messages[i].role === "agent" && !messages[i].isSidechain ? claudeModelId(messages[i].model) : undefined;
    if (model) return model;
  }
}

const screenBlocks = (blocks: any[], about: About): Block[] =>
  blocks.map((block) => toBlock(block, about)).filter((block): block is Block => block !== null);

/** Give hapi's reducer a parent to trace, then retain only its projected children. */
function detachedSidechains(messages: any[], about: About) {
  const children = messages.filter((message) => message.isSidechain);
  if (!children.length) return [];
  const calls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "agent") continue;
    for (const part of message.content) if (part.type === "tool-call") calls.add(part.id);
  }
  const parents = new Map<string, number>();
  for (const child of children) {
    const id = child.parentToolUseId;
    if (id && !calls.has(id) && !parents.has(id)) parents.set(id, child.createdAt);
  }
  if (!parents.size) return [];
  const placeholders = Array.from(parents, ([id, createdAt]) => ({
    id: `history-parent:${id}`, localId: null, createdAt, role: "agent", isSidechain: false,
    content: [{ type: "tool-call", id, name: "Agent", input: {}, description: null, uuid: null, parentUUID: null }],
  }));
  const { blocks } = reduceChatBlocks([...placeholders, ...children], null);
  return (blocks as any[]).flatMap((block) => block.kind === "tool-call" && parents.has(block.id) && block.children.length
    ? [{ parentId: String(block.id), blocks: screenBlocks(block.children, about) }] : []);
}

function toBlock(block: any, about: About): Block | null {
  const base = { id: String(block.id), at: Number(block.createdAt) || 0 };
  switch (block.kind) {
    case "user-text": {
      const user: Block = { kind: "user", ...base, text: String(block.text),
        ...(block.localId && block.invokedAt === null ? { queued: true } : {}) };
      const attachment = block.meta?.screenAttachment;
      if (typeof attachment?.id === "string" && Array.isArray(attachment.filenames) && attachment.filenames.every((name: unknown) => typeof name === "string"))
        return { ...user, filenames: attachment.filenames, attachmentId: attachment.id };
      return { ...user,
        ...(block.attachments?.length ? { filenames: block.attachments.map((file: { filename: string }) => file.filename) } : {}) };
    }
    case "agent-text": return { kind: "agent", ...base, text: String(block.text), ...(block.model ? { model: String(block.model) } : {}) };
    case "agent-reasoning": return { kind: "note", ...base, type: "thinking", text: String(block.text) };
    case "cli-output": return { kind: "note", ...base, type: "event", text: String(block.text) };
    case "generated-image": return { kind: "note", ...base, type: "event", text: `Generated image ${block.fileName}` };
    case "codex-review": return { kind: "agent", ...base, text: [block.review.overallExplanation ?? "",
      ...block.review.findings.map((finding: any) => `- **${finding.title}**${finding.filePath ? ` (${finding.filePath})` : ""}: ${finding.body}`)].join("\n\n") };
    case "agent-event": return { kind: "note", ...base, type: block.event.type === "error" || block.event.type === "api-error" ? "error" : "event",
      text: renderEventLabel(block.event) };
    case "tool-call": return toStep(block, base, about);
  }
  return null;
}

function toStep(block: any, base: { id: string; at: number }, about: About): Block {
  const tool = block.tool, permission = tool.permission;
  return stepBlock({ ...base, name: tool.name, input: tool.input, state: tool.state, result: outputText(tool.result),
    durationMs: tool.executionDurationMs ?? (tool.startedAt && tool.completedAt ? tool.completedAt - tool.startedAt : undefined),
    steps: block.children.map((child: any) => toBlock(child, about)).filter(Boolean),
    ...(permission ? { approval: { requestId: String(permission.id), state: String(permission.status),
      followUp: permission.status === "pending" ? followUpQuestion(String(permission.id), tool.name, tool.input ?? {}) : undefined } } : {}) },
    about.folder);
}
