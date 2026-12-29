// The graph of all running projects: which sessions it shows, how far each is, who waits on whom, and what waits for
// the user. Every rule about that is decided here, once, from the sessions' listing, the mailbox's record and the user's
// own choices; the screen only draws the answer (`Graph`, GET /api/graph). Reading starts and sends nothing.
import { agentNames, type Agent, type Target } from "./config.ts";
import { deviceOf, LOCAL_DEVICE, placeKey, placeOf } from "./devices.ts";
import { roleSide, type AskedQuestion, type LoggedMessage, type MailboxLog, type MailboxState, type Report, type Side } from "./mailbox-log.ts";
import { needsUser, type FullRow } from "./session-list.ts";
import type { MailboxQuestions, Standing } from "./mailbox-questions.ts";
import { WHY_LENGTH, type AskView, type ProjectAskRules } from "./project-asks.ts";
import type { TakeoverView } from "./orchestrator.ts";
import type { Absence, LastSession } from "./visits.ts";
import type { ChangeRecord, ChangeRecords, GraphChoice, GraphChoices, GraphHidden, GraphHideAfter, Stage } from "./store.ts";
import { projectIn, sessionFolders, type Worktree } from "./workspaces/worktrees.ts";

const HOUR = 60 * 60_000;
const QUIET = HOUR / 4; // ms a session writes nothing before it can count as halted
const DONE_SHOWN = 12 * HOUR; // how long a merged or closed session stays at most

/**
 * What the graph shows a session as, one of:
 * `asking`: it waits for the user (an open question, a prompt or an approval);
 * `working`: it runs a turn;
 * `waiting`: it is idle until another session replies (`waitsFor`), or its orchestrator told it to wait;
 * `halted`: it is idle with work left or a reply owed, and nothing will wake it. The screen says "Stopped";
 * `later`: halted, and hidden from the user's list until the next day;
 * `closed`: the user closed it, so it no longer counts and leaves the graph after 12 hours at most; `merged`: its change is in;
 * `asleep`: an orchestrator that is idle, which is no problem; `idle`: any other session at rest.
 * Not to be taken for `status`, the state of its process, where `stopped` says only that none runs.
 */
export type GraphState = "asking" | "working" | "waiting" | "halted" | "later" | "closed" | "merged" | "asleep" | "idle";

export interface GraphSession {
  /** Its side in `lines`: `<agent>:<id>`, or `orchestrator:<project>` for a project's orchestrator. */
  key: Side;
  conversation: { agent: Agent; id: string };
  title: string;
  agentName: string;
  status: FullRow["status"]; // its process, which decides how a message is sent; draw `state`
  state: GraphState;
  since: number; // when it last wrote, or for `merged` and `closed` when that was (ms)
  stage?: Stage; // none for an orchestrator, and for a session that is no change
  waitsFor?: Side;
  waitsForName?: string; // when that session is in a hidden workspace
  asked?: string; // what Not waiting would set aside
  lastReply?: string; // the start of its latest reply, on one line
  replyRevision: number; // what a choice about it names
  report?: Omit<Report, "reviewing" | "needsProject" | "feature">; // what it last said of itself
  onDevice?: true; // on another device, which the mailbox does not reach
}

export interface GraphProject {
  key: Side; // its orchestrator's side (`projectIn`), also while nobody holds the role: a line to it ends at the project
  name: string;
  orchestrator?: GraphSession;
  sessions: GraphSession[]; // by when they started
  messagesWaiting?: number; // messages for its next orchestrator, while it has none
  takeover?: TakeoverView; // its orchestrator starts, or hands over to a new session, and this app sees to it
}

/** A project the user can hide or show: one on the graph, one a workspace lists, or a hidden one. The screen calls it a workspace. */
export interface GraphWorkspace {
  key: Side; // as its ring's
  project: string; // its main worktree's folder, which a change names and the screen shows
  name: string; // as on its ring
  hidden?: true;
  waiting?: number; // how much waits for the user in a hidden one; at least that much while the graph is `incomplete`
}

