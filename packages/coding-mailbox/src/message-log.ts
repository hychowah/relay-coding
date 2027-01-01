// The mailbox's record of its sessions: who told whom what, what each session says about itself, what the user was
// asked, and who coordinates a repository. All its tables and what they mean are here. This file alone writes the
// messages and statuses, roles.ts the orchestrators, user-questions.ts the questions and session-files.ts the files
// shown to the user. Every delivery between
// sessions goes through `logged` (or, for a start, `record` and `delivered`), so what a log failure may do is decided
// here once.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isOpencodeId } from "../../../src/opencode/opencode-delivery.ts";
import { openMailbox } from "./private-store.ts";

export const providerName = z.enum(["codex", "claude", "antigravity", "opencode"]);
export type Provider = z.infer<typeof providerName>;
/** A session, as `provider:id`: the form the shell helper takes and every session column here holds. */
export type Address = `${Provider}:${string}`;
/** The one rule of a session id: a UUID in lower case, or for OpenCode its own id exactly as it is, because its letters'
    case counts. Throws on any other text. */
export function addressOf(provider: Provider, sessionId: string): Address {
  if (provider === "opencode" ? !isOpencodeId(sessionId) : !z.uuid().safeParse(sessionId).success)
    throw new Error(provider === "opencode" ? "This is not an OpenCode session ID. One begins with ses_." : `This is not a session UUID.${isOpencodeId(sessionId) ? " It is an OpenCode session: set provider to opencode." : ""}`);
  return `${provider}:${provider === "opencode" ? sessionId : sessionId.toLowerCase()}`;
}

/**
 * The tables other programs read. The Relay app opens them read only from its own code, so this text is the contract
 * between the two. Mailbox processes of different ages share the file: change these tables only by addition, and leave
 * the journal mode as it is.
 *
 * Times are milliseconds since 1970. A session is `provider:id`, where the id is a UUID in lower case or, for OpenCode, its
 * own id, in which upper and lower case differ. A project is the absolute path of a repository's
 * main worktree as `git worktree list` gives it, so a linked worktree counts as its repository. For a repository whose
 * Git data is in a folder of its own that is the Git folder, and not the folder one works in: a name to compare, never
 * a folder to open.
 */
