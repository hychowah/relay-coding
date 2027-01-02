import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { STEPS, type OrchestratorChoices, type Step, type Takeover } from "./orchestrator.ts";
import { HOWS, SENDS, type AskRecord } from "./project-asks.ts";
import { placeOf } from "./devices.ts";
import type { Side } from "./mailbox-log.ts";
import type { QuietQuestion, QuietRecord, QuietRecords } from "./quiet-sessions.ts";
import type { VisitRecord } from "./visits.ts";
import { SavedRecord } from "./saved-record.ts";
import { AGENTS, isAgent, type Agent, type SessionSettings, type Target } from "./config.ts";

/** What the stores below throw while a file is damaged. */
export { UnreadableRecord } from "./saved-record.ts";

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

// What the checks below are made of. Each asks only for what this app would misread or fail on, so that a file an earlier
// version wrote, or a field that is new, never counts as damage.
type Test = (value: any) => boolean;
const isText = (value: unknown): value is string => typeof value === "string", isTime = (value: unknown) => Number.isFinite(value);
const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const orNone = (test: Test): Test => (value) => value === undefined || test(value);
/** A check that takes what passes `test` as it is. */
const checked = <T>(test: Test) => (saved: unknown): T => { if (!test(saved)) throw new Error("Not this record."); return saved as T; };
const tableOf = (test: Test): Test => (value) => isTable(value) && Object.values(value).every(test);
const listOf = (test: Test): Test => (value) => Array.isArray(value) && value.every(test);

/** Drafts in one small JSON file. Writes are synchronous so a status change is saved before any await. A lost draft is
    written work, and may have started a session, so everything but the constructor throws while the file is damaged. */
export class DraftStore {
  private readonly record: SavedRecord<Draft[]>;

  constructor(dataDir: string) {
    const drafts = checked<Draft[]>(listOf((draft) => [draft?.id, draft?.targetId, draft?.agent, draft?.title, draft?.request, draft?.status].every(isText)));
    this.record = new SavedRecord(dataDir, "drafts.json", { empty: [], what: "The saved requests",
      // A stop between the create call and its answer leaves the outcome unknown.
      check: (saved) => drafts(saved).map((draft) => draft.status !== "starting" ? draft
        : { ...draft, status: "failed", reason: `The coding app stopped while starting, so ${unknownOutcome}.` }) });
  }

  get unreadable() { return this.record.unreadable; }
  get(id: string) { return this.record.value.find((draft) => draft.id === id); }

  create(fields: Pick<Draft, "targetId" | "agent" | "title" | "request">): Draft {
    const draft: Draft = { id: randomUUID(), ...fields, status: "draft", createdAt: new Date().toISOString() };
    this.record.save([...this.record.value, draft]);
    return draft;
  }

  update(draft: Draft, fields: Partial<Draft>) {
    const drafts = this.record.value;
    Object.assign(draft, fields);
    this.record.save(drafts);
  }
}

/** A conversation's device and its folder there (docs/remote-devices.md). */
export interface DeviceBinding { device: string; folder: string }

/**
 * The device each Codex conversation this app started on another device runs on, and its folder there, by Codex's
 * thread id. Codex's rollouts record the folder but not the device, so this file is what keeps a conversation on its
 * device across reloads, restarts and resumes. A binding is written before the conversation's first message and never
 * changed or removed; a conversation without one is this computer's. While the file is damaged none is known, and
 * codex-remote.ts refuses what may have run on a device.
 */
export class DeviceBindings {
  private readonly record: SavedRecord<Record<string, DeviceBinding>>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "remote-conversations.json", { empty: {}, what: "The record of which device each conversation runs on",
      check: checked(tableOf((binding) => isText(binding?.device) && isText(binding.folder))) });
  }

  get unreadable() { return this.record.unreadable; }
  get(id: string): DeviceBinding | undefined { const bindings = this.record.shown; return Object.hasOwn(bindings, id) ? bindings[id] : undefined; }

  /** Binds a new conversation; a conversation already bound elsewhere is refused. Saved before it returns. */
  bind(id: string, binding: DeviceBinding) {
    const known = this.get(id);
    if (known) {
      if (known.device === binding.device && known.folder === binding.folder) return;
      throw new Error("This conversation already runs on another device");
    }
    this.record.save({ ...this.record.value, [id]: { device: binding.device, folder: binding.folder } });
  }
}

/** The sidebar's app-wide inactivity period and the last explicit choice for each conversation.
    A finish belongs to a particular message. A restore starts a fresh period of inactivity. While the file is damaged
    nothing is finished and nothing can be. */