/** A project that is neither on the graph nor hidden, and has an orchestrator or can get one here. `led`: a session holds
    its role, and `orchestrator` is that session where it is found. */
export interface QuietProject { key: Side; name: string; led?: true; orchestrator?: GraphSession }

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

/** Something for the user to deal with, about the session with key `session`. */
export type GraphWaiting =
  | { kind: "question"; session: Side; at: number; id: string; text: string; choices: string[]; laterMessages: number;
      answering?: true } // the user's answer is on its way, or waits in this app's Antigravity queue
  | { kind: "project"; session: Side; at: number; ask: GraphAsk; answering?: true } // the session needs another project; `answering`: a message of it is on its way
  | { kind: "request"; session: Side; at: number } // a prompt, approval or asking reply: its snapshot says what
  | { kind: "handover"; session: Side; at: number } // the takeover of the project with this key goes no further without them
  | { kind: "halted"; session: Side; at: number };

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
  projects: GraphProject[]; // in the workspace menu's saved order, then the others by name
  lines: GraphLine[];
  features: GraphFeature[]; // those with a session that shows
  waiting: GraphWaiting[]; // questions, requests and handovers, oldest first, then halted sessions, and what is only listed (`answering`)
  /** How much of `waiting` the user still has to deal with. Absent while `incomplete`, when nobody can say. */
  counts?: { asking: number; halted: number };
  hideAfterHours: number; // the user's setting: a session at rest for longer is not here
  quiet: QuietProject[]; // in the order of `projects`; empty while `incomplete`, when nobody can say who holds a role
  workspaces: GraphWorkspace[]; // in the order of `projects`, with the quiet ones; nothing of a hidden one is anywhere else here, but in `waitsForName` and a half's `name`
  away?: Away; // the user's latest absence, without what is hidden now
  notice?: string; // why there are no lines
  /** The mailbox could not be read now, so `waiting` lacks its questions and the halted sessions. */
  incomplete?: true;
  warning?: string; // an agent that could not say which of its sessions run
}

/** A project the app knows. `path` is what it is called by wherever something is kept by project (`projectIn`), and
    `folder` its main worktree's folder, which is another one when its Git data is in a folder of its own.
    `canStart`: one of its workspaces `startsOrchestrator`. */
export interface KnownProject { path: string; folder: string; name: string; canStart?: true }
/** Whether an orchestrator can start in a workspace: a Git repository on this computer, with an agent it allows. */
export const startsOrchestrator = ({ target, trees }: { target: Target; trees: Worktree[] }) => deviceOf(target) === LOCAL_DEVICE && target.agents.length > 0 && trees.length > 0;
/** Where a session's folder is. `listed`: in a worktree or folder some workspace lists, so its project is certain.
    `linked`: a linked worktree that still exists. */
export interface Place { project: string; listed: boolean; linked: boolean; onDevice?: boolean }
/** The projects the app knows, in menu order, and where any folder belongs. */
export interface Places { projects: KnownProject[]; placeOf(folder: string): Place }

/**
 * The places the listed workspaces make, a project being a repository (`projectIn`), or a folder outside git. When
 * several workspaces list one repository, the one that can tell its working folder is right about it.
 * A session in a folder inside a worktree belongs to that worktree. A folder in no workspace is a project of its own,
 * except in a repository's `.claude/worktrees`, where Claude Code puts them. A listing can be older than a removed
 * worktree, so `exists` asks the disk; a device's is taken as last listed.
 */
