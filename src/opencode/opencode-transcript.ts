// OpenCode's own store: its sessions, messages and parts in opencode.db, read only, decoded into blocks.ts entries. The
// only file that knows a table, a column or OpenCode's JSON. That database also holds OpenCode's sign-in tables, so the
// queries here are fixed and name only `session`, `message` and `part`, and SQLite's own index for one table name.
//
// Read from OpenCode's source at 1.18.32, and the tables' names from one look at a real 1.18.32 store (2026-12-30).
// What a row holds is read from the source; what one run of the real one showed (2026-12-31) is in
// docs/development.md:
// - Ids are `ses_`, `msg_` and `prt_` with 12 hex digits and 14 base62 characters, and compare by case. OpenCode orders
//   messages by time_created, then id, and a message's parts by id.
// - `message.data` and `part.data` are JSON without the ids beside them. An assistant message is one step of a turn: it
//   gets `time.completed` at its end, and its `finish` is `tool-calls` when another step should follow.
// - After an undo the messages stay until the next prompt, and `session.revert` names the first one that no longer counts.
// - Whether a session runs, and an approval or question that waits, is only in OpenCode's memory. A process that died
//   leaves its last message unfinished for ever.
// - OpenCode 2.x keeps its sessions in `session_v2`, which this app does not read.
import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promptTitle, Unreadable } from "../agent-shared.ts";
import { outputText, type Entry, type Part } from "../blocks.ts";
import { parse } from "../jsonl.ts";

const DATABASE = "opencode.db";
// OpenCode locks its database for a moment when it opens or closes it. A read waits this long, then gives up.
const BUSY_MS = 100;
const PAGE = 200; // messages
const NO_VARIANT = "default"; // what OpenCode records when the user chose no effort
// A part larger than this is read without what the screen never shows: a file's bytes and a tool's extra data.
const PART_BYTES = 256 * 1024;
const NO_SESSION = "OpenCode's sessions could not be read just now.";
const UNSUPPORTED = "This OpenCode version is not supported. This app reads OpenCode 1.x from 1.18.32 on.";

/**
 * One top-level session that is not archived. Its text is untrusted and unbounded. `turn`: `open`, its newest answer is
 * not finished; `between`, a prompt or finished tool calls that an answer should follow at once; `ended`. A process that
 * died leaves `open` or `between` for ever, so neither alone means that it works. `lastMessageAt` is the position of its
 * newest message, or 0. `sent` and `sender` are of its first message (`promptTitle`). `prompt`: the message that began a turn that has not ended. `mark` changes whenever what a page shows may have changed.
 */
export interface Session { id: string; title: string; sent?: string; sender?: string; folder: string; startedAt: number; lastWriteAt: number; lastMessageAt: number;
  turn: "open" | "between" | "ended"; prompt?: string; model?: string; effort?: string; mark: string }

/** One message as the screen reads it. Its position is when it was created (ms): it stays the same across reads and
    grows with each new message. `writtenAt`: when it was finished, or last written while it is not (ms). */
export type Positioned = Entry & { position: number; writtenAt: number };

/** The files OpenCode writes a change to: the database and its write-ahead log. */
export const databaseFiles = (root: string) => [join(root, DATABASE), join(root, `${DATABASE}-wal`)];

/** What `query` answers from the store under `root`, or `none` when there is no store. Throws `Unreadable` when a store
    exists that cannot be read, with the reason. */
function read<T>(root: string, none: T, query: (database: DatabaseSync) => T): T {
  const [path] = databaseFiles(root);
  if (!existsSync(path!)) return none;
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path!, { readOnly: true, timeout: BUSY_MS });
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").get()) throw new Unreadable(UNSUPPORTED);
    return query(database);
  } catch (error) {
    if (error instanceof Unreadable) throw error;
    // SQLite's plain error (1) is a table or column that is not there.
    throw new Unreadable((error as { errcode?: number }).errcode === 1 ? UNSUPPORTED : NO_SESSION);
  } finally { database?.close(); }
}

type Row = Record<string, unknown>;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const str = (value: unknown) => typeof value === "string" ? value : "";
const json = (value: unknown) => typeof value === "string" ? parse(value) : undefined;

