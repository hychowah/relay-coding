// Antigravity's own files: the conversation list in conversation_summaries.db, read only, and each conversation's
// steps in brain/<id>/.system_generated/logs/transcript_full.jsonl, decoded into blocks.ts entries. Opens only these
// names under agy's data folder, by fixed name and a checked id. It never lists that folder, so agy's OAuth token beside
// them is never opened.
//
// This app supports agy 1.5.10 and later, but this format was read from agy 1.5.27 only, once, after one short
// conversation run by hand (a command, a file read, a command sent to the background, an interrupt).
// Observed there:
// - The table conversation_summaries, keyed by conversation_id, with title, preview, workspace_uris (a JSON array of
//   file:// URIs), parent_conversation_id ('' for a top-level conversation), status, not_fully_idle and
//   last_modified_time (2026-12-11 02:22:35.153072982+00:00). After the interrupt the status was
//   CASCADE_RUN_STATUS_IDLE while not_fully_idle stayed 1 (the background command never finished), so not_fully_idle
//   is not a working signal; it only keeps a settled conversation's process open (`Summary.settled`).
// - Steps with step_index 0, 1, 2… without gaps; types USER_INPUT, PLANNER_RESPONSE and GENERIC; statuses DONE and
//   RUNNING; created_at in ISO 8601 UTC. USER_INPUT wraps the typed text in <USER_REQUEST> beside blocks of agy's own.
//   A PLANNER_RESPONSE holds thinking, content and tool_calls [{name, args}] with plain JSON args, and never held more
//   than one call; the next step, GENERIC, held that call's result, its content led by "Created At:" and
//   "Completed At:" lines. A command sent to the background left its result RUNNING. Tools run_command {CommandLine}
//   and read_file {Path}.
// - transcript_full.jsonl was complete and the same as the first chunk of logs/chunks/transcript_full/. The compact
//   transcript.jsonl beside it JSON-encodes args and cuts long fields (listed in truncated_fields), so it is not read;
//   nor are steps/<n>/output.txt, tasks/*.log, history.jsonl or conversations/<id>.db, which were seen.
// - On the running app (2026-12-11) the user saw a row show Working while agy worked and Idle after.
// Assumed, not observed:
// - The call k of planner step n is answered by step n+1+k also for k > 0. Should agy answer otherwise, a call shows as
//   a step that runs forever, and its result as an unnamed "Tool" step with the output.
// - Status "ERROR" marks a failed result; a SYSTEM_MESSAGE step is a note (report envelope inferred from the screen).
// - Any status but CASCADE_RUN_STATUS_IDLE means a turn runs: the raw value during a turn was never read.
// - transcript_full.jsonl stays complete once a second chunk exists; should it not, older steps go missing.
// - transcript_full.jsonl is only appended to, so a byte offset from an earlier read still marks the same step; should
//   agy rewrite it, older pages skip or repeat steps, and a send's baseline (`typedSince`) may miss a typed step.
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { stagedFolder, type Staged } from "../attachments.ts";
import { outputText, type Entry, type Part } from "../blocks.ts";
import { UUID } from "../config.ts";
import { lines, parse, WINDOW, type Line } from "../jsonl.ts";

const DATABASE = "conversation_summaries.db";
// agy writes its list while it runs, so a read that finds it busy waits this long, then gives up for this listing.
const BUSY_MS = 200;
const IDLE = "CASCADE_RUN_STATUS_IDLE";

/**
 * One top-level conversation in agy's list. `title`: agy's own title, else its preview (`isPreview`), untrusted and unbounded.
 * `working`: agy's status says it is not idle, which an agy that ended mid-turn leaves as it was. `settled`: its status
 * is idle and nothing of it runs in the background (`not_fully_idle` 0). `modifiedAt`: when agy last wrote its row (ms),
 * or 0.
 */
export interface Summary { id: string; title: string; isPreview?: true; folder: string; working: boolean; settled: boolean; modifiedAt: number }

/** The database files agy writes the list to: the database and its write-ahead log. */
export const databaseFiles = (root: string) => [join(root, DATABASE), join(root, `${DATABASE}-wal`)];

/**
 * agy's top-level conversations that have a file: workspace (the first one it names). With no store: none. With a
 * store it cannot read (busy past a short wait, or a schema this reader does not know): none, plus `unreadable`.
 */