type SessionChoice = { at: number; finishedAtByte?: number };
export class SessionCleanup {
  private readonly record: SavedRecord<{ days: number | null; choices: Record<string, SessionChoice> }>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "session-cleanup.json", { empty: { days: null, choices: {} }, what: "The record of finished sessions",
      check: checked((saved) => isTable(saved) && (saved.days === null || isTime(saved.days)) && tableOf((choice) => isTime(choice?.at) && orNone(isTime)(choice.finishedAtByte))(saved.choices)) });
  }

  get days() { return this.record.shown.days; }
  choice(agent: Agent, id: string): SessionChoice | undefined { return this.record.shown.choices[`${agent}:${id}`]; }

  /** Since when the conversation counts as inactive: its last write, or the user's later choice about it. */
  restsSince(agent: Agent, id: string, lastWriteAt: number) { return Math.max(lastWriteAt, this.choice(agent, id)?.at ?? 0); }

  /** From when automatic cleanup finishes the conversation, while it is at rest: never while cleanup is off or
      for a pinned one. */
  finishesAt(agent: Agent, id: string, lastWriteAt: number, pinned: boolean) {
    return this.days === null || pinned ? Infinity : this.restsSince(agent, id, lastWriteAt) + this.days * 86_400_000;
  }

  setDays(days: number | null) { this.record.save({ ...this.record.value, days }); }
  set(agent: Agent, id: string, finishedAtByte?: number) {
    const state = this.record.value;
    this.record.save({ ...state, choices: { ...state.choices, [`${agent}:${id}`]: { at: Date.now(), finishedAtByte } } });
  }
}

/** The sidebar's pins, by conversation. */
export class ConversationPins {
  private readonly record: SavedRecord<string[]>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "conversation-pins.json", { empty: [], what: "The conversation pins", check: checked(listOf(isText)) });
  }

  has(agent: Agent, id: string) { return this.record.shown.includes(`${agent}:${id}`); }

  set(agent: Agent, id: string, pinned: boolean) {
    const key = `${agent}:${id}`, keys = this.record.value;
    if (keys.includes(key) === pinned) return;
    this.record.save(pinned ? [...keys, key] : keys.filter((other) => other !== key));
  }
}

/** One text value per conversation, keyed by agent and transcript id, in one JSON file. `what`: the user would miss it
    (saved-record.ts). While that file is damaged there is no value, and none can be set. */
class ConversationValues {
  private readonly record: SavedRecord<Record<string, string>>;

  constructor(dataDir: string, name: string, what?: string) {
    this.record = new SavedRecord(dataDir, name, { empty: {}, what, check: checked(tableOf(isText)) });
  }

  get unreadable() { return this.record.unreadable; }
  get(agent: Agent, id: string): string | undefined { return this.record.shown[`${agent}:${id}`]; }
  set(agent: Agent, id: string, value: string) { this.record.save({ ...this.record.value, [`${agent}:${id}`]: value }); }
}

/** Suggestions stay separate so neither a late result nor a restart can override a rename. */
export class CodexTitles extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "codex-titles.json"); }
}

/** Screen names for conversations. */
export class ConversationNames extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "conversation-names.json", "The names you gave sessions"); }
}

/** For a conversation, what it asked when the user chose Not waiting: the call id of a Codex question,
    or the reply that asks (`replyQuestion`). Also one whose answer went to the project's orchestrator, which nothing else shows. */
export class DismissedQuestions extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "dismissed-questions.json", "The record of questions set aside"); }
}

/** For a Claude Code conversation, the reply Claude Code itself last said asks the user (`replyQuestion`), which its list
    no longer says once the process has exited. */
export class ClaudeAsked extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "claude-asked.json"); }
}

/** For a conversation another app of the user's started (`Target.startApps`), that app's name: what it may stop. */
export class AppStarts extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "app-starts.json", "The record of sessions that other apps started"); }
}

/** How far a change is, by the messages between it and its project's orchestrator (session-graph.ts). */
export type Stage = "building" | "handed-back" | "in-review" | "fixing-findings" | "merged";
/** What the mailbox's messages said of a session, kept because the mailbox drops them after 30 days: its project and
    how far its change was, when it was last merged (`at`), and whether it was an orchestrator (`led`). `resumedAt`: when
    new work first came after a merge, the user's own prompt or a brief; it counts while it is later than `at`. A
    file that cannot be read counts as empty: the messages of the last 30 days say most of it again. */
export interface ChangeRecord { project?: string; stage?: Exclude<Stage, "in-review">; at?: number; resumedAt?: number; led?: true }
export class ChangeRecords {
  private readonly record: SavedRecord<Record<string, ChangeRecord>>;

  constructor(dataDir: string) { this.record = new SavedRecord(dataDir, "graph-changes.json", { empty: {}, check: checked(tableOf(isTable)) }); }

  get(session: string): ChangeRecord | undefined { const records = this.record.value; return Object.hasOwn(records, session) ? records[session] : undefined; }

  /** Keeps what `records` say, by session, and writes only when that is new. */
  keep(records: Map<string, ChangeRecord>) {
    const fresh = [...records].filter(([session, record]) => !isDeepStrictEqual(this.get(session), record));
    if (fresh.length) this.record.save({ ...this.record.value, ...Object.fromEntries(fresh) });
  }
}

/** What this app keeps of one project's orchestrator (orchestrator.ts): the choices a new one starts with, whether it is
    handed over by itself, the takeover under way, the last one that ended well, and the session automatic leaves alone. */
export interface OrchestratorRecord { choices?: OrchestratorChoices; auto?: true; takeover?: Takeover; previous?: { by: string; of: string }; declined?: string }
/** The orchestrators' records by project path. A takeover under way may already have started a session, so a file that is
    there but cannot be read, or holds something else, is not taken for empty: `unreadable` is then set, and nothing is saved over it. */
