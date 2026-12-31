import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { STEPS, type OrchestratorChoices, type Step, type Takeover } from "./orchestrator.ts";
import { HOWS, SENDS, type AskRecord } from "./project-asks.ts";
import { placeOf } from "./devices.ts";
import { USUAL, type AssistantRecord } from "./assistant.ts";
import { NO_NOTES } from "./assistant-notes.ts";
import type { Side } from "./mailbox-log.ts";
import type { VisitRecord } from "./visits.ts";
import { AGENTS, isOrchestratorAgent, type Agent, type SessionSettings, type Target } from "./config.ts";

export type Status = "draft" | "starting" | "started" | "discarded" | "failed";

export interface Draft {
  id: string;
  targetId: string;
  agent: Agent;
  title: string;
  request: string;
  status: Status;
  createdAt: string;
  startedAt?: string;
  conversationId?: string; // the started conversation: Claude Code's session id, Codex's thread id or agy's session id
  reason?: string;
}

export const unknownOutcome = "a session may or may not have been created. Check the sessions before asking for this again";

/** Drafts in one small JSON file. Writes are synchronous so a status change is saved before any await. */
export class DraftStore {
  private readonly file: string;
  private readonly drafts = new Map<string, Draft>();

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "drafts.json");
    if (existsSync(this.file)) {
      for (const draft of JSON.parse(readFileSync(this.file, "utf8")) as Draft[]) {
        // A stop between the create call and its answer leaves the outcome unknown.
        if (draft.status === "starting")
          Object.assign(draft, { status: "failed", reason: `The coding app stopped while starting, so ${unknownOutcome}.` });
        this.drafts.set(draft.id, draft);
      }
    }
  }

  get(id: string) { return this.drafts.get(id); }

  create(fields: Pick<Draft, "targetId" | "agent" | "title" | "request">): Draft {
    const draft: Draft = { id: randomUUID(), ...fields, status: "draft", createdAt: new Date().toISOString() };
    this.drafts.set(draft.id, draft);
    this.save();
    return draft;
  }

  update(draft: Draft, fields: Partial<Draft>) {
    Object.assign(draft, fields);
    this.save();
  }

  private save() { save(this.file, [...this.drafts.values()]); }
}

function save(file: string, value: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 1), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

/** A conversation's device and its folder there (docs/remote-devices.md). */
export interface DeviceBinding { device: string; folder: string }

/**
 * The device each Codex conversation this app started on another device runs on, and its folder there, by Codex's
 * thread id. Codex's rollouts record the folder but not the device, so this file is what keeps a conversation on its
 * device across reloads, restarts and resumes. A binding is written before the conversation's first message and never
 * changed or removed; a conversation without one is this computer's.
 */
export class DeviceBindings {
  private readonly file: string;
  private bindings: Record<string, DeviceBinding>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "remote-conversations.json");
    this.bindings = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(id: string): DeviceBinding | undefined { return Object.hasOwn(this.bindings, id) ? this.bindings[id] : undefined; }

  /** Binds a new conversation; a conversation already bound elsewhere is refused. Saved before it returns. */
  bind(id: string, binding: DeviceBinding) {
    const known = this.get(id);
    if (known) {
      if (known.device === binding.device && known.folder === binding.folder) return;
      throw new Error("This conversation already runs on another device");
    }
    const bindings = { ...this.bindings, [id]: { device: binding.device, folder: binding.folder } };
    save(this.file, bindings);
    this.bindings = bindings;
  }
}

/** The sidebar's app-wide inactivity period and the last explicit choice for each conversation.
    A finish belongs to a particular message. A restore starts a fresh period of inactivity. */
type SessionChoice = { at: number; finishedAtByte?: number };
export class SessionCleanup {
  private readonly file: string;
  private state: { days: number | null; choices: Record<string, SessionChoice> };

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "session-cleanup.json");
    this.state = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : { days: null, choices: {} };
  }

  get days() { return this.state.days; }
  choice(agent: Agent, id: string): SessionChoice | undefined { return this.state.choices[`${agent}:${id}`]; }

  /** Since when the conversation counts as inactive: its last write, or the user's later choice about it. */
  restsSince(agent: Agent, id: string, lastWriteAt: number) { return Math.max(lastWriteAt, this.choice(agent, id)?.at ?? 0); }

  /** From when automatic cleanup finishes the conversation, while it is at rest: never while cleanup is off or
      for a pinned one. */
  finishesAt(agent: Agent, id: string, lastWriteAt: number, pinned: boolean) {
    return this.days === null || pinned ? Infinity : this.restsSince(agent, id, lastWriteAt) + this.days * 86_400_000;
  }

  setDays(days: number | null) { this.update({ ...this.state, days }); }
  set(agent: Agent, id: string, finishedAtByte?: number) {
    const choices = { ...this.state.choices, [`${agent}:${id}`]: { at: Date.now(), finishedAtByte } };
    this.update({ ...this.state, choices });
  }

  private update(state: typeof this.state) {
    save(this.file, state);
    this.state = state;
  }
}

