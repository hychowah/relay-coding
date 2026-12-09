// The screen's conversation blocks: their contract, and how a tool call shows as a step. Transcripts and hapi's
// messages both end here, so a tool looks the same whichever reader found it.
import { fromPatch, fromStrings, type Diff } from "./diff.ts";

export type StepState = "pending" | "running" | "completed" | "error";

/** A question the agent's host holds as a request of its own, answered on the screen with one of its options. */
export interface FollowUp { id: string; text: string; options: { label: string; description?: string }[] }

/** All text is untrusted: the page renders `agent` text as Markdown without HTML and everything else as text. */
export type Block =
  | { kind: "user"; id: string; at: number; text: string; filenames?: string[]; attachmentId?: string; queued?: true }
  | { kind: "agent"; id: string; at: number; text: string; model?: string }
  | { kind: "step"; id: string; at: number; title: string; detail: string; state: StepState; durationMs?: number;
      diffs?: Diff[]; output?: string; approval?: Approval; steps?: Block[] }
  | { kind: "note"; id: string; at: number; type: "event" | "error" | "thinking"; text: string };

const OUTPUT_SHOWN = 4000;
/** The longest request text an approval card shows; a longer one cannot be approved here. */
export const REQUEST_SHOWN = 4000;

/**
 * An approval on a step. While it is pending, the card shows what is asked in full: `asks` (a command, or a tool's
 * whole input), or the step's complete diffs when it has neither. One the screen cannot show in full has `unreadable`,
 * the reason, and may only be denied here.
 */
export interface Approval { requestId: string; state: string; question?: true; followUp?: FollowUp; asks?: string; unreadable?: string }
const QUESTION_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "request_user_input"]);

/**
 * One piece of a transcript entry, in the order the screen shows it. Ids name the block, or for a call and its result
 * the tool call, and stay the same across reads. A result's `output` is already text (`outputText`). A `once` note
 * right after an identical note is left out.
 */
export type Part =
  | { type: "user"; id: string; text: string; attachment?: { id: string; filenames: string[] } }
  | { type: "text"; id: string; text: string }
  | { type: "thinking"; id: string; text: string }
  | { type: "note"; id: string; note: "event" | "error"; text: string; once?: true }
  | { type: "call"; id: string; name: string; input: unknown }
  | { type: "result"; id: string; output: string; error: boolean; durationMs?: number };

/**
 * One transcript record as the screen reads it: its time (ms), the checked model that wrote it (shown on its text and
 * as the conversation's last used model), its context use (the latest one shown), whether it holds a reply the user may
 * not have seen yet, and its parts.
 */
export interface Entry { time: number; model?: string; context?: { used: number; window: number | null }; unread: boolean; parts: Part[] }

/** What a page of entries shows. */
export interface PageBlocks { blocks: Block[]; contextUsed?: number; lastUsedModel?: string }

/**
 * A tool call's approval or question that is held for the user (by this app's Codex connection, or a Codex rollout's
 * open follow-up question), by call id: the request's id and state, the tool and input it names, when it was made, and
 * a follow-up question it carries.
 */
export interface Request { requestId: string; state: string; tool: string; input: unknown; at: number; followUp?: FollowUp }

interface Step { id: string; at: number; name: string; input: unknown; state: StepState; startedAt: number; completedAt?: number; durationMs?: number;
  result: string; approval?: Request }

/**
 * A page of entries as blocks. A call and its result on the page make one step, placed where the call is; a result whose
 * call is on an older page shows as its request's tool, or an unnamed tool; a call without a result runs. A request
 * marks its call's step, one that was refused failed, and a pending request whose step is not on the page is added last.
 */