export function placesOf(listed: { target: Target; trees: Worktree[] }[], exists: (folder: string) => boolean): Places {
  const names = new Map<string, string>(), folders = new Map<string, string>(), trees: { folder: string; root: string; project: string; whole: boolean }[] = [];
  const starts = new Set(listed.filter(startsOrchestrator).map(({ trees }) => projectIn(trees)));
  const spaces = listed.map(({ target, trees }) => {
    const directory = placeKey(deviceOf(target), target.directory);
    return { directory, name: target.name, trees, project: projectIn(trees) ?? directory };
  });
  for (const { directory, trees: [main], project } of spaces) if (!folders.has(project) || main?.gitName) folders.set(project, main?.folder ?? directory);
  for (const { directory, name, trees: own, project } of spaces) {
    const folder = folders.get(project)!;
    if (directory === folder || !names.has(project)) names.set(project, directory === folder ? name : lastName(folder));
    trees.push(...own.length ? own.flatMap((tree, index) => sessionFolders([tree]).map((at) => ({ folder: at, root: index ? tree.folder : folder, project, whole: true })))
      : [{ folder: directory, root: directory, project, whole: false }]);
  }
  const known = new Map<string, Place>();
  const find = (folder: string): Place => {
    const onDevice = placeOf(folder).device !== LOCAL_DEVICE;
    const tree = trees.filter((tree) => folder === tree.folder || (tree.whole && folder.startsWith(`${tree.folder}/`)))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
    const nested = /^(.+?)\/\.claude\/worktrees\/[^/]+/.exec(folder);
    const root = nested && (!tree || tree.folder === nested[1]) ? nested[0] : tree?.root ?? folder;
    const project = tree?.project ?? nested?.[1] ?? folder;
    return { project, listed: !!tree || !!nested, linked: root !== (folders.get(project) ?? project) && (onDevice || exists(root)), ...(onDevice ? { onDevice } : {}) };
  };
  return { projects: [...names].map(([path, name]) => ({ path, folder: folders.get(path)!, name, ...(starts.has(path) ? { canStart: true } : {}) })),
    placeOf(folder) {
      const place = known.get(folder) ?? find(folder);
      known.set(folder, place);
      return place;
    } };
}
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? path;

/**
 * The projects the user hides, from the folders that were saved. A separate Git folder saved from the time when a
 * project went by it hides nothing: the user hid what that name said, and not the project.
 */
export function hiddenIn(saved: ReadonlySet<string>, { projects }: Places): ReadonlySet<string> {
  const byFolder = new Map(projects.map(({ path, folder }) => [folder, path])), separate = new Set(projects.flatMap(({ path, folder }) => path === folder ? [] : [path]));
  return new Set([...saved].filter((folder) => !separate.has(folder)).map((folder) => byFolder.get(folder) ?? folder));
}

export interface GraphFacts {
  rows: FullRow[]; mailbox?: MailboxState; places: Places; now: number;
  recordOf(session: Side): ChangeRecord | undefined; // recordsOf, else what was kept
  choiceOf(agent: Agent, id: string): GraphChoice | undefined;
  stands(questionId: string): Standing;
  asks?: Pick<ProjectAskRules, "of" | "covers">;
  hideAfterHours: number;
  hidden: ReadonlySet<string>; // the folders the user hides, as saved
  takeovers: Map<string, TakeoverView>; // by project
  /** The mailbox could not be read now, so nobody can say who waits for a reply. */
  incomplete?: boolean;
}

const sideOf = ({ agent, id }: { agent: Agent; id: string }): Side => `${agent}:${id}`;

const recipientOf = ({ agent, id, title, status }: FullRow): Recipient => ({ conversation: { agent, id }, title, status });
/** A project's name: a workspace's, or else its folder's. */
const namesOf = ({ projects }: Places) => {
  const menu = new Map(projects.map(({ path, name }) => [path, name]));
  return (project: string) => menu.get(project) ?? lastName(project);
};
/** An ask of a session whose project is `own`, with its names. */
function named({ project, ...ask }: AskView, own: string, rows: FullRow[], nameOf: (project: string) => string): GraphAsk {
  const row = rows.find((row) => sideOf(row) === ask.holder);
  return { ...ask, from: nameOf(own), ...(project !== undefined ? { project: { key: roleSide(project), name: nameOf(project) } } : {}), ...(row ? { orchestrator: recipientOf(row) } : {}) };
}

const CHANGE_KINDS = ["brief", "hand-back", "findings", "merged"];
/**
 * What the mailbox's messages say of each session that worked for a project's orchestrator or was one, over what was
 * `kept` from messages it has dropped since. Merged is merged: no later message changes it, and it counts however its
 * delivery ended, because the change's worktree is often gone by then. Any other message that never arrived changes
 * nothing.
 */
