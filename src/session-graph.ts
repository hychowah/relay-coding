// The graph of all running projects: which sessions it shows, how far each is, who waits on whom, and what waits for
// the user. Every rule about that is decided here, once, from the sessions' listing, the mailbox's record and the user's
// own choices; the screen only draws the answer (`Graph`, GET /api/graph). Reading starts and sends nothing.
import type { Listed } from "./agent-conversations.ts";
import { agentNames, folderGone, type Agent } from "./config.ts";
import { LOCAL_DEVICE, placeOf } from "./devices.ts";
import { fromSession, roleSide, type AskedQuestion, type LoggedMessage, type MailboxLog, type MailboxState, type Report, type ShownFile, type Side } from "./mailbox-log.ts";
import { needsUser, type FullRow, type OlderConversation } from "./session-list.ts";
import type { Decisions, Standing } from "./decisions.ts";
import { WHY_LENGTH, type AskView, type ProjectAskRules } from "./project-asks.ts";
import type { TakeoverView } from "./orchestrator.ts";
import type { QuietNow, QuietQuestion, QuietRecords } from "./quiet-sessions.ts";
import type { Absence, LastSession } from "./visits.ts";
import type { ChangeRecord, ChangeRecords, GraphChoice, GraphChoices, GraphHidden, GraphHideAfter, GraphPlace, GraphPlaces, Stage } from "./store.ts";
import { ownRepositories } from "./workspaces/own-repository.ts";
import { chosenIn, hiddenIn, namesOf, orchestratorOf, type Places } from "./workspaces/places.ts";

const HOUR = 60 * 60_000;
const QUIET = HOUR / 2; // how long a session with open work writes nothing before its orchestrator is asked about it
const ANSWER = 2 * HOUR; // how long the orchestrator has to answer before the user is asked
const DONE_SHOWN = 12 * HOUR; // how long a merged or closed session stays at most

/**
 * What the graph shows a session as, one of:
 * `asking`: it waits for the user (an open question, a prompt or an approval);
 * `working`: it runs a turn;
 * `waiting`: it is idle until another session replies (`waitsFor`), its orchestrator told it to wait, or its orchestrator was asked about it;
 * `stopped`: it is quiet with open work, and the user has to say what is next: its orchestrator gave no answer, or it has none;
 * `closed`: the user closed it, so it no longer counts and leaves the graph after 12 hours at most; `merged`: its change is in;
 * `asleep`: an orchestrator that is idle, which is no problem; `idle`: any other session at rest.
 * Not to be taken for `status`, the state of its process, where `stopped` says only that none runs.
 */
export type GraphState = "asking" | "working" | "waiting" | "stopped" | "closed" | "merged" | "asleep" | "idle";

export interface GraphSession {
  /** Its side in `lines`: `<agent>:<id>`, or `orchestrator:<project>` for a project's orchestrator. */
  key: Side;
  conversation: { agent: Agent; id: string };
  title: string;
  sent?: string; // as on a listed conversation (`Listed`), and so is `sender`
  sender?: string;
  named?: true; // the user gave it its title in this app
  agentName: string;
  status: FullRow["status"]; // its process, which decides how a message is sent; draw `state`
  state: GraphState;
  since: number; // when it last wrote, or for `merged` and `closed` when that was (ms)
  lastUsedAt: number; // when it last wrote, which a finish names as the state the user saw
  stage?: Stage; // none for an orchestrator, and for a session that is no change
  waitsFor?: Side;
  waitsForName?: string; // when that session is in a hidden workspace
  /** It is in an open question about quiet sessions. `asked`: what went to its orchestrator, and until when only that one is asked.
      `cutOff`: nobody was, and its turn was cut off. */
  quiet?: { since: number; asked?: { at: number; text: string; until: number }; cutOff?: true };
  asked?: string; // what Not waiting would set aside
  lastReply?: string; // the start of its latest reply, on one line
  replyRevision: number; // what a choice about it names
  report?: Omit<Report, "reviewing" | "needsProject" | "feature">; // what it last said of itself
  onDevice?: true; // on another device, which the mailbox does not reach
  instead?: Instead; // it cannot get a message
  /** While a project is hidden: its folder may belong to that one and not to the project it is drawn in. The screen draws it all the same. */
  mayBeHidden?: true;
}
/** Why a project stands on the graph whatever the user chose, strongest first, in the words after "because". */
export const HOLDS = {
  asking: "a session there asks you", stopped: "a session there is quiet and needs you", working: "something works there now", takeover: "its orchestrator is changing",
  unfinished: "a session there has work left", answering: "your answer there is on its way", pending: "its orchestrator has something to do",
  // This counts only while the session shows without `NEWEST`, because nothing else ends it.
  uncertain: "nobody can say now what runs there",
} as const;
type Hold = keyof typeof HOLDS;
const strongest = (holds: (Hold | undefined)[]) => (Object.keys(HOLDS) as Hold[]).find((hold) => holds.includes(hold));
/**
 * Why a session gets no message. `folder-gone`: its folder on this computer is gone and nothing runs it, so nothing could
 * start it.
 */
export type NoMessage = "folder-gone";
/** The same in words, after "because". */
export const WHY_NOT: Record<NoMessage, string> = { "folder-gone": "its folder was removed" };
/**
 * A session that gets no message, and `why`. `to` is who gets the user's words in its place, its project's orchestrator
 * by that name; without it they go nowhere. The one answer
 * to that for every place that sends. A session of which it cannot be told has none.
 */
export interface Instead { why: NoMessage; to?: Recipient }

export interface GraphProject {
  key: Side; // its orchestrator's side (`projectIn`), also while nobody holds the role: a line to it ends at the project
  name: string;
  orchestrator?: GraphSession;
  sessions: GraphSession[]; // by when they started
  messagesWaiting?: number; // messages for its next orchestrator, while it has none
  takeover?: TakeoverView; // its orchestrator starts, or hands over to a new session, and this app sees to it
  stays?: string; // why it cannot be put in the bar now (`HOLDS`)
  restedAt?: number; // as of a quiet one, for its place in the bar
}

/** A project the user can hide or show: one on the graph, one a workspace lists, or a hidden one. The screen calls it a workspace. */
export interface GraphWorkspace {
  key: Side; // as its ring's
  project: string; // its main worktree's folder, which a change names and the screen shows
  name: string; // as on its ring
  targets?: string[]; // the ids of the workspaces that list it, where a session can start
  hidden?: true;
}

/** A project that is neither on the graph nor hidden: it stands in the bar under the graph. Every one of `workspaces` is in
    exactly one of `projects`, `quiet` and the hidden ones. `kind`: a session holds its role (`led`, and `orchestrator` is
    that session where it is found), none does (`free`), or none does and no worktree of it is listed (`folder`); absent
    while `incomplete`, when nobody can say who holds a role. `restedAt`: when the orchestrator, or without one the newest
    session, last did anything; absent when no session is known. `brings`: how many sessions are known to come up with it. */
export interface QuietProject { key: Side; name: string; kind?: "led" | "free" | "folder"; orchestrator?: GraphSession; restedAt?: number; messagesWaiting?: number; brings?: number }

type Sent = Pick<LoggedMessage, "from" | "to" | "kind" | "at" | "delivery" | "reason">;
/** Two sides that exchanged messages, both on the graph. */
export interface GraphLine {
  a: Side; b: Side;
  newest: Sent;
  due?: Pick<Sent, "from" | "to" | "at">; // the newest message that waits for a reply, whatever came after it
}

/** One session of a shared feature: `key` finds it among the projects' sessions, unless it is `away` from the graph.
    `hidden`: in a hidden workspace, so only its name is here; `left`: not drawn (finished, at rest for long, or its project is not there), so it is here whole; `unknown`: no such session is found. */
export interface GraphHalf { key: Side; project?: string; away?: "hidden" | "left" | "unknown"; name?: string; session?: GraphSession }
/** A change that sessions of several projects build together, as their statuses say. `key` is made of who they are. */
export interface GraphFeature { key: string; name: string; halves: GraphHalf[]; first?: Side | "disagree" } // `first`: the key of the half that merges first