/** The sidebar's pins, by conversation. */
export class ConversationPins {
  private readonly file: string;
  private keys: Set<string>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "conversation-pins.json");
    this.keys = new Set(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : []);
  }

  has(agent: Agent, id: string) { return this.keys.has(`${agent}:${id}`); }

  set(agent: Agent, id: string, pinned: boolean) {
    const key = `${agent}:${id}`;
    if (this.keys.has(key) === pinned) return;
    const keys = new Set(this.keys);
    if (pinned) keys.add(key);
    else keys.delete(key);
    save(this.file, [...keys]);
    this.keys = keys;
  }
}

/** One text value per conversation, keyed by agent and transcript id, in one JSON file. */
class ConversationValues {
  private readonly file: string;
  private values: Record<string, string>;

  constructor(dataDir: string, name: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, name);
    this.values = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(agent: Agent, id: string): string | undefined { return this.values[`${agent}:${id}`]; }

  set(agent: Agent, id: string, value: string) {
    const values = { ...this.values, [`${agent}:${id}`]: value };
    save(this.file, values);
    this.values = values;
  }
}

/** Suggestions stay separate so neither a late result nor a restart can override a rename. */
export class CodexTitles extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "codex-titles.json"); }
}

/** Screen names for conversations. */
export class ConversationNames extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "conversation-names.json"); }
}

/** For a conversation, what it asked when the user chose Not waiting: the call id of a Codex question,
    or the reply that asks (`replyQuestion`). */
export class DismissedQuestions extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "dismissed-questions.json"); }
}

/** For a Claude Code conversation, the reply Claude Code itself last said asks the user (`replyQuestion`), which its list
    no longer says once the process has exited. */
export class ClaudeAsked extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "claude-asked.json"); }
}

/** The Codex conversations of the page assistant, each with its folder: they run without tools, in an app-server of their
    own only (codex-sealed.ts). */
export class SealedCodexConversations extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "assistant-codex.json"); }
}

/** For a conversation another app of the user's started (`Target.startApps`), that app's name: what it may stop. */
export class AppStarts extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "app-starts.json"); }
}

/** How far a change is, by the messages between it and its project's orchestrator (session-graph.ts). */
export type Stage = "building" | "handed-back" | "in-review" | "fixing-findings" | "merged";
/** What the mailbox's messages said of a session, kept because the mailbox drops them after 30 days: its project and
    how far its change was, when it was last merged (`at`), and whether it was an orchestrator (`led`). `resumedAt`: when
    new work first came after a merge, the user's own prompt or a brief; it counts while it is later than `at`. A
    file that cannot be read counts as empty: the messages of the last 30 days say most of it again. */
export interface ChangeRecord { project?: string; stage?: Exclude<Stage, "in-review">; at?: number; resumedAt?: number; led?: true }
export class ChangeRecords {
  private readonly file: string;
  private records: Record<string, ChangeRecord> = {};

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "graph-changes.json");
    try { this.records = JSON.parse(readFileSync(this.file, "utf8")) ?? {}; } catch { /* No file, or one that cannot be read. */ }
  }

  get(session: string): ChangeRecord | undefined { return Object.hasOwn(this.records, session) ? this.records[session] : undefined; }

  /** Keeps what `records` say, by session, and writes only when that is new. */
  keep(records: Map<string, ChangeRecord>) {
    const fresh = [...records].filter(([session, record]) => !isDeepStrictEqual(this.get(session), record));
    if (!fresh.length) return;
    const next = { ...this.records, ...Object.fromEntries(fresh) };
    save(this.file, next);
    this.records = next;
  }
}

/** What this app keeps of one project's orchestrator (orchestrator.ts): the choices a new one starts with, whether it is
    handed over by itself, the takeover under way, the last one that ended well, and the session automatic leaves alone. */
export interface OrchestratorRecord { choices?: OrchestratorChoices; auto?: true; takeover?: Takeover; previous?: { by: string; of: string }; declined?: string }
/** The orchestrators' records by project path. A takeover under way may already have started a session, so a file that is
    there but cannot be read, or holds something else, is not taken for empty: `unreadable` is then set, and nothing is saved over it. */