export function recordsOf(mailbox: MailboxState, kept: (session: Side) => ChangeRecord | undefined): Map<Side, ChangeRecord> {
  const records = new Map<Side, ChangeRecord>();
  const recordOf = (session: Side) => records.get(session) ?? kept(session) ?? {};
  for (const session of mailbox.formerOrchestrators) records.set(session, { ...recordOf(session), led: true });
  const project = (side: Side) => side.startsWith("orchestrator:") ? side.slice("orchestrator:".length) : undefined;
  for (const { from, to, kind, at, delivery } of mailbox.messages) {
    if (!to || !CHANGE_KINDS.includes(kind) || (delivery === "failed" && kind !== "merged")) continue;
    const sent = project(from), got = project(to), session = sent === undefined ? from : to;
    // Between two orchestrators, or two sessions, no change moves on.
    if ((sent === undefined) === (got === undefined)) continue;
    const before = recordOf(session), next = { ...before, project: sent ?? got! };
    if (before.stage !== "merged" || kind === "merged") {
      if (kind === "merged" && sent !== undefined) Object.assign(next, { stage: "merged", at });
      else if (kind === "findings" && sent !== undefined) next.stage = "fixing-findings";
      else if (kind === "hand-back" && got !== undefined) next.stage = "handed-back";
      else next.stage ??= "building";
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

/** Each session as those facts make it, also one that no longer shows, and by session the project whose role it holds. */
function sessionsIn({ rows, mailbox, recordOf, places, now, choiceOf, stands, asks: rules, hideAfterHours, incomplete }: Omit<GraphFacts, "hidden" | "takeovers">) {
  const messages = mailbox?.messages ?? [], roleOf = new Map<Side, string>();
  // A role stored under what is now another project's folder, from before its Git data moved out of it, is out of date.
  const moved = new Set(places.projects.flatMap(({ path, folder }) => path === folder ? [] : [folder]));
  for (const [project, session] of mailbox?.orchestrators ?? []) if (session && !moved.has(project)) roleOf.set(session, project);
  const questions = new Map<Side, AskedQuestion[]>();
  for (const question of mailbox?.questions ?? [])
    if (stands(question.id) !== "settled") questions.set(question.session, [...questions.get(question.session) ?? [], question]);
  const about = new Map<Side, LoggedMessage[]>(); // each side's messages, in order
  for (const message of messages) for (const side of new Set([message.from, message.to]))
    if (side) { const own = about.get(side); if (own) own.push(message); else about.set(side, [message]); }

  const found = new Set(rows.map(sideOf));
  function sessionOf(row: FullRow) {
    const session = sideOf(row), held = roleOf.get(session), key = held === undefined ? session : roleSide(held);
    const place = places.placeOf(row.folder), record = recordOf(session);
    // Once its worktree is gone from git's list, only its messages say which project it worked for.
    const project = held ?? (place.listed ? place.project : record?.project ?? place.project);
    const report = mailbox?.reports.get(session), own = about.get(key) ?? [];
    const needs = mailbox && rules ? rules.of(session, mailbox, places.projects, { own: project, found: (side) => found.has(side) }) : [];
    const asked = (questions.get(session) ?? []).filter((question) => !rules?.covers(session, question, needs));
    const lead = mailbox?.orchestrators.get(project), said = record?.stage ?? "building", merged = held === undefined && said === "merged";
    const stage: Stage = inReview(mailbox, lead, session, said) ? "in-review" : said;
    // Sessions write a question in their reply too, so a reply that only asks is that question. A prompt is its own.
    const request = needsUser(row) && !(asked.length && row.status !== "waiting" && row.status !== "blocked");
    // What the user has answered, with the answer on its way, waits for them no more.
    const working = row.status === "running", asks = request || asked.some(({ id }) => stands(id) === "open") || needs.some(({ offers }) => offers.length);
    const open = asked.length + needs.length > 0;

    const saved = choiceOf(row.agent, row.id);
    // A newer reply or question ends the user's choice, and so does the next day a "later".
    const choice = saved && row.replyRevision <= saved.replyRevision && !asked.some(({ at }) => at > saved.at)
      && (saved.choice === "closed" || new Date(saved.at).toDateString() === new Date(now).toDateString()) ? saved : undefined;
    const closed = choice?.choice === "closed";
    // A session that gave its role to another has handed its work over.
    const change = held === undefined && !record?.led && (!!report || place.linked);
    const unfinished = change && !merged && !closed;

    const waits = own.filter((message) => message.from === key && message.to && message.replyDue), owes = own.filter((message) => message.to === key && message.replyDue);
    const fromOrchestrator = own.findLast((message) => message.from === roleSide(project) && message.to === key && message.delivery !== "failed");
    const toldToWait = held === undefined && fromOrchestrator?.kind === "wait";
    const workLeft = unfinished && (stage === "building" || stage === "fixing-findings");
    const otherSigns = [report?.at ?? 0, ...owes.map(({ at }) => at)], lastSign = Math.max(row.lastWriteAt, ...otherSigns);
    // An agent also writes to an idle transcript, so its last message says when it came to rest.
    const restedAt = Math.min(row.lastEntryAt || Infinity, row.lastWriteAt);
    // The user is done with a finished session, but not with what it still asks through the mailbox.
    const finished = row.finished && !open;
    const quiet = !finished && !working && !asks && !open && !row.uncertain && now - lastSign >= QUIET;
    // A brief is due from its session's start until its hand-back, so a session that owes counts only when it waits for
    // nothing itself. An orchestrator that owes counts also while other work of its is out.
    const stuck = held !== undefined ? owes.length > 0 : !closed && !toldToWait && !waits.length && (workLeft || owes.length > 0);
    const halted = quiet && !incomplete && stuck;
    const waitsFor = waits.findLast(({ kind }) => kind !== "brief")?.to;
    const state: GraphState = asks ? "asking" : working ? "working" : closed ? "closed" : merged && !halted ? "merged"
      : halted ? (choice ? "later" : "halted") : held !== undefined ? "asleep" : waitsFor || (toldToWait && workLeft) ? "waiting" : "idle";
    const since = state === "closed" ? choice!.at : state === "merged" ? record!.at! : row.lastWriteAt;
    // What works, asks or stopped always stays, also while nobody can say yet that it stopped (`stuck`) and while the
    // user's answer is on its way. The rest leaves by its last message.
    const stays = state === "asking" || state === "working" || state === "halted" || open || (state === "idle" && stuck && !choice);
    const restsSince = state === "closed" || state === "merged" ? since : restedAt;
    const restShown = Math.min(hideAfterHours * HOUR, state === "closed" || state === "merged" ? DONE_SHOWN : Infinity);
    const shown = !finished && (stays || now - restsSince < restShown);
    const { reviewing: _, needsProject: __, feature: ___, ...summary } = report ?? { reviewing: [] };
    const drawn: GraphSession = { key, conversation: { agent: row.agent, id: row.id }, title: row.title, agentName: agentNames[row.agent],
      status: row.status, state, since, ...(change ? { stage } : {}), ...(state === "waiting" && waitsFor ? { waitsFor } : {}),
      ...(row.asked ? { asked: row.asked } : {}), ...(row.lastReply ? { lastReply: row.lastReply } : {}), replyRevision: row.replyRevision,
      ...(report ? { report: summary as Omit<Report, "reviewing" | "needsProject" | "feature"> } : {}), ...(place.onDevice ? { onDevice: true as const } : {}) };
    return { drawn, project, orchestrates: held !== undefined, shown, startedAt: row.startedAt, row, asked, needs, request, own, restedAt, stoppedAt: halted ? Math.max(restedAt, ...otherSigns) + QUIET : undefined, mergedAt: merged ? record!.at : undefined };
  }

  return { all: rows.map(sessionOf), roleOf };
}

/** What an entry of `sessionsIn` is called where only its name shows. */
const calledIn = (nameOf: (project: string) => string) => ({ drawn, project, orchestrates }: ReturnType<typeof sessionsIn>["all"][number]) =>
  orchestrates ? `${nameOf(project)} orchestrator` : drawn.title || "Untitled session";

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
    // A session is often gone when it is told of its merge, which stands all the same.
    const failed = own.findLast((message) => message.from === key && message.delivery === "failed" && message.kind !== "merged" && within(message.at));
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

/** The graph those facts make. */
export function graphOf(facts: GraphFacts): Omit<Graph, "notice" | "warning" | "incomplete"> {
  const { rows, mailbox, places, stands, hideAfterHours, takeovers, incomplete } = facts, { all, roleOf } = sessionsIn(facts);
  const hidden = hiddenIn(facts.hidden, places), messages = mailbox?.messages ?? [];
  // Any session that shows keeps its project, its orchestrator too, and so does a takeover.
  const present = new Set(all.filter(({ shown }) => shown).map(({ project }) => project).concat([...takeovers.keys()]));
  const drawable = all.filter(({ project, orchestrates, shown }) => present.has(project) && (orchestrates || shown))
    .sort((a, b) => a.startedAt - b.startedAt || a.drawn.key.localeCompare(b.drawn.key));
  const shown = drawable.filter(({ project }) => !hidden.has(project));

  const menu = new Map(places.projects.map(({ path }, index) => [path, index]));
  const nameOf = namesOf(places);
  const inOrder = (projects: Iterable<string>) => [...new Set(projects)].sort((a, b) => (menu.get(a) ?? Infinity) - (menu.get(b) ?? Infinity) || nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b));
  const projects = inOrder(present).filter((project) => !hidden.has(project))
    .map((project): GraphProject => {
      const key = roleSide(project), orchestrator = shown.find((entry) => entry.project === project && entry.orchestrates)?.drawn;
      const messagesWaiting = messages.filter(({ to, from, delivery }) => to === key && from !== key && delivery === "waiting").length;
      return { key, name: nameOf(project), ...(orchestrator ? { orchestrator } : {}), ...(messagesWaiting ? { messagesWaiting } : {}),
        ...(takeovers.has(project) ? { takeover: takeovers.get(project) } : {}),
        sessions: shown.filter((entry) => entry.project === project && !entry.orchestrates).map(({ drawn }) => drawn) };
    });

  const quiet = incomplete ? [] : inOrder([...roleOf.values(), ...places.projects.filter(({ canStart }) => canStart).map(({ path }) => path)]).filter((project) => !present.has(project) && !hidden.has(project));

  const ends = new Set(projects.flatMap(({ key, sessions }) => [key, ...sessions.map((session) => session.key)]));
  const hiddenName = calledIn(nameOf);
  for (const { drawn } of shown) {
    const lead = [...hidden].find((project) => roleSide(project) === drawn.waitsFor), session = all.find(({ drawn: { key }, project }) => key === drawn.waitsFor && hidden.has(project));
    if (lead !== undefined) drawn.waitsForName = `${nameOf(lead)} orchestrator`;
    else if (session) drawn.waitsForName = hiddenName(session);
  }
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
      if (hidden.has(project)) return { key: drawn.key, away: "hidden", name: hiddenName(entry) };
      return { key: drawn.key, project: nameOf(project), ...(ends.has(drawn.key) ? {} : { away: "left" as const, session: drawn }) };
    });
    if (halves.every(({ away }) => away)) return [];
    return [{ key: members.join("|"), name, halves, ...(first ? { first: first === "disagree" ? first : halves[members.indexOf(first)]!.key } : {}) }];
  });

  /** What waits for the user in these sessions and in the takeovers of the projects `within` names, and how much of it counts. */
  function waitingIn(entries: typeof shown, within: (project: string) => boolean) {
    const forUser = entries.flatMap(({ drawn, project, row, asked, needs, request, own }): GraphWaiting[] => {
      const session = drawn.key;
      return [...asked.map(({ id, at, text, choices }) => ({ kind: "question" as const, session, at, id, text, choices, laterMessages: own.filter((message) => message.at > at).length,
          ...(stands(id) === "answering" ? { answering: true as const } : {}) })),
        ...needs.map((ask) => ({ kind: "project" as const, session, at: ask.at, ask: named(ask, project, rows, nameOf), ...(ask.offers.length ? {} : { answering: true as const }) })),
        ...(request ? [{ kind: "request" as const, session, at: row.lastWriteAt }] : [])];
    });
    const byTime = (a: GraphWaiting, b: GraphWaiting) => a.at - b.at;
    for (const [project, { needsUser, at }] of takeovers) if (needsUser && within(project)) forUser.push({ kind: "handover", session: roleSide(project), at });
    const waiting = [...forUser.sort(byTime),
      ...entries.filter(({ drawn }) => drawn.state === "halted").map(({ drawn }): GraphWaiting => ({ kind: "halted", session: drawn.key, at: drawn.since })).sort(byTime)];
    const halted = waiting.filter(({ kind }) => kind === "halted").length;
    const asking = waiting.filter((item) => item.kind !== "halted" && !("answering" in item)).length;
    return { waiting, counts: { asking, halted } };
  }
  const { waiting, counts } = waitingIn(shown, (project) => !hidden.has(project));
  const folders = new Map(places.projects.map(({ path, folder }) => [path, folder]));
  const workspaces = inOrder([...menu.keys(), ...present, ...quiet, ...hidden]).map((project): GraphWorkspace => {
    const entry = { key: roleSide(project), project: folders.get(project) ?? project, name: nameOf(project) };
    if (!hidden.has(project)) return entry;
    const { asking, halted } = waitingIn(drawable.filter((entry) => entry.project === project), (own) => own === project).counts;
    return { ...entry, hidden: true, ...(asking + halted ? { waiting: asking + halted } : {}) };
  });
  const quietOf = (project: string): QuietProject => {
    const orchestrator = all.find((entry) => entry.project === project && entry.orchestrates)?.drawn;
    return { key: roleSide(project), name: nameOf(project), ...(mailbox?.orchestrators.get(project) ? { led: true } : {}), ...(orchestrator ? { orchestrator } : {}) };
  };
  return { projects, lines: [...lines.values()], features, waiting, hideAfterHours, quiet: quiet.map(quietOf), workspaces, ...(incomplete ? {} : { counts }) };
}