/** Something for the user to deal with, about the session with key `session`. for-you.ts makes the user's list of these. */
export type GraphWaiting =
  | { kind: "question"; session: Side; at: number; id: string; text: string; choices: string[]; files?: ShownFile[]; laterMessages: number;
      answering?: true } // the user's answer is on its way, or waits in this app's Antigravity queue
  | { kind: "project"; session: Side; at: number; ask: GraphAsk; answering?: true } // the session needs another project; `answering`: a message of it is on its way
  | { kind: "request"; session: Side; at: number; conversation: { agent: Agent; id: string } } // a prompt, approval or asking reply, also one that a question in the mailbox may say too: its snapshot says what
  | { kind: "handover"; session: Side; at: number; id: string; rev: number; first?: true } // `first`: an orchestrator starts where none was; the takeover of the project with this key goes no further without them
  /** Sessions of the project with this key that are quiet with open work. `id`: the question's (quiet-sessions.ts). `asked`: when it went to
      the orchestrator, which gave no answer; `again`: there is one to ask once more. */
  | { kind: "stopped"; session: Side; at: number; id: string; asked?: number; cutOff?: true; again?: true; sessions: { key: Side; title: string; since: number }[] };

/** A session that a message can go to, also one in a hidden workspace. */
export interface Recipient { conversation: { agent: Agent; id: string }; title: string; status: FullRow["status"] }
/** An ask with the names its card and its messages use. `from`: the asking session's project. */
export interface GraphAsk extends Omit<AskView, "project"> { from: string; project?: { key: Side; name: string }; orchestrator?: Recipient }
/** What a session's message box can ask: an ask of each project shown, for the user's words, and the session's asks that are not over. */
export interface AskChoices { from: string; projects: (GraphAsk & { path: string })[]; asks: GraphAsk[]; whyLength: number }

/** The strongest thing a session did while the user was away, strongest first. */
const CHANGES = ["asked", "merged", "stopped", "undelivered", "findings", "handed-back", "started", "active"] as const;
/** A session as it was named when the user came back. `project` is its project's path. */
interface Named { conversation: { agent: Agent; id: string }; title: string; project: string; projectName: string }
export interface Change extends Named { kind: typeof CHANGES[number]; at: number }
/** What happened in an absence, as it was found when the user came back: one change a session, strongest first and then
    the newest. `left`: the session they were at, if it is still found. */
export interface Happened { left?: Named; changed: Change[] }
/** An absence as the screen shows it. `more`: how many changes are not listed. */
export interface Away { id: string; from: number; to: number; left?: Omit<Named, "project"> & Pick<LastSession, "was">; changed: Omit<Change, "project">[]; more?: number }

export interface Graph {
  /** Those that `standingOf` puts there, in the workspace menu's saved order, then the others by name. */
  projects: GraphProject[];
  lines: GraphLine[];
  features: GraphFeature[]; // those with a session that shows
  waiting: GraphWaiting[]; // in the projects that show, also what is only listed (`answering`)
  waitingHidden: Map<Side, GraphWaiting[]>; // the same in each hidden project, by its key; at least that much while `incomplete`
  hideAfterHours: number; // the user's setting: a session at rest for longer is not here, but for its project's `NEWEST`
  quiet: QuietProject[]; // the last active first, then in the order of `projects` those of which no session is known
  workspaces: GraphWorkspace[]; // in the order of `projects`, with the quiet ones; nothing of a hidden one is anywhere else here, but in `waitsForName`, a half's `name` and `waitingHidden`, which never leaves the server (for-you.ts counts it)
  away?: Away; // the user's latest absence, without what is hidden now
  notice?: string; // why there are no lines
  /** The mailbox could not be read now, so `waiting` lacks its questions and the quiet sessions. */
  incomplete?: true;
  warning?: string; // an agent that could not say which of its sessions run
}

/** A session that the graph does not draw, of any age, also one that is finished or in a hidden project. `project` is the key
    it has there, and `stage` its change's, as long as nothing came after it. */
export interface RestingSession { conversation: GraphSession["conversation"]; project: Side; lastWriteAt: number; stage?: Stage; mayBeHidden?: true }
/** What only the reading for Relay's agent (coding-history.ts) gets beside the graph, and no screen. `of` has each drawn
    session by its conversation: its folder, and when the mailbox last brought it something or moved its stage (ms, or zero). */
export interface BesideGraph { rest: RestingSession[]; of: ReadonlyMap<Side, { folder: string; toldAt: number }> }

export interface GraphFacts {
  rows: FullRow[]; mailbox?: MailboxState; places: Places; now: number;
  older?: Pick<OlderConversation, "agent" | "id" | "folder" | "lastWriteAt">[]; // what the listing left out, which says when a project was last active, and what the graph leaves out
  recordOf(session: Side): ChangeRecord | undefined; // recordsOf, else what was kept
  choiceOf(agent: Agent, id: string): GraphChoice | undefined;
  stands(questionId: string): Standing;
  asks?: Pick<ProjectAskRules, "of" | "covers">;
  hideAfterHours: number;
  hidden: ReadonlySet<string>; // the folders the user hides, as saved
  /** Asks the disk whether a folder is surely its project's (workspaces/own-repository.ts). Without it nobody can say. */
  ownRepositories?: (hidden: readonly string[]) => (folder: string, home: string) => boolean;
  chosen?: ReadonlyMap<string, GraphPlace>; // where the user put projects, by folder as saved
  takeovers: Map<string, TakeoverView>; // by project
  /** The mailbox could not be read now, so nobody can say who waits for a reply. */
  incomplete?: boolean;
  unread?: ReadonlySet<Agent>; // those that could not be read now, so sessions of theirs may be missing
  gone?: ReadonlySet<string>; // of the folders that a session at rest would start in, those that are not there
  quiet?: QuietRecords; // what was asked about quiet sessions; without it none counts as quiet
  prompted?: (session: Side, time: number) => boolean; // whether the user wrote to that session after that time
}

const sideOf = ({ agent, id }: { agent: Agent; id: string }): Side => `${agent}:${id}`;

const recipientOf = ({ agent, id, title, status }: FullRow): Recipient => ({ conversation: { agent, id }, title, status });
/** An ask of a session whose project is `own`, with its names. */
function named({ project, ...ask }: AskView, own: string, rows: FullRow[], nameOf: (project: string) => string): GraphAsk {
  const row = rows.find((row) => sideOf(row) === ask.holder);
  return { ...ask, from: nameOf(own), ...(project !== undefined ? { project: { key: roleSide(project), name: nameOf(project) } } : {}), ...(row ? { orchestrator: recipientOf(row) } : {}) };
}

/** When new work first came after a session's latest merge, if it did. */
const resumedOf = (record: ChangeRecord | undefined) => record?.resumedAt !== undefined && record.resumedAt > (record.at ?? 0) ? record.resumedAt : undefined;

/** Whether a message says something however its delivery ended. A merge does, because the session is often gone by then, and so does
    a `wait`, which a session at rest is told without being woken. Any other that never arrived changes nothing. */
const counts = ({ delivery, kind }: Pick<LoggedMessage, "delivery" | "kind">) => delivery !== "failed" || kind === "merged" || kind === "wait";
/** One session and a time. */
const promptKey = (session: Side, at: number) => `${session} ${at}`;

const CHANGE_KINDS = ["brief", "hand-back", "findings", "merged"];
/**
 * What the mailbox's messages say of each session that worked for a project's orchestrator or was one, over what was
 * `kept` from messages it has dropped since. A merge counts however its delivery ended, because the change's worktree is
 * often gone by then, and what follows it is mostly its end, so it stands until new work: a later brief, or what is
 * handed back or found after the user gave it work themselves (`resumedAt`). Any other message that never arrived
 * changes nothing.
 */