export class OrchestratorStore {
  private readonly record: SavedRecord<Record<string, OrchestratorRecord>>;

  constructor(dataDir: string) {
    const takeover: Test = (value) => isTable(value) && isText(value.id) && Number.isSafeInteger(value.rev) && isTime(value.at)
      && STEPS.includes(value.step as Step) && (value.by === "user" || value.by === "auto") && orNone(isText)(value.from) && orNone(isText)(value.session);
    const choices: Test = (value) => isTable(value) && isAgent(value.agent) && isText(value.permissionMode) && isText(value.message) && orNone(isText)(value.model) && orNone(isText)(value.effort);
    this.record = new SavedRecord(dataDir, "orchestrators.json", { empty: {}, what: "The saved handovers",
      check: checked(tableOf((record) => isTable(record) && orNone(takeover)(record.takeover) && orNone(choices)(record.choices))) });
  }

  get unreadable(): boolean { return !!this.record.unreadable; }
  get projects(): string[] { return Object.keys(this.record.shown); }
  get(project: string): OrchestratorRecord { const records = this.record.shown; return Object.hasOwn(records, project) ? records[project]! : {}; }

  /** Changes some of a project's record; an undefined field goes. Saved before it returns, and with nothing changed when it throws. */
  set(project: string, fields: Partial<OrchestratorRecord>) {
    this.record.save(JSON.parse(JSON.stringify({ ...this.record.value, [project]: { ...this.get(project), ...fields } })));
  }
}

type QuietProject = Partial<QuietRecord> & { hidden?: true };
/** Which sessions were asked about as quiet (quiet-sessions.ts), by project path. Without it every one would be asked about
    again, so nothing is saved over a damaged file, and a missing one begins at the time of the first look. What was named
    stays named for good: a line is short, and a session can go on after months. */
export class QuietStore implements QuietRecords {
  private readonly record: SavedRecord<{ from: number; projects: Record<string, QuietProject> }>;

  constructor(dataDir: string) {
    const question: Test = (value) => isTable(value) && isText(value.id) && isTime(value.at) && orNone(isText)(value.asked) && (value.unreached === undefined || value.unreached === true) && listOf(isText)(value.sessions);
    this.record = new SavedRecord(dataDir, "quiet-sessions.json", { empty: { from: Infinity, projects: {} }, what: "The record of which quiet sessions were asked about",
      check: checked((saved) => isTime(saved?.from) && tableOf((project) => isTable(project) && orNone(tableOf(isTime))(project.named) && orNone(question)(project.question) && orNone(isTime)(project.from))(saved.projects)) });
  }

  get unreadable(): boolean { return !!this.record.unreadable; }
  private get projects() { return this.record.value.projects; }
  private raw(project: string): QuietProject { return Object.hasOwn(this.projects, project) ? this.projects[project]! : {}; }
  private set(changed: Record<string, QuietProject>) { this.record.save(JSON.parse(JSON.stringify({ ...this.record.value, projects: { ...this.projects, ...changed } }))); }

  of(project: string): QuietRecord | undefined {
    const { from, named = {}, question, hidden } = this.raw(project);
    return hidden ? undefined : { from: from ?? this.record.value.from, named, ...(question ? { question } : {}) };
  }

  // The rest is saved before it returns, and throws with nothing changed when it cannot be.
  /** Marks the time of the first look ever. */
  begin() { if (this.record.missing) this.record.save({ from: Date.now(), projects: {} }); }
  /** Which projects are hidden now. What is asked about one goes, and it begins anew once it is shown again. */
  hide(hidden: ReadonlySet<string>) {
    const changed = [...new Set([...hidden, ...Object.keys(this.projects)])].filter((project) => !!this.raw(project).hidden !== hidden.has(project));
    if (changed.length) this.set(Object.fromEntries(changed.map((project) => [project, { named: this.raw(project).named, ...(hidden.has(project) ? { hidden: true as const } : { from: Date.now() }) }])));
  }
  /** `again`: the sessions of the question it takes the place of can be asked about again. */
  ask(project: string, question: QuietQuestion, again = false): QuietQuestion {
    const { question: _, ...before } = again ? unnamed(this.raw(project)) : this.raw(project);
    this.set({ [project]: { ...before, named: { ...before.named, ...Object.fromEntries(question.sessions.map((side) => [side, question.at])) }, question } });
    return question;
  }
  /** The project of a question that is saved. */
  projectOf(id: string): string | undefined { return Object.keys(this.projects).find((project) => this.raw(project).question?.id === id); }
  /** What would be saved with this question forgotten, and its sessions free to be asked about again. */
  without(id: string): QuietRecords {
    return { of: (project) => { const found = this.of(project); return found?.question?.id === id ? { ...found, ...unnamed(found), question: undefined } : found; } };
  }
  /** Ends a question. `again`: its sessions can be asked about again. */
  forget(id: string, again = false) {
    const project = this.projectOf(id);
    if (project === undefined) return;
    const { question: _, ...rest } = again ? unnamed(this.raw(project)) : this.raw(project);
    this.set({ [project]: rest });
  }
}
/** Without its question, and as if that one's sessions were never asked about. */
function unnamed({ question, ...rest }: QuietProject): QuietProject & { named: Record<Side, number> } {
  return { ...rest, named: Object.fromEntries(Object.entries(rest.named ?? {}).filter(([side]) => !question?.sessions.includes(side))) };
}