// A session with its newest message, and when that message's parts were last written, how many there are and their size.
const SESSIONS = `SELECT s.id, s.directory, s.title, s.model, s.revert, s.time_created, s.time_updated,
    m.id AS message, m.time_created AS message_at, m.time_updated AS message_written, m.data,
    (SELECT max(time_updated) FROM part WHERE message_id = m.id) AS parts_written,
    (SELECT count(*) || '.' || coalesce(sum(octet_length(data)), 0) FROM part WHERE message_id = m.id) AS parts
  FROM session s LEFT JOIN message m
    ON m.id = (SELECT id FROM message WHERE session_id = s.id ORDER BY time_created DESC, id DESC LIMIT 1)`;
const SHOWN = "s.parent_id IS NULL AND s.time_archived IS NULL";
// The newest messages, to find the answer a prompt that waits in OpenCode's queue came after.
const NEWEST = `SELECT id, time_updated, data, (SELECT max(time_updated) FROM part WHERE message_id = message.id) AS parts_written,
    (SELECT count(*) || '.' || coalesce(sum(octet_length(data)), 0) FROM part WHERE message_id = message.id) AS parts
  FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 20`;

// The message that began the turn of message `?`: OpenCode adds messages of its own on the way, when it shortens the session by itself.
const BEGAN = `SELECT id FROM message AS m WHERE session_id = ?1 AND (time_created, id) <= (SELECT time_created, id FROM message WHERE id = ?2)
    AND CASE WHEN json_valid(data) THEN data ->> '$.role' END = 'user'
    AND NOT EXISTS (SELECT 1 FROM part WHERE message_id = m.id AND CASE WHEN json_valid(data)
      THEN (data ->> '$.type' = 'compaction' AND data ->> '$.auto') OR data ->> '$.metadata.compaction_continue' END)
  ORDER BY time_created DESC, id DESC LIMIT 1`;

const isAnswer = (data: any) => data?.role === "assistant";
const isOver = (data: any) => !!num(data?.time?.completed) || !!data?.error;

/** The words of a session's first message, empty when nobody wrote it. */
function beginningOf(database: DatabaseSync, id: string): string {
  const first = database.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id LIMIT 1").get(id), message = json(first?.data);
  if (message?.role !== "user") return "";
  const parts = database.prepare("SELECT id, data FROM part WHERE message_id = ? AND octet_length(data) <= ? ORDER BY id").all(str(first!.id), PART_BYTES);
  return entryOf(0, message, parts.map((part) => ({ id: str(part.id), data: json(part.data) })), false)?.parts.flatMap((part) => part.type === "user" ? [part.text] : []).join("\n") ?? "";
}

function sessionOf(database: DatabaseSync, row: Row): Session | undefined {
  const folder = str(row.directory).replace(/(.)\/+$/, "$1");
  if (typeof row.id !== "string" || !isAbsolute(folder)) return;
  let data = json(row.data), prompt = isAnswer(data) ? str(data.parentID) : str(row.message), turn: Session["turn"] = "ended", lastWriteAt = Math.max(num(row.time_updated), num(row.message_written), num(row.parts_written));
  // OpenCode writes a new title without a new time.
  let mark = JSON.stringify([row.time_updated, row.title, row.directory, row.model, row.revert, row.message, row.message_written, str(row.data).length, row.parts_written, row.parts]);
  if (row.message && !row.revert) {
    if (isAnswer(data)) turn = !isOver(data) ? "open" : !data.error && ["tool-calls", "unknown"].includes(data.finish) ? "between" : "ended";
    else {
      // A prompt: it starts a turn, or it waits while the answer before it goes on.
      turn = "between";
      const answer = database.prepare(NEWEST).all(row.id).find((message) => isAnswer(data = json(message.data)));
      if (answer) {
        if (!isOver(data)) { turn = "open"; prompt = str(data.parentID); }
        lastWriteAt = Math.max(lastWriteAt, num(answer.time_updated), num(answer.parts_written));
        mark += `:${[answer.id, answer.time_updated, answer.parts_written, answer.parts].join(":")}`;
      }
    }
  }
  prompt = turn === "ended" ? "" : str(database.prepare(BEGAN).get(row.id, prompt)?.id);
  const { sent, sender } = promptTitle(beginningOf(database, row.id));
  const model = json(row.model), effort = str(model?.variant);
  return { id: row.id, title: str(row.title), folder, startedAt: num(row.time_created), lastWriteAt, lastMessageAt: num(row.message_at), turn, mark, ...(sent ? { sent } : {}), ...(sender ? { sender } : {}), ...(prompt ? { prompt } : {}),
    ...(str(model?.id) ? { model: model.id } : {}), ...(effort && effort !== NO_VARIANT ? { effort } : {}) };
}

