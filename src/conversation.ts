// hapi's messages as the screen's blocks. hapi web's own normalizer and reducer (bundled by build.ts)
// read the Claude Code and Codex formats; this module only maps hapi's block shapes and tool names.
import { getContextBudgetTokens, normalizeDecryptedMessage, reduceChatBlocks, renderEventLabel } from "../build/hapi-chat.js";
import { claudeModelId } from "./claude.ts";
import { fromPatch, fromStrings, type Diff } from "./diff.ts";

export interface SessionActivity {
  status: "running" | "idle" | "waiting" | "blocked" | "stopped";
  asking?: boolean; // an explicit request for the user's reply
}

export type StepState = "pending" | "running" | "completed" | "error";

/** All text is untrusted: the page renders `agent` text as Markdown without HTML and everything else as text. */
export type Block =
  | { kind: "user"; id: string; at: number; text: string; filenames?: string[]; attachmentId?: string; queued?: true }
  | { kind: "agent"; id: string; at: number; text: string; model?: string }
  | { kind: "step"; id: string; at: number; title: string; detail: string; state: StepState; durationMs?: number;
      diffs?: Diff[]; output?: string; approval?: { requestId: string; state: string; question?: true; followUp?: FollowUp }; steps?: Block[] }
  | { kind: "note"; id: string; at: number; type: "event" | "error" | "thinking"; text: string };

/** What the mapping needs to know about the session: its agent, folder (paths are shown relative to it) and model. */
export interface About { agent: string; folder: string; model?: string | null }

const OUTPUT_SHOWN = 4000;
const QUESTION_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "request_user_input"]);

interface FollowUp { id: string; text: string; options: { label: string; description?: string }[] }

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
  const tool = block.tool, input = tool.input ?? {};
  const relative = (path: string) => about.folder && path.startsWith(about.folder + "/") ? path.slice(about.folder.length + 1) : path;
  const { title, detail, diffs, patch } = describe(tool.name, input, relative);
  const duration = tool.executionDurationMs ?? (tool.startedAt && tool.completedAt ? tool.completedAt - tool.startedAt : undefined);
  const output = patch ?? ((!diffs && !block.children.length) || tool.state === "error" ? textOf(tool.result) : "");
  const permission = tool.permission;
  return { kind: "step", ...base, title, detail: oneLine(detail), state: tool.state,
    ...(duration !== undefined && tool.state !== "running" ? { durationMs: duration } : {}),
    ...(diffs?.length ? { diffs } : {}),
    ...(output ? { output: output.length > OUTPUT_SHOWN ? output.slice(0, OUTPUT_SHOWN) + "\n…" : output } : {}),
    ...(permission ? { approval: { requestId: String(permission.id), state: String(permission.status),
      ...(QUESTION_TOOLS.has(tool.name) ? { question: true as const,
        followUp: permission.status === "pending" ? followUpQuestion(String(permission.id), tool.name, input) : undefined } : {}) } } : {}),
    ...(block.children.length ? { steps: block.children.map((child: any) => toBlock(child, about)).filter(Boolean) } : {}) };
}

const text = (input: any, ...keys: string[]) => {
  for (const key of keys) if (typeof input?.[key] === "string" && input[key].trim()) return input[key] as string;
  return "";
};
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 200);

/** Titles for the common Claude Code and Codex tools; any other shows its name and a short input summary. */
function describe(name: string, input: any, relative: (path: string) => string): { title: string; detail: string; diffs?: Diff[]; patch?: string } {
  const path = relative(text(input, "file_path", "filePath", "path", "notebook_path", "file"));
  switch (name) {
    case "Bash": case "bash": case "CodexBash": case "shell_command": case "run_shell_command": {
      const command = Array.isArray(input.command) ? (input.command[0] === "bash" && input.command[1] === "-lc" ? input.command[2] : input.command.join(" ")) : input.command;
      return { title: "Run", detail: typeof command === "string" ? command : "" };
    }
    case "Read": case "read": case "NotebookRead": return { title: "Read", detail: path };
    case "Edit": case "edit": return { title: "Update", detail: path, diffs: [fromStrings(path, text(input, "old_string"), text(input, "new_string"))] };
    case "MultiEdit": {
      const edits = (Array.isArray(input.edits) ? input.edits : []).map((edit: any) => fromStrings(path, text(edit, "old_string"), text(edit, "new_string")));
      return { title: "Update", detail: path, diffs: [{ file: path, added: edits.reduce((sum: number, edit: Diff) => sum + edit.added, 0),
        removed: edits.reduce((sum: number, edit: Diff) => sum + edit.removed, 0), hunks: edits.flatMap((edit: Diff) => edit.hunks) }] };
    }
    case "NotebookEdit": return { title: "Update", detail: path };
    case "Write": case "write": return { title: "Write", detail: path, diffs: [fromStrings(path, "", text(input, "content", "text"))] };
    case "CodexPatch": {
      const changes = Object.entries(input.changes ?? {}) as [string, any][];
      // Codex's unified diffs name no file; the change's key does. One that cannot be read shows as text.
      const unread: string[] = [];
      const diffs = changes.flatMap(([file, change]) => {
        if (change?.type === "add") return [fromStrings(relative(file), "", text(change, "content"))];
        if (change?.type === "delete") return [fromStrings(relative(file), text(change, "content"), "")];
        if (typeof change?.unified_diff !== "string") return [];
        try { return fromPatch(change.unified_diff).map((diff) => ({ ...diff, file: relative(file) })); }
        catch { unread.push(`${relative(file)}\n${change.unified_diff}`); return []; }
      });
      return { title: "Update", detail: changes.map(([file]) => relative(file)).join(", "), diffs, ...(unread.length ? { patch: unread.join("\n\n") } : {}) };
    }
    case "Grep": case "grep": return { title: "Search", detail: text(input, "pattern") };
    case "Glob": case "glob": return { title: "Find files", detail: text(input, "pattern") };
    case "LS": case "list": return { title: "List", detail: path };
    case "WebFetch": case "webfetch": return { title: "Fetch", detail: text(input, "url") };
    case "WebSearch": case "websearch": return { title: "Search the web", detail: text(input, "query") };
    case "Task": case "task": case "Agent": case "spawn_agent": return { title: "Agent", detail: text(input, "description", "prompt", "message") };
    case "TodoWrite": case "update_plan": {
      const items = Array.isArray(input.todos) ? input.todos : Array.isArray(input.plan) ? input.plan : [];
      return { title: "Plan", detail: `${items.length} task${items.length === 1 ? "" : "s"}` };
    }
    case "ExitPlanMode": case "exit_plan_mode": return { title: "Plan proposal", detail: "" };
    case "AskUserQuestion": case "ask_user_question": case "request_user_input":
      return { title: "Question", detail: text(Array.isArray(input.questions) ? input.questions[0] : undefined, "question", "header") };
    case "CodexReasoning": return { title: "Reasoning", detail: text(input, "title") };
  }
  const first = Object.values(input && typeof input === "object" ? input : {}).find((value) => typeof value === "string" && value.trim());
  return { title: name, detail: typeof first === "string" ? first.slice(0, 120) : "" };
}

/** A tool result as text: hapi passes Claude Code's and Codex's results on as they came. */
function textOf(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return result.map((part) => typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "").filter(Boolean).join("\n");
  const value = result as any;
  const streams = [value.stdout, value.stderr, value.output, value.content].filter((part) => typeof part === "string" && part);
  if (streams.length) return streams.join("\n");
  if (Array.isArray(value.content)) return textOf(value.content);
  return JSON.stringify(result);
}