export function recordsOf(mailbox: MailboxState, kept: (session: Side) => ChangeRecord | undefined): Map<Side, ChangeRecord> {
  const records = new Map<Side, ChangeRecord>();
  const recordOf = (session: Side) => records.get(session) ?? kept(session) ?? {};
  for (const session of mailbox.formerOrchestrators) records.set(session, { ...recordOf(session), led: true });
  const project = (side: Side) => side.startsWith("orchestrator:") ? side.slice("orchestrator:".length) : undefined;
  for (const { from, to, kind, at, delivery } of mailbox.messages) {
    if (!to || !CHANGE_KINDS.includes(kind) || !counts({ delivery, kind })) continue;
    const sent = project(from), got = project(to), session = sent === undefined ? from : to;
    // Between two orchestrators, or two sessions, no change moves on.
    if ((sent === undefined) === (got === undefined)) continue;
    const before = recordOf(session), next = { ...before, project: sent ?? got! };
    // Between a merge and the new work after it nothing counts. By time, because the messages are gone through again over
    // what they made before, also once the mailbox dropped the merge and not yet what crossed it.
    const resumedAt = resumedOf(before), briefed = kind === "brief" && sent !== undefined;
    if (briefed && before.at !== undefined && at > before.at) next.resumedAt = resumedAt ?? at;
    if (kind === "merged" || before.at === undefined || at >= (resumedOf(next) ?? Infinity)) {
      if (kind === "merged" && sent !== undefined) Object.assign(next, { stage: "merged", at });
      else if (kind === "findings" && sent !== undefined) next.stage = "fixing-findings";
      else if (kind === "hand-back" && got !== undefined) next.stage = "handed-back";
      else next.stage = briefed && before.stage === "merged" ? "building" : next.stage ?? "building";
    }
    records.set(session, next);
  }
  return records;
}

/** Whether `lead`, an orchestrator, has `session`'s change in review: it was handed back, and `lead` says it reviews it. */
const inReview = (mailbox: MailboxState | undefined, lead: Side | undefined, session: Side, stage: Stage | undefined) =>
  stage === "handed-back" && !!lead && !!mailbox?.reports.get(lead)?.reviewing.includes(session);

/**
 * Who builds a feature together, from what each session says by itself: itself and the others it names. One session may
 * know of fewer than another does, so a claim whose sessions are all in a larger one is about that one. The newest
 * claim names the feature.
 */
function claimsOf(reports: Map<Side, Report>) {
  const claims = [...reports].flatMap(([session, { at, feature }]) => feature ? [{ at, feature, members: new Set([session, ...feature.sessions]) }] : [])
    .sort((a, b) => b.members.size - a.members.size || b.at - a.at);
  const groups: (typeof claims)[] = [];
  for (const claim of claims) {
    const group = groups.find(([largest]) => [...claim.members].every((side) => largest!.members.has(side)));
    if (group) group.push(claim); else groups.push([claim]);
  }
  return groups.map((group) => {
    const members = [...group[0]!.members].sort(), firsts = [...new Set(group.flatMap(({ feature }) => feature.mergesFirst && group[0]!.members.has(feature.mergesFirst) ? [feature.mergesFirst] : []))];
    return { members, name: group.reduce((a, b) => b.at > a.at ? b : a).feature.name, first: firsts.length > 1 ? "disagree" as const : firsts[0] };
  });
}

/** How many of a project's sessions stay on the graph with it, however old. */
const NEWEST = 2;
/** Which of one project's sessions those are: of the ones that `mayStay`, as `sessionsIn` says, the last that came to rest. */
const newestOf = <E extends { mayStay: boolean; restedAt: number }>(own: readonly E[]) => own.filter(({ mayStay }) => mayStay).sort((a, b) => b.restedAt - a.restedAt).slice(0, NEWEST);
/** The project a session works for: the one whose role it holds, or its folder's. Once its worktree is gone from git's
    list, only its messages say which project it worked for. */
function projectOf(folder: string, held: string | undefined, record: ChangeRecord | undefined, places: Places) {
  const place = places.placeOf(folder);
  return held ?? (place.listed ? place.project : record?.project ?? place.project);
}
/** By session the project whose role it holds. A role stored under what is now another project's folder, from before its
    Git data moved out of it, is out of date. */
function rolesIn(mailbox: MailboxState | undefined, places: Places) {
  const moved = new Set(places.projects.flatMap(({ path, folder }) => path === folder ? [] : [folder]));
  return new Map([...mailbox?.orchestrators ?? []].flatMap(([project, session]) => session && !moved.has(project) ? [[session, project] as const] : []));
}

/** Where a change stands. `held`: the project whose role the session holds. `stage`: absent for what is no change, or none any more;
    what the user gave it after its merge is no change with a stage until it is handed back or briefed: often it is only a question,
    and nothing says that it is unfinished. */
function changeOf(record: ChangeRecord | undefined, { session, held, project, place, mailbox }: { session: Side; held: string | undefined; project: string; place: { linked: boolean }; mailbox: GraphFacts["mailbox"] }) {
  const said = record?.stage ?? "building", resumedAt = said === "merged" ? resumedOf(record) : undefined;
  const stage: Stage = inReview(mailbox, mailbox?.orchestrators.get(project), session, said) ? "in-review" : said;
  // A session that gave its role to another has handed its work over.
  const change = held === undefined && !record?.led && resumedAt === undefined && (!!mailbox?.reports.get(session) || place.linked);
  return { said, resumedAt, stage, change };
}

/** Each session as those facts make it, also one that no longer shows, and by session the project whose role it holds.
    `sessionOf` makes one of a row that is not among them. */