export class OrchestratorStore {
  private readonly file: string;
  private records: Record<string, OrchestratorRecord> = {};
  readonly unreadable: boolean = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "orchestrators.json");
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
      const text = (value: unknown) => typeof value === "string", textOrNone = (value: unknown) => value === undefined || text(value);
      const takeover = (value: unknown) => value === undefined || (plain(value) && text(value.id) && Number.isSafeInteger(value.rev) && Number.isFinite(value.at)
        && STEPS.includes(value.step as Step) && (value.by === "user" || value.by === "auto") && textOrNone(value.from) && textOrNone(value.session));
      const choices = (value: unknown) => value === undefined || (plain(value) && isOrchestratorAgent(value.agent) && text(value.permissionMode) && text(value.message) && textOrNone(value.model) && textOrNone(value.effort));
      if (!plain(saved) || !Object.values(saved).every((record) => plain(record) && takeover(record.takeover) && choices(record.choices))) throw new Error("Not the orchestrators' records.");
      this.records = saved as Record<string, OrchestratorRecord>;
    } catch { this.unreadable = true; }
  }

  get projects(): string[] { return Object.keys(this.records); }
  get(project: string): OrchestratorRecord { return Object.hasOwn(this.records, project) ? this.records[project] : {}; }

  /** Changes some of a project's record; an undefined field goes. Saved before it returns, and with nothing changed when it throws. */
  set(project: string, fields: Partial<OrchestratorRecord>) {
    if (this.unreadable) throw new Error("orchestrators.json could not be read");
    const records = { ...this.records, [project]: { ...this.get(project), ...fields } };
    save(this.file, records);
    this.records = JSON.parse(JSON.stringify(records));
  }
}

/** What the user chose for a session in the graph: `later`, off their list until the next day, or `closed`, no longer
    counted and gone from the graph at most 12 hours later. `replyRevision` is the
    session's latest reply when they chose, so a newer one ends the choice (session-graph.ts). */
export interface GraphChoice { choice: "later" | "closed"; at: number; replyRevision: number }
export class GraphChoices {
  private readonly file: string;
  private choices: Record<string, GraphChoice>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "graph-choices.json");
    this.choices = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(agent: Agent, id: string): GraphChoice | undefined { return this.choices[`${agent}:${id}`]; }

  set(agent: Agent, id: string, choice: GraphChoice) {
    const choices = { ...this.choices, [`${agent}:${id}`]: choice };
    save(this.file, choices);
    this.choices = choices;
  }
}

/** After how many hours without a message a session at rest leaves the graph (session-graph.ts, by which an orchestrator alone can rest sooner). At most as long as the
    mailbox keeps its messages. A file that cannot be read, or says anything else, counts as the default. */
export class GraphHideAfter {
  static readonly MOST = 30 * 24;
  static valid(hours: unknown): hours is number { return Number.isSafeInteger(hours) && (hours as number) >= 1 && (hours as number) <= GraphHideAfter.MOST; }
  private readonly file: string;
  private saved = 24;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "graph-hide-after.json");
    try {
      const hours: unknown = JSON.parse(readFileSync(this.file, "utf8"))?.hours;
      if (GraphHideAfter.valid(hours)) this.saved = hours;
    } catch { /* No file, or one that cannot be read. */ }
  }

  get hours() { return this.saved; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(hours: number) {
    save(this.file, { hours });
    this.saved = hours;
  }
}

/** When the user was last here and their latest absence (visits.ts). A file that cannot be read, or holds something else,
    counts as none: the next visit begins afresh. */
export class VisitStore {
  private readonly file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "visits.json");
  }

  read(): VisitRecord {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")), absence = saved?.absence;
      const named = (value: any) => value === undefined || (typeof value?.conversation?.agent === "string" && typeof value.conversation.id === "string");
      if (Number.isFinite(saved?.seenAt) && named(saved.last) && (absence === undefined || (typeof absence?.id === "string" && Number.isFinite(absence.from) && Number.isFinite(absence.to)
        && named(absence.last) && (absence.happened === undefined || (Array.isArray(absence.happened?.changed) && absence.happened.changed.every(named) && named(absence.happened.left)))))) return saved;
    } catch { /* No file, or one that cannot be read. */ }
    return {};
  }

  save(record: VisitRecord) { save(this.file, record); }
}

/** A record from before the assistant kept notes (2026-12): its choices, its session and what the user dismissed stay.
    What it found goes, and the first check tells it everything. Nobody had chosen a model where none is saved. */
function fromFindings({ check: _, last: _last, covered: _covered, answer: _answer, settings, ...rest }: any): AssistantRecord {
  return { ...rest, ...(settings ? { settings: { ...settings, ...(settings.agent === USUAL.agent && !settings.model ? { model: USUAL.model } : {}) } } : {}), notes: NO_NOTES };
}