export function summaries(root: string): { summaries: Summary[]; unreadable?: true } {
  const [path] = databaseFiles(root);
  if (!existsSync(path)) return { summaries: [] };
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
    const rows = database.prepare("SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, status, not_fully_idle,"
      + " last_modified_time FROM conversation_summaries").all();
    return { summaries: rows.flatMap((row) => {
      const id = row.conversation_id, folder = folderOf(row.workspace_uris);
      if (typeof id !== "string" || !UUID.test(id) || !folder || (typeof row.parent_conversation_id === "string" && row.parent_conversation_id))
        return [];
      return [{ id, folder, title: text(row.title) || text(row.preview), ...(!text(row.title) && text(row.preview) ? { isPreview: true as const } : {}), working: typeof row.status === "string" && row.status !== IDLE,
        settled: row.status === IDLE && row.not_fully_idle === 0, modifiedAt: timeOf(row.last_modified_time) }];
    }) };
  } catch {
    return { summaries: [], unreadable: true };
  } finally { database?.close(); }
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

// `workspace_uris` is a JSON array of URIs; the first file: one is the conversation's folder.
function folderOf(value: unknown) {
  const uris = typeof value === "string" ? parse(value) : undefined;
  for (const uri of Array.isArray(uris) ? uris : []) {
    if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
    try { return fileURLToPath(uri).replace(/(.)\/+$/, "$1"); } catch { /* not a local path */ }
  }
}

// agy's row times look like 2026-12-11 02:22:35.153072982+00:00: a space for the T, and nanoseconds.
function timeOf(value: unknown) {
  const match = typeof value === "string" && /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  return match ? Date.parse(`${match[1]}T${match[2]}.${(match[3] ?? "").slice(0, 3).padEnd(3, "0")}${match[4]}`) || 0 : 0;
}

/** The complete transcript of a conversation whose id the caller has checked. */
export const transcriptPath = (root: string, id: string) => join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");

/** The size of a conversation's transcript in bytes, 0 while it has none: where a step agy writes next starts. */
export const transcriptSize = (root: string, id: string) => stat(transcriptPath(root, id)).then(({ size }) => size, () => 0);

/**
 * Whether a USER_INPUT step starts at or after byte `offset` of the conversation's transcript; with `text`, one whose
 * typed request is that text, trimmed. Without `text` any USER_INPUT step counts, typed or not, so a step agy wrapped
 * otherwise is never taken for nothing written.
 */
export async function typedSince(root: string, id: string, offset: number, text?: string) {
  const path = transcriptPath(root, id), size = await transcriptSize(root, id);
  if (size <= offset) return false;
  // A read from a nonzero start drops the line it starts in, so it starts on the newline that ends the line before.
  for (const line of await lines(path, Math.max(0, offset - 1), size)) {
    if (line.at < offset) continue;
    const step = parse(line.text);
    if (step?.type === "USER_INPUT" && (text === undefined || typed(step.content) === text.trim())) return true;
  }
  return false;
}

// Keep a reference in the typed step even when agy also takes a native media block. Confirmation
// compares the complete text. History recovers the labels without opening paths from a transcript.
const ATTACHED = "Attached files: ";
export function attachedText(staged: Staged, caption: string) {
  const labels = staged.files.map(({ filename, path }) => ({ filename, path }));
  const references = JSON.stringify(labels).replaceAll("@", "\\u0040").replaceAll("<", "\\u003c");
  return ATTACHED + references + (caption ? "\n\n" + caption : "");
}

function displayed(root: string, text: string) {
  if (!text.startsWith(ATTACHED)) return { text };
  const end = text.indexOf("\n\n");
  const labels = parse(text.slice(ATTACHED.length, end < 0 ? undefined : end));
  if (!Array.isArray(labels)) return { text };
  const filenames: string[] = [];
  let id: string | undefined;
  for (const file of labels) {
    if (typeof file?.filename !== "string" || typeof file.path !== "string") return { text };
    const folder = stagedFolder(root, file.path, filenames.length);
    if (!folder || (id && id !== folder)) return { text };
    id = folder;
    filenames.push(file.filename);
  }
  return id ? { text: end < 0 ? "" : text.slice(end + 2), attachment: { id, filenames } } : { text };
}

/** Whether a transcript begins after step 0, which agy writes first. */
export async function startGone(path: string, size: number) {
  const [first] = await lines(path, 0, Math.min(size, WINDOW));
  return Number(parse(first?.text ?? "")?.step_index) > 0;
}