function sessionsIn({ rows, mailbox, recordOf, places, now, choiceOf, stands, asks: rules, hideAfterHours, incomplete, gone, takeovers, quiet: records, prompted, unread }: Omit<GraphFacts, "hidden">) {
  const messages = mailbox?.messages ?? [], roleOf = rolesIn(mailbox, places);
  const questions = new Map<Side, AskedQuestion[]>();
  for (const question of mailbox?.questions ?? [])
    if (stands(question.id) !== "settled") questions.set(question.session, [...questions.get(question.session) ?? [], question]);
  const about = new Map<Side, LoggedMessage[]>(); // each side's messages, in order
  for (const message of messages) for (const side of new Set([message.from, message.to]))
    if (side) { const own = about.get(side); if (own) own.push(message); else about.set(side, [message]); }

  const found = new Set(rows.map(sideOf)), reached = new Set(rows.filter((row) => !noMessage(row, gone)).map(sideOf));
  // A newer reply or question ends the user's choice.
  const closing = (row: FullRow, asked: AskedQuestion[]) => { const saved = choiceOf(row.agent, row.id); return saved && row.replyRevision <= saved.replyRevision && !asked.some(({ at }) => at > saved.at) ? saved : undefined; };
  const led = new Set([...roleOf.values(), ...takeovers.keys()]), asksNow = (side: Side) => (questions.get(side) ?? []).some(({ id }) => stands(id) === "open");
  // An orchestrator that asks the user something has said who is needed, and that question is the user's card.
  const askingLeads = new Set(rows.flatMap((row) => { const held = roleOf.get(sideOf(row)); return held !== undefined && (needsUser(row) || asksNow(sideOf(row))) ? [held] : []; }));
  const rowOf = new Map(rows.map((row) => { const held = roleOf.get(sideOf(row)); return [held === undefined ? sideOf(row) : roleSide(held), row] as const; }));
  const waitsOf = (key: Side) => (about.get(key) ?? []).filter((message) => message.from === key && message.to && message.replyDue);
  /** Whether the agent of a side could not be read now, so that its missing row says nothing. */
  const isUnread = (side: Side) => { const project = side.startsWith("orchestrator:") ? side.slice("orchestrator:".length) : undefined, session = project === undefined ? side : mailbox?.orchestrators.get(project); return !!session && !!unread?.has(session.slice(0, session.indexOf(":")) as Agent); };
  /** Whether `key` can still act, for those that wait for its reply: it follows what that one waits for to its end. An end that
      is gone, finished or in `seen` already, which it then waits for in a circle, brings nothing, and neither does one that is
      quiet where nobody is asked about it. An orchestrator is always an end. What an agent cannot say now counts as able to act,
      but not with `sure`, which ends no question on a guess. */
  function canAct(key: Side, sure: boolean, seen: Set<Side>): boolean {
    if (seen.has(key)) return false;
    seen.add(key);
    const row = rowOf.get(key);
    if (!row) return !sure && isUnread(key);
    const session = sideOf(row), held = roleOf.get(session), waits = waitsOf(key);
    if (row.finished || closing(row, questions.get(session) ?? [])) return false;
    if (row.status === "running" || (row.uncertain && !sure) || needsUser(row) || asksNow(session)) return true;
    if (held === undefined && waits.length) return waits.some(({ to }) => canAct(to!, sure, seen));
    const project = projectOf(row.folder, held, recordOf(session), places);
    return !records || (led.has(project) && !!records.of(project)) || now - Math.max(row.lastWriteAt, about.get(key)?.at(-1)?.at ?? 0) < QUIET;
  }
  function sessionOf(row: FullRow) {
    const session = sideOf(row), held = roleOf.get(session), key = held === undefined ? session : roleSide(held);
    const place = places.placeOf(row.folder), record = recordOf(session), project = projectOf(row.folder, held, record, places);
    const report = mailbox?.reports.get(session), own = about.get(key) ?? [];
    const needs = mailbox && rules ? rules.of(session, mailbox, places.projects, { own: project, found: (side) => reached.has(side) }) : [];
    const asked = (questions.get(session) ?? []).filter((question) => !rules?.covers(session, question, needs));
    const { said, resumedAt, stage, change } = changeOf(record, { session, held, project, place, mailbox });
    const merged = held === undefined && said === "merged" && resumedAt === undefined;
    // Sessions write a question in their reply too, so a reply that only asks is that question. A prompt is its own.
    const request = needsUser(row) && !(asked.length && row.status !== "waiting" && row.status !== "blocked");
    // What the user has answered, with the answer on its way, waits for them no more.
    const working = row.status === "running", asks = request || asked.some(({ id }) => stands(id) === "open") || needs.some(({ offers }) => offers.length);
    const open = asked.length + needs.length > 0;

    const closed = closing(row, asked);
    const unfinished = change && !merged && !closed && (stage === "building" || stage === "fixing-findings");

    const waits = waitsOf(key), owes = own.filter((message) => message.to === key && message.replyDue);
    // What last gave it something to do; for an orchestrator, what it still owes. A `wait` is no such thing, and lets what came
    // before it rest. A `note` is one: a message sent without a kind is logged as that, and may be what brings the work.
    const isWait = ({ kind }: LoggedMessage) => kind === "wait", owed = held === undefined ? owes : owes.filter(({ from, seq }) => !own.some((message) => isWait(message) && message.to === from && message.seq > seq));
    const input = (held === undefined ? own.findLast((message) => message.to === key && message.from !== key && !isWait(message) && counts(message)) : owed.at(-1))?.at ?? 0;
    /** Whether what happened at that time still says all there is about its work: nothing came to it since. The user's own
        words bring an orchestrator no work that the record knows, so only a message it owes an answer to counts for one. */
    const holds = (at: number | undefined) => at !== undefined && at >= input && !(held === undefined && prompted?.(session, at));
    const toldToWait = held === undefined && holds(own.findLast((message) => isWait(message) && message.from === roleSide(project) && message.to === key)?.at);

    // The user is done with a finished session, but not with what it still asks through the mailbox.
    const finished = row.finished && !open;
    // Open work is what the mailbox's record says. Without an orchestrator nobody is there to ask, so there only a change whose turn was
    // cut off has any, also once one comes. Who waits for a reply has none while the reply can still come; an orchestrator has, while other work of its is out.
    const saved = records?.of(project), question = saved?.question?.sessions.includes(key) ? saved.question : undefined, recorded = (unfinished && !!record?.stage && own.length > 0) || owed.length > 0; // what is only kept of messages the mailbox dropped long ago is nothing to ask about
    const byRecord = question ? question.asked || question.unreached : led.has(project), has = !closed && !finished && !toldToWait && (byRecord ? recorded : unfinished && !!row.cutOff);
    const ableToAct = (sure: boolean) => { const seen = new Set([key]); return held === undefined && waits.some(({ to }) => canAct(to!, sure, seen)); };
    const work = has && !ableToAct(false);
    const otherSigns = [report?.at ?? 0, input, ...owes.map(({ at }) => at)], lastSign = Math.max(row.lastWriteAt, ...otherSigns);
    // An agent also writes to an idle transcript, so the last message says when it came to rest. Never later than its last write.
    const restedAt = Math.min(row.lastEntryAt || Infinity, row.lastWriteAt), quietSince = Math.max(restedAt, ...otherSigns);
    const named = holds(saved?.named[key]), pending = has && named && !!question && !ableToAct(true);
    const quiet = (work || pending) && !working && !asks && !open && !row.uncertain && !incomplete && now - lastSign >= QUIET;
    // A session is asked about once for what it has to do, and not at all for what was quiet before the app first looked.
    const fresh = work && !named && quietSince > (saved?.from ?? Infinity);
    const stopped = quiet && pending && (!question.asked || (now - question.at >= ANSWER && !askingLeads.has(project)));
    const wasAsked = quiet && pending && !stopped;
    const waitsFor = wasAsked ? undefined : waits.findLast(({ kind }) => kind !== "brief")?.to;
    const state: GraphState = asks ? "asking" : working ? "working" : closed ? "closed" : stopped ? "stopped" : merged ? "merged"
      : held !== undefined ? "asleep" : waitsFor || wasAsked || (toldToWait && recorded) ? "waiting" : "idle";
    const since = state === "closed" ? closed!.at : state === "merged" ? record!.at! : row.lastWriteAt;
    // What works, asks or stopped always stays, and so does work that is or will be asked about, and a session while the
    // user's answer is on its way. The rest leaves by its last message.
    const left = pending || fresh || (work && !records);
    const underWay = (message: LoggedMessage) => message.delivery === "sending" || message.delivery === "waiting";
    const stays: Hold | undefined = state === "asking" || state === "working" || state === "stopped" ? state : open ? "answering"
      // An orchestrator deals with what came for it, or is on its way, before it rests.
      : held !== undefined && !closed && (left || own.some((message) => message.to === key && underWay(message))) ? "pending"
        : left ? "unfinished" : undefined;
    // Otherwise it rests at once, unless it waits for something: a reply, a message of its own under way, or a session it
    // started that has written nothing yet. One it briefed is on the graph itself. While its agent cannot say what runs, it
    // may be working or asking.
    const rests = held !== undefined && !row.uncertain && !waits.some(({ kind, to }) => !["brief", "findings"].includes(kind) || !found.has(to!))
      && !own.some((message) => message.from === key && underWay(message));
    const restsSince = state === "closed" || state === "merged" ? since : restedAt;
    const restShown = Math.min(hideAfterHours * HOUR, state === "closed" || state === "merged" ? DONE_SHOWN : Infinity);
    const shown = !finished && (!!stays || (!rests && now - restsSince < restShown));
    // A worker's that neither the user nor cleanup is done with.
    const mayStay = !row.finished && held === undefined && !record?.led && !closed;
    const { reviewing: _, needsProject: __, feature: ___, ...summary } = report ?? { reviewing: [] };
    // Its step from before the new work is over, and is most often the merge.
    if (report && resumedAt !== undefined && report.at < resumedAt) delete (summary as Partial<Report>).now;
    const drawn: GraphSession = { key, conversation: { agent: row.agent, id: row.id }, title: row.title, ...(row.sent ? { sent: row.sent } : {}), ...(row.sender ? { sender: row.sender } : {}), ...(row.named ? { named: true as const } : {}), agentName: agentNames[row.agent],
      status: row.status, state, since, lastUsedAt: row.lastWriteAt, ...(change ? { stage } : {}), ...(state === "waiting" && waitsFor ? { waitsFor } : {}),
      ...(question && (wasAsked || stopped) ? { quiet: { since: quietSince, ...(question.asked ? { asked: { at: question.at, text: question.asked, until: question.at + ANSWER } } : row.cutOff ? { cutOff: true as const } : {}) } } : {}),
      ...(row.asked ? { asked: row.asked } : {}), ...(row.lastReply ? { lastReply: row.lastReply } : {}), replyRevision: row.replyRevision,
      ...(report ? { report: summary as Omit<Report, "reviewing" | "needsProject" | "feature"> } : {}), ...(place.onDevice ? { onDevice: true as const } : {}) };
    return { drawn, project, orchestrates: held !== undefined, shown, stays: finished ? undefined : stays, mayStay, startedAt: row.startedAt, row, asked, needs, request, own, restedAt, stoppedAt: stopped ? question!.at + (question!.asked ? ANSWER : 0) : undefined, pending, quietSince, due: quiet && fresh, mergedAt: held === undefined ? record?.at : undefined };
  }

  const all = rows.map(sessionOf), nameIn = calledIn(namesOf(places)), cannot = ({ row }: typeof all[number]) => noMessage(row, gone);
  const leads = new Map(all.filter((entry) => entry.orchestrates && !cannot(entry)).map((entry) => [entry.project, { ...recipientOf(entry.row), title: nameIn(entry) }]));
  for (const entry of all) { const why = cannot(entry), to = leads.get(entry.project); if (why) entry.drawn.instead = { why, ...(to ? { to } : {}) }; }
  return { all, roleOf, sessionOf, led, isUnread, leadOf: new Map(all.filter(({ orchestrates }) => orchestrates).map((entry) => [entry.project, entry])) };
}