/** What the user chose for a session in the graph: `closed`, no longer
    counted and gone from the graph at most 12 hours later. `replyRevision` is the
    session's latest reply when they chose, so a newer one ends the choice (session-graph.ts). A damaged file counts as empty: the
    session shows again, and the user can choose again. */
export interface GraphChoice { choice: "closed"; at: number; replyRevision: number }
export class GraphChoices {
  private readonly record: SavedRecord<Record<string, GraphChoice>>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "graph-choices.json", { empty: {},
      // An earlier version also saved `later`, which no longer means anything.
      check: checked(tableOf((one) => isText(one?.choice) && isTime(one.at) && isTime(one.replyRevision))) });
  }

  get(agent: Agent, id: string): GraphChoice | undefined { const saved = this.record.value[`${agent}:${id}`]; return saved?.choice === "closed" ? saved : undefined; }
  set(agent: Agent, id: string, choice: GraphChoice) { this.record.save({ ...this.record.value, [`${agent}:${id}`]: choice }); }
}

/** After how many hours without a message a session at rest leaves the graph (session-graph.ts, by which an orchestrator alone can rest sooner). At most as long as the
    mailbox keeps its messages. A file that cannot be read, or says anything else, counts as the default. */
export class GraphHideAfter {
  static readonly MOST = 30 * 24;
  static valid(hours: unknown): hours is number { return Number.isSafeInteger(hours) && (hours as number) >= 1 && (hours as number) <= GraphHideAfter.MOST; }
  private readonly record: SavedRecord<{ hours: number }>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "graph-hide-after.json", { empty: { hours: 24 }, check: checked((saved) => GraphHideAfter.valid(saved?.hours)) });
  }

  get hours() { return this.record.value.hours; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(hours: number) { this.record.save({ hours }); }
}

/** When the user was last here and their latest absence (visits.ts). A file that cannot be read, or holds something else,
    counts as none: the next visit begins afresh. */
export class VisitStore {
  private readonly record: SavedRecord<VisitRecord>;

  constructor(dataDir: string) {
    const named = orNone((value) => isText(value?.conversation?.agent) && isText(value.conversation.id));
    const happened: Test = (value) => listOf(named)(value?.changed) && named(value.left);
    const absence: Test = (value) => isText(value?.id) && isTime(value.from) && isTime(value.to) && named(value.last) && orNone(happened)(value.happened);
    this.record = new SavedRecord(dataDir, "visits.json", { empty: {}, check: checked((saved) => isTime(saved?.seenAt) && named(saved.last) && orNone(absence)(saved.absence)) });
  }

  read(): VisitRecord { return this.record.value; }
  save(record: VisitRecord) { this.record.save(record); }
}

/** The projects the user hides from the graph (session-graph.ts), by main worktree's folder or place key: only what is
    drawn, apart from the menu's hidden targets. While the file exists and cannot be read, or says anything else, the graph
    draws all and nothing is saved over it. */
export class GraphHidden {
  /** Whether it has the form of a project; one no workspace lists any more can still be hidden or shown again. */
  static valid(project: unknown): project is string {
    return typeof project === "string" && project.length <= 4096 && !/[\x00-\x1f]/.test(project) && placeOf(project).folder.startsWith("/");
  }
  private readonly record: SavedRecord<string[]>;
  private last?: { list: string[]; projects: ReadonlySet<string> };

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "graph-hidden.json", { empty: [], what: "The list of hidden workspaces", check: checked(listOf(GraphHidden.valid)) });
  }

  /** The same set until the list changes. */
  get projects(): ReadonlySet<string> {
    const list = this.record.shown;
    if (this.last?.list !== list) this.last = { list, projects: new Set(list) };
    return this.last.projects;
  }
  /** The same for what must not show a hidden one. Throws while the file is damaged, when nobody knows which those are. */
  get certain(): ReadonlySet<string> { return new Set(this.record.value); }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(project: string, hidden: boolean) {
    const list = this.record.value;
    if (list.includes(project) === hidden) return;
    this.record.save(hidden ? [...list, project] : list.filter((other) => other !== project));
  }
}

/** Where the user put a project: `up`, on the graph, or `down`, in the bar under it. */
export type GraphPlace = "up" | "down";
/** Those choices, by the same folders and keys as `GraphHidden`. Each holds until the user makes the other one; what it
    means while something in the project needs them is session-graph.ts's. While the file is damaged none counts, and
    nothing is saved over it. */
export class GraphPlaces {
  private readonly record: SavedRecord<Record<string, GraphPlace>>;