/** The page assistant's one record (assistant.ts). While its file exists and cannot be read, nobody knows whether a check
    or a start is under way, so nothing is written and nothing runs. */
export class AssistantStore {
  private readonly file: string;
  private record: AssistantRecord = { notes: NO_NOTES };
  readonly unreadable: boolean = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "assistant.json");
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")), { on, settings, session, check, notes, last, dismissed, turns } = saved;
      const named = (value: any) => value === undefined || (typeof value?.agent === "string" && typeof value.id === "string"), table = (value: any) => !!value && typeof value === "object" && !Array.isArray(value);
      if ((on !== undefined && typeof on !== "boolean") || (settings !== undefined && (typeof settings?.agent !== "string" || !Number.isSafeInteger(settings.minutes))) || !named(session)
        || (check !== undefined && typeof check?.id !== "string") || (dismissed !== undefined && !Array.isArray(dismissed)) || (session?.told !== undefined && !Array.isArray(session.told))
        || (turns !== undefined && !(Array.isArray(turns) && turns.every((turn) => typeof turn?.id === "string" && Array.isArray(turn.told))))) throw new Error("Not the assistant's record.");
      if (notes === undefined) { this.record = fromFindings(saved); return; }
      if (![notes?.projects, notes?.sessions, notes?.explained].every(table) || !Array.isArray(notes.found) || (last !== undefined && !Number.isFinite(last))
        || (check !== undefined && !["sessions", "projects", "decisions", "sources"].every((part) => Array.isArray(check.carried?.[part])))) throw new Error("Not the assistant's record.");
      this.record = saved;
    } catch { this.unreadable = true; }
  }

  read(): AssistantRecord { return this.record; }

  /** Saved before it returns, and with nothing changed when it throws. */
  save(record: AssistantRecord) {
    if (this.unreadable) throw new Error("assistant.json could not be read");
    save(this.file, record);
    this.record = record;
  }
}

/** The projects the user hides from the graph (session-graph.ts), by main worktree's folder or place key: only what is
    drawn, and what the page assistant is told of, apart from the menu's hidden targets. While the file exists and cannot
    be read, or says anything else, the graph draws all, nothing is saved over it, and the assistant sends nothing. */
export class GraphHidden {
  /** Whether it has the form of a project; one no workspace lists any more can still be hidden or shown again. */
  static valid(project: unknown): project is string {
    return typeof project === "string" && project.length <= 4096 && !/[\x00-\x1f]/.test(project) && placeOf(project).folder.startsWith("/");
  }
  private readonly file: string;
  private saved: ReadonlySet<string> = new Set();
  private damaged = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "graph-hidden.json");
    this.load();
  }

  private load() {
    this.damaged = false;
    if (!existsSync(this.file)) return;
    try {
      const projects: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(projects) || !projects.every(GraphHidden.valid)) throw new Error("Not a list of projects.");
      this.saved = new Set(projects);
    } catch { this.damaged = true; }
  }

  /** Why nobody knows what is hidden, a phrase, or nothing. It looks again, so a repaired or removed file counts at once. */
  get unreadable(): string | undefined {
    if (this.damaged) this.load();
    return this.damaged ? "The list of hidden workspaces could not be read. Repair or remove graph-hidden.json in this app’s data folder" : undefined;
  }

  get projects() { return this.saved; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(project: string, hidden: boolean) {
    if (this.unreadable) throw new Error(this.unreadable);
    if (this.saved.has(project) === hidden) return;
    const projects = new Set(this.saved);
    if (hidden) projects.add(project);
    else projects.delete(project);
    save(this.file, [...projects]);
    this.saved = projects;
  }
}

/** The mailbox's questions to the user that they answered or dismissed here, by the mailbox's own question id. The
    mailbox itself is never written, so only this says a question its session has not closed is dealt with. */
export class SettledQuestions {
  private readonly file: string;
  private ids: Set<string>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "settled-questions.json");
    this.ids = new Set(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : []);
  }

  has(id: string) { return this.ids.has(id); }

  /** The user dismissed these. Throws, with nothing changed, when that cannot be saved. */
  add(...ids: string[]) { this.change(new Set([...this.ids, ...ids])); }
  /** The user took their dismissal back. Throws as `add` does. */
  remove(...ids: string[]) { this.change(new Set([...this.ids].filter((id) => !ids.includes(id)))); }
  private change(ids: Set<string>) {
    if (ids.size === this.ids.size) return;
    save(this.file, [...ids]);
    this.ids = ids;
  }

  /** The session has the user's answer, which no failed save undoes: it counts from now on, else a second press would
      send it again. The next save writes it too. */
  addDelivered(id: string) {
    this.ids = new Set([...this.ids, id]);
    try { save(this.file, [...this.ids]); } catch { console.warn("A question was answered but that could not be saved."); }
  }
}