/** What to ask about quiet sessions now (quiet-sessions.ts): nothing of a hidden project, nor of a session that may be in one. */
export function quietIn(facts: GraphFacts): QuietNow {
  const { all, led, leadOf, isUnread } = sessionsIn(facts), keys = new Set(all.map(({ drawn }) => drawn.key)), hidden = hiddenIn(facts.hidden, facts.places), isOwn = surelyOwn(facts), projects: QuietNow["projects"] = new Map();
  // One whose agent cannot be read now may still be quiet.
  const isOver = (question: QuietQuestion | undefined) => !!question && !question.sessions.some((side) => !keys.has(side) && isUnread(side));
  for (const { project, due, pending, quietSince, drawn: { key }, row } of all) {
    if (hidden.has(project)) continue;
    const now = projects.get(project) ?? { led: led.has(project), stuck: false, due: [], over: isOver(facts.quiet?.of(project)?.question) };
    projects.set(project, now);
    if (pending) now.over = false;
    if (due && isOwn(row.folder, project)) now.due.push({ key, since: quietSince });
  }
  // One that works, asks the user or changes is not stuck, however long that takes: it is asked once it is free.
  for (const [project, now] of projects) {
    const lead = leadOf.get(project);
    now.stuck = now.led && !facts.takeovers.has(project) && now.due.some(({ since }) => facts.now - since >= QUIET + ANSWER)
      && (lead ? (!lead.row.uncertain && !["working", "asking"].includes(lead.drawn.state) && facts.now - lead.row.lastWriteAt >= ANSWER) : !isUnread(roleSide(project)));
  }
  return { at: facts.now, hidden, projects };
}

/** What an entry of `sessionsIn` is called where only its name shows. */
const calledIn = (nameOf: (project: string) => string) => ({ drawn, project, orchestrates }: { drawn: GraphSession; project: string; orchestrates: boolean }) =>
  orchestrates ? orchestratorOf(nameOf(project)) : drawn.title || "Untitled session";

/** What sessions did from `from` to `to`, by those facts, taken at `to`. A session in a hidden project adds nothing.
    One the cleanup finished meanwhile is told of like any other: the user has not seen what it did. */
export function happenedIn(facts: GraphFacts, { from, to, last }: Pick<Absence, "from" | "to" | "last">): Happened {
  const { places, stands } = facts, { all } = sessionsIn(facts), hidden = hiddenIn(facts.hidden, places), nameOf = namesOf(places), nameIn = calledIn(nameOf);
  const within = (at: number | undefined) => at !== undefined && at > from && at <= to;
  const entries = all.filter(({ project }) => !hidden.has(project));
  const called = (entry: typeof all[number]): Named =>
    ({ conversation: entry.drawn.conversation, title: nameIn(entry), project: entry.project, projectName: nameOf(entry.project) });
  const changed = entries.flatMap((entry): Change[] => {
    const { drawn: { key, stage, state }, row, own, asked, needs, request, orchestrates, restedAt, stoppedAt, mergedAt } = entry;
    const sent = (kind: LoggedMessage["kind"], side: "from" | "to") => own.findLast((message) => message.kind === kind && message[side] === key && message.delivery !== "failed")?.at;
    const failed = own.findLast((message) => message.from === key && !counts(message) && within(message.at));
    const times: Record<Change["kind"], number | undefined> = {
      asked: [...asked.filter(({ id }) => stands(id) === "open").map(({ at }) => at), ...needs.filter(({ offers }) => offers.length).map(({ at }) => at), ...(request ? [restedAt] : [])].filter(within).at(-1),
      merged: mergedAt, stopped: stoppedAt,
      // One that went later after all is no failure.
      undelivered: failed && !own.some((message) => message.at > failed.at && message.from === key && message.to === failed.to && message.delivery !== "failed") ? failed.at : undefined,
      findings: stage === "fixing-findings" ? sent("findings", "to") : undefined,
      "handed-back": stage === "handed-back" || stage === "in-review" ? sent("hand-back", "from") : undefined,
      // An orchestrator starts and writes for others, and what it did shows with them.
      started: orchestrates ? undefined : row.startedAt,
      active: orchestrates || state === "working" || row.uncertain ? undefined : row.lastEntryAt,
    };
    const kind = CHANGES.find((kind) => within(times[kind]));
    return kind ? [{ kind, at: times[kind]!, ...called(entry) }] : [];
  }).sort((a, b) => CHANGES.indexOf(a.kind) - CHANGES.indexOf(b.kind) || b.at - a.at);
  const left = last && entries.find(({ row }) => sideOf(row) === sideOf(last.conversation));
  return { ...(left ? { left: called(left) } : {}), changed };
}
const CHANGES_SHOWN = 12;
const LISTING_WAIT = 10 * 60_000; // ms after the user came back
/** An absence without the projects hidden now, or nothing when that leaves nothing to say. */
function awayOf({ id, from, to, last, happened }: Absence & { happened: Happened }, hidden: ReadonlySet<string>): Away | undefined {
  const shown = happened.changed.filter(({ project }) => !hidden.has(project)), left = happened.left && !hidden.has(happened.left.project) ? happened.left : undefined;
  if (!left && !shown.length) return;
  const drawn = <T extends Named>({ project: _, ...named }: T) => named;
  return { id, from, to, ...(left ? { left: { ...drawn(left), ...(last?.was ? { was: last.was } : {}) } } : {}), changed: shown.slice(0, CHANGES_SHOWN).map(drawn),
    ...(shown.length > CHANGES_SHOWN ? { more: shown.length - CHANGES_SHOWN } : {}) };
}

/**
 * Where a project stands, by its sessions, whether its orchestrator is changing and what the user chose: `on` the graph or
 * not, and `stays`, why `down` does not count now. What needs the user, or works, is on the graph whatever they chose, and
 * their choice counts again after that. Without one, a session that shows by its age keeps it there.
 * In a project put down the rest is out of sight at once, which would else show for the hours of Hide after: a session that
 * only waits for a reply, and a message that could not be delivered.
 */
function standingOf(sessions: ReturnType<typeof sessionsIn>["all"], { takeover, chosen }: { takeover: boolean; chosen?: GraphPlace }): { on: boolean; stays?: Hold } {
  const showing = sessions.filter(({ shown }) => shown);
  const stays = strongest([...showing.map(({ stays }) => stays), ...takeover ? ["takeover" as const] : [],
    ...showing.some(({ row }) => row.uncertain) ? ["uncertain" as const] : []]);
  return { on: !!stays || chosen === "up" || (chosen !== "down" && showing.length > 0), ...(stays ? { stays } : {}) };
}