  constructor(dataDir: string) {
    const places = checked<Record<string, GraphPlace>>(tableOf((place) => place === "up" || place === "down"));
    this.record = new SavedRecord(dataDir, "graph-places.json", { empty: {}, what: "Where you put the projects of the graph",
      check: (saved) => { const table = places(saved); if (!Object.keys(table).every(GraphHidden.valid)) throw new Error("Not projects"); return table; } });
  }

  get projects(): ReadonlyMap<string, GraphPlace> { return new Map(Object.entries(this.record.shown)); }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(project: string, place: GraphPlace) { this.record.save({ ...this.record.value, [project]: place }); }
}

/** The mailbox's questions to the user that they answered or dismissed here, by the mailbox's own question id. The
    mailbox itself is never written, so only this says a question its session has not closed is dealt with. While the file
    is damaged each may be answered already, so decisions.ts lets no answer go. */
export class SettledQuestions {
  private readonly record: SavedRecord<string[]>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "settled-questions.json", { empty: [], what: "The record of answered questions", check: checked(listOf(isText)) });
  }

  get unreadable() { return this.record.unreadable; }
  has(id: string) { return this.record.shown.includes(id); }

  /** The user dismissed these. Throws, with nothing changed, when that cannot be saved. */
  add(...ids: string[]) { if (ids.length) this.change([...new Set([...this.record.value, ...ids])]); }
  /** The user took their dismissal back. Throws as `add` does. */
  remove(...ids: string[]) { if (ids.length) this.change(this.record.value.filter((id) => !ids.includes(id))); }
  private change(ids: string[]) { if (ids.length !== this.record.value.length) this.record.save(ids); }

  /** The session has the user's answer, which no failed save undoes: it counts from now on, else a second press would
      send it again. The next save writes it too. */
  addDelivered(id: string) {
    if (!this.record.keep([...new Set([...this.record.shown, id])])) console.warn("A question was answered but that could not be saved.");
  }
}

/** What the user put off or dismissed in For you (for-you.ts), by a decision's id, where no other record keeps it, and whether a new one shows on the graph. A file
    that cannot be read, or holds something else, counts as none: what was put off or dismissed shows again. */
export class ForYouChoices {
  private static readonly KEPT = 500;
  private readonly record: SavedRecord<{ later: Record<string, number>; dismissed: string[]; tells?: boolean }>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "for-you.json", { empty: { later: {}, dismissed: [] }, check: checked((saved) => tableOf(isTime)(saved?.later) && listOf(isText)(saved.dismissed)) });
  }

  /** When each was put off. */
  get later(): ReadonlyMap<string, number> { return new Map(Object.entries(this.record.value.later)); }
  get dismissed(): ReadonlySet<string> { return new Set(this.record.value.dismissed); }
  /** Whether a new decision shows on the graph by itself. */
  get tells() { return this.record.value.tells !== false; }

  /** Throws, with nothing changed, when it cannot be saved; so do the others. `listed`: what is in the list now, because what left it needs no place there. */
  putOff(id: string, listed: string[]) { this.save(new Map([...[...this.later].filter(([other]) => other !== id && listed.includes(other)), [id, Date.now()]]), this.dismissed); }
  dismiss(id: string) { this.save(this.later, new Set([...this.dismissed, id].slice(-ForYouChoices.KEPT))); }
  tell(tells: boolean) { this.save(this.later, this.dismissed, tells); }
  private save(later: ReadonlyMap<string, number>, dismissed: ReadonlySet<string>, tells = this.tells) {
    this.record.save({ later: Object.fromEntries(later), dismissed: [...dismissed], tells });
  }
}

/** The asks of another project (project-asks.ts), by id. A finished one stays, so that the same need never asks again. A
    message of one may be out, so a file that is there but cannot be read, or holds something else, is not taken for empty:
    nothing is then saved, and so nothing sent. */
export class ProjectAsks {
  private readonly record: SavedRecord<AskRecord[]>;

  constructor(dataDir: string) {
    const asks = checked<AskRecord[]>(listOf((record) => [record?.id, record?.session, record?.named, record?.why, record?.requestId].every(isText)
      && SENDS.includes(record.step) && HOWS.includes(record.how) && Number.isSafeInteger(record.rev)));
    this.record = new SavedRecord(dataDir, "project-asks.json", { empty: [], what: "The saved requests to other projects",
      // A stop of the app while a message was out, or in its queue, leaves the outcome unknown.
      check: (saved) => asks(saved).map((record) => ["sending", "queued"].includes(record.how) ? { ...record, how: "unconfirmed", rev: record.rev + 1, reason: "The coding app stopped before it knew" } : record) });
  }

  all(): AskRecord[] { return this.record.shown; }
  get(id: string) { return this.all().find((record) => record.id === id); }