/** Every session the app shows, in any order. */
export const sessions = (root: string): Session[] => read(root, [], (database) =>
  database.prepare(`${SESSIONS} WHERE ${SHOWN}`).all().flatMap((row) => sessionOf(database, row) ?? []));

/** One of them, or nothing: a subagent's or an archived session does not show by its id either. */
export const session = (root: string, id: string): Session | undefined => read(root, undefined, (database) => {
  const row = database.prepare(`${SESSIONS} WHERE s.id = ? AND ${SHOWN}`).get(id);
  return row && sessionOf(database, row);
});

/** The titles of those of `ids` that `session` would find, empty without one. */
export const titles = (root: string, ids: string[]): Map<string, string> => read(root, new Map(), (database) => {
  const named = database.prepare(`SELECT s.title, s.directory FROM session s WHERE s.id = ? AND ${SHOWN}`);
  return new Map(ids.flatMap((id) => { const row = named.get(id); return row && isAbsolute(str(row.directory)) ? [[id, str(row.title)]] : []; }));
});

/** The title of an archived session, empty without one; nothing when OpenCode has no archived session of that id. */
export const archivedTitle = (root: string, id: string): string | undefined => read(root, undefined, (database) => {
  const row = database.prepare("SELECT title FROM session WHERE id = ? AND time_archived IS NOT NULL").get(id);
  return row && str(row.title);
});

/** When a direct subagent of the session last wrote (ms), or 0. */
export const subagentsWroteAt = (root: string, id: string): number => read(root, 0, (database) =>
  database.prepare(`${SESSIONS} WHERE s.parent_id = ?`).all(id).reduce((last, row) => Math.max(last, sessionOf(database, row)?.lastWriteAt ?? 0), 0));

/** A model as OpenCode names it, with an effort unless that is the model's default. */
export interface Model { provider: string; id: string; effort?: string }
const modelOf = (provider: unknown, id: unknown, effort: unknown): Model | undefined => str(provider) && str(id)
  ? { provider: str(provider), id: str(id), ...(str(effort) && effort !== NO_VARIANT ? { effort: str(effort) } : {}) } : undefined;
/** What driving a session needs of it, a subagent's included, exactly as OpenCode keeps it. `rules`: the session's own
    permission rules. `parent`: the session whose subagent it is. `agent`: the one its newest prompt used, which
    OpenCode's plan mode changes without changing the session's. `model`: the one the session last used. */
export interface Origin { folder: string; parent?: string; agent?: string; model?: Model; metadata?: Record<string, unknown>; rules: unknown[] }
export const stored = (root: string, id: string): Origin | undefined => read(root, undefined, (database) => {
  const row = database.prepare(`SELECT directory, parent_id, agent, model, metadata, permission, (SELECT json_extract(data, '$.agent') FROM message
    WHERE session_id = session.id AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'user' ORDER BY time_created DESC, id DESC LIMIT 1) AS prompted,
    (SELECT json_extract(data, '$.model') FROM message WHERE session_id = session.id AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'user' AND json_extract(data, '$.model.modelID') IS NOT NULL END
      ORDER BY time_created DESC, id DESC LIMIT 1) AS used FROM session WHERE id = ?`).get(id);
  if (!row) return;
  const metadata = json(row.metadata), rules = json(row.permission), agent = str(row.prompted) || str(row.agent);
  // As OpenCode looks for it itself: the session's own, else its newest message's that names one.
  const own = json(row.model), used = json(row.used), model = modelOf(own?.providerID, own?.id, own?.variant) ?? modelOf(used?.providerID, used?.modelID, used?.variant);
  return { folder: str(row.directory), rules: Array.isArray(rules) ? rules : [], ...(str(row.parent_id) ? { parent: str(row.parent_id) } : {}),
    ...(agent ? { agent } : {}), ...(model ? { model } : {}), ...(metadata && typeof metadata === "object" ? { metadata } : {}) };
});

/** Whether the session holds that message with its text. OpenCode writes the message first and its text after it. */
export const arrived = (root: string, id: string, message: string): boolean => read(root, false, (database) =>
  database.prepare("SELECT p.data FROM part p JOIN message m ON m.id = p.message_id WHERE m.id = ? AND m.session_id = ?").all(message, id)
    .some((part) => json(part.data)?.type === "text"));

/** The step of a tool call, by its message and OpenCode's id for the call: the step's id on a page, the tool and the call's input.
    Nothing until OpenCode wrote the input. */