/** The graph over this computer's sessions, mailbox and saved choices. `places` answers the projects as last listed. */
export function createSessionGraph({ listing, mailbox, records: kept, choices, questions, asks, hideAfter, hidden, places, takeovers, absence }: {
  listing: (wanted: (conversation: { agent: Agent; id: string; folder: string; lastWriteAt: number }) => boolean) => Promise<{ rows: FullRow[]; warning?: string }>;
  mailbox: Pick<MailboxLog, "read">; records: Pick<ChangeRecords, "get" | "keep">;
  choices: Pick<GraphChoices, "get">; questions: Pick<MailboxQuestions, "stands">; asks: Pick<ProjectAskRules, "of" | "covers" | "sessions" | "possible">; hideAfter: Pick<GraphHideAfter, "hours">; hidden: Pick<GraphHidden, "projects">; places: () => Promise<Places>;
  takeovers: () => Promise<Map<string, TakeoverView>>; absence: () => (Absence & { happened: Happened }) | undefined;
}) {
  /** What every answer rests on, over each session a rule could show and each one `also` takes. */
  async function factsNow(also: (conversation: { agent: Agent; id: string; lastWriteAt: number }) => boolean = () => false): Promise<{ facts: GraphFacts; notice?: string; warning?: string }> {
    const found = mailbox.read(), log = "unavailable" in found ? undefined : found, known = await places(), under = await takeovers(), now = Date.now(), hideAfterHours = hideAfter.hours, incomplete = "unavailable" in found && !found.missing;
    // What works or needs the user comes anyway.
    const named = new Set<Side>([...asks.sessions(), ...log?.reports.keys() ?? [], ...log?.questions.map(({ session }) => session) ?? [],
      ...[...log?.reports.values() ?? []].flatMap(({ feature }) => feature?.sessions ?? []), ...[...log?.orchestrators.values() ?? []].flatMap((session) => session ?? []), ...log?.messages.flatMap(({ from, to }) => [from, to ?? from]) ?? []]);
    const { rows, warning } = await listing((conversation) => named.has(sideOf(conversation)) || now - conversation.lastWriteAt < hideAfterHours * HOUR
      || known.placeOf(conversation.folder).linked || choices.get(conversation.agent, conversation.id) !== undefined || also(conversation));
    const records = log ? recordsOf(log, (session) => kept.get(session)) : new Map<Side, ChangeRecord>();
    // Unsaved, it is worked out again from the messages at the next read, for as long as the mailbox has them.
    try { kept.keep(records); } catch { console.warn("How far each change is could not be saved."); }
    return { facts: { rows, mailbox: log, recordOf: (session) => records.get(session) ?? kept.get(session), places: known, now, choiceOf: (agent, id) => choices.get(agent, id), stands: questions.stands, asks, hideAfterHours, hidden: hidden.projects, takeovers: under, incomplete },
      ...("unavailable" in found ? { notice: found.unavailable } : {}), ...(warning ? { warning } : {}) };
  }
  return {
    /** Whether `lead`, an orchestrator, has a change in review now; undefined while the mailbox cannot say. */
    hasReview(lead: Side): boolean | undefined {
      const log = mailbox.read();
      if ("unavailable" in log) return;
      const records = recordsOf(log, (session) => kept.get(session));
      return (log.reports.get(lead)?.reviewing ?? []).some((session) => inReview(log, lead, session, (records.get(session) ?? kept.get(session))?.stage));
    },
    async read(): Promise<Graph> {
      const { facts, notice, warning } = await factsNow(), last = absence(), away = last && awayOf(last, hiddenIn(facts.hidden, facts.places));
      return { ...graphOf(facts), ...(away ? { away } : {}), ...(notice ? { notice } : {}), ...(facts.incomplete ? { incomplete: true } : {}), ...(warning ? { warning } : {}) };
    },
    /** What sessions did while the user was away; undefined while the mailbox cannot say, or an agent not what runs, which
        holds the recap up for LISTING_WAIT at most. */
    async happened(absence: Pick<Absence, "from" | "to" | "last">): Promise<Happened | undefined> {
      const last = absence.last && sideOf(absence.last.conversation);
      const { facts, warning } = await factsNow((conversation) => conversation.lastWriteAt > absence.from || sideOf(conversation) === last);
      return facts.incomplete || (warning && facts.now - absence.to < LISTING_WAIT) ? undefined : happenedIn(facts, absence);
    },
    /** What the message box of `session`, in `folder`, can ask of other projects; or why nobody can say now. */
    async askChoices(session: Side, folder: string): Promise<AskChoices | { unavailable: string }> {
      const log = mailbox.read(), known = await places();
      if ("unavailable" in log) return log;
      const held = [...log.orchestrators].find(([, by]) => by === session)?.[0], own = held ?? known.placeOf(folder).project, nameOf = namesOf(known);
      const holders = new Set([...log.orchestrators.values(), ...asks.of(session, log, known.projects).map(({ holder }) => holder)]);
      const { rows } = await listing((conversation) => holders.has(sideOf(conversation)));
      const away = hiddenIn(hidden.projects, known), sides = new Set(rows.map(sideOf)), around = { own, found: (side: Side) => sides.has(side) };
      return { from: nameOf(own), whyLength: WHY_LENGTH, asks: asks.of(session, log, known.projects, around).map((ask) => named(ask, own, rows, nameOf)),
        projects: asks.possible(session, log, known.projects, around).filter(({ project }) => !away.has(project)).map((ask) => ({ ...named(ask, own, rows, nameOf), path: ask.project })) };
    },
  };
}