/** A conversation's start and first prompt, from the first window of its transcript. */
export async function describe(path: string, size: number, attachmentRoot: string) {
  let startedAt = 0, prompt = "";
  for (const { text } of await lines(path, 0, Math.min(size, WINDOW))) {
    const step = parse(text);
    startedAt ||= Date.parse(step?.created_at) || 0;
    if (step?.type === "USER_INPUT") prompt ||= typed(step.content);
    if (startedAt && prompt) break;
  }
  const shown = displayed(attachmentRoot, prompt);
  return { startedAt, prompt: shown.text || shown.attachment?.filenames.join(", ") || "" };
}

// agy wraps what the user typed in <USER_REQUEST>, beside blocks of its own (metadata, settings changes), which are
// not shown.
const typed = (content: unknown) =>
  typeof content === "string" ? /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1].trim() ?? "" : "";

// agy's tools that blocks.ts titles under a neutral name, with their arguments renamed to its keys.
const TOOLS: Record<string, { name: string; keys: Record<string, string> }> = {
  run_command: { name: "bash", keys: { CommandLine: "command" } },
  read_file: { name: "read", keys: { Path: "file_path" } },
};

function call(id: string, value: unknown): Part | undefined {
  const name = typeof (value as any)?.name === "string" ? (value as any).name : "";
  if (!name) return;
  const args = (value as any).args, known = TOOLS[name];
  if (!known || typeof args !== "object" || args === null || Array.isArray(args)) return { type: "call", id, name, input: args ?? {} };
  return { type: "call", id, name: known.name, input: Object.fromEntries(Object.entries(args).map(([key, arg]) => [known.keys[key] ?? key, arg])) };
}

// A result's content starts with the times agy ran the tool, in its local time.
const resultText = (content: unknown) => typeof content === "string" ? content.replace(/^(?:(?:Created|Completed) At:[^\n]*\n)+/, "") : "";

// Only unwrap a complete subagent delivery. Other system notices keep their original text.
const PREAMBLE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
function reportBody(message: string) {
  if (!message.startsWith(PREAMBLE)) return;
  const match = /^\s*<SYSTEM_MESSAGE>\s*\[Message\]\s+timestamp=\S+\s+sender=(\S+)\s+priority=MESSAGE_PRIORITY_\w+\s+content=([\s\S]*)<\/SYSTEM_MESSAGE>$/
    .exec(message.slice(PREAMBLE.length));
  if (match && UUID.test(match[1])) return match[2].trimEnd().replace(/^\s*\n/, "");
}

/**
 * Decodes a transcript's steps in order, one entry per step the screen shows. A planner step gives its thinking, its
 * reply and its tool calls; the call k of planner step n is taken to be answered by step n+1+k, a GENERIC step
 * (observed for k = 0 only; see the header), so ids come from step indexes and stay the same on every page. A result agy left RUNNING (a background task) shows as its content.
 */
export function decoder(attachmentRoot: string) {
  return ({ text }: Line): Entry | undefined => {
    const step = parse(text), index = step?.step_index;
    if (!Number.isSafeInteger(index)) return;
    const entry = (parts: Part[], unread = false): Entry => ({ time: Date.parse(step.created_at) || 0, unread, parts });
    switch (step.type) {
      case "USER_INPUT": {
        const said = typed(step.content);
        return said ? entry([{ type: "user", id: `${index}`, ...displayed(attachmentRoot, said) }]) : undefined;
      }
      case "PLANNER_RESPONSE": {
        const reply = typeof step.content === "string" ? step.content.trim() : "";
        const calls = (Array.isArray(step.tool_calls) ? step.tool_calls : []).flatMap((value: unknown, k: number) => call(`${index + 1 + k}`, value) ?? []);
        const parts: Part[] = [...typeof step.thinking === "string" && step.thinking.trim() ? [{ type: "thinking" as const, id: `${index}:thinking`, text: step.thinking }] : [],
          ...reply ? [{ type: "text" as const, id: `${index}`, text: reply }] : [], ...calls];
        return parts.length ? entry(parts, !!reply) : undefined;
      }
      case "GENERIC":
        return entry([{ type: "result", id: `${index}`, output: outputText(resultText(step.content)), error: step.status === "ERROR" }]);
      case "SYSTEM_MESSAGE": {
        const said = typeof step.content === "string" ? step.content.trim() : "";
        const report = reportBody(said);
        if (report) return entry([{ type: "note", id: `${index}`, note: "report", text: report }]);
        return said ? entry([{ type: "note", id: `${index}`, note: "event", text: said }]) : undefined;
      }
    }
  };
}
