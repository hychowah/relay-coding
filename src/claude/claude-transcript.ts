// Claude Code's transcript files: where they are, a conversation's folder and title, and its lines as entries for the
// screen (blocks.ts): the root conversation's user and assistant lines, once each. Claude Code writes a reply's text,
// thinking and each tool call on lines of their own, each with its own uuid, and a tool's result on a user line.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { namesSender, promptTitle } from "../agent-shared.ts";
import { outputText, type Entry, type Origin, type Part } from "../blocks.ts";
import { displayedClaudeAttachments } from "./claude-attachments.ts";
import { claudeModelId, EFFORT_LEVELS } from "./claude.ts";
import { claudeConfig } from "./claude-config.ts";
import { UUID } from "../config.ts";
import { lines, parse, WINDOW, type Line } from "../jsonl.ts";
import { present } from "../transcripts.ts";

const projects = () => claudeConfig("projects");

/** Every root transcript, by conversation id; a subagent's log is a level deeper. */
export async function files() {
  const root = projects();
  return (await Promise.all((await readdir(root).catch(() => [])).map(async (project) => (await readdir(join(root, project)).catch(() => []))
    .filter((name) => name.endsWith(".jsonl") && UUID.test(name.slice(0, -6)))
    .map((name) => ({ id: name.slice(0, -6), path: join(root, project, name) }))))).flat();
}

/** Where a checked conversation id's transcript may be: one place per project folder. */
export async function places(id: string) {
  const root = projects();
  return (await readdir(root).catch(() => [])).map((project) => join(root, project, `${id}.jsonl`));
}

/** The newest transcript of a checked conversation id, if one exists. */
export const newest = async (id: string) => (await present((await places(id)).map((path) => ({ id, path }))))[0];

/**
 * A conversation's folder, start and title: a title line anywhere in the first and last windows, the last one
 * winning, else the first prompt, with `sent` as `promptTitle` says; none for a subagent's.
 */