/** The graph those facts make. */
export function graphOf(facts: GraphFacts): Omit<Graph, "notice" | "warning" | "incomplete"> {
  const { rows, mailbox, places, stands, hideAfterHours, takeovers, incomplete } = facts, { all, roleOf } = sessionsIn(facts);
  const hidden = hiddenIn(facts.hidden, places), messages = mailbox?.messages ?? [];
  const byProject = new Map<string, typeof all>([...places.projects.map(({ path }) => path), ...roleOf.values(), ...takeovers.keys()].map((project) => [project, []]));
  for (const entry of all) { const own = byProject.get(entry.project); if (own) own.push(entry); else byProject.set(entry.project, [entry]); }
  // What the user put somewhere counts for a project that is still found. While nobody can say who holds a role, a project put down shows by its sessions all the same.
  const put = [...chosenIn(facts.chosen ?? [], places)].filter(([project]) => byProject.has(project)), chosen = new Map(put.filter(([, place]) => !(incomplete && place === "down")));
  const standing = new Map([...byProject].map(([project, own]) => [project, standingOf(own, { takeover: takeovers.has(project), chosen: chosen.get(project) })]));
  const present = new Set([...standing].flatMap(([project, { on }]) => on ? [project] : []));
  const newest = new Set([...byProject.values()].flatMap(newestOf));
  const waitingFor = (project: string) => { const key = roleSide(project), count = messages.filter(({ to, from, delivery }) => to === key && from !== key && delivery === "waiting").length; return count ? { messagesWaiting: count } : {}; };
  const drawable = all.filter((entry) => present.has(entry.project) && (entry.orchestrates || entry.shown || newest.has(entry)))
    .sort((a, b) => a.startedAt - b.startedAt || a.drawn.key.localeCompare(b.drawn.key));
  const shown = drawable.filter(({ project }) => !hidden.has(project));

  const menu = new Map(places.projects.map(({ path }, index) => [path, index]));
  const nameOf = namesOf(places), nameIn = calledIn(nameOf);
  const inOrder = (projects: Iterable<string>) => [...new Set(projects)].sort((a, b) => (menu.get(a) ?? Infinity) - (menu.get(b) ?? Infinity) || nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b));
  // When each project was last active: a transcript that was not read counts by its last write.
  const read = new Set(rows.map(sideOf)), writtenAt = new Map<string, number>();
  for (const one of facts.older ?? []) if (!read.has(sideOf(one))) {
    const project = projectOf(one.folder, roleOf.get(sideOf(one)), facts.recordOf(sideOf(one)), places);
    writtenAt.set(project, Math.max(one.lastWriteAt, writtenAt.get(project) ?? 0));
  }
  const leadOf = (project: string) => byProject.get(project)?.find(({ orchestrates }) => orchestrates);
  function restedAtOf(project: string): { restedAt?: number } {
    const at = leadOf(project)?.restedAt ?? Math.max(writtenAt.get(project) ?? 0, ...(byProject.get(project) ?? []).map(({ restedAt }) => restedAt));
    return at ? { restedAt: at } : {};
  }
  const projects = inOrder(present).filter((project) => !hidden.has(project))
    .map((project): GraphProject => {
      const key = roleSide(project), orchestrator = shown.find((entry) => entry.project === project && entry.orchestrates)?.drawn;
      const { stays } = standing.get(project)!;
      return { key, name: nameOf(project), ...(orchestrator ? { orchestrator } : {}), ...waitingFor(project), ...(stays ? { stays: HOLDS[stays] } : {}), ...restedAtOf(project),
        ...(takeovers.has(project) ? { takeover: takeovers.get(project) } : {}),
        sessions: shown.filter((entry) => entry.project === project && !entry.orchestrates).map(({ drawn }) => drawn) };
    });

  const ends = new Set(projects.flatMap(({ key, sessions }) => [key, ...sessions.map((session) => session.key)]));
  for (const { drawn } of shown) {
    const lead = [...hidden].find((project) => roleSide(project) === drawn.waitsFor), session = all.find(({ drawn: { key }, project }) => key === drawn.waitsFor && hidden.has(project));
    if (lead !== undefined) drawn.waitsForName = orchestratorOf(nameOf(lead));
    else if (session) drawn.waitsForName = nameIn(session);
  }
  const isOwn = surelyOwn(facts);
  for (const { drawn, row, project } of shown) if (!isOwn(row.folder, project)) drawn.mayBeHidden = true;
  const lines = new Map<string, GraphLine>();
  for (const { from, to, kind, at, delivery, reason, replyDue } of messages) {
    if (!to || from === to || !ends.has(from) || !ends.has(to)) continue;
    const [a, b] = [from, to].sort(), pair = JSON.stringify([a, b]);
    // A brief stays due for as long as its session builds, which is work and no reply to wait for.
    const open = replyDue && kind !== "brief" ? { from, to, at } : lines.get(pair)?.due;
    lines.set(pair, { a, b, newest: { from, to, kind, at, delivery, ...(reason ? { reason } : {}) }, ...(open ? { due: open } : {}) });
  }

  const bySide = new Map(all.map((entry) => [sideOf(entry.row), entry]));
  // Only what sessions that may show say: a hidden one's words are nowhere here.
  const heard = new Map([...mailbox?.reports ?? []].filter(([side]) => bySide.has(side) && !hidden.has(bySide.get(side)!.project)));
  const features = claimsOf(heard).flatMap(({ members, name, first }): GraphFeature[] => {
    const halves = members.map((side): GraphHalf => {
      const entry = bySide.get(side);
      if (!entry) return { key: side, away: "unknown" };
      const { drawn, project } = entry;
      if (hidden.has(project)) return { key: drawn.key, away: "hidden", name: nameIn(entry) };
      return { key: drawn.key, project: nameOf(project), ...(ends.has(drawn.key) ? {} : { away: "left" as const, session: drawn }) };
    });
    if (halves.every(({ away }) => away)) return [];
    return [{ key: members.join("|"), name, halves, ...(first ? { first: first === "disagree" ? first : halves[members.indexOf(first)]!.key } : {}) }];
  });

  /** What waits for the user in these sessions and in the takeovers of the projects `within` names. */
  function waitingIn(entries: typeof shown, within: (project: string) => boolean): GraphWaiting[] {
    return [...entries.flatMap(({ drawn, project, row, asked, needs, own }): GraphWaiting[] => {
      const session = drawn.key;
      return [...asked.map(({ id, at, text, choices, files }) => ({ kind: "question" as const, session, at, id, text, choices, ...(files ? { files } : {}), laterMessages: own.filter((message) => message.at > at).length,
          ...(stands(id) === "answering" ? { answering: true as const } : {}) })),
        ...needs.map((ask) => ({ kind: "project" as const, session, at: ask.at, ask: named(ask, project, rows, nameOf), ...(ask.offers.length ? {} : { answering: true as const }) })),
        ...(needsUser(row) ? [{ kind: "request" as const, session, at: row.lastWriteAt, conversation: drawn.conversation }] : [])];
    }), ...[...new Set(entries.flatMap(({ drawn, project }) => drawn.state === "stopped" ? [project] : []))].map((project): GraphWaiting => {
      const own = entries.filter((entry) => entry.project === project && entry.drawn.state === "stopped"), { id, asked, at } = facts.quiet!.of(project)!.question!;
      return { kind: "stopped", session: roleSide(project), id, at: own[0]!.stoppedAt!, ...(asked ? { asked: at } : {}), ...(own.every(({ drawn }) => drawn.quiet!.cutOff) ? { cutOff: true as const } : {}), ...([...roleOf.values()].includes(project) ? { again: true as const } : {}),
        sessions: own.map((entry) => ({ key: entry.drawn.key, title: nameIn(entry), since: entry.quietSince })).sort((a, b) => a.since - b.since || a.title.localeCompare(b.title)) };
    }), ...[...takeovers].flatMap(([project, { needsUser, at, id, rev, from }]): GraphWaiting[] => needsUser && within(project) ? [{ kind: "handover", session: roleSide(project), at, id, rev, ...(from ? {} : { first: true as const }) }] : [])];
  }
  const waiting = waitingIn(shown, (project) => !hidden.has(project));
  const waitingHidden = new Map([...hidden].map((project) => [roleSide(project), waitingIn(drawable.filter((entry) => entry.project === project), (own) => own === project).filter(({ kind }) => kind !== "stopped")]));
  const known = new Map(places.projects.map((project) => [project.path, project]));
  const everyone = inOrder([...menu.keys(), ...present, ...roleOf.values(), ...put.map(([project]) => project), ...hidden]);
  const workspaces = everyone.map((project): GraphWorkspace => {
    const { folder, targets } = known.get(project) ?? {}, entry = { key: roleSide(project), project: folder ?? project, name: nameOf(project), ...(targets ? { targets } : {}) };
    return hidden.has(project) ? { ...entry, hidden: true } : entry;
  });
  const quietOf = (project: string): QuietProject => {
    const lead = leadOf(project), workers = (byProject.get(project) ?? []).filter((entry) => !entry.orchestrates && (entry.shown || newest.has(entry)));
    const kind = mailbox?.orchestrators.get(project) ? "led" : !known.has(project) || known.get(project)!.git ? "free" : "folder";
    return { key: roleSide(project), name: nameOf(project), ...(incomplete ? {} : { kind }), ...(lead ? { orchestrator: lead.drawn } : {}), ...restedAtOf(project), ...waitingFor(project), ...(workers.length ? { brings: workers.length } : {}) };
  };
  const quiet = everyone.filter((project) => !present.has(project) && !hidden.has(project)).map(quietOf).sort((a, b) => (b.restedAt ?? 0) - (a.restedAt ?? 0));
  return { projects, lines: [...lines.values()], features, waiting, waitingHidden, hideAfterHours, quiet, workspaces };
}

