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
      diffs?: Diff[]; output?: string; approval?: { requestId: string; state: string; question?: true; followUp?: FollowUp }; steps?: Block[] }
  | { kind: "note"; id: string; at: number; type: "event" | "error" | "thinking"; text: string };

const OUTPUT_SHOWN = 4000;
const QUESTION_TOOLS = new Set(["AskUserQuestion", "ask_user_question", "request_user_input"]);

/**
 * What a step shows of one tool call. `result` is the call's output as text (see `outputText`); it shows only when
 * the step has no diff and no child steps, or when the call failed. An approval of a question tool is marked as one.
 */
export interface StepFacts {
  id: string; at: number; name: string; input: unknown; state: StepState; durationMs?: number; result: string;
  steps?: Block[]; approval?: { requestId: string; state: string; followUp?: FollowUp };
}

/** A tool call as a step: titles and details for the common Claude Code and Codex tools, diffs, bounded output. */
export function stepBlock(call: StepFacts, folder: string): Block {
  const input: any = call.input ?? {};
  const relative = (path: string) => folder && path.startsWith(folder + "/") ? path.slice(folder.length + 1) : path;
  const { title, detail, diffs, patch } = describe(call.name, input, relative);
  const output = patch !== undefined ? bounded(patch) : (!diffs && !call.steps?.length) || call.state === "error" ? call.result : "";
  const approval = call.approval;
  return { kind: "step", id: call.id, at: call.at, title, detail: oneLine(detail), state: call.state,
    ...(call.durationMs !== undefined && call.state !== "running" ? { durationMs: call.durationMs } : {}),
    ...(diffs?.length ? { diffs } : {}),
    ...(output ? { output } : {}),
    ...(approval ? { approval: { requestId: approval.requestId, state: approval.state,
      ...(QUESTION_TOOLS.has(call.name) ? { question: true as const, followUp: approval.followUp } : {}) } } : {}),
    ...(call.steps?.length ? { steps: call.steps } : {}) };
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