export async function describe(path: string, size: number) {
  const head = await lines(path, 0, Math.min(size, WINDOW));
  const tail = size > WINDOW ? await lines(path, size - WINDOW, size) : [];
  let folder = "", startedAt = 0, prompt: ReturnType<typeof promptTitle> = { title: "" }, title = "";
  for (const { text } of [...head, ...tail]) {
    if (!/"(ai-title|custom-title|summary|user)"/.test(text) && folder) continue;
    const record = parse(text);
    if (record?.isSidechain === true) return;
    folder ||= typeof record?.cwd === "string" ? record.cwd : "";
    startedAt ||= Date.parse(record?.timestamp) || 0;
    if (record?.type === "ai-title" && typeof record.aiTitle === "string") title = record.aiTitle;
    if (record?.type === "custom-title" && typeof record.customTitle === "string") title = record.customTitle;
    if (record?.type === "summary" && typeof record.summary === "string") title ||= record.summary;
    const content = record?.message?.content;
    const said = record?.type !== "user" || record.isMeta || record.isCompactSummary ? "" : typeof content === "string" ? content
      : Array.isArray(content) ? content.map((part: any) => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("\n") : "";
    if (!prompt.title && said.trim() && !said.trim().startsWith("<")) prompt = promptTitle(said);
  }
  return folder ? { folder, startedAt, ...prompt, title: title || prompt.title || "Claude conversation" } : undefined;
}

/** Whether the first message of a transcript follows one that is not in it. */
export async function startGone(path: string, size: number) {
  const first = (await lines(path, 0, Math.min(size, WINDOW))).map(({ text }) => parse(text)).find((record) => typeof record?.uuid === "string");
  return typeof first?.parentUuid === "string";
}

/** An entry with its line's uuid and kind: text a person typed, the agent's line, or another (results, injected text). `effort`:
    the thinking effort the agent's line says it ran with (a top-level field, observed in lines of Claude Code 2.1.358). */
export interface ClaudeEntry extends Entry { uuid: string; line: "user" | "assistant" | "other"; effort?: string }

// User lines that start with these hold text Claude Code added, which no person typed. They are left out.
const INJECTED = ["<task-notification>", "<command-name>", "<local-command-caveat>", "<system-reminder>"];
// The tags Claude Code puts around what it writes in the user's place, such as what a command in its terminal said.
const TAGS = "(?:bash-(?:input|stdout|stderr)|local-command-[a-z-]+|command-(?:name|message|args)|task-notification|system-reminder|user-prompt-submit-hook)";
// A command's output can hold such a tag itself, so its two parts go together up to the last end of either.
const TAGGED = new RegExp(`^\\s*<(?:(bash|local-command)-std(?:out|err)(?:\\s[^>]*)?>[^]*</\\1-std(?:out|err)>|(${TAGS})(?:\\s[^>]*)?>[^]*?</\\2>)`);
/** What the user typed of a user's text: nothing of what Claude Code wrote before it in the user's place. A tag that nothing closes is
    the user's own word. */
export function typedOf(text: string): string {
  for (let found; (found = TAGGED.exec(text));) text = text.slice(found[0].length);
  return text;
}
// The line Claude Code puts where the user stopped it.
const INTERRUPTED = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;
/** What a shown line's texts say against the user having written it, from `kind`, the line's own origin, and its prompts. */
function originOf(texts: string[], kind: unknown): Origin | undefined {
  const typed = texts.join("\n"), prompts = texts.map(typedOf).filter((text) => text.trim());
  if (typeof kind === "string" && kind !== "human" || INTERRUPTED.test(typed)) return "program";
  // Only what Claude Code wrote, such as a command's output. The command itself the user typed in its terminal.
  if (!prompts.length) return typed.trim() && !typed.includes("<bash-input>") ? "program" : undefined;
  // Its sender's form does not begin the line, or is not the sender of all of it.
  if (prompts.some(namesSender) && (prompts.length > 1 || !namesSender(typed))) return "mixed";
}
// A slash command's echo or output, shown as an event rather than as text someone typed or the agent wrote.
const COMMAND_OUTPUT = /<(?:local-command-[a-z-]+|command-(?:name|message|args))>/i;
// hapi's own title tool, in sessions hapi started: shown as the title it set.
const TITLE_TOOLS = new Set(["mcp__hapi__change_title", "hapi__change_title"]);
// The plan the user approved, in the result of an ExitPlanMode call: the one they left when they edited it in the prompt.
const APPROVED_PLAN = /^#* *Approved Plan(?: \(edited by user\))?:[ \t]*\n([\s\S]*\S)/m;
// Claude Code's answer to injected text that needs none.
const NO_RESPONSE = /^No response requested\.?$/;

const CONTEXT_HEADROOM = 10_000;
const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Decodes one transcript's lines in order. Each root user or assistant line gives one entry, even an empty one, so a
 * page counts lines; a repeated uuid, a subagent's line and Claude Code's own meta and compaction lines give none.
 * `attachmentRoot`, when given, recovers the files this app attached to a message.
 */
export function decoder(attachmentRoot?: string) {
  const seen = new Set<string>(), injected = new Set<string>(), titleCalls = new Set<string>(), planCalls = new Set<string>();
  return ({ text }: Line): ClaudeEntry | undefined => {
    let raw = parse(text);
    const queued = raw?.attachment;
    // A prompt typed during a turn is stored as a queued command.
    if (raw?.type === "attachment" && queued?.type === "queued_command" && queued.origin?.kind === "human" && queued.commandMode === "prompt"
      && queued.humanTurn === true && typeof queued.prompt === "string")
      raw = { ...raw, type: "user", uuid: queued.source_uuid ?? raw.uuid, message: { role: "user", content: queued.prompt } };
    if ((raw?.type !== "user" && raw?.type !== "assistant") || typeof raw.uuid !== "string" || seen.has(raw.uuid)
      || raw.isSidechain === true || raw.isMeta === true || raw.isCompactSummary === true) return;
    if (raw.type === "user" && !isObject(raw.message)) return;
    seen.add(raw.uuid);
    const uuid: string = raw.uuid, time = Date.parse(raw.timestamp) || 0, content = raw.message?.content;
    const entry = (line: ClaudeEntry["line"], parts: Part[], extra: Partial<ClaudeEntry> = {}): ClaudeEntry =>
      ({ uuid, line, time, unread: false, parts, ...extra });
    return raw.type === "assistant" ? assistant(raw, content, entry)
      : user(raw, content, entry);
  };

  function assistant(raw: any, content: unknown, entry: (line: ClaudeEntry["line"], parts: Part[], extra?: Partial<ClaudeEntry>) => ClaudeEntry) {
    const uuid: string = raw.uuid;
    // A failed request (a usage limit, an overloaded service) is a reply that says so, with a made-up model and usage.
    if (typeof raw.error === "string") {
      const said = Array.isArray(content) ? content.flatMap((part) => typeof part?.text === "string" ? [part.text] : []).join("\n")
        : typeof content === "string" ? content : "";
      return entry("assistant", [{ type: "note", id: uuid, note: "error", text: said.trim() || raw.error, once: true }], { unread: !!raw.error.trim() });
    }
    // Block ids number the text, thinking and tool calls of the line, so ids stay as they were before this reader.
    const parts: Part[] = [], said: string[] = [];
    let index = 0;
    const id = () => `${uuid}:${index++}`;
    if (typeof content === "string") {
      parts.push({ type: "text", id: id(), text: content });
      said.push(content);
    } else if (Array.isArray(content)) for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") {
        said.push(part.text);
        parts.push(COMMAND_OUTPUT.test(part.text) ? { type: "note", id: id(), note: "event", text: part.text } : { type: "text", id: id(), text: part.text });
      } else if (part?.type === "thinking" && typeof part.thinking === "string") parts.push({ type: "thinking", id: id(), text: part.thinking });
      else if (part?.type === "tool_use" && typeof part.id === "string") {
        const name = typeof part.name === "string" ? part.name : "Tool", place = id();
        if (name === "ExitPlanMode") planCalls.add(part.id);
        if (!TITLE_TOOLS.has(name)) parts.push({ type: "call", id: part.id, name, input: part.input });
        else {
          titleCalls.add(part.id);
          const title = typeof part.input?.title === "string" ? part.input.title.trim() : "";
          if (title) parts.push({ type: "note", id: place, note: "event", text: `Title changed to "${title}"`, once: true });
        }
      }
    }
    // Claude Code's answer to injected text that needed none is left out, and is no unread reply.
    const unanswered = index === 1 && parts[0]?.type === "text" && injected.has(raw.parentUuid) && NO_RESPONSE.test(parts[0].text.trim());
    const reply = unanswered ? [] : parts;
    const message = raw.message, usage = message?.usage, model = claudeModelId(message?.model);
    const input = count(usage?.input_tokens), output = count(usage?.output_tokens);
    return entry("assistant", reply, {
      unread: !unanswered && !!said.join("\n").trim(),
      // A made-up model (`<synthetic>`) names no model, so its reply shows none.
      ...(model ? { model } : {}),
      ...(EFFORT_LEVELS.includes(raw.effort) ? { effort: raw.effort } : {}),
      ...(input !== undefined && output !== undefined ? { context: {
        used: (count(usage.cache_creation_input_tokens) ?? 0) + (count(usage.cache_read_input_tokens) ?? 0) + input,
        window: count(usage.context_window) ?? contextWindow(typeof message?.model === "string" ? message.model.trim() : "") } } : {}),
    });
  }

  function user(raw: any, content: unknown, entry: (line: ClaudeEntry["line"], parts: Part[], extra?: Partial<ClaudeEntry>) => ClaudeEntry) {
    const uuid: string = raw.uuid;
    const texts = textsOf(content), typed = texts.length ? texts.join("\n") : undefined;
    // Text Claude Code injected for the model is not shown; results on its line still are.
    const injectedText = typed !== undefined && INJECTED.some((prefix) => typed.trimStart().startsWith(prefix));
    if (injectedText) injected.add(uuid);
    const parts: Part[] = [];
    if (typed !== undefined && !injectedText) {
      const against = originOf(texts, raw.origin?.kind), origin = against ? { origin: against } : {};
      const text = unwrapPasted(typed), displayed = attachmentRoot ? displayedClaudeAttachments(attachmentRoot, text) : undefined;
      parts.push(displayed ? { type: "user", id: uuid, text: displayed.text, attachment: displayed.attachment, ...origin }
        : COMMAND_OUTPUT.test(text) ? { type: "note", id: uuid, note: "event", text } : { type: "user", id: uuid, text, ...origin });
    }
    if (Array.isArray(content)) for (const part of content) {
      if (part?.type !== "tool_result" || typeof part.tool_use_id !== "string" || titleCalls.has(part.tool_use_id)) continue;
      if (planCalls.has(part.tool_use_id)) {
        // The step proposes the plan as approved, so the result that repeats it is left out. Any other result shows as
        // the text the model read, which says what the user decided.
        const text = textsOf(part.content).join("\n"), approved = part.is_error ? undefined : APPROVED_PLAN.exec(text)?.[1];
        if (approved) parts.push({ type: "call", id: part.tool_use_id, name: "ExitPlanMode", input: { plan: approved } });
        parts.push({ type: "result", id: part.tool_use_id, output: approved ? "" : outputText(text), error: !!part.is_error });
        continue;
      }
      // Claude Code keeps a tool's own result beside the text the model read; the step shows the tool's own.
      parts.push({ type: "result", id: part.tool_use_id, output: outputText(raw.toolUseResult ?? part.content), error: !!part.is_error });
    }
    return entry(typed !== undefined && !injectedText ? "user" : "other", parts, typed === undefined ? {} : INTERRUPTED.test(typed) ? { replied: false } : typed.trim() && !typedOf(typed).trim() ? { command: true } : {});
  }
}

