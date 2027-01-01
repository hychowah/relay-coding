// The coding mailbox's record of its sessions, read only: who told whom what, what each session says of itself, what
// the user was asked, which files it showed them, and who coordinates a project. The tables and what they mean are the mailbox's own contract
// (SCHEMA in packages/coding-mailbox/src/message-log.ts), and this file is the app's one reader of it: no other knows a
// column. It never writes, creates or starts anything. All text in it is untrusted; every answer here bounds it.
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { oneLine } from "./agent-shared.ts";
import { agentNames, isConversationId, type Agent } from "./config.ts";
import { watchTranscript } from "./transcripts.ts";
import type { ViewerType } from "./viewer-file.ts";

export { fromSession } from "./agent-shared.ts"; // for the graph, which knows the mailbox only through this file

/**
 * One end of a message: a session as `<agent>:<conversation id>`, or `orchestrator:<project path>` when it was that
 * project's orchestrator, whoever holds the role now, so a handover moves no line. A session that holds a role now is
 * that role in every message it ever sent or got.
 */
export type Side = string;
// A session side: a known agent and a conversation id of its form.
const isSession = (side: string) => {
  const at = side.indexOf(":"), agent = side.slice(0, at);
  return Object.hasOwn(agentNames, agent) && isConversationId(agent as Agent, side.slice(at + 1));
};
const ROLE = "orchestrator:";
export const roleSide = (project: string): Side => ROLE + project;
/** Whether text from the screen has the form of a side. */
export const isSide = (value: unknown): value is Side => typeof value === "string" && value.length <= 4096
  && (isSession(value) || value.startsWith(`${ROLE}/`));

export const MESSAGE_KINDS = ["request", "brief", "hand-back", "findings", "question", "answer", "wait", "merged", "note"] as const;

export interface LoggedMessage {
  seq: number; // the order of the messages
  id: string;
  at: number; // ms
  from: Side;
  to?: Side; // none while the session it starts is not known
  kind: typeof MESSAGE_KINDS[number];
  /** The recipient still has to deal with it: the mailbox's own answer, never worked out again here. */
  replyDue: boolean;
  /** `unconfirmed`: it may have arrived. `waiting`: for the project's next orchestrator. */
  delivery: "sending" | "accepted" | "failed" | "unconfirmed" | "waiting";
  reason?: string; // why it is `failed` or `unconfirmed`
}
/** What a session last said of itself, and when. */
export interface Report { at: number; purpose?: string; now?: string; done: string[]; next: string[]; decided: string[]; reviewing: Side[];
  /** Another project that must change too: `project` in the session's own words, a name or a path, never to be used as either. */
  needsProject?: { project: string; why: string };
  /** A change it builds with sessions of other projects, as it says itself: the others, and which of all merges first. */
  feature?: { name: string; sessions: Side[]; mergesFirst?: Side } }
/** Why the mailbox says nothing, a sentence for the screen. `missing`: there is none. Otherwise it could not be read
    now, so what it holds is not known. */
export interface Unavailable { unavailable: string; missing?: true }
/** A question to the user that its session has not closed. `files`: what the session gave the user to read with it, only where the whole state is read. */
export interface AskedQuestion { id: string; session: Side; at: number; text: string; choices: string[]; files?: ShownFile[] }

/** The longest question, and the longest choice, the app shows; the rest is not read. */
export const QUESTION_SHOWN = 2_000, CHOICE_SHOWN = 200;

const FILE_TYPES = ["pdf", "png", "jpeg", "gif", "webp", "html", "markdown", "text"] as const satisfies ViewerType[];
const fileType = (value: unknown) => FILE_TYPES.find((known) => known === value);
/** A file a session gave the user to read: what its card says. `type` agrees with the bytes. `gone`: why it can no longer be opened. */
export interface ShownFile { id: string; at: number; title: string; name: string; type: typeof FILE_TYPES[number]; size: number; gone?: "expired" | "removed" | "replaced" }

export interface MailboxState {
  messages: LoggedMessage[]; // in order
  reports: Map<Side, Report>; // by session, also for one that holds a role
  questions: AskedQuestion[]; // oldest first
  /** Each project that had an orchestrator, by path, with the session that holds the role now, if one does. */
  orchestrators: Map<string, Side | undefined>;
  /** The sessions that were a project's orchestrator and hold no role now. */
  formerOrchestrators: Set<Side>;
}

/**
 * Who holds a project's orchestrator role, as the mailbox says it. What starts or stops a session rests on this, so what
 * is not known is never told as free. `released`: its last holder gave it up, and only that empties a role. `never`: no
 * session ever held it, or there is no mailbox. `unreadable`: nobody can say now.
 */