const SCHEMA = `
  -- One row per message, written before its delivery and completed after it. Kept 30 days.
  CREATE TABLE IF NOT EXISTS session_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, -- the order of the messages; never used again, also after a deletion
    id TEXT NOT NULL UNIQUE,        -- the message ID both sessions see; for a start, also its start ID
    sent_at INTEGER NOT NULL,
    sender TEXT NOT NULL,
    -- The project the sender was the orchestrator of: when it sent this, or when it claimed the role while this still
    -- needed a reply. The recipient's likewise, or the project whose next orchestrator this waits for.
    sender_role TEXT,
    recipient TEXT,                 -- null while no session has it: it waits for an orchestrator, or its session is starting
    recipient_role TEXT,
    kind TEXT NOT NULL,             -- one of MESSAGE_KINDS
    reply_to TEXT,                  -- the message ID it answers
    body TEXT NOT NULL,             -- the sender's own text, without the mailbox's header and footer. Untrusted
    -- 'accepted' also when the program that delivers holds the message until the recipient can take it.
    -- 'sending', then 'accepted', 'failed' (the recipient has nothing) or 'unknown' (it may have it); or 'waiting' for
    -- the project's next orchestrator. A row still 'sending' after 60 seconds counts as unconfirmed, for the reader to
    -- decide: a slow delivery may still complete it.
    result TEXT NOT NULL,
    reason TEXT,                    -- why it is 'failed' or 'unknown'
    reply_due INTEGER NOT NULL,     -- 1 until the recipient has dealt with it, as REPLY_DUE, closeFindings, settle and closeMessage decide
    is_start INTEGER NOT NULL DEFAULT 0 -- 1 for the brief of a session that start_session started
  );
  CREATE INDEX IF NOT EXISTS session_messages_age ON session_messages(sent_at);
  CREATE INDEX IF NOT EXISTS session_messages_due ON session_messages(recipient, seq) WHERE reply_due = 1 OR result = 'waiting';
  -- A request starts at most one session. A start that failed created nothing, so the request may be tried again.
  CREATE UNIQUE INDEX IF NOT EXISTS session_messages_start ON session_messages(reply_to) WHERE is_start = 1 AND result <> 'failed';

  -- The messages an orchestrator closed without an answer, which their senders were not told. Kept 30 days.
  CREATE TABLE IF NOT EXISTS closed_messages (
    id TEXT PRIMARY KEY,            -- the message ID
    session TEXT NOT NULL,          -- the orchestrator that closed it
    closed_at INTEGER NOT NULL
  );

  -- What each session last said about itself: the fields of post_status as JSON. 'reviewing' counts only from a
  -- session that holds a role.
  CREATE TABLE IF NOT EXISTS session_statuses (
    session TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, status TEXT NOT NULL
  );

  -- What sessions asked the user. Open until its session closes it. An answer or dismissal in the app is in the app's
  -- own data only, so the app leaves those out itself. A closed one goes 30 days after it closed, an open one never.
  CREATE TABLE IF NOT EXISTS user_questions (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, asked_at INTEGER NOT NULL, question TEXT NOT NULL,
    choices TEXT NOT NULL,          -- a JSON array of up to four texts
    closed_at INTEGER               -- null while open
  );

  -- Files sessions gave the user to read. The bytes are a private copy made then, files/<id> beside this database, so a
  -- later change of the original changes nothing. The user can open one for a day after it was shown or, with a question,
  -- after that question closed; the app holds to this too, because a copy goes only while some mailbox runs. A row stays
  -- 30 days after its bytes went, to say so. Title and name are untrusted.
  CREATE TABLE IF NOT EXISTS session_files (
    id TEXT PRIMARY KEY,            -- a UUID, and the copy's file name
    session TEXT NOT NULL,
    question_id TEXT,               -- the question it came with, if any; that row may be gone
    shown_at INTEGER NOT NULL,
    title TEXT NOT NULL,            -- the session's own words, up to 120 characters
    name TEXT NOT NULL,             -- the original's file name, never a path
    type TEXT NOT NULL,             -- pdf, png, jpeg, gif, webp, html, markdown or text, checked against the bytes
    size INTEGER NOT NULL,          -- bytes of the copy
    gone_at INTEGER,                -- null while the copy is kept
    gone TEXT                       -- 'expired', 'removed' or 'replaced'
  );
  CREATE INDEX IF NOT EXISTS session_files_session ON session_files(session, shown_at);

  -- Who coordinates each project: at most one session per project, and one project per session.
  CREATE TABLE IF NOT EXISTS orchestrators (
    project TEXT PRIMARY KEY,
    session TEXT UNIQUE,            -- null after a release, until the next claim
    changed_at INTEGER NOT NULL,
    handover TEXT                   -- the message ID of the last release's text, which the next holder gets first
  );
`;

const KEPT = 30 * 24 * 60 * 60 * 1000; // ms

/** Opens the private mailbox in `directory` with the tables above, without what is past its 30 days. */
export function openLog(directory: string): DatabaseSync {
  const db = openMailbox(directory);
  try {
    db.exec(SCHEMA);
    try {
      db.prepare("DELETE FROM session_messages WHERE sent_at < ?").run(Date.now() - KEPT);
      db.prepare("DELETE FROM closed_messages WHERE closed_at < ?").run(Date.now() - KEPT);
      db.prepare("DELETE FROM user_questions WHERE closed_at < ?").run(Date.now() - KEPT);
      closeFindings(db);
    } catch { /* Another process holds the mailbox. The next open does this. */ }
    return db;
  } catch (error) { db.close(); throw error; }
}