/** The texts of a message's or a result's content, which is one string or a list of parts. */
const textsOf = (content: unknown): string[] => typeof content === "string" ? [content]
  : Array.isArray(content) ? content.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []) : [];

/** Claude Code's collapsed paste of long text, with matching ids on both tags, is shown as the text pasted. */
const unwrapPasted = (text: string) =>
  text.match(/^\s*<pasted_content id="([^"\r\n]+)">\r?\n([\s\S]*)\r?\n<\/pasted_content id="\1">\s*$/)?.[2] ?? text;

// A model's context window less headroom: its aliases, a `[1m]` model and Fable have a million tokens, another Claude
// model 200,000; a model that is not Claude's has no known window. No model is taken to be the default.
function contextWindow(model: string) {
  if (model && !/^(?:opus|fable|sonnet|haiku)$/.test(model) && !model.startsWith("claude-") && !model.endsWith("[1m]")) return null;
  const large = /^(?:opus|fable|sonnet|haiku)$/.test(model) || model.endsWith("[1m]") || model.startsWith("claude-fable");
  return (large ? 1_000_000 : 200_000) - CONTEXT_HEADROOM;
}

/**
 * The turn a reply to the conversation answers: the latest AskUserQuestion call of the latest turn, or else its latest
 * assistant line, from the entries this decoder made. A repeated AskUserQuestion has a new call id even when its wording
 * is the same.
 */
export function questionTurn(entries: ClaudeEntry[]) {
  let latestAssistant: string | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (latestAssistant && entry.line === "user") break;
    if (entry.line !== "assistant") continue;
    latestAssistant ??= entry.uuid;
    const ask = entry.parts.findLast((part) => part.type === "call" && part.name === "AskUserQuestion");
    if (ask) return ask.id;
  }
  return latestAssistant;
}