/** Whether a session's folder is surely its project's and no hidden one's (`mayBeHidden`), each folder asked once. */
function surelyOwn({ hidden: saved, places, ownRepositories }: GraphFacts): (folder: string, project: string) => boolean {
  const hidden = hiddenIn(saved, places), known = new Map<string, boolean>();
  if (!hidden.size) return () => true;
  const folderOf = new Map(places.projects.map(({ path, folder }) => [path, folder])), isOwn = ownRepositories?.([...hidden].flatMap((project) => [project, folderOf.get(project) ?? project]));
  return (folder, project) => {
    const asked = JSON.stringify([folder, project]), own = known.get(asked) ?? !!isOwn?.(folder, folderOf.get(project) ?? project);
    known.set(asked, own);
    return own;
  };
}

/** What `graph`, made of those facts, leaves out. */
function besideOf(facts: GraphFacts, { projects, quiet }: Pick<Graph, "projects" | "quiet">): BesideGraph {
  const { rows, older = [], mailbox, places, recordOf } = facts, roleOf = rolesIn(mailbox, places), isOwn = surelyOwn(facts);
  const drawn = new Map([...projects, ...quiet].flatMap(({ orchestrator, ...rest }) => [...orchestrator ? [orchestrator] : [], ..."sessions" in rest ? rest.sessions : []]).map((session) => [sideOf(session.conversation), session]));
  const told = new Map<Side, number>();
  for (const { from, to, kind, at, delivery } of mailbox?.messages ?? []) {
    if (!counts({ delivery, kind })) continue;
    for (const side of [to, ...kind === "hand-back" ? [from] : []]) if (side) told.set(side, Math.max(at, told.get(side) ?? 0));
  }
  const rest = new Map<Side, RestingSession>();
  for (const { agent, id, folder, lastWriteAt } of [...rows, ...older]) {
    const side = sideOf({ agent, id }), record = recordOf(side), project = projectOf(folder, roleOf.get(side), record, places);
    const { stage, change } = changeOf(record, { session: side, held: roleOf.get(side), project, place: places.placeOf(folder), mailbox });
    if (!drawn.has(side)) rest.set(side, { conversation: { agent, id }, project: roleSide(project), lastWriteAt, ...(change ? { stage } : {}), ...(isOwn(folder, project) ? {} : { mayBeHidden: true as const }) });
  }
  return { rest: [...rest.values()], of: new Map(rows.flatMap(({ agent, id, folder }) => {
    const side = sideOf({ agent, id }), session = drawn.get(side);
    return session ? [[side, { folder, toldAt: Math.max(told.get(side) ?? 0, told.get(session.key) ?? 0) }] as const] : [];
  })) };
}

/** Whether the folder of a session is on this computer and is not there. */
const isGone = async (folder: string) => placeOf(folder).device === LOCAL_DEVICE && await folderGone(folder);

/** Of the folders that a session of `rows` at rest would start in, those that are not there: each looked at once. */
async function goneOf(rows: Pick<FullRow, "needsFolder" | "folder">[]): Promise<ReadonlySet<string>> {
  const folders = [...new Set(rows.flatMap(({ needsFolder, folder }) => needsFolder ? [folder] : []))], gone = await Promise.all(folders.map(isGone));
  return new Set(folders.filter((_, index) => gone[index]));
}
/** Why this session cannot get a message now, if it cannot. `gone` has the folders that are not there. */
const noMessage = ({ needsFolder, folder }: Pick<FullRow, "needsFolder" | "folder">, gone: ReadonlySet<string> | undefined): NoMessage | undefined => needsFolder && gone?.has(folder) ? "folder-gone" : undefined;

