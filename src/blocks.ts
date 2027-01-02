// The screen's conversation blocks: their contract, and how a tool call shows as a step. Every agent's
// transcript ends here, so a tool looks the same whichever reader found it.
import { fromPatch, fromStrings, type Diff } from "./diff.ts";

export type StepState = "pending" | "running" | "completed" | "error";

/** A question the agent's host holds as a request of its own, answered on the screen with one of its options. */
export interface FollowUp { id: string; text: string; options: { label: string; description?: string }[] }

/**
 * What the agent's own record of a received message says against the user having written it, beyond the message's words.
 * Absent: nothing does. `unsigned`: a script started the conversation, and nothing shows that this message came another way.
 * `mixed`: more than one sender's text came as one, another sender's among it, whatever the words begin with. `program`: the
 * agent's own program wrote it. Who the sender is, is decided from this and the words in writers.ts.
 */
export type Origin = "unsigned" | "mixed" | "program";

/** All text is untrusted: the page renders agent replies, report notes and a step's `proposal` (the plan it proposes) as
    Markdown without HTML, everything else as text. */
export type Block =
  | { kind: "user"; id: string; at: number; text: string; filenames?: string[]; attachmentId?: string; origin?: Origin }
  | { kind: "agent"; id: string; at: number; text: string; model?: string }
  | { kind: "step"; id: string; at: number; title: string; detail: string; state: StepState; durationMs?: number;
      diffs?: Diff[]; proposal?: string; output?: string; approval?: Approval }
  | { kind: "note"; id: string; at: number; type: "event" | "error" | "report" | "thinking"; text: string };

const OUTPUT_SHOWN = 4000;
/** The longest request text an approval card shows; a longer one cannot be approved here. */
export const REQUEST_SHOWN = 4000;
/** The longest text of a request to start a worker, which shows whole: the mailbox takes a brief of 32,000 characters. */
const BRIEF_SHOWN = 40_000;

/**
 * An approval on a step. While it is pending, the card shows what is asked in full: `asks`, as text, or else the
 * step's diffs, which are then the request's own. One that cannot be shown in full has `unreadable`, the reason, and
 * may only be denied.
 */
export interface Approval { requestId: string; state: string; followUp?: FollowUp; asks?: string; unreadable?: string }

/**
 * What a pending approval asks, as the host that holds it states it: a command (and the folder it runs in, when it
 * names one), file changes, a worker to start with its `brief` as one text, or the whole of a request that has neither form. `unknown` says why what it asks is not
 * known here.
 */
export type Asks = { command: string; folder?: string } | { diffs: Diff[] } | { brief: string } | { input: unknown } | { unknown: string };

/** What an approval card shows of what is asked: text or diffs, whole, or why it cannot. */
export type Card = { asks: string } | { diffs: Diff[] } | { unreadable: string };

export const CHANGES_UNSHOWN = "The changes it asks to make cannot be shown here in full.";
export const ASKS_UNSTATED = "It does not say here what it asks to do.";

/**
 * The one check of whether what a request asks can be shown, and so approved: its text not empty and at most
 * REQUEST_SHOWN characters (BRIEF_SHOWN for a worker's brief), its diffs all complete (one too large to compare has its counts but no lines). The host
 * that holds a request decides with this when it holds it, and refuses to approve an unreadable one.
 */
export function cardOf(asks: Asks): Card {
  if ("unknown" in asks) return { unreadable: asks.unknown };
  if ("diffs" in asks) return asks.diffs.length && asks.diffs.every(complete) ? { diffs: asks.diffs } : { unreadable: CHANGES_UNSHOWN };
  const limit = "brief" in asks ? BRIEF_SHOWN : REQUEST_SHOWN;
  const text = "brief" in asks ? asks.brief : "command" in asks ? asks.command + (asks.command && asks.folder ? `\n\nin ${asks.folder}` : "") : JSON.stringify(asks.input ?? {}, null, 2) ?? "";
  if (!text.trim() || text === "{}") return { unreadable: ASKS_UNSTATED };
  return text.length > limit ? { unreadable: `What it asks is longer than the ${limit.toLocaleString("en")} characters shown here.` } : { asks: text };
}

// A diff that holds every changed line: one too large to compare has its counts but no hunks.
const complete = (diff: Diff) => diff.added + diff.removed > 0 && diff.hunks.length > 0;

/**
 * One piece of a transcript entry, in the order the screen shows it. Ids name the block, or for a call and its result
 * the tool call, and stay the same across reads. A result's `output` is already text (`outputText`). A `once` note
 * right after an identical note is left out.
 */
export type Part =
  | { type: "user"; id: string; text: string; attachment?: { id: string; filenames: string[] }; origin?: Origin }
  | { type: "text"; id: string; text: string }
  | { type: "thinking"; id: string; text: string }
  | { type: "note"; id: string; note: "event" | "error" | "report"; text: string; once?: true }
  | { type: "call"; id: string; name: string; input: unknown }
  | { type: "result"; id: string; output: string; error: boolean; durationMs?: number };

/**
 * One transcript record as the screen reads it: its time (ms), the checked model that wrote it (shown on its text and
 * as the conversation's last used model), its context use (the latest one shown), whether it holds a reply the user may
 * not have seen yet, and its parts.
 */
export interface Entry { time: number; model?: string; context?: { used: number; window: number | null }; unread: boolean; parts: Part[];
  /** Its call is a plan the agent wrote out, drawn as a step: no tool ran. */
  plan?: true;
  /** The record says that a turn ended here: true when its last reply was the answer, false when it was stopped or failed. An agent
      whose record does not say it gives none. */
  replied?: boolean;
  /** Only a command that the user ran in the agent's own terminal, or what it printed: it asks the agent nothing. */
  command?: true }