/** What the user put off or dismissed in For you (for-you.ts), by a decision's id, where no other record keeps it, and whether a new one shows on the graph. A file
    that cannot be read, or holds something else, counts as none: what was put off or dismissed shows again. */
export class ForYouChoices {
  private static readonly KEPT = 500;
  private readonly file: string;
  /** When each was put off. */
  later: ReadonlyMap<string, number> = new Map();
  dismissed: ReadonlySet<string> = new Set();
  /** Whether a new decision shows on the graph by itself. */
  tells = true;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "for-you.json");
    try {
      const { later, dismissed, tells } = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(dismissed) || !dismissed.every((id) => typeof id === "string") || !Object.values(later).every(Number.isFinite)) return;
      this.later = new Map(Object.entries(later as Record<string, number>));
      this.dismissed = new Set(dismissed);
      this.tells = tells !== false;
    } catch { /* No file, or one that cannot be read. */ }
  }

  /** Throws, with nothing changed, when it cannot be saved; so do the others. `listed`: what is in the list now, because what left it needs no place there. */
  putOff(id: string, listed: string[]) { this.save(new Map([...[...this.later].filter(([other]) => other !== id && listed.includes(other)), [id, Date.now()]]), this.dismissed); }
  dismiss(id: string) { this.save(this.later, new Set([...this.dismissed, id].slice(-ForYouChoices.KEPT))); }
  tell(tells: boolean) { this.save(this.later, this.dismissed, tells); }
  private save(later: ReadonlyMap<string, number>, dismissed: ReadonlySet<string>, tells = this.tells) {
    save(this.file, { later: Object.fromEntries(later), dismissed: [...dismissed], tells });
    this.tells = tells;
    this.later = later;
    this.dismissed = dismissed;
  }
}

/** The asks of another project (project-asks.ts), by id. A finished one stays, so that the same need never asks again. A
    message of one may be out, so a file that is there but cannot be read, or holds something else, is not taken for empty:
    nothing is then saved, and so nothing sent. */
export class ProjectAsks {
  private readonly file: string;
  private readonly records = new Map<string, AskRecord>();
  private readonly unreadable: boolean = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "project-asks.json");
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as AskRecord[];
      if (!Array.isArray(saved) || !saved.every((record) => [record?.id, record.session, record.named, record.why, record.requestId].every((value) => typeof value === "string")
        && SENDS.includes(record.step) && HOWS.includes(record.how) && Number.isSafeInteger(record.rev))) throw new Error("Not the asks.");
      // A stop of the app while a message was out, or in its queue, leaves the outcome unknown.
      for (const record of saved) this.records.set(record.id, ["sending", "queued"].includes(record.how) ? { ...record, how: "unconfirmed", rev: record.rev + 1, reason: "The coding app stopped before it knew" } : record);
    } catch { this.unreadable = true; }
  }

  all(): AskRecord[] { return [...this.records.values()]; }
  get(id: string) { return this.records.get(id); }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(record: AskRecord) {
    if (this.unreadable) throw new Error("project-asks.json could not be read");
    save(this.file, [...new Map(this.records).set(record.id, record).values()]);
    this.records.set(record.id, record);
  }

  /** What became of a message that went, which no failed save undoes: it counts from now on, else a press would send it
      again. The next save writes it too. */
  keep(record: AskRecord) {
    this.records.set(record.id, record);
    try { this.set(record); } catch { console.warn("How far an ask of another project is could not be saved."); }
  }
}

/** One try to send the user's words (one-receiver.ts): the session they are for (`meant`), who gets them (`to`), and when.
    `words` and `decision` are hashes, and gone once the words arrived. */
export interface MessageTry { requestId: string; meant: Side; to: Side; at: number; words?: string[]; decision?: string }
/** The tries that may have arrived or did. A message may be out, so a file that is there but cannot be read, or holds
    something else, is not taken for empty: `unreadable` is then true, nothing is saved over it, and so nothing sent. */
export class MessageTries {
  private readonly file: string;
  private tries: readonly MessageTry[] = [];
  private damaged = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "message-tries.json");
    this.load();
  }

  private load() {
    this.damaged = false;
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as MessageTry[], text = (value: unknown) => typeof value === "string";
      if (!Array.isArray(saved) || !saved.every((one) => [one?.requestId, one?.meant, one?.to].every(text) && Number.isFinite(one.at)
        && (one.words === undefined || (Array.isArray(one.words) && one.words.length > 0 && one.words.every(text))) && (one.decision === undefined || text(one.decision)))) throw new Error("Not the tries.");
      this.tries = saved;
    } catch { this.damaged = true; }
  }

  /** It looks again, so a repaired or removed file counts at once. */
  get unreadable() {
    if (this.damaged) this.load();
    return this.damaged;
  }

  all() { return this.tries; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(tries: readonly MessageTry[]) {
    if (this.damaged) throw new Error("message-tries.json could not be read"); // without a look, whose tries these would replace
    save(this.file, tries);
    this.tries = tries;
  }

  /** What became of a try that went, which no failed save undoes. The next save writes it too. */
  keep(tries: readonly MessageTry[]) {
    this.tries = tries;
    try { this.set(tries); } catch { console.warn("What became of a message could not be saved."); }
  }
}