export const stepOf = (root: string, { message, call }: { message: string; call: string }): { id: string; tool: string; input: unknown } | undefined => read(root, undefined, (database) => {
  for (const { id, data } of database.prepare("SELECT id, data FROM part WHERE message_id = ? ORDER BY id").all(message)) {
    const part = json(data);
    if (part?.type === "tool" && part.callID === call) return part.state?.status === "pending" ? undefined : { id: str(id), tool: str(part.tool), input: part.state?.input };
  }
});

/** The id of the step in session `parent` that runs the subagent `child`. */
export const subagentStep = (root: string, parent: string, child: string): string | undefined => read(root, undefined, (database) =>
  str(database.prepare(`SELECT id FROM part WHERE session_id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state.metadata.sessionId') END = ?
    ORDER BY id DESC LIMIT 1`).get(parent, child)?.id) || undefined);

// The last position and message id that still count: all, unless the user undid some.
function undone(database: DatabaseSync, id: string) {
  const revert = json(database.prepare("SELECT revert FROM session WHERE id = ?").get(id)?.revert);
  const row = str(revert?.messageID) ? database.prepare("SELECT time_created FROM message WHERE id = ? AND session_id = ?").get(revert.messageID, id) : undefined;
  return row ? { at: num(row.time_created), message: revert.messageID as string, part: str(revert.partID) } : undefined;
}

/**
 * The newest `limit` messages before position `before` (the end by default) as entries, oldest first. Messages with the
 * same position stay together, so a page may hold a few more. `before` in the answer is the position to ask the page
 * before this one with, when there is one. Messages the user undid are left out, as OpenCode does.
 */
export function page(root: string, id: string, { before = Number.MAX_SAFE_INTEGER, limit = PAGE }: { before?: number; limit?: number } = {}): { entries: Positioned[]; before: number | null } {
  return read(root, { entries: [], before: null }, (database) => {
    const cut = undone(database, id);
    const range = "session_id = ? AND time_created < ? AND (time_created, id) <= (?, ?)", within = [id, before, cut?.at ?? Number.MAX_SAFE_INTEGER, cut?.message ?? ""] as const;
    const first = num(database.prepare(`SELECT time_created FROM message WHERE ${range} ORDER BY time_created DESC, id DESC LIMIT 1 OFFSET ?`).get(...within, limit - 1)?.time_created);
    const rows = database.prepare(`SELECT id, time_created, time_updated, data, (SELECT max(time_updated) FROM part WHERE message_id = message.id) AS parts_written
      FROM message WHERE ${range} AND time_created >= ? ORDER BY time_created, id`).all(...within, first);
    const parts = database.prepare(`SELECT id, CASE WHEN octet_length(data) <= ${PART_BYTES} THEN data
      WHEN json_valid(data) THEN json_remove(data, '$.url', '$.state.attachments', '$.state.metadata') END AS data FROM part WHERE message_id = ? ORDER BY id`);
    const messages = rows.flatMap((row) => {
      if (row.id === cut?.message && !cut?.part) return [];
      const kept = parts.all(row.id as string).filter((part) => row.id !== cut?.message || str(part.id) < cut!.part);
      const data = json(row.data), position = num(row.time_created);
      return [{ position, writtenAt: isAnswer(data) ? num(data.time?.completed) || Math.max(num(row.time_updated), num(row.parts_written)) : position, data, parts: kept.map((part) => ({ id: str(part.id), data: json(part.data) })) }];
    });
    // Only the newest answer can still be at work.
    const newest = before === Number.MAX_SAFE_INTEGER ? messages.findLastIndex(({ data }) => isAnswer(data)) : -1;
    const entries = messages.flatMap(({ position, writtenAt, data, parts }, index): Positioned[] => {
      const entry = entryOf(position, data, parts, index === newest && !isOver(data));
      return entry ? [{ ...entry, position, writtenAt }] : [];
    });
    const earlier = first > 0 && database.prepare("SELECT 1 FROM message WHERE session_id = ? AND time_created < ? LIMIT 1").get(id, first);
    return { entries, before: earlier ? first : null };
  });
}

/** The first prompt after `time` that `counts` (`FirstPrompt`). It reads the messages from position `from` on, and again
    those at the position it stopped at, whose parts may not have been written yet. */
