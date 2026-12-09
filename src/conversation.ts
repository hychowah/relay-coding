// hapi's messages as the screen's blocks. hapi web's own normalizer and reducer (bundled by build.ts)
// read the Claude Code and Codex formats; this module only maps hapi's block shapes onto blocks.ts.
import { getContextBudgetTokens, normalizeDecryptedMessage, reduceChatBlocks, renderEventLabel } from "../build/hapi-chat.js";
import { cardOf, CHANGES_UNSHOWN, describeCall, outputText, stepBlock, type Asks, type Block, type FollowUp, type Request } from "./blocks.ts";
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
    ...(permission ? { approval: permissionRequest(String(permission.id), String(permission.status), tool.name, tool.input ?? {}, base.at, about.folder) } : {}) },
    about.folder);
}

// The question tools whose permission the screen does not answer as an approval.
const QUESTION_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "request_user_input"]);

// A hapi permission, which asks for the call itself.
function permissionRequest(requestId: string, state: string, tool: string, input: any, at: number, folder: string): Request {
  if (QUESTION_TOOLS.has(tool)) {
    const followUp = state === "pending" ? followUpQuestion(requestId, tool, input) : undefined;
    return { requestId, state, at, question: true, ...(followUp ? { followUp } : {}) };
  }
  const asks = permissionAsks(tool, input, folder);
  return { requestId, state, at, asks, card: cardOf(asks) };
}

/**
 * What a hapi permission asks: its tool's usual form (a command, or file changes) only when the call carries nothing
 * beyond what that form shows; else its whole input, or, for a file change that does not carry its changes, nothing
 * this app can show.
 */
function permissionAsks(tool: string, input: any, folder: string): Asks {
  const { title, detail, diffs, patch } = describeCall(tool, input, folder);
  const carries = !!diffs?.length || patch !== undefined;
  if (!plain(tool, input)) return CHANGE_TOOLS.has(tool) && !carries ? { unknown: CHANGES_UNSHOWN } : { input };
  if (title === "Run") {
    const cwd = [input.cwd, input.workdir].find((value) => typeof value === "string" && value);
    return { command: detail, ...(cwd ? { folder: cwd } : {}) };
  }
  if (carries) return patch === undefined ? { diffs: diffs! } : { unknown: CHANGES_UNSHOWN };
  return CHANGE_TOOLS.has(tool) ? { unknown: CHANGES_UNSHOWN } : { input };
}

// Tools whose permission is a file change.
const CHANGE_TOOLS = new Set(["Edit", "edit", "MultiEdit", "Write", "write", "NotebookEdit", "CodexPatch", "apply_patch"]);

// The fields each tool's usual form shows. A permission with any other field set shows as its whole input. A
// description or timeout changes nothing it is allowed to do, and a message only explains it.
const RUN = ["command", "cwd", "workdir", "description", "timeout"];
const SHOWN_FIELDS: Record<string, string[]> = {
  Bash: RUN, bash: RUN, CodexBash: RUN, shell_command: RUN, run_shell_command: RUN,
  Edit: ["file_path", "filePath", "old_string", "new_string"], edit: ["file_path", "filePath", "old_string", "new_string"],
  MultiEdit: ["file_path", "edits"], Write: ["file_path", "filePath", "content"], write: ["file_path", "filePath", "content"],
  CodexPatch: ["changes", "message"],
};
const EDIT_FIELDS = ["old_string", "new_string"];

// Whether a permission carries only what its tool's usual form shows, exactly (a command as one string, or bash -lc).
function plain(tool: string, input: any): boolean {
  const fields = SHOWN_FIELDS[tool], set = (value: any) => Object.keys(value).filter((key) => value[key] !== undefined && value[key] !== null && value[key] !== false);
  if (!fields || !set(input).every((key) => fields.includes(key))) return false;
  if (fields === RUN) return typeof input.command === "string"
    || Array.isArray(input.command) && input.command.length === 3 && input.command[0] === "bash" && input.command[1] === "-lc" && typeof input.command[2] === "string";
  if (tool === "MultiEdit") return Array.isArray(input.edits) && input.edits.every((edit: any) => edit && typeof edit === "object" && set(edit).every((key) => EDIT_FIELDS.includes(key)));
  // Each change a file added or deleted with its content, or changed where it is with its diff.
  if (tool === "CodexPatch") return input.changes === undefined || input.changes !== null && typeof input.changes === "object" && Object.values(input.changes).every((change: any) =>
    change && typeof change === "object" && (["add", "delete"].includes(change.type) ? typeof change.content === "string" && set(change).every((key) => ["type", "content"].includes(key))
      : change.type === "update" && typeof change.unified_diff === "string" && set(change).every((key) => ["type", "unified_diff"].includes(key))));
  return true;
}