/** The optional Codex follow-up questions the user dismissed, by conversation and Codex's own question id. */
export class DismissedFollowUps {
  private readonly file: string;
  private keys: Set<string>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "dismissed-follow-ups.json");
    this.keys = new Set(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : []);
  }

  has(id: string, question: string) { return this.keys.has(JSON.stringify([id, question])); }

  add(id: string, question: string) {
    const key = JSON.stringify([id, question]);
    if (this.keys.has(key)) return;
    save(this.file, [...this.keys, key]);
    this.keys = new Set([...this.keys, key]);
  }
}

type LastModel = Pick<SessionSettings, "model" | "effort">;

/**
 * The model and effort of each agent's last session started from the + or report form, for every workspace and device.
 * A missing model or effort means the user started with Default. Values are as the form names them and may no longer be
 * offered; the form decides what it can still show. This is a convenience: a file that cannot be read counts as empty,
 * and a failed save keeps the value in memory, so neither stops the server or a start.
 */
export class LastModels {
  private readonly file: string;
  private last: Partial<Record<Agent, LastModel>> = {};

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "last-models.json");
    try { this.last = JSON.parse(readFileSync(this.file, "utf8")) ?? {}; } catch { /* No file, or one that cannot be read. */ }
  }

  get(agent: Agent): LastModel { return this.last[agent] ?? {}; }

  set(agent: Agent, { model, effort }: LastModel) {
    this.last = { ...this.last, [agent]: { model, effort } };
    try { save(this.file, this.last); } catch { /* The next start saves again. */ }
  }
}

/** The last message this app sent to an OpenCode conversation: the screen's request, the message's id in OpenCode, and the
    run of the server that got it, and when (ms). `open`: not known yet; `nothing`: OpenCode has nothing of it. `passed`:
    the ones before it, which later messages went past, each as it stood then (without `state`, open). `arrived`: the message id of the last
    earlier one that did. */
export interface OpencodeSend { requestId: string; messageId: string; server: string; at: number; state: "open" | "sent" | "nothing"; passed?: { requestId: string; messageId: string; state?: "open" | "sent" | "nothing" }[]; arrived?: string }

/** The last send of each OpenCode conversation, saved before it goes out, so that no restart of this app sends it twice. */
export class OpencodeSends {
  private static readonly KEPT = 64; // settled ones, for a second press
  private readonly file: string;
  private sends: Record<string, OpencodeSend>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "opencode-sends.json");
    this.sends = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(id: string): OpencodeSend | undefined { return this.sends[id]; }
  /** Whether it is still open for a message sent after `since` (ms) what became of it. */
  open(since: number): boolean { return Object.values(this.sends).some(({ state, at }) => state === "open" && at > since); }

  set(id: string, send: OpencodeSend) {
    const { [id]: _, ...others } = this.sends, settled = Object.keys(others).filter((key) => others[key]!.state !== "open");
    for (const key of settled.slice(0, Math.max(0, settled.length - OpencodeSends.KEPT))) delete others[key];
    const sends = { ...others, [id]: send };
    save(this.file, sends);
    this.sends = sends;
  }
}

/** What a message in an OpenCode conversation runs with. `model` is "provider/model"; without an effort the model's default. */
export interface OpencodeSettings { model?: string; effort?: string; mode: "own-rules" | "plan" | "ask-first" }
/** The user's choice for a conversation's next message, made at `at` (ms): `want`, over what the session had then. `dropped`:
    another program changed the session since, which stays true when it changes back. `stuck`: no choice, but a message
    that should have left Ask first and did not. */
export interface OpencodeChoice { at: number; over: OpencodeSettings; want: OpencodeSettings; dropped?: true; stuck?: true }

/** The choices that still wait for their message, saved before the screen shows them, so that a restart loses no Ask first. */
export class OpencodeChoices {
  private readonly file: string;
  private choices: Record<string, OpencodeChoice>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "opencode-choices.json");
    this.choices = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(id: string): OpencodeChoice | undefined { return this.choices[id]; }

  /** Without a choice, forgets it. */
  set(id: string, choice?: OpencodeChoice) {
    const { [id]: last, ...others } = this.choices;
    if (!last && !choice) return;
    const choices = choice ? { ...others, [id]: choice } : others;
    save(this.file, choices);
    this.choices = choices;
  }
}