export function firstPromptAfter(root: string, id: string, time: number, from: number, counts: (text: string) => boolean): { at?: number; end: number } {
  return read(root, { end: from }, (database) => {
    let at: number | undefined, end = from;
    const parts = database.prepare("SELECT id, data FROM part WHERE message_id = ? AND octet_length(data) <= ? ORDER BY id");
    for (const row of database.prepare("SELECT id, time_created, data FROM message WHERE session_id = ? AND time_created >= ? AND time_created > ? ORDER BY time_created, id").iterate(id, from, time)) {
      const position = end = num(row.time_created), data = json(row.data);
      if (at !== undefined || data?.role !== "user") continue;
      const entry = entryOf(position, data, parts.all(row.id as string, PART_BYTES).map((part) => ({ id: str(part.id), data: json(part.data) })), false);
      if (entry?.parts.some((part) => part.type === "user" && counts(part.text))) at = position;
    }
    return { ...(at !== undefined ? { at } : {}), end };
  });
}

type Stored = { id: string; data: any };

/** One message as an entry, or nothing when the screen shows none of it: a compaction, its summary (but the error that
    ended one shows), or text OpenCode added itself. `working`: its unfinished tool calls may still run. */
function entryOf(time: number, message: any, parts: Stored[], working: boolean): Entry | undefined {
  if (message?.role === "user") {
    const text = parts.flatMap(({ data }) => data?.type === "text" && !data.synthetic && str(data.text).trim() ? [data.text as string]
      : data?.type === "subtask" && str(data.description) ? [data.description as string] : []).join("\n\n");
    const files = parts.flatMap(({ data }) => data?.type === "file" ? [(str(data.filename) && basename(data.filename) || "File").slice(0, 200)] : []);
    const id = parts[0]?.id ?? "";
    return text || files.length ? { time, unread: false, parts: [{ type: "user", id, text, ...(files.length ? { attachment: { id, filenames: files } } : {}) }] } : undefined;
  }
  if (!isAnswer(message)) return;
  const shown = (message.summary ? [] : parts).flatMap(({ id, data }): Part[] => {
    if (data?.type === "text") return str(data.text).trim() && !data.synthetic ? [{ type: "text", id, text: data.text }] : [];
    if (data?.type === "reasoning") return str(data.text).trim() ? [{ type: "thinking", id, text: data.text }] : [];
    return data?.type === "tool" ? step(id, data, working) : [];
  });
  const id = `${parts[0]?.id ?? time}:error`, said = str(message.error?.data?.message).trim() || str(message.error?.name);
  const aborted = message.error?.name === "MessageAbortedError";
  if (aborted) shown.push({ type: "note", id, note: "event", text: "Interrupted" });
  else if (message.error) shown.push({ type: "note", id, note: "error", text: outputText(said || "OpenCode reported an error.") });
  if (!shown.length) return;
  return { time, ...(str(message.modelID) ? { model: message.modelID } : {}), parts: shown,
    unread: (!!message.error && !aborted) || shown.some((part) => part.type === "text") };
}

// A tool part holds its call and, once it ended, its result.
function step(id: string, { tool, state }: any, working: boolean): Part[] {
  const call: Part = { type: "call", id, ...called(str(tool) || "Tool", state) }, { start, end } = state?.time ?? {};
  if (state?.status !== "completed" && state?.status !== "error")
    return working ? [call] : [call, { type: "result", id, output: "It did not finish.", error: true }];
  const error = state.status === "error";
  return [call, { type: "result", id, output: outputText(error ? state.error : state.output), error,
    ...(num(start) && num(end) >= num(start) ? { durationMs: end - start } : {}) }];
}

// OpenCode's tools under the names and argument keys blocks.ts titles. The rest already have them.
function called(tool: string, state: any): { name: string; input: unknown } {
  const input = state?.input ?? {};
  switch (tool) {
    case "edit": return { name: "edit", input: { filePath: input.filePath, old_string: input.oldString, new_string: input.newString } };
    case "todowrite": return { name: "TodoWrite", input };
    case "question": return { name: "AskUserQuestion", input };
    case "apply_patch": {
      const files = Array.isArray(state?.metadata?.files) ? state.metadata.files : [];
      const changes = files.flatMap((file: any) => str(file?.filePath) ? [[str(file.movePath) || file.filePath, { type: "update", unified_diff: str(file.patch) }]] : []);
      return changes.length ? { name: "CodexPatch", input: { changes: Object.fromEntries(changes) } } : { name: tool, input };
    }
  }
  return { name: tool, input };
}