  private static with(record: AskRecord, records: AskRecord[]) { return [...new Map(records.map((one) => [one.id, one])).set(record.id, record).values()]; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(record: AskRecord) { this.record.save(ProjectAsks.with(record, this.record.value)); }

  /** What became of a message that went, which no failed save undoes: it counts from now on, else a press would send it
      again. The next save writes it too. */
  keep(record: AskRecord) {
    if (!this.record.keep(ProjectAsks.with(record, this.all()))) console.warn("How far an ask of another project is could not be saved.");
  }
}

/** One try to send the user's words (one-receiver.ts): the session they are for (`meant`), who gets them (`to`), and when.
    `words` and `decision` are hashes, and gone once the words arrived. */
export interface MessageTry { requestId: string; meant: Side; to: Side; at: number; words?: string[]; decision?: string }
/** The tries that may have arrived or did. A message may be out, so a file that is there but cannot be read, or holds
    something else, is not taken for empty: `unreadable` is then true, nothing is saved over it, and so nothing sent. */
export class MessageTries {
  private readonly record: SavedRecord<readonly MessageTry[]>;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "message-tries.json", { empty: [], what: "The record of messages that may have arrived",
      check: checked(listOf((one) => [one?.requestId, one?.meant, one?.to].every(isText) && isTime(one.at)
        && orNone((words) => listOf(isText)(words) && words.length > 0)(one.words) && orNone(isText)(one.decision))) });
  }

  get unreadable(): boolean { return !!this.record.unreadable; }

  all() { return this.record.shown; }

  /** Throws, with nothing changed, when it cannot be saved. */
  set(tries: readonly MessageTry[]) { this.record.save(tries); }

  /** What became of a try that went, which no failed save undoes. The next save writes it too. */
  keep(tries: readonly MessageTry[]) {
    if (!this.record.keep(tries)) console.warn("What became of a message could not be saved.");
  }
}

/** The optional Codex follow-up questions the user dismissed, by conversation and Codex's own question id. A damaged file
    counts as empty: they show again, and the user can dismiss them again. */
export class DismissedFollowUps {
  private readonly record: SavedRecord<string[]>;

  constructor(dataDir: string) { this.record = new SavedRecord(dataDir, "dismissed-follow-ups.json", { empty: [], check: checked(listOf(isText)) }); }

  has(id: string, question: string) { return this.record.value.includes(JSON.stringify([id, question])); }
  add(id: string, question: string) { if (!this.has(id, question)) this.record.save([...this.record.value, JSON.stringify([id, question])]); }
}

type LastModel = Pick<SessionSettings, "model" | "effort">;

/**
 * The model and effort of each agent's last session started from the + or report form, for every workspace and device.
 * A missing model or effort means the user started with Default. Values are as the form names them and may no longer be
 * offered; the form decides what it can still show. This is a convenience: a file that cannot be read counts as empty,
 * and a failed save keeps the value in memory, so neither stops the server or a start.
 */
export class LastModels {
  private readonly record: SavedRecord<Partial<Record<Agent, LastModel>>>;

  constructor(dataDir: string) { this.record = new SavedRecord(dataDir, "last-models.json", { empty: {}, check: checked(tableOf(isTable)) }); }

  get(agent: Agent): LastModel { return this.record.value[agent] ?? {}; }
  set(agent: Agent, { model, effort }: LastModel) { this.record.keep({ ...this.record.value, [agent]: { model, effort } }); }
}

/** The last message this app sent to an OpenCode conversation: the screen's request, the message's id in OpenCode, and the
    run of the server that got it, and when (ms). `open`: not known yet; `nothing`: OpenCode has nothing of it. `passed`:
    the ones before it, which later messages went past, each as it stood then (without `state`, open). `arrived`: the message id of the last
    earlier one that did. */
export interface OpencodeSend { requestId: string; messageId: string; server: string; at: number; state: "open" | "sent" | "nothing"; passed?: { requestId: string; messageId: string; state?: "open" | "sent" | "nothing" }[]; arrived?: string }

/** The last send of each OpenCode conversation, saved before it goes out, so that no restart of this app sends it twice.
    While the file is damaged nobody knows what went out: the driver sends nothing, and everything here throws. */
export class OpencodeSends {
  private static readonly KEPT = 64; // settled ones, for a second press
  private readonly record: SavedRecord<Record<string, OpencodeSend>>;

  constructor(dataDir: string) {
    const states = ["open", "sent", "nothing"], sent: Test = (one) => isText(one?.requestId) && isText(one.messageId);
    this.record = new SavedRecord(dataDir, "opencode-sends.json", { empty: {}, what: "The record of messages sent to OpenCode",
      check: checked(tableOf((one) => sent(one) && isText(one.server) && states.includes(one.state)
        && orNone(listOf((passed) => sent(passed) && orNone((state) => states.includes(state))(passed.state)))(one.passed))) });
  }

  get unreadable() { return this.record.unreadable; }
  /** Nothing was ever sent from this data folder, or the file is gone. */
  get missing() { return this.record.missing; }
  start() { this.record.save(this.record.value); }
  get(id: string): OpencodeSend | undefined { return this.record.value[id]; }
  /** Whether it is still open for a message sent after `since` (ms) what became of it. */
  open(since: number): boolean { return Object.values(this.record.value).some(({ state, at }) => state === "open" && at > since); }

  set(id: string, send: OpencodeSend) {
    const { [id]: _, ...others } = this.record.value, settled = Object.keys(others).filter((key) => others[key]!.state !== "open");
    for (const key of settled.slice(0, Math.max(0, settled.length - OpencodeSends.KEPT))) delete others[key];
    this.record.save({ ...others, [id]: send });
  }
}