export type Role = { kind: "held"; by: Side; since: number } | { kind: "released" | "never" | "unreadable" };

const BUSY_MS = 200; // a write under way makes a read wait this long, then the read says the mailbox is unavailable
const UNCONFIRMED = 60_000; // ms after which a message still `sending` counts as unconfirmed
const BODY = 32_000, REASON = 500, PAIR_SHOWN = 100, QUESTIONS_SHOWN = 500, FILES_SHOWN = 100, QUESTION_FILES_SHOWN = 5;

// How long the user can open a file, as the mailbox's contract says. Its processes delete the copies, and none may be running.
const FILE_OPEN = 24 * 60 * 60 * 1000;
const CAN_OPEN = `(gone_at IS NULL AND (shown_at >= :since OR EXISTS (SELECT 1 FROM user_questions WHERE user_questions.id = question_id AND (closed_at IS NULL OR closed_at >= :since))))`;

const text = (value: unknown, max: number) => typeof value === "string" ? oneLine(value.slice(0, 4 * max), max) : "";
const texts = (value: unknown, count: number, max: number) =>
  (Array.isArray(value) ? value : []).slice(0, count).map((item) => text(item, max)).filter(Boolean);
const parsed = (value: unknown): any => { try { return JSON.parse(String(value)); } catch { return undefined; } };