/** What waits for one OpenCode conversation, oldest first: messages other sessions sent it through the coding mailbox.
    `from`: the sender, as `provider:id`. `stopped` (`at` in ms): nothing goes out until the user says so, for `reason`;
    `about`: the message it is about, and with `look` that one may have arrived. */
export interface OpencodeWaiting { queued: { messageId: string; from: string; text: string }[]; stopped?: { reason: string; at: number; about?: string; look?: true } }

/** Those messages, saved before they go out and removed with their text once it is known what became of them. */
export class OpencodeQueued {
  private readonly file: string;
  private queues: Record<string, OpencodeWaiting>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "opencode-queued.json");
    this.queues = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  ids(): string[] { return Object.keys(this.queues); }
  get(id: string): OpencodeWaiting | undefined { return this.queues[id]; }

  /** Without a queue, forgets the conversation. */
  set(id: string, queue?: OpencodeWaiting) {
    const { [id]: _, ...others } = this.queues, queues = queue ? { ...others, [id]: queue } : others;
    save(this.file, queues);
    this.queues = queues;
  }
}

/** One Antigravity conversation's run record: its mode and model, when this app's process for it started, and when the
    last one ended (ms). */
export interface AntigravityRun { mode?: string; model?: string; processSince?: number; endedAt?: number }

/**
 * What this app records of each Antigravity conversation it runs: the mode and the model it runs in (agy keeps no
 * record of Always proceed; the model is the one the user chose on this screen), and since when a process of this
 * app's runs it (`processSince`, cleared when that process ends). On load, a mark left by a process that a service
 * restart ended becomes that conversation's `endedAt`. Writes are synchronous.
 */
export class AntigravityRuns {
  private readonly file: string;
  private runs: Record<string, AntigravityRun>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "antigravity-runs.json");
    this.runs = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
    const now = Date.now(), left = Object.entries(this.runs).filter(([, run]) => run.processSince !== undefined);
    // The process ended at or before this load, so a status agy wrote while it ran predates `endedAt`.
    if (left.length) this.save(Object.fromEntries(Object.entries(this.runs).map(([id, { processSince, ...run }]) =>
      [id, processSince === undefined ? run : { ...run, endedAt: now }])));
  }

  get(id: string): AntigravityRun | undefined { return this.runs[id]; }

  setMode(id: string, mode: string) { this.update(id, { mode }); }

  setModel(id: string, model: string) { this.update(id, { model }); }

  /** This app no longer chooses the conversation's model. */
  clearModel(id: string) {
    const { model, ...run } = this.runs[id] ?? {};
    this.save({ ...this.runs, [id]: run });
  }

  /** A process of this app's runs the conversation from `at`. */
  started(id: string, at: number) { this.update(id, { processSince: at }); }

  /** This app's process for the conversation ended at `at`. */
  ended(id: string, at: number) {
    const { processSince, ...run } = this.runs[id] ?? {};
    this.save({ ...this.runs, [id]: { ...run, endedAt: at } });
  }

  private update(id: string, fields: AntigravityRun) { this.save({ ...this.runs, [id]: { ...this.runs[id], ...fields } }); }

  private save(runs: Record<string, AntigravityRun>) {
    save(this.file, runs);
    this.runs = runs;
  }
}

/** One kept reading: when it was read (epoch ms) and what was read, unchecked. */
export interface KeptReading { at: number; value: unknown }
const KEPT_BYTES = 256 * 1024;

/**
 * The last good model list agy gave (antigravity-models.ts checks what it saves and what it reads back), with when it
 * was read, in one small JSON file, so that after a restart the screen answers at once. It holds only what the screen
 * shows; nothing of any conversation. A file that is missing, over 256 KiB or cannot be parsed is ignored, as is an
 * entry without a time, and any other key (such as the `usage` reading files before the usage log held) is left out of
 * the next save; an entry its reader rejects is left out of the next save too. Writes are synchronous and atomic; one
 * that fails leaves the file as it was and keeps the new list in memory.
 */
export class AntigravityKept {
  private readonly file: string;
  private kept: { models?: KeptReading } = {};

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "antigravity-kept.json");
    try {
      if (statSync(this.file).size > KEPT_BYTES) return;
      const entry = JSON.parse(readFileSync(this.file, "utf8"))?.models;
      if (typeof entry?.at === "number" && Number.isFinite(entry.at) && entry.value !== undefined) this.kept = { models: { at: entry.at, value: entry.value } };
    } catch { /* No file, or one that cannot be read: nothing is kept. */ }
  }

  get(): KeptReading | undefined { return this.kept.models; }

  /** Forgets the list its reader would not use, so that the next save leaves it out. */
  drop() { this.kept = {}; }

  set(value: unknown, at = Date.now()) {
    this.kept = { models: { at, value } };
    try { save(this.file, this.kept); } catch { /* The next good read saves again. */ }
  }
}