/** What a message in an OpenCode conversation runs with. `model` is "provider/model"; without an effort the model's default. */
export interface OpencodeSettings { model?: string; effort?: string; mode: "own-rules" | "plan" | "ask-first" }
/** The user's choice for a conversation's next message, made at `at` (ms): `want`, over what the session had then. `dropped`:
    another program changed the session since, which stays true when it changes back. `stuck`: no choice, but a message
    that should have left Ask first and did not. */
export interface OpencodeChoice { at: number; over: OpencodeSettings; want: OpencodeSettings; dropped?: true; stuck?: true }

/** The choices that still wait for their message, saved before the screen shows them, so that a restart loses no Ask first.
    While the file is damaged an Ask first may wait: the driver sends nothing, and everything here throws. */
export class OpencodeChoices {
  private readonly record: SavedRecord<Record<string, OpencodeChoice>>;

  constructor(dataDir: string) {
    const settings: Test = (value) => ["own-rules", "plan", "ask-first"].includes(value?.mode) && orNone(isText)(value.model) && orNone(isText)(value.effort);
    this.record = new SavedRecord(dataDir, "opencode-choices.json", { empty: {}, what: "The model, effort or mode you chose for the next message in OpenCode",
      check: checked(tableOf((choice) => isTime(choice?.at) && settings(choice.over) && settings(choice.want))) });
  }

  get unreadable() { return this.record.unreadable; }
  get(id: string): OpencodeChoice | undefined { return this.record.value[id]; }

  /** Without a choice, forgets it. */
  set(id: string, choice?: OpencodeChoice) {
    const { [id]: last, ...others } = this.record.value;
    if (last || choice) this.record.save(choice ? { ...others, [id]: choice } : others);
  }
}

/** What waits for one OpenCode conversation, oldest first: messages other sessions sent it through the coding mailbox.
    `from`: the sender, as `provider:id`. `stopped` (`at` in ms): nothing goes out until the user says so, for `reason`;
    `about`: the message it is about, left out when the queue stays stopped without that one; `look`: that one may have
    arrived, and is only looked for. */
export interface OpencodeWaiting { queued: { messageId: string; from: string; text: string }[]; stopped?: { reason: string; at: number; about?: string; look?: true } }

/** Those messages, saved before they go out and removed with their text once it is known what became of them.
    While the file is damaged none shows, and no other is taken. */
export class OpencodeQueued {
  private readonly record: SavedRecord<Record<string, OpencodeWaiting>>;

  constructor(dataDir: string) {
    const queues = checked<Record<string, OpencodeWaiting>>(tableOf((queue) => listOf((one) => [one?.messageId, one?.from, one?.text].every(isText))(queue?.queued)
      && orNone((stopped) => isText(stopped?.reason) && isTime(stopped.at) && orNone(isText)(stopped.about))(queue.stopped)));
    this.record = new SavedRecord(dataDir, "opencode-queued.json", { empty: {}, what: "The messages that wait for OpenCode sessions",
      // One that holds no message is no queue, also when the user emptied it by hand.
      check: (saved) => Object.fromEntries(Object.entries(queues(saved)).filter(([, { queued }]) => queued.length)) });
  }

  get unreadable() { return this.record.unreadable; }
  ids(): string[] { return Object.keys(this.record.shown); }
  get(id: string): OpencodeWaiting | undefined { return this.record.shown[id]; }

  /** Without a queue, forgets the conversation. */
  set(id: string, queue?: OpencodeWaiting) {
    const { [id]: _, ...others } = this.record.value;
    this.record.save(queue ? { ...others, [id]: queue } : others);
  }
}

/** One Antigravity conversation's run record: its mode and model, when this app's process for it started, and when the
    last one ended (ms). */
export interface AntigravityRun { mode?: string; model?: string; processSince?: number; endedAt?: number }

/**
 * What this app records of each Antigravity conversation it runs: the mode and the model it runs in (agy keeps no
 * record of Always proceed; the model is the one the user chose on this screen), and since when a process of this
 * app's runs it (`processSince`, cleared when that process ends). On load, a mark left by a process that a service
 * restart ended becomes that conversation's `endedAt`. Writes are synchronous. While the file is damaged nobody knows a
 * conversation's mode: the driver starts and sends nothing, and all but `endedAt` throws.
 */