export function pageBlocks(entries: Entry[], folder: string, requests = new Map<string, Request>()): PageBlocks {
  const approval = (id: string) => {
    const request = requests.get(id);
    return request && { approval: request };
  };
  const refused = (id: string) => ["denied", "canceled"].includes(requests.get(id)?.state ?? "");
  const shown: (Block | Step)[] = [], steps = new Map<string, Step>();
  let repeat: string | undefined; // the last shown block, when it is a `once` note
  const show = (block: Block | Step, key?: string) => { shown.push(block); repeat = key; };
  for (const { time, model, parts } of entries) for (const part of parts) {
    switch (part.type) {
      case "user": show({ kind: "user", id: part.id, at: time, text: part.text,
        ...(part.attachment ? { filenames: part.attachment.filenames, attachmentId: part.attachment.id } : {}) }); break;
      case "text": show({ kind: "agent", id: part.id, at: time, text: part.text, ...(model ? { model } : {}) }); break;
      case "thinking": if (part.text.trim()) show({ kind: "note", id: part.id, at: time, type: "thinking", text: part.text }); break;
      case "note": {
        const key = part.once && `${part.note}:${part.text.trim()}`;
        if (!key || key !== repeat) show({ kind: "note", id: part.id, at: time, type: part.note, text: part.text }, key || undefined);
        break;
      }
      case "call": {
        const step = steps.get(part.id);
        if (step) Object.assign(step, { name: part.name, input: part.input, at: Math.min(step.at, time), startedAt: Math.min(step.startedAt, time) });
        else {
          const added: Step = { id: part.id, at: time, name: part.name, input: part.input, state: refused(part.id) ? "error" : "running",
            startedAt: time, result: "", ...approval(part.id) };
          steps.set(part.id, added);
          show(added);
        }
        break;
      }
      case "result": {
        let step = steps.get(part.id);
        if (!step) {
          const request = requests.get(part.id);
          step = { id: part.id, at: time, name: request?.tool ?? "Tool", input: request?.input ?? null, state: "running", startedAt: time, result: "", ...approval(part.id) };
          steps.set(part.id, step);
          show(step);
        }
        Object.assign(step, { state: part.error ? "error" : "completed", result: part.output, completedAt: time, durationMs: part.durationMs ?? step.durationMs });
        break;
      }
    }
  }
  for (const [id, request] of requests) if (request.state === "pending" && !steps.has(id))
    shown.push({ id, at: request.at, name: request.tool, input: request.input, state: "pending", startedAt: 0, result: "", ...approval(id) });
  const blocks = shown.map((block): Block => "kind" in block ? block : stepBlock({ ...block,
    durationMs: block.durationMs ?? (block.startedAt && block.completedAt ? block.completedAt - block.startedAt : undefined) }, folder));
  const context = entries.findLast((entry) => entry.context)?.context;
  const lastUsedModel = entries.findLast((entry) => entry.model)?.model;
  return { blocks, ...(lastUsedModel ? { lastUsedModel } : {}),
    ...(context?.window ? { contextUsed: Math.min(1, Math.round(context.used / context.window * 100) / 100) } : {}) };
}

/**
 * What a step shows of one tool call. `result` is the call's output as text (see `outputText`); it shows only when
 * the step has no diff and no child steps, or when the call failed. An approval of a question tool is marked as one.
 */
export interface StepFacts {
  id: string; at: number; name: string; input: unknown; state: StepState; durationMs?: number; result: string;
  steps?: Block[]; approval?: Request; // the tool and input it names are what it asks, which may differ from the call's
}

/** A tool call as a step: titles and details for the common Claude Code and Codex tools, diffs, bounded output. */
export function stepBlock(call: StepFacts, folder: string): Block {
  const input: any = call.input ?? {};
  const relative = (path: string) => folder && path.startsWith(folder + "/") ? path.slice(folder.length + 1) : path;
  const { title, detail, diffs, patch } = describe(call.name, input, relative);
  const output = patch !== undefined ? bounded(patch) : (!diffs && !call.steps?.length) || call.state === "error" ? call.result : "";
  const approval = call.approval;
  // A pending approval that carries its own changes shows them on its step: they are what it asks.
  const { shown, ...asks } = approval?.state === "pending" && !QUESTION_TOOLS.has(call.name) ? asked(approval, relative, diffs, patch) : { shown: undefined };
  const stepDiffs = shown ?? diffs;
  return { kind: "step", id: call.id, at: call.at, title, detail: oneLine(detail), state: call.state,
    ...(call.durationMs !== undefined && call.state !== "running" ? { durationMs: call.durationMs } : {}),
    ...(stepDiffs?.length ? { diffs: stepDiffs } : {}),
    ...(output ? { output } : {}),
    ...(approval ? { approval: { requestId: approval.requestId, state: approval.state,
      ...(QUESTION_TOOLS.has(call.name) ? { question: true as const, followUp: approval.followUp } : asks) } } : {}),
    ...(call.steps?.length ? { steps: call.steps } : {}) };
}