const LOG_TAIL = 4 * 1024 * 1024; // bytes of the usage log read back, from its end

/**
 * Every good account usage reading this server made, as JSON lines in usage-log.jsonl in the data folder (0o600), kept
 * for good so that a later graph can read the history. usage.ts writes the rows and checks what it reads back; this
 * class knows only each row's time (`at`, epoch ms). Appends are synchronous, and one that fails is skipped (the
 * history in memory is unaffected). A line cut short by a crash is skipped on reading, and the next append starts on a
 * new line.
 */
export class UsageLog {
  private readonly file: string;
  private newLine = false; // whether the file ends without a newline, so the next append must start one

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "usage-log.jsonl");
    try {
      const last = this.tail(1);
      this.newLine = last.text !== "" && last.text !== "\n";
    } catch { /* No file yet. */ }
  }

  /** Appends the rows of one reading. */
  append(rows: { at: number }[]) {
    if (!rows.length) return;
    try {
      appendFileSync(this.file, (this.newLine ? "\n" : "") + rows.map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
      this.newLine = false;
    } catch { /* Skipped: the history in memory keeps the reading. */ }
  }

  /** The rows at or after `at`, oldest first, read from at most the file's last 4 MiB; none when the file is missing or
      unreadable. Fields other than `at` are unchecked. */
  since(at: number): ({ at: number } & Record<string, unknown>)[] {
    let lines: string[];
    try {
      const { text, cut } = this.tail(LOG_TAIL);
      lines = text.split("\n");
      if (cut) lines.shift(); // the part of a line before the tail
    } catch { return []; }
    const rows: ({ at: number } & Record<string, unknown>)[] = [];
    for (const line of lines) {
      let row: any;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row?.at === "number" && row.at >= at) rows.push(row);
    }
    return rows;
  }

  /** The file's last `bytes` bytes as text, and whether they start after the file's start. */
  private tail(bytes: number) {
    const fd = openSync(this.file, "r");
    try {
      const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      return { text: buffer.toString("utf8"), cut: start > 0 };
    } finally { closeSync(fd); }
  }
}

/**
 * The folders the user added as workspaces on the screen, in one small JSON file. Each is a workspace like a target
 * that allows every agent this app drives (`AGENTS`), in Codex's `default` mode (codex.ts); Claude Code gets the + form's mode.
 */
export class FolderStore {
  private readonly file: string;
  private readonly hiddenFile: string;
  private hidden: string[];
  private readonly folders: { id: string; name: string; directory: string }[] = [];

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.hiddenFile = join(dataDir, "hidden-targets.json");
    this.hidden = existsSync(this.hiddenFile) ? JSON.parse(readFileSync(this.hiddenFile, "utf8")) : [];
    this.file = join(dataDir, "folders.json");
    if (existsSync(this.file)) this.folders.push(...JSON.parse(readFileSync(this.file, "utf8")));
  }

  /** Removing a configured target changes its menu visibility only. Its configuration still governs sends. */
  visible(id: string) { return !this.hidden.includes(id); }

  setVisible(id: string, visible: boolean) {
    if (this.visible(id) === visible) return;
    const hidden = visible ? this.hidden.filter((entry) => entry !== id) : [...this.hidden, id];
    save(this.hiddenFile, hidden);
    this.hidden = hidden;
  }

  list(): Target[] {
    return this.folders.map((folder) => ({ ...folder, description: "", agents: [...AGENTS], permissionMode: "default" }));
  }

  /** Adds a resolved folder, named by its last segment and made unique among `names`, or answers it if already added. */
  add(directory: string, names: string[]): Target {
    const id = "folder-" + createHash("sha256").update(directory).digest("hex").slice(0, 16);
    if (!this.folders.some((folder) => folder.id === id)) {
      const last = basename(directory) || directory;
      let name = last;
      for (let count = 2; names.includes(name); count++) name = `${last} (${count})`;
      this.folders.push({ id, name, directory });
      save(this.file, this.folders);
    }
    return this.list().find((folder) => folder.id === id)!;
  }

  /** Forgets an added folder. Nothing on disk changes. */
  remove(id: string) {
    const index = this.folders.findIndex((folder) => folder.id === id);
    if (index < 0) return false;
    this.folders.splice(index, 1);
    save(this.file, this.folders);
    return true;
  }
}