export class AntigravityRuns {
  private readonly record: SavedRecord<Record<string, AntigravityRun>>;
  private readonly loadedAt = Date.now();
  private marksRead = false;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "antigravity-runs.json", { empty: {}, what: "The record of each Antigravity session’s permission mode",
      check: checked(tableOf((run) => isTable(run) && orNone(isText)(run.mode) && orNone(isText)(run.model) && orNone(isTime)(run.processSince) && orNone(isTime)(run.endedAt))) });
    this.clearMarks();
  }

  /** Once, before anything runs here: when the file is first read, which for a damaged one is once it is repaired. */
  private clearMarks() {
    if (this.marksRead || this.record.unreadable) return;
    this.marksRead = true;
    const runs = this.record.value;
    // The process ended at or before this load, so a status agy wrote while it ran predates `endedAt`. One written since
    // is another program's, also when the file is repaired only later.
    if (Object.values(runs).some((run) => run.processSince !== undefined)) this.record.keep(Object.fromEntries(Object.entries(runs).map(([id, { processSince, ...run }]) =>
      [id, processSince === undefined ? run : { ...run, endedAt: this.loadedAt }])));
  }

  get unreadable() { return this.record.unreadable; }
  private get runs() { this.clearMarks(); return this.record.value; }

  get(id: string): AntigravityRun | undefined { return this.runs[id]; }
  /** When the last process ended, as far as this app knows. */
  endedAt(id: string): number | undefined { this.clearMarks(); return this.record.shown[id]?.endedAt; }

  setMode(id: string, mode: string) { this.update(id, { mode }); }

  setModel(id: string, model: string) { this.update(id, { model }); }

  /** This app no longer chooses the conversation's model. */
  clearModel(id: string) {
    const { model, ...run } = this.runs[id] ?? {};
    this.record.save({ ...this.runs, [id]: run });
  }

  /** A process of this app's runs the conversation from `at`. */
  started(id: string, at: number) { this.update(id, { processSince: at }); }

  /** This app's process for the conversation ended at `at`. */
  ended(id: string, at: number) {
    const { processSince, ...run } = this.runs[id] ?? {};
    this.record.save({ ...this.runs, [id]: { ...run, endedAt: at } });
  }

  private update(id: string, fields: AntigravityRun) { this.record.save({ ...this.runs, [id]: { ...this.runs[id], ...fields } }); }
}

/** One kept reading: when it was read (epoch ms) and what was read, unchecked. */
export interface KeptReading { at: number; value: unknown }
const KEPT_BYTES = 256 * 1024;

/**
 * The last good model list agy gave (antigravity-models.ts checks what it saves and what it reads back), with when it
 * was read, in one small JSON file, so that after a restart the screen answers at once. It holds only what the screen
 * shows; nothing of any conversation. A file that is missing, whose JSON is over 256 Ki characters without its white space, or that cannot be parsed is ignored, as is an
 * entry without a time, and any other key (such as the `usage` reading files before the usage log held) is left out of
 * the next save; an entry its reader rejects is left out of the next save too. Writes are synchronous and atomic; one
 * that fails leaves the file as it was and keeps the new list in memory.
 */
export class AntigravityKept {
  private readonly record: SavedRecord<{ models?: KeptReading }>;
  private dropped = false;

  constructor(dataDir: string) {
    this.record = new SavedRecord(dataDir, "antigravity-kept.json", { empty: {}, check: (saved: any) => {
      if (JSON.stringify(saved).length > KEPT_BYTES) throw new Error("Too large.");
      const { at, value } = saved.models;
      return isTime(at) && value !== undefined ? { models: { at, value } } : {};
    } });
  }

  get(): KeptReading | undefined { return this.dropped ? undefined : this.record.value.models; }

  /** Forgets the list its reader would not use, so that the next save leaves it out. */
  drop() { this.dropped = true; }

  set(value: unknown, at = Date.now()) {
    this.record.keep({ models: { at, value } });
    this.dropped = false;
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
 * While a file is damaged, nothing is added or nothing hidden, and neither can be changed.
 */
export class FolderStore {
  private readonly record: SavedRecord<{ id: string; name: string; directory: string }[]>;
  private readonly hidden: SavedRecord<string[]>;

  constructor(dataDir: string) {
    this.hidden = new SavedRecord(dataDir, "hidden-targets.json", { empty: [], what: "The list of removed workspaces", check: checked(listOf(isText)) });
    this.record = new SavedRecord(dataDir, "folders.json", { empty: [], what: "The list of added folders",
      check: checked(listOf((folder) => [folder?.id, folder?.name, folder?.directory].every(isText))) });
  }

  /** Removing a configured target changes its menu visibility only. Its configuration still governs sends. */
  visible(id: string) { return !this.hidden.shown.includes(id); }

  setVisible(id: string, visible: boolean) {
    if (this.visible(id) === visible) return;
    const hidden = this.hidden.value;
    this.hidden.save(visible ? hidden.filter((entry) => entry !== id) : [...hidden, id]);
  }

  list(): Target[] {
    return this.record.shown.map((folder) => ({ ...folder, description: "", agents: [...AGENTS], permissionMode: "default" }));
  }

  /** Adds a resolved folder, named by its last segment and made unique among `names`, or answers it if already added. */
  add(directory: string, names: string[]): Target {
    const id = "folder-" + createHash("sha256").update(directory).digest("hex").slice(0, 16), folders = this.record.value;
    if (!folders.some((folder) => folder.id === id)) {
      const last = basename(directory) || directory;
      let name = last;
      for (let count = 2; names.includes(name); count++) name = `${last} (${count})`;
      this.record.save([...folders, { id, name, directory }]);
    }
    return this.list().find((folder) => folder.id === id)!;
  }

  /** Forgets an added folder. Nothing on disk changes. */
  remove(id: string) {
    const folders = this.record.value, left = folders.filter((folder) => folder.id !== id);
    if (left.length === folders.length) return false;
    this.record.save(left);
    return true;
  }
}