/**
 * What a pending approval asks, in full, or why the screen cannot show it. A request that carries nothing beyond what
 * its usual form shows is a command with its folder, or file changes as complete diffs (its own, which its step then
 * shows as `shown`, else its step's). Any other request is its whole input, except a file change that does not carry
 * its changes, which cannot be shown.
 */
function asked(request: Request, relative: (path: string) => string, stepDiffs: Diff[] | undefined, stepPatch: string | undefined):
  Pick<Approval, "asks" | "unreadable"> & { shown?: Diff[] } {
  const input = request.input ?? {}, own = describe(request.tool, input, relative);
  const carries = !!own.diffs?.length || own.patch !== undefined;
  const changes = "The changes it asks to make cannot be shown here in full.";
  if (!plain(request.tool, input)) return CHANGE_TOOLS.has(request.tool) && !carries ? { unreadable: changes } : bounded(JSON.stringify(input, null, 2));
  if (carries || CHANGE_TOOLS.has(request.tool)) {
    const diffs = carries ? own.diffs : stepDiffs, patch = carries ? own.patch : stepPatch;
    const shown = carries && diffs?.length ? { shown: diffs } : {};
    return patch === undefined && diffs?.length && diffs.every(complete) ? shown : { unreadable: changes, ...shown };
  }
  // A command shows with the folder it runs in, when the request names one.
  const folder = text(input, "cwd", "workdir");
  return own.title === "Run" ? bounded(own.detail + (own.detail && folder ? `\n\nin ${folder}` : "")) : bounded(JSON.stringify(input, null, 2));

  function bounded(asks: string): Pick<Approval, "asks" | "unreadable"> {
    if (!asks.trim() || asks === "{}") return { unreadable: "It does not say here what it asks to do." };
    return asks.length > REQUEST_SHOWN ? { unreadable: `What it asks is longer than the ${REQUEST_SHOWN.toLocaleString("en")} characters shown here.` } : { asks };
  }
}

// A diff that holds every changed line: one too large to compare has its counts but no hunks.
const complete = (diff: Diff) => diff.added + diff.removed > 0 && diff.hunks.length > 0;
// Tools whose request is a file change; its step may hold the changes the request itself does not carry.
const CHANGE_TOOLS = new Set(["Edit", "edit", "MultiEdit", "Write", "write", "NotebookEdit", "CodexPatch", "apply_patch"]);

// The fields each tool's usual form shows. A request with any other field set shows as its whole input. A description
// or timeout changes nothing it is allowed to do, and a reason only explains it.
const RUN = ["command", "cwd", "workdir", "description", "timeout"];
const SHOWN_FIELDS: Record<string, string[]> = {
  Bash: RUN, bash: RUN, CodexBash: RUN, shell_command: RUN, run_shell_command: RUN,
  Edit: ["file_path", "filePath", "old_string", "new_string"], edit: ["file_path", "filePath", "old_string", "new_string"],
  MultiEdit: ["file_path", "edits"], Write: ["file_path", "filePath", "content"], write: ["file_path", "filePath", "content"],
  CodexPatch: ["changes", "message"],
};
const EDIT_FIELDS = ["old_string", "new_string"];

/** Whether a request carries only what its tool's usual form shows, exactly (a command as one string). */
function plain(tool: string, input: any): boolean {
  const fields = SHOWN_FIELDS[tool], set = (value: any) => Object.keys(value).filter((key) => value[key] !== undefined && value[key] !== null && value[key] !== false);
  if (!fields || !set(input).every((key) => fields.includes(key))) return false;
  if (fields === RUN) return typeof input.command === "string"
    || Array.isArray(input.command) && input.command.length === 3 && input.command[0] === "bash" && input.command[1] === "-lc" && typeof input.command[2] === "string";
  if (tool === "MultiEdit") return Array.isArray(input.edits) && input.edits.every((edit: any) => edit && typeof edit === "object" && set(edit).every((key) => EDIT_FIELDS.includes(key)));
  return true;
}

/** A tool result as text, bounded for the screen: Claude Code and Codex pass results on as strings, parts or streams. */
export function outputText(result: unknown): string {
  return bounded(textOf(result));
}

const bounded = (output: string) => output.length > OUTPUT_SHOWN ? output.slice(0, OUTPUT_SHOWN) + "\n…" : output;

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