/** The graph over this computer's sessions, mailbox and saved choices. `placed` has where the user put projects, and `places` answers the projects as last listed. */
export function createSessionGraph({ listing, mailbox, records: kept, choices, questions, asks, hideAfter, hidden, places, placed, takeovers, absence, quiet: quietRecords = () => undefined }: {
  listing: (wanted: (conversation: { agent: Agent; id: string; folder: string; lastWriteAt: number }) => boolean, quiet?: boolean) => Promise<{ rows: FullRow[]; older: OlderConversation[]; warning?: string; unread?: ReadonlySet<Agent> }>;
  mailbox: Pick<MailboxLog, "read">; records: Pick<ChangeRecords, "get" | "keep">;
  choices: Pick<GraphChoices, "get">; questions: Pick<Decisions, "stands">; asks: Pick<ProjectAskRules, "of" | "covers" | "sessions" | "possible">; hideAfter: Pick<GraphHideAfter, "hours">; hidden: Pick<GraphHidden, "projects" | "certain">; placed: Pick<GraphPlaces, "projects">; places: () => Promise<Places>;
  takeovers: () => Promise<Map<string, TakeoverView>>; absence: () => (Absence & { happened: Happened }) | undefined;
  /** What was asked about quiet sessions, or nothing while this app does not ask. */
  quiet?: () => QuietRecords | undefined;
}) {
  // How far a session's transcript was looked through for what the user wrote after a time, and when it was last written then, so
  // that only what is written since is read, and nothing while it is unchanged.
  const looked = new Map<string, { end: number; writtenAt: number; at?: number }>();
  /** When the user first wrote to a session after `time`, if they did. */
  async function promptAfter(row: FullRow, time: number): Promise<number | undefined> {
    const key = promptKey(sideOf(row), time), known = looked.get(key);
    if (known?.at !== undefined || known?.writtenAt === row.lastWriteAt || row.lastEntryAt <= time) return known?.at;
    // One that cannot be read now is looked at again at the next reading.
    const answer = await row.firstPrompt?.(time, known?.end ?? 0, (text) => !fromSession(text)).catch(() => undefined);
    if (answer) looked.set(key, { ...answer, writtenAt: row.lastWriteAt });
    return answer?.at;
  }
  /** The records of the merged sessions that the user first wrote to since, where that was not known yet. */
  async function resumed(rows: FullRow[], recordOf: (session: Side) => ChangeRecord | undefined) {
    const found = new Map<Side, ChangeRecord>();
    await Promise.all(rows.map(async (row) => {
      const session = sideOf(row), record = recordOf(session), merge = record?.at;
      if (record?.stage !== "merged" || merge === undefined || resumedOf(record) !== undefined) return;
      const at = await promptAfter(row, merge);
      if (at !== undefined) found.set(session, { ...record, resumedAt: at });
    }));
    return found;
  }
  /** `GraphFacts.prompted`, looked up for just what `sessionsIn` asks of it with these facts. */
  async function promptedIn(facts: GraphFacts): Promise<NonNullable<GraphFacts["prompted"]>> {
    const wanted = new Map<string, [Side, number]>(), found = new Set<string>(), rowOf = new Map(facts.rows.map((row) => [sideOf(row), row]));
    sessionsIn({ ...facts, prompted: (session, at) => { wanted.set(promptKey(session, at), [session, at]); return false; } });
    await Promise.all([...wanted].map(async ([key, [session, at]]) => { if (await promptAfter(rowOf.get(session)!, at) !== undefined) found.add(key); }));
    return (session, at) => found.has(promptKey(session, at));
  }
  /** The rows of `older` that a project on the graph, led or put somewhere needs to have its `newestOf`. Reads only
      as many transcripts as it takes to be sure. */
  async function newestAmong(older: OlderConversation[], facts: GraphFacts): Promise<FullRow[]> {
    const { all, roleOf, sessionOf } = sessionsIn(facts), rows: FullRow[] = [];
    const own = new Map<string, typeof all>([...roleOf.values(), ...chosenIn(facts.chosen ?? [], facts.places).keys(), ...facts.takeovers.keys(), ...all.map(({ project }) => project)].map((project) => [project, []]));
    for (const entry of all) own.get(entry.project)!.push(entry);
    for (const one of older) {
      if (one.cleaned) continue;
      const side = sideOf(one), entries = own.get(projectOf(one.folder, roleOf.get(side), facts.recordOf(side), facts.places));
      // None that is left was written later than this one, so none came to rest later.
      if (!entries || (newestOf(entries)[NEWEST - 1]?.restedAt ?? -Infinity) >= one.lastWriteAt) continue;
      const row = await one.read();
      if (row) { rows.push(row); entries.push(sessionOf(row)); }
    }
    return rows;
  }
  /** What every answer rests on, over each session a rule could show and each one `also` takes. `whole`: with the newest
      sessions of every project that is on the graph, led or was put somewhere, which only the graph itself needs.
      `quiet`: nothing is saved. */
  async function factsNow({ also = () => false, whole, quiet = false, asked }: { whole?: true; quiet?: boolean; asked?: QuietRecords; also?: (conversation: { agent: Agent; id: string; lastWriteAt: number }) => boolean }): Promise<{ facts: GraphFacts; notice?: string; warning?: string }> {
    // The time comes first, so that what is written during the look counts as new after it.
    const now = Date.now(), found = mailbox.read(), log = "unavailable" in found ? undefined : found, known = await places(), under = await takeovers(), hideAfterHours = hideAfter.hours, incomplete = "unavailable" in found && !found.missing;
    // What works or needs the user comes anyway.
    const named = new Set<Side>([...asks.sessions(), ...log?.reports.keys() ?? [], ...log?.questions.map(({ session }) => session) ?? [],
      ...[...log?.reports.values() ?? []].flatMap(({ feature }) => feature?.sessions ?? []), ...[...log?.orchestrators.values() ?? []].flatMap((session) => session ?? []), ...log?.messages.flatMap(({ from, to }) => [from, to ?? from]) ?? []]);
    const told = log ? recordsOf(log, (session) => kept.get(session)) : new Map<Side, ChangeRecord>(), toldOf = (session: Side) => told.get(session) ?? kept.get(session);
    const { rows: listed, older, warning, unread } = await listing((conversation) => named.has(sideOf(conversation)) || now - conversation.lastWriteAt < hideAfterHours * HOUR
      || known.placeOf(conversation.folder).linked || choices.get(conversation.agent, conversation.id) !== undefined || also(conversation), quiet);
    const first: GraphFacts = { rows: listed, mailbox: log, recordOf: toldOf, places: known, now, choiceOf: (agent, id) => choices.get(agent, id), stands: questions.stands, asks, hideAfterHours, hidden: hidden.projects, ownRepositories, chosen: placed.projects, takeovers: under, incomplete, unread, quiet: asked ?? quietRecords() };
    const rows = whole ? [...listed, ...await newestAmong(older, first)] : listed;
    let records = told;
    const again = await resumed(rows, toldOf);
    // What was handed back since the user wrote now counts.
    if (again.size) records = new Map([...again, ...log ? recordsOf(log, (session) => again.get(session) ?? kept.get(session)) : []]);
    // Unsaved, it is worked out again from the messages at the next read, for as long as the mailbox has them.
    if (!quiet) try { kept.keep(records); } catch { console.warn("How far each change is could not be saved."); }
    const facts: GraphFacts = { ...first, rows, older, gone: await goneOf(rows), recordOf: (session) => records.get(session) ?? kept.get(session) };
    return { facts: { ...facts, prompted: await promptedIn(facts) },
      ...("unavailable" in found ? { notice: found.unavailable } : {}), ...(warning ? { warning } : {}) };
  }
  async function graphNow(quiet: boolean): Promise<{ graph: Graph; facts: GraphFacts }> {
    const { facts, notice, warning } = await factsNow({ whole: true, quiet }), last = absence(), away = last && awayOf(last, hiddenIn(facts.hidden, facts.places));
    return { facts, graph: { ...graphOf(facts), ...(away ? { away } : {}), ...(notice ? { notice } : {}), ...(facts.incomplete ? { incomplete: true } : {}), ...(warning ? { warning } : {}) } };
  }
  return {
    /** `quietIn` of the sessions as they are now, over what was `asked` or else what is saved; nothing while it cannot be told which are quiet or hidden. */
    async quiet(asked?: QuietRecords): Promise<QuietNow | undefined> {
      const { facts } = await factsNow({ asked });
      return facts.incomplete || !facts.quiet ? undefined : quietIn({ ...facts, hidden: hidden.certain });
    },
    /** Whether `lead`, an orchestrator, has a change in review now; undefined while the mailbox cannot say. */
    hasReview(lead: Side): boolean | undefined {
      const log = mailbox.read();
      if ("unavailable" in log) return;
      const records = recordsOf(log, (session) => kept.get(session));
      return (log.reports.get(lead)?.reviewing ?? []).some((session) => inReview(log, lead, session, (records.get(session) ?? kept.get(session))?.stage));
    },
    read: async (): Promise<Graph> => (await graphNow(false)).graph,
    /** The graph as `read` has it at that moment, with what it leaves out. Nothing that is seen is saved. */
    async quietly(): Promise<{ graph: Graph; beside: BesideGraph }> {
      const { graph, facts } = await graphNow(true);
      return { graph, beside: besideOf(facts, graph) };
    },
    /** What sessions did while the user was away; undefined while the mailbox cannot say, or an agent not what runs, which
        holds the recap up for LISTING_WAIT at most. */
    async happened(absence: Pick<Absence, "from" | "to" | "last">): Promise<Happened | undefined> {
      const last = absence.last && sideOf(absence.last.conversation);
      const { facts, warning } = await factsNow({ also: (conversation) => conversation.lastWriteAt > absence.from || sideOf(conversation) === last });
      return facts.incomplete || (warning && facts.now - absence.to < LISTING_WAIT) ? undefined : happenedIn(facts, absence);
    },
    /** The same `instead` for one session as it was just read, on the graph or not. */
    async insteadOf(conversation: { agent: Agent; id: string }, { folder, activity }: Pick<Listed, "folder" | "activity">): Promise<Instead | undefined> {
      const row = { agent: conversation.agent, folder, ...activity }, why = noMessage(row, await goneOf([row]));
      if (!why) return;
      const side = sideOf(conversation), known = await factsNow({ also: (one) => sideOf(one) === side }).catch(() => undefined);
      if (!known) return;
      const found = sessionsIn(known.facts).all.find(({ row }) => sideOf(row) === side);
      // One the listing leaves out has no project to look in.
      return found ? found.drawn.instead : { why };
    },
    /** What the message box of `session`, in `folder`, can ask of other projects; or why nobody can say now. */
    async askChoices(session: Side, folder: string): Promise<AskChoices | { unavailable: string }> {
      const log = mailbox.read(), known = await places();
      if ("unavailable" in log) return log;
      const held = [...log.orchestrators].find(([, by]) => by === session)?.[0], own = held ?? known.placeOf(folder).project, nameOf = namesOf(known);
      const holders = new Set([...log.orchestrators.values(), ...asks.of(session, log, known.projects).map(({ holder }) => holder)]);
      const { rows } = await listing((conversation) => holders.has(sideOf(conversation)));
      const away = hiddenIn(hidden.projects, known), gone = await goneOf(rows), sides = new Set(rows.filter((row) => !noMessage(row, gone)).map(sideOf)), around = { own, found: (side: Side) => sides.has(side) };
      return { from: nameOf(own), whyLength: WHY_LENGTH, asks: asks.of(session, log, known.projects, around).map((ask) => named(ask, own, rows, nameOf)),
        projects: asks.possible(session, log, known.projects, around).filter(({ project }) => !away.has(project)).map((ask) => ({ ...named(ask, own, rows, nameOf), path: ask.project })) };
    },
  };
}