/** Runs `work` as one transaction, or as part of the one already open. */
export function atomically<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work();
  db.exec("BEGIN IMMEDIATE");
  try {
    const answer = work();
    db.exec("COMMIT");
    return answer;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export const MESSAGE_KINDS = ["request", "brief", "hand-back", "findings", "question", "answer", "wait", "merged", "note"] as const;
export type MessageKind = typeof MESSAGE_KINDS[number];
/** The kinds whose recipient owes something back; findings only as `closeFindings` says. */
const REPLY_DUE: readonly MessageKind[] = ["request", "brief", "hand-back", "findings", "question"];

export interface Message {
  id: string;
  from: Address;
  to?: Address; // none while no session has it
  role?: string; // the project whose orchestrator it is addressed to, when it is addressed to the role
  kind: MessageKind;
  replyTo?: string;
  body: string;
  start?: boolean;
}

/** A delivery the recipient did not confirm. `failed`: it has nothing. `unknown`: it may have the text, so never send it again unasked. */
export class Undelivered extends Error {
  readonly outcome: "failed" | "unknown";
  /** Why the log does not show this message as it went, if it does not. */
  notLogged?: string;
  constructor(outcome: "failed" | "unknown", reason: string, options?: ErrorOptions) { super(reason, options); this.outcome = outcome; }
}

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Stores a message as `sending`, or as `waiting` for the project's next orchestrator. Throws when it cannot, for a
 * caller that must not go on without the row; an ordinary send uses `logged`.
 */
export function record(db: DatabaseSync, message: Message, result: "sending" | "waiting" = "sending") {
  atomically(db, () => {
    db.prepare(`
      INSERT INTO session_messages (id, sent_at, sender, sender_role, recipient, recipient_role, kind, reply_to, body, result, reply_due, is_start)
      VALUES (:id, :now, :from, (SELECT project FROM orchestrators WHERE session = :from), :to,
        coalesce(:role, (SELECT project FROM orchestrators WHERE session = :to)), :kind, :replyTo, :body, :result, :due, :start)
    `).run({ id: message.id, now: Date.now(), from: message.from, to: message.to ?? null, role: message.role ?? null, kind: message.kind,
      replyTo: message.replyTo ?? null, body: message.body, result, due: REPLY_DUE.includes(message.kind) ? 1 : 0, start: message.start ? 1 : 0 });
    if (message.kind === "findings") closeFindings(db);
    if (result === "waiting" || message.kind === "merged") settle(db, message.id);
  });
}

/**
 * Clears `reply_due` on findings sent to an orchestrator, which count like a note: they are closed by handing the work
 * back, and an orchestrator does not. Two kinds stay due. Findings on work that it did hand to their sender, such as
 * another project's orchestrator, until that is merged. And those its session got to fix before it claimed the role,
 * which made them the role's (`adoptOpenMessages`): the project's orchestrator then sent them, and they pass on with the
 * role, or another session did, and they stay due while the one that got them holds it.
 * It goes over all rows, because a mailbox process from before this rule still writes them as due.
 */
function closeFindings(db: DatabaseSync) {
  db.prepare(`
    UPDATE session_messages AS found SET reply_due = 0
    WHERE kind = 'findings' AND reply_due = 1 AND recipient_role IS NOT NULL
      AND (sender_role IS NOT recipient_role OR sender = (SELECT session FROM orchestrators WHERE project = found.recipient_role))
      AND NOT EXISTS (SELECT 1 FROM orchestrators WHERE project = found.recipient_role AND session = found.recipient AND changed_at > found.sent_at)
      AND NOT EXISTS (SELECT 1 FROM session_messages AS work WHERE work.kind = 'hand-back' AND work.seq < found.seq AND work.result <> 'failed'
        AND (work.sender_role = found.recipient_role OR work.sender = found.recipient) AND (work.recipient = found.sender OR work.recipient_role = found.sender_role)
        AND NOT EXISTS (SELECT 1 FROM session_messages AS done WHERE done.kind = 'merged' AND done.seq > work.seq AND done.seq < found.seq
          AND (done.sender = work.recipient OR done.sender_role = work.recipient_role) AND (done.recipient = work.sender OR done.recipient_role = work.sender_role)))
  `).run();
}

/**
 * Clears `reply_due` on what a message deals with, once it reached its recipient or waits for one. `merged` does so when
 * it is recorded, however its delivery ends, because the merge is a fact whether or not its session hears of it:
 * - an answer: the request or question it names as its reply. Work stays due until the next step of the change, so
 *   "Got it" to a hand-back leaves that open;
 * - a hand-back or findings: the message it names, and the other side's earlier brief, hand-backs and findings;
 * - merged, which ends the change: the same, and its own side's.
 * A message is only ever closed from the side it was addressed to, except by merged.
 * A side is the session or, when it was an orchestrator, its role, so a new orchestrator settles what the one before it
 * got or sent.
 */
function settle(db: DatabaseSync, id: string) {
  db.prepare(`
    UPDATE session_messages AS due SET reply_due = 0 FROM session_messages AS now
    WHERE now.id = ? AND due.reply_due = 1 AND due.seq < now.seq AND now.kind IN ('answer', 'hand-back', 'findings', 'merged') AND (
      ((due.recipient = now.sender OR due.recipient_role = now.sender_role) AND ((due.id = now.reply_to AND (now.kind <> 'answer' OR due.kind IN ('request', 'question'))) OR (
        now.kind <> 'answer' AND due.kind IN ('brief', 'hand-back', 'findings')
        AND (due.sender = now.recipient OR due.sender_role = now.recipient_role))))
      OR (now.kind = 'merged' AND due.kind IN ('brief', 'hand-back', 'findings')
        AND (due.sender = now.sender OR due.sender_role = now.sender_role)
        AND (due.recipient = now.recipient OR due.recipient_role = now.recipient_role)))
  `).run(id);
}

/**
 * The kind of a recipient's finished work on message `id`, for a reply its sender could not give a kind: the next step
 * of a change, or an answer to anything else and to what was already dealt with.
 */
export function finishedKind(db: DatabaseSync, id: string): MessageKind {
  const kind = db.prepare("SELECT kind FROM session_messages WHERE id = ? AND reply_due = 1").get(id)?.kind;
  return kind === "brief" || kind === "findings" ? "hand-back" : kind === "hand-back" ? "findings" : "answer";
}

/**
 * Writes how a recorded message's delivery ended. Acceptance always counts, with the session that has it. A failure or
 * doubt counts only while nothing better is known: a started session may have reported itself in the meantime.
 */
function complete(db: DatabaseSync, id: string, end: { recipient?: Address } | Undelivered) {
  atomically(db, () => {
    if (end instanceof Undelivered) {
      db.prepare("UPDATE session_messages SET result = :result, reason = :reason, reply_due = CASE :result WHEN 'failed' THEN 0 ELSE reply_due END WHERE id = :id AND result = 'sending'")
        .run({ id, result: end.outcome, reason: end.message });
    } else {
      db.prepare("UPDATE session_messages SET result = 'accepted', reason = NULL, recipient = coalesce(?, recipient) WHERE id = ?").run(end.recipient ?? null, id);
      settle(db, id);
    }
  });
}

/**
 * Runs `deliver` once for a message already recorded and writes how it ended. Answers what `deliver` did, with
 * `notLogged` when the end could not be written. Throws only Undelivered; a failure `deliver` did not classify counts
 * as `unknown`, because the text may be out.
 */
export async function delivered<T extends { recipient?: Address }>(db: DatabaseSync, id: string, deliver: () => Promise<T>): Promise<T & { notLogged?: string }> {
  const write = (end: { recipient?: Address } | Undelivered) => {
    try { complete(db, id, end); } catch (error) { return { notLogged: reasonOf(error) }; }
  };
  let details: T;
  try { details = await deliver(); }
  catch (error) {
    const undelivered = classified(error);
    undelivered.notLogged = write(undelivered)?.notLogged;
    throw undelivered;
  }
  return { ...details, ...write(details) };
}

/** The start already made for a request, or the one with this ID, unless it failed. `session` once it is known. */
export function findStart(db: DatabaseSync, by: { request: string } | { id: string }): { id: string; session?: Address } | undefined {
  const row = db.prepare(`SELECT id, recipient FROM session_messages WHERE ${"id" in by ? "id" : "reply_to"} = ? AND is_start = 1 AND result <> 'failed'`)
    .get("id" in by ? by.id : by.request);
  return row && { id: String(row.id), session: row.recipient as Address | null ?? undefined };
}

/**
 * Whether `session` is the one that start `id` belongs to. One that reports before its start is confirmed becomes it,
 * which completes the start; `complete` then keeps that unless Claude Code's list names another. Never the session
 * that asked for the start.
 */
export function claimStart(db: DatabaseSync, id: string, session: Address): boolean {
  return !!db.prepare(`
    UPDATE session_messages SET recipient = :session, result = 'accepted', reason = NULL
    WHERE id = :id AND is_start = 1 AND result <> 'failed' AND sender <> :session AND coalesce(recipient, :session) = :session
  `).run({ id, session }).changes;
}

const classified = (error: unknown) => error instanceof Undelivered ? error : new Undelivered("unknown", reasonOf(error), { cause: error });

/**
 * Records `message` and runs `deliver` for it, exactly once whatever happens to the log: a mailbox that cannot be
 * written (`db` is then why it could not be opened) never stops, repeats or changes the delivery. The answer, or the
 * Undelivered it throws, then carries `notLogged` with the reason.
 */
export async function logged<T extends { recipient?: Address }>(db: DatabaseSync | Error, message: Message, deliver: () => Promise<T>): Promise<T & { notLogged?: string }> {
  let notLogged: string;
  try {
    if (db instanceof Error) throw db;
    record(db, message);
    return await delivered(db, message.id, deliver);
  } catch (error) {
    if (error instanceof Undelivered) throw error;
    notLogged = reasonOf(error);
  }
  try { return { ...await deliver(), notLogged }; }
  catch (error) { throw Object.assign(classified(error), { notLogged }); }
}

/** The project whose orchestrator `session` is, if it holds the role. */
export function roleOf(db: DatabaseSync, session: Address): string | undefined {
  return db.prepare("SELECT project FROM orchestrators WHERE session = ?").get(session)?.project as string | undefined;
}

/** Makes the messages to and from `session` that still need a reply those of the role it now holds. */
export function adoptOpenMessages(db: DatabaseSync, session: Address, project: string) {
  db.prepare("UPDATE session_messages SET recipient_role = ? WHERE reply_due = 1 AND recipient = ? AND recipient_role IS NULL").run(project, session);
  db.prepare("UPDATE session_messages SET sender_role = ? WHERE reply_due = 1 AND sender = ? AND sender_role IS NULL").run(project, session);
}

/**
 * Closes a request or question to the orchestrator `session`, or to its role whoever held it, that needs no reply any
 * more. Its sender is told nothing. Work (a brief, hand-back or findings) closes only with its next step, because its
 * sender waits for that. Closing one that is already dealt with changes nothing.
 */
export function closeMessage(db: DatabaseSync, session: Address, id: string) {
  atomically(db, () => {
    const role = roleOf(db, session);
    if (!role) throw new Error("Only an orchestrator can close a message, and this session is not one.");
    const message = db.prepare("SELECT recipient, recipient_role AS recipientRole, kind, result FROM session_messages WHERE id = ?").get(id);
    if (!message) throw new Error("The mailbox has no message with this ID.");
    // The same rule as in openMessages.
    if (message.recipientRole === null ? message.recipient !== session : message.recipientRole !== role)
      throw new Error("This message is to another session or orchestrator, so only that one can deal with it.");
    if (message.kind !== "request" && message.kind !== "question")
      throw new Error(`Only a request or question can be closed, and this is a ${message.kind}. A brief, hand-back or findings closes with its next step: a hand-back, findings or merged.`);
    if (message.result === "waiting") throw new Error("Nobody has read this message yet. Call read_open_messages first.");
    if (db.prepare("UPDATE session_messages SET reply_due = 0 WHERE id = ? AND reply_due = 1").run(id).changes)
      db.prepare("INSERT INTO closed_messages (id, session, closed_at) VALUES (?, ?, ?)").run(id, session, Date.now());
  });
}

const READ_LIMIT = 40_000; // characters of message text in one answer
const UNCONFIRMED = 60_000; // ms after which a message still `sending` counts as unconfirmed

/**
 * What `session` still has to deal with, oldest first: the messages to it that need a reply and, when it is an
 * orchestrator, those to its role, whoever held it. An orchestrator's first page starts with the handover it took over
 * with, each time. A message whose delivery is still under way is left out: it may yet fail and be sent again. One whose
 * delivery was never confirmed is marked `unconfirmed`. Reading a message that waited for the role is its delivery.
 * `after` is the last answer's `nextAfter`, and 0 for the first page.
 */
export function openMessages(db: DatabaseSync, session: Address, after = 0) {
  return atomically(db, () => {
    closeFindings(db);
    const role = roleOf(db, session) ?? null;
    const columns = "m.seq, m.id, m.sender AS \"from\", m.kind, m.sent_at AS sentAt, m.reply_to AS replyTo, m.body, m.result";
    const handover = role && !after
      ? db.prepare(`SELECT ${columns} FROM orchestrators o JOIN session_messages m ON m.id = o.handover WHERE o.project = ?`).get(role) : undefined;
    const due = db.prepare(`
      SELECT ${columns} FROM session_messages m
      WHERE (m.reply_due = 1 OR m.result = 'waiting') AND m.seq > :after AND (m.result <> 'sending' OR m.sent_at <= :settled)
        AND CASE WHEN m.recipient_role IS NULL THEN m.recipient = :session ELSE m.recipient_role = :role END
        AND m.id NOT IN (SELECT handover FROM orchestrators WHERE handover IS NOT NULL)
      ORDER BY m.seq
    `);
    const messages: Record<string, unknown>[] = [];
    let characters = 0, nextAfter = after, hasMore = false;
    const take = (row: Record<string, unknown>) => {
      const { seq, result, replyTo, sentAt, ...message } = row;
      characters += String(row.body).length;
      messages.push({ ...message, sentAt: new Date(Number(sentAt)).toISOString(), ...(replyTo ? { replyTo } : {}),
        ...(result === "sending" || result === "unknown" ? { unconfirmed: true } : {}) });
      if (result === "waiting") db.prepare("UPDATE session_messages SET result = 'accepted', recipient = ? WHERE id = ?").run(session, String(row.id));
    };
    if (handover) take({ ...handover, handover: true });
    for (const row of due.all({ after: nextAfter, session, role, settled: Date.now() - UNCONFIRMED })) {
      // At least one of these on each page, so that the next page starts further on.
      if (nextAfter > after && characters + String(row.body).length > READ_LIMIT) { hasMore = true; break; }
      take(row);
      nextAfter = Number(row.seq);
    }
    return { messages, nextAfter, hasMore };
  });
}

const sessionAddress = z.string().regex(/^((codex|claude|antigravity):[0-9a-fA-F-]{36}|opencode:ses_[0-9A-Za-z]{26})$/)
  .transform((value, context) => {
    const colon = value.indexOf(":");
    try { return addressOf(value.slice(0, colon) as Provider, value.slice(colon + 1)); }
    catch (error) { context.addIssue((error as Error).message); return z.NEVER; }
  })
  .describe("A session as provider:id, such as claude:<uuid>.");
/** A session's own account of its work, with the limits every reader can rely on. */
export const statusInput = z.strictObject({
  purpose: z.string().max(300).optional().describe("What this session is for."),
  done: z.array(z.string().max(120)).max(8).optional().describe("Finished steps."),
  next: z.array(z.string().max(120)).max(8).optional().describe("Steps to come."),
  now: z.string().max(120).optional().describe("The current step."),
  decided: z.array(z.string().max(200)).max(8).optional().describe("What the user decided in this session."),
  feature: z.strictObject({
    name: z.string().min(1).max(120),
    sessions: z.array(sessionAddress).max(3).describe("The other sessions that build this feature."),
    mergesFirst: sessionAddress.optional().describe("The session whose change merges first."),
  }).optional().describe("A feature shared with sessions in other projects."),
  needsProject: z.strictObject({
    project: z.string().min(1).max(300).describe("The project's folder name or full path."),
    why: z.string().min(1).max(300),
  }).optional().describe("Another project that must also change. The coding app asks the user about it, so do not ask the same with ask_user or in a reply."),
  reviewing: z.array(sessionAddress).max(10).optional().describe("Orchestrator only: the sessions whose work it is reviewing now."),
});

/** Replaces what `session` says about itself. */
export function postStatus(db: DatabaseSync, session: Address, status: z.infer<typeof statusInput>) {
  db.prepare("INSERT INTO session_statuses VALUES (?, ?, ?) ON CONFLICT (session) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status")
    .run(session, Date.now(), JSON.stringify(status));
}