/** The mailbox in `directory`, its default or the one its processes were given. */
export function mailboxLog(directory: string) {
  const file = join(directory, "mailbox.sqlite");

  /** Runs `query` over the mailbox, opened for this one read, after the checks its own processes make of it. */
  function reading<T>(query: (db: DatabaseSync) => T): T | Unavailable {
    let db: DatabaseSync | undefined;
    try {
      if (!isAbsolute(directory)) return { unavailable: "CODING_MAILBOX_DIR is not an absolute path." };
      const folder = lstatSync(directory, { throwIfNoEntry: false }), found = folder && lstatSync(file, { throwIfNoEntry: false });
      if (!found) return { unavailable: "There is no coding mailbox on this computer yet.", missing: true };
      const own = process.getuid?.();
      if (!folder.isDirectory() || !found.isFile() || found.nlink !== 1 || folder.uid !== own || found.uid !== own || (folder.mode | found.mode) & 0o077)
        return { unavailable: "The coding mailbox is not a private file of this user." };
      db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_MS });
      db.exec("BEGIN"); // every query sees the same moment
      return query(db);
    } catch { return { unavailable: "The coding mailbox could not be read just now." }; }
    finally { db?.close(); }
  }

  function messagesIn(db: DatabaseSync, holders: Map<Side, string>): LoggedMessage[] {
    const side = (session: unknown, role: unknown): Side | undefined => {
      if (typeof role === "string" && isAbsolute(role)) return roleSide(role);
      if (typeof session !== "string" || !isSession(session)) return undefined;
      const project = holders.get(session);
      return project === undefined ? session : roleSide(project);
    };
    const settled = Date.now() - UNCONFIRMED;
    return db.prepare(`SELECT seq, id, sent_at, sender, sender_role, recipient, recipient_role, kind, result, reason, reply_due FROM session_messages ORDER BY seq`).all().flatMap((row): LoggedMessage[] => {
      const from = side(row.sender, row.sender_role), to = side(row.recipient, row.recipient_role), at = Number(row.sent_at);
      const kind = MESSAGE_KINDS.find((known) => known === row.kind);
      if (!from || !kind) return [];
      const delivery = row.result === "unknown" || (row.result === "sending" && at <= settled) ? "unconfirmed"
        : (["sending", "accepted", "failed", "waiting"] as const).find((known) => known === row.result);
      if (!delivery) return [];
      return [{ seq: Number(row.seq), id: String(row.id), at, from, ...(to ? { to } : {}), kind,
        replyDue: row.reply_due === 1, delivery, ...(row.reason ? { reason: text(row.reason, REASON) } : {}) }];
    });
  }

  function withTexts(db: DatabaseSync, messages: LoggedMessage[]) {
    const body = db.prepare(`SELECT substr(body, 1, ${BODY}) AS body FROM session_messages WHERE seq = ?`);
    return { messages: messages.map((message) => ({ ...message, text: String(body.get(message.seq)?.body ?? "") })) };
  }

  function orchestratorsIn(db: DatabaseSync): MailboxState["orchestrators"] {
    return new Map(db.prepare("SELECT project, session FROM orchestrators").all().flatMap((row) => {
      if (typeof row.project !== "string" || !isAbsolute(row.project)) return [];
      return [[row.project, typeof row.session === "string" && isSession(row.session) ? row.session : undefined] as const];
    }));
  }
  const holdersOf = (orchestrators: MailboxState["orchestrators"]) =>
    new Map([...orchestrators].flatMap(([project, session]) => session ? [[session, project] as const] : []));

  // The table is a later addition: a mailbox that no newer process has opened yet lacks it.
  const keepsFiles = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_files'").get();

  const FILE_ROW = `rowid AS seq, id, shown_at, substr(title, 1, 500) AS title, substr(name, 1, 500) AS name, type, size, NOT ${CAN_OPEN} AS is_gone, gone`;
  const shownFile = (row: Record<string, unknown>): ShownFile[] => {
    const type = fileType(row.type), gone = (["removed", "replaced"] as const).find((known) => known === row.gone) ?? "expired";
    return type ? [{ id: String(row.id), at: Number(row.shown_at), title: text(row.title, 120), name: text(row.name, 255), type, size: Number(row.size), ...(row.is_gone ? { gone } : {}) }] : [];
  };
  /** The files given with each open question, by the question's id, in the order given. One that was replaced is left out:
      the newer one has its place on the question. */
  const questionFiles = (db: DatabaseSync) => {
    const files = new Map<string, ShownFile[]>();
    if (keepsFiles(db)) for (const row of db.prepare(`SELECT question_id, ${FILE_ROW} FROM session_files
      WHERE question_id IN (SELECT id FROM user_questions WHERE closed_at IS NULL) AND gone IS NOT 'replaced' ORDER BY shown_at, seq`).all({ since: Date.now() - FILE_OPEN }))
      files.set(String(row.question_id), [...files.get(String(row.question_id)) ?? [], ...shownFile(row)]);
    return files;
  };

  const askedQuestion = (row: Record<string, unknown>): AskedQuestion[] => typeof row.session !== "string" || !isSession(row.session) ? []
    : [{ id: String(row.id), session: row.session, at: Number(row.asked_at), text: String(row.question).trim(), choices: texts(parsed(row.choices), 4, CHOICE_SHOWN) }];
  const OPEN_QUESTIONS = `SELECT id, session, asked_at, substr(question, 1, ${QUESTION_SHOWN}) AS question, choices FROM user_questions WHERE closed_at IS NULL`;

  return {
    /** Everything the mailbox says now, or why it cannot be read, a sentence for the screen. Never throws. */
    read: (): MailboxState | Unavailable => reading((db) => {
      const orchestrators = orchestratorsIn(db);
      const reports = new Map(db.prepare("SELECT session, updated_at, status FROM session_statuses").all().flatMap((row) => {
        const status = parsed(row.status);
        if (typeof row.session !== "string" || !isSession(row.session) || !status || typeof status !== "object") return [];
        const purpose = text(status.purpose, 300), now = text(status.now, 120);
        const project = text(status.needsProject?.project, 300), why = text(status.needsProject?.why, 300);
        const feature = text(status.feature?.name, 120), first = text(status.feature?.mergesFirst, 100);
        const others = texts(status.feature?.sessions, 3, 100).filter((session) => isSession(session) && session !== row.session);
        return [[row.session, { at: Number(row.updated_at), ...(purpose ? { purpose } : {}), ...(now ? { now } : {}),
          done: texts(status.done, 8, 120), next: texts(status.next, 8, 120), decided: texts(status.decided, 8, 200),
          reviewing: texts(status.reviewing, 10, 100).filter((session) => isSession(session)),
          ...(project && why ? { needsProject: { project, why } } : {}),
          ...(feature && others.length ? { feature: { name: feature, sessions: others, ...(first && isSession(first) ? { mergesFirst: first } : {}) } } : {}) }] as const];
      }));
      // The newest ones: the mailbox keeps those the user settled in this app open for good.
      const questions = db.prepare(`${OPEN_QUESTIONS} ORDER BY asked_at DESC, rowid DESC LIMIT ${QUESTIONS_SHOWN}`).all().reverse().flatMap(askedQuestion);
      const files = questionFiles(db);
      for (const question of questions) if (files.has(question.id)) question.files = files.get(question.id)!.slice(0, QUESTION_FILES_SHOWN);
      const holders = holdersOf(orchestrators);
      const formerOrchestrators = new Set(db.prepare(`SELECT DISTINCT sender AS session FROM session_messages WHERE sender_role IS NOT NULL
        UNION SELECT DISTINCT recipient FROM session_messages WHERE recipient_role IS NOT NULL AND recipient IS NOT NULL`).all()
        .map((row) => String(row.session)).filter((session) => !holders.has(session)));
      return { orchestrators, formerOrchestrators, reports, questions, messages: messagesIn(db, holders) };
    }),

    /** Which side sent each claimed message, as the messages here have it: the role its sender held then, when the message is
        here and that session's, else the role the session holds now, else the session itself. Never throws: when the mailbox
        cannot be read, each is the session itself. */
    sidesOf(claims: { session: Side; messageId?: string }[]): Side[] {
      const found = reading((db) => {
        const holders = holdersOf(orchestratorsIn(db)), logged = db.prepare("SELECT sender_role FROM session_messages WHERE id = ? AND sender = ?");
        return claims.map(({ session, messageId }) => {
          const role = messageId && logged.get(messageId, session)?.sender_role, held = holders.get(session);
          return typeof role === "string" && isAbsolute(role) ? roleSide(role) : held !== undefined ? roleSide(held) : session;
        });
      });
      return "unavailable" in found ? claims.map(({ session }) => session) : found;
    },

    /** Who holds `project`'s role now. Never throws. */
    role: (project: string): Role => {
      const found = reading((db): Role => {
        const row = db.prepare("SELECT session, changed_at FROM orchestrators WHERE project = ?").get(project);
        if (!row) return { kind: "never" };
        if (row.session === null) return { kind: "released" };
        return typeof row.session === "string" && isSession(row.session) ? { kind: "held", by: row.session, since: Number(row.changed_at) } : { kind: "unreadable" };
      });
      return "unavailable" in found ? { kind: found.missing ? "never" : "unreadable" } : found;
    },

    /** The question `id`, however old, while its session has not closed it. */
    question: (id: string): AskedQuestion | Unavailable | undefined => reading((db) => db.prepare(`${OPEN_QUESTIONS} AND id = ?`).all(id).flatMap(askedQuestion)[0]),

    /** The newest messages among these sides, oldest first, each with its text (up to 32,000 characters). */
    between: (sides: Side[]): { messages: (LoggedMessage & { text: string })[] } | Unavailable => reading((db) => {
      const among = messagesIn(db, holdersOf(orchestratorsIn(db)))
        .filter(({ from, to }) => to && from !== to && sides.includes(from) && sides.includes(to)).slice(-PAIR_SHOWN);
      return withTexts(db, among);
    }),

    /** The newest files `session` showed the user, oldest first. A mailbox from before files has none. */
    files: (session: Side): ShownFile[] | Unavailable => reading((db) => !keepsFiles(db) ? []
      // Those that can be opened first, so that many gone ones never push one out.
      : db.prepare(`SELECT * FROM (SELECT ${FILE_ROW} FROM session_files
          WHERE session = :session ORDER BY is_gone, shown_at DESC, seq DESC LIMIT ${FILES_SHOWN}) ORDER BY shown_at, seq`).all({ session, since: Date.now() - FILE_OPEN }).flatMap(shownFile)),

    /** The copy of the shown file `id`, a UUID the caller checked: only what the mailbox made and still keeps, else `gone`. */
    async fileBytes(id: string): Promise<{ type: ShownFile["type"]; bytes: Buffer<ArrayBuffer> } | { gone: true } | Unavailable> {
      const found = reading((db) => {
        const row = keepsFiles(db) ? db.prepare(`SELECT type, size FROM session_files WHERE id = :id AND ${CAN_OPEN}`).get({ id, since: Date.now() - FILE_OPEN }) : undefined;
        return { type: fileType(row?.type), size: row?.size };
      });
      if ("unavailable" in found) return found.missing ? { gone: true } : found;
      const folder = join(directory, "files"), own = process.getuid?.();
      try {
        const place = lstatSync(folder);
        if (!found.type || !place.isDirectory() || place.uid !== own || place.mode & 0o077) return { gone: true };
        const file = await open(join(folder, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const copy = await file.stat();
          if (!copy.isFile() || copy.nlink !== 1 || copy.uid !== own || copy.mode & 0o077 || copy.size !== found.size) return { gone: true };
          const bytes = Buffer.alloc(copy.size);
          const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
          return bytesRead === copy.size ? { type: found.type, bytes } : { gone: true };
        } finally { await file.close(); }
      } catch { return { gone: true }; }
    },

    /** Calls `onChange` once it watches and after each write to the mailbox, also one created later, until the stop. */
    watch: (onChange: () => void): Promise<() => void> => watchTranscript(async () => file, onChange),
  };
}
export type MailboxLog = ReturnType<typeof mailboxLog>;