/** What a page of entries shows. */
export interface PageBlocks { blocks: Block[]; contextUsed?: number; lastUsedModel?: string }

/**
 * A request held for the user, by call id (by this app's Codex connection, or a Codex rollout's open follow-up
 * question): its id and state, when it was made, and what it is. A pending approval has what it `asks` and its `card`,
 * which the host that holds it decided; a follow-up question has `followUp`.
 */
export interface Request { requestId: string; state: string; at: number; asks?: Asks; card?: Card; followUp?: FollowUp }

interface Step { id: string; at: number; name: string; input: unknown; state: StepState; startedAt: number; completedAt?: number; durationMs?: number;
  result: string; approval?: Request; named?: Named }
type Named = { title: string; detail: string };

// The title of a request's step when its call is not on the page.
function namedBy(request: Request | undefined, relative: (path: string) => string): Named | undefined {
  const asks = request?.asks;
  if (request?.followUp) return { title: "Question", detail: request.followUp.text };
  if (!asks) return;
  if ("command" in asks) return { title: "Run", detail: asks.command };
  if ("diffs" in asks) return { title: "Update", detail: asks.diffs.map((diff) => relative(diff.file)).join(", ") };
  return { title: "Request", detail: "" };
}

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
        ...(part.attachment ? { filenames: part.attachment.filenames, attachmentId: part.attachment.id } : {}), ...(part.origin ? { origin: part.origin } : {}) }); break;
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
          step = { id: part.id, at: time, name: "Tool", input: null, named: namedBy(request, relativeTo(folder)), state: "running", startedAt: time, result: "", ...approval(part.id) };
          steps.set(part.id, step);
          show(step);
        }
        Object.assign(step, { state: part.error ? "error" : "completed", result: part.output, completedAt: time, durationMs: part.durationMs ?? step.durationMs });
        break;
      }
    }
  }
  for (const [id, request] of requests) if (request.state === "pending" && !steps.has(id))
    shown.push({ id, at: request.at, name: "Request", input: null, named: namedBy(request, relativeTo(folder)), state: "pending", startedAt: 0, result: "", ...approval(id) });
  const blocks = shown.map((block): Block => "kind" in block ? block : stepBlock({ ...block,
    durationMs: block.durationMs ?? (block.startedAt && block.completedAt ? block.completedAt - block.startedAt : undefined) }, folder));
  const context = entries.findLast((entry) => entry.context)?.context;
  const lastUsedModel = entries.findLast((entry) => entry.model)?.model;
  return { blocks, ...(lastUsedModel ? { lastUsedModel } : {}),
    ...(context?.window ? { contextUsed: Math.min(1, Math.round(context.used / context.window * 100) / 100) } : {}) };
}

/**
 * What a step shows of one tool call. `result` is the call's output as text (see `outputText`); it shows only when
 * the step has no diff, or when the call failed. `named` titles a step whose call is not known.
 */
export interface StepFacts {
  id: string; at: number; name: string; input: unknown; state: StepState; durationMs?: number; result: string;
  approval?: Request; named?: Named;
}

/** A tool call as a step: titles and details for the agents' common tools, diffs, bounded output. */
export function stepBlock(call: StepFacts, folder: string): Block {
  const input: any = call.input ?? {};
  const relative = relativeTo(folder), described = describe(call.name, input, relative), { diffs, patch, proposal } = described, { title, detail } = call.named ?? described;
  const output = patch !== undefined ? bounded(patch) : !diffs || call.state === "error" ? call.result : "";
  const approval = call.approval;
  // A pending approval shows the card its host decided; one with changes shows them on its step, as what it asks.
  const card = approval?.state === "pending" && !approval.followUp
    ? approval.card ?? { unreadable: ASKS_UNSTATED } : undefined;
  const stepDiffs = card && "diffs" in card ? card.diffs.map((diff) => ({ ...diff, file: relative(diff.file) })) : diffs;
  return { kind: "step", id: call.id, at: call.at, title, detail: oneLine(detail), state: call.state,
    ...(call.durationMs !== undefined && call.state !== "running" ? { durationMs: call.durationMs } : {}),
    ...(stepDiffs?.length ? { diffs: stepDiffs } : {}),
    ...(proposal ? { proposal } : {}),
    ...(output ? { output } : {}),
    ...(approval ? { approval: { requestId: approval.requestId, state: approval.state,
      ...(approval.followUp ? { followUp: approval.followUp } : {}),
      ...(card && !("diffs" in card) ? card : {}) } } : {}) };
}

/** A tool result as text, bounded for the screen: the agents pass results on as strings, parts or streams. */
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

// Paths inside the session's folder are shown relative to it.
const relativeTo = (folder: string) => (path: string) => folder && path.startsWith(folder + "/") ? path.slice(folder.length + 1) : path;

/** How a tool call shows: titles for the agents' common tools (any other shows its name and a short input summary), and
    its changes as diffs, or a patch that cannot be read as diffs. */
function describe(name: string, input: any, relative: (path: string) => string): { title: string; detail: string; diffs?: Diff[]; patch?: string; proposal?: string } {
  const path = relative(text(input, "file_path", "filePath", "path", "notebook_path", "file"));
  switch (name) {
    case "Bash": case "bash": case "shell_command": {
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
    case "ExitPlanMode": return { title: "Plan proposal", detail: "", proposal: text(input, "plan") };
    case "AskUserQuestion": case "request_user_input":
      return { title: "Question", detail: text(Array.isArray(input.questions) ? input.questions[0] : undefined, "question", "header") };
  }
  const first = Object.values(input && typeof input === "object" ? input : {}).find((value) => typeof value === "string" && value.trim());
  return { title: name, detail: typeof first === "string" ? first.slice(0, 120) : "" };
}
