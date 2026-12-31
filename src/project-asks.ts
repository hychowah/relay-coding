// Bringing another project into a session's change: what each such ask is about, how far it is, and what the user can
// press. An ask is up to two of the user's messages: to the other project's orchestrator (`ask`), then to the asking
// session (`tell`); or one to the asking session, that the change stays in its project (`keep`). It comes from a
// session's status (`needsProject`) or from the user's own words in a message box.
//
// The record decides what may be sent, for every browser and over a restart: it is saved as `sending` before a message
// goes, a press names the `rev` it saw and so counts once, and only a press sends. A message whose end is not known is
// `unconfirmed`, and may go again only after the user said that it did not arrive.
//
// A project is only ever one of those the app knows, found by comparing text: what a session calls it is never used as a
// path or an argument.
import { createHash, randomUUID } from "node:crypto";
import { oneLine } from "./agent-shared.ts";
import type { AskedQuestion, MailboxLog, MailboxState, Report, Side } from "./mailbox-log.ts";
import { UnreadableRecord } from "./saved-record.ts";
import type { ProjectAsks } from "./store.ts";

export const SENDS = ["ask", "tell", "keep"] as const;
/** The message an ask is at. */
export type AskStep = typeof SENDS[number];
export const SETTLES = ["arrived", "missed", "dismiss"] as const;
/** What the user says of an ask without a message: that an `unconfirmed` one arrived or did not, or that the ask is over. */
export type Settle = typeof SETTLES[number];

/** Where that message is. `queued`: in this app's Antigravity queue. */
export const HOWS = ["open", "sending", "queued", "refused", "unconfirmed", "done"] as const;

export interface AskRecord {
  id: string;
  session: Side; // the asking session, never a role
  own?: true; // the user asks it in a message box, and no status says it
  named: string; // the other project, in the words it was asked with
  project?: string; // the project's path (`Known`), as matched at the first press
  why: string;
  step: AskStep;
  how: typeof HOWS[number];
  rev: number;
  requestId: string; // of the message at `step`
  at: number; // when the user first pressed (ms)
  to?: Side; // the session that got the first message
  toldTo?: Side; // who got the message at `tell` or `keep`, where that is not the asking session
  reason?: string; // why it is `refused` or `unconfirmed`
  endedAt?: number;
  dismissed?: true; // it ended without a message
}

/** Why the user cannot ask: no project the app knows has that name, or several have; it is the session's own; or it has no orchestrator now, or one whose session is not found here or cannot get a message. */
export type AskProblem = "unknown" | "several" | "own" | "no-orchestrator" | "no-session";
/** An ask that is not over, for the screen. */
export interface AskView extends Pick<AskRecord, "id" | "own" | "rev" | "step" | "how" | "named" | "why" | "reason" | "toldTo"> {
  at: number; // when its status was written, or when the user first pressed
  project?: string;
  holder?: Side; // the session to ask, or to name to the asking one
  problem?: AskProblem;
  offers: (AskStep | Settle)[]; // none while a message is on its way
  askedBefore?: number; // when this session's last ask of that project that its orchestrator got was over
}

/** Something the user can press on: `rev` as they saw it. `own`: what a message box asks, which no status says. */
export interface AskPress { id: string; session: Side; rev: number; own?: { project: string; why: string } }
/** `askedBefore`: when the same words were asked before, which is why they do not go again. */
export interface AskRefusal { refused: string; why?: "unreadable" | "unsaved"; askedBefore?: number }
type Ended = { kind: "sent" | "queued" } | { kind: "refused" | "unconfirmed"; reason: string };

/** What only the caller knows of an asking session: its own project, and whether another session is found here and can get a message. */
export interface Around { own?: string; found?: (session: Side) => boolean }

export const WHY_LENGTH = 2_000; // characters the user may ask with
const needId = (session: Side, { project, why }: NonNullable<Report["needsProject"]>) => createHash("sha256").update(JSON.stringify([session, project, why])).digest("hex");
const folderName = (path: string) => path.split("/").filter(Boolean).at(-1);

/** A project by its path, which records keep, and its main worktree's folder, which people name (KnownProject,
    workspaces/places.ts). */
interface Known { path: string; folder: string }
/** The one project of `known` that `named` means, by its full path, as a folder or as it is called, or else its folder's name; a separate Git folder's path and name count too. */
function match(named: string, known: Known[]): { project: string } | { problem: "unknown" | "several" } {
  const wanted = named.replace(/(?<=.)\/+$/, ""), whole = known.find(({ path, folder }) => folder === wanted || path === wanted);
  const found = whole ? [whole] : known.filter(({ path, folder }) => folderName(folder) === wanted || folderName(path) === wanted);
  return found.length === 1 ? { project: found[0]!.path } : { problem: found.length ? "several" : "unknown" };
}
/** The projects that can be asked: those of the workspaces on this computer, and those that had an orchestrator. */
function askable(projects: Known[], { orchestrators }: Pick<MailboxState, "orchestrators">): Known[] {
  const here = projects.filter(({ path }) => path.startsWith("/"));
  // A role stored under a listed project's folder, from before its Git data moved out of it, is out of date.
  return [...here, ...[...orchestrators.keys()].filter((path) => !here.some((known) => known.path === path || known.folder === path)).map((path) => ({ path, folder: path }))];
}

/** `queued`: whether this app's queue for that session still holds the request and will send it. `sameRequest`: whether
    that session's agent needs the first request ID again to know a second try. */
export function createProjectAsks({ store, mailbox, projects, queued, sameRequest }: { store: Pick<ProjectAsks, "all" | "get" | "set" | "keep">; mailbox: Pick<MailboxLog, "read">;
  projects: () => Promise<Known[]>; queued: (session: Side, requestId: string) => boolean; sameRequest: (session: Side) => boolean }) {
  const recipientOf = ({ step, session, to, toldTo }: AskRecord) => step === "ask" ? to! : toldTo ?? session;
  const howOf = (record: AskRecord) => record.how === "queued" && !queued(recipientOf(record), record.requestId) ? "unconfirmed" : record.how;

  function viewOf(record: AskRecord, log: MailboxState, known: Known[], at: number, { own, found: here = () => true }: Around = {}): AskView {
    const { id, rev, step, named, why, reason } = record, how = howOf(record), begins = step !== "tell" && (how === "open" || how === "refused");
    const found = record.project === undefined ? match(named, known) : { project: record.project }, project = "project" in found ? found.project : undefined;
    // A message that went stays with the session it went to, whoever holds the role by now.
    const holder = step === "ask" && !begins ? record.to : project === undefined ? undefined : log.orchestrators.get(project);
    const problem = "problem" in found ? found.problem : project === own ? "own" : !begins ? undefined : !holder ? "no-orchestrator" : here(holder) ? undefined : "no-session";
    const offers: AskView["offers"] = how === "unconfirmed" ? ["arrived", "missed"] : how === "sending" || how === "queued" || how === "done" ? []
      // Only a session that said it needs the project can be told to do without it.
      : step === "tell" ? ["tell", "dismiss"] : [...problem ? [] : ["ask" as const], ...record.own ? [] : ["keep" as const], ...record.own && !rev ? [] : ["dismiss" as const]];
    return { id, ...(record.own ? { own: true } : {}), rev, step, how, named, why, at, offers, ...(reason && how !== "open" ? { reason } : {}), ...(project !== undefined ? { project } : {}),
      ...(holder ?? record.to ? { holder: holder ?? record.to } : {}), ...(problem ? { problem } : {}), ...(record.toldTo ? { toldTo: record.toldTo } : {}) };
  }
  const fresh = (id: string, session: Side, named: string, why: string, own?: { project: string }): AskRecord =>
    ({ id, session, named, why, ...(own ? { own: true, project: own.project } : {}), step: "ask", how: "open", rev: 0, requestId: randomUUID(), at: Date.now() });

  /** The last ask of `project` for `session` that is over and that its orchestrator got, with the words `why` when given. */
  const askedBefore = (session: Side, project: string | undefined, why?: string) => project === undefined ? undefined
    : store.all().findLast((record) => record.session === session && record.project === project && record.step === "tell" && record.how === "done" && (why === undefined || record.why === why))?.endedAt;

  /** The record a press is about, or why it does not count. Nothing is awaited between this and saving what it does. */
  function pressed({ id, session, rev, own }: AskPress, action: AskStep | Settle, known: Known[], log: MailboxState): { record: AskRecord; holder?: Side } | AskRefusal {
    const stale = { refused: "This has changed since you looked. Nothing was sent. Look at it again." };
    let record = store.get(id);
    if (!record) {
      const need = log.reports.get(session)?.needsProject;
      if (own) {
        const project = known.find(({ path }) => path === own.project);
        if (!project) return { refused: "The app does not know this project now. Nothing was sent." };
        record = fresh(id, session, folderName(project.folder) ?? project.folder, own.why, own);
      } else if (need && needId(session, need) === id) record = fresh(id, session, need.project, need.why);
      else return stale;
    }
    // Without what is `Around` it: `of` offers no ask of the session's own project, and the message route finds the holder.
    const view = viewOf(record, log, known, record.at);
    if (record.session !== session || record.rev !== rev || !view.offers.includes(action)) return stale;
    if (action === "ask" && store.all().some((other) => other.id !== id && other.session === session && other.project === view.project && other.how !== "done"))
      return { refused: "You already asked this project for this session, and that is not finished. Nothing was sent." };
    // A status in the same words is the same need, by its id. The user's own words have a new id at every form.
    const before = action === "ask" && record.own ? askedBefore(session, view.project, record.why) : undefined;
    if (before !== undefined) return { refused: "You already asked this project for this session in these words. Nothing was sent. You can ask in other words.", askedBefore: before };
    return { record: { ...record, how: view.how, ...(view.project !== undefined ? { project: view.project } : {}) }, holder: view.holder };
  }
  const over = (record: AskRecord): AskRecord => ({ ...record, how: "done", rev: record.rev + 1, reason: undefined, endedAt: Date.now() });
  /** The message at this step is with its session. */
  const moved = (record: AskRecord): AskRecord => record.step !== "ask" ? over(record)
    : { ...record, step: "tell", how: "open", rev: record.rev + 1, requestId: randomUUID(), reason: undefined };

  async function facts(): Promise<{ known: Known[]; log: MailboxState } | AskRefusal> {
    const listed = await projects(), log = mailbox.read();
    if ("unavailable" in log) return { refused: `${log.unavailable} Nothing was sent.`, why: "unreadable" };
    return { log, known: askable(listed, log) };
  }

  return {
    /** An ask of each project but its own that the user could begin for `session` in its message box, without words yet. */
    possible: (session: Side, log: MailboxState, projects: Known[], around: Around): (AskView & { project: string })[] => {
      const known = askable(projects, log);
      return known.filter(({ path }) => path !== around.own).map(({ path, folder }) => {
        const before = askedBefore(session, path);
        return { ...viewOf(fresh("", session, folderName(folder) ?? folder, "", { project: path }), log, known, 0, around), project: path, ...(before !== undefined ? { askedBefore: before } : {}) };
      });
    },
    /** The asks of `session` that are not over, and what its status needs now. */
    of(session: Side, log: MailboxState, projects: Known[], around: Around = {}): AskView[] {
      const records = store.all().filter((record) => record.session === session), need = log.reports.get(session)?.needsProject;
      const known = askable(projects, log), open = records.filter(({ how }) => how !== "done").map((record) => viewOf(record, log, known, record.at, around));
      if (!need || records.some(({ id }) => id === needId(session, need))) return open;
      const view = viewOf(fresh(needId(session, need), session, need.project, need.why), log, known, log.reports.get(session)!.at, around);
      // The same project in other words is the ask that is not over yet.
      if (view.project !== undefined && open.some(({ project }) => project === view.project)) return open;
      const before = askedBefore(session, view.project);
      return [...open, { ...view, ...(before !== undefined ? { askedBefore: before } : {}) }];
    },
    /** The sessions with an ask that is not over. */
    sessions: (): Side[] => store.all().filter(({ how }) => how !== "done").map(({ session }) => session),
    /** Whether a question of `session`'s is an ask in other clothes: word for word its reason, with no choices or files, while the
        user can press on that ask or once its message answered it. Anything less alike may be another question. */
    covers(session: Side, { text, at, choices, files }: Pick<AskedQuestion, "text" | "at" | "choices" | "files">, open: AskView[]): boolean {
      const same = ({ why }: { why: string }) => !choices.length && !files && oneLine(text, WHY_LENGTH) === why;
      return open.some((view) => !view.problem && same(view))
        || store.all().some((record) => record.session === session && record.how === "done" && !record.dismissed && record.endedAt! > at && same(record));
    },

    /**
     * Sends the message of `step` to `to` with `send`, or answers why not. `instead`: the caller found that `to` gets the
     * words for the asking session. `send` gets the request ID to use and calls
     * `delivered` once the session has the message, however late. Answers with the step and `rev` the ask is at after it.
     */
    async press<T extends Ended>(press: AskPress, step: AskStep, to: Side, send: (requestId: string, delivered: () => void) => Promise<T>, instead = false): Promise<{ sent: T; ask: Pick<AskRecord, "step" | "how" | "rev"> } | AskRefusal> {
      const now = await facts();
      if ("refused" in now) return now;
      const found = pressed(press, step, now.known, now.log);
      if ("refused" in found) return found;
      if (to !== (step === "ask" ? found.holder : instead ? to : press.session)) return { refused: step === "ask" ? "Another session is this project’s orchestrator now. Nothing was sent. Look at it again." : "Not the session that asks. Nothing was sent." };
      // Another message, or the same to another session, is no retry: a late word about the first must not count for it.
      const again = step === found.record.step && (step === "ask" ? (found.record.to ?? to) === to : (found.record.toldTo ?? press.session) === to);
      const sending: AskRecord = { ...found.record, ...(again ? {} : { requestId: randomUUID() }), step, how: "sending", rev: press.rev + 1, reason: undefined, ...(step === "ask" ? { to } : { toldTo: to === press.session ? undefined : to }) };
      try { store.set(sending); } catch (error) { return { refused: error instanceof UnreadableRecord ? `${error.message}. Nothing was sent.` : "This could not be saved, so nothing was sent.", why: "unsaved" }; }
      // Only while the ask is still at this message, so a late word changes nothing after the user's own.
      const change = (next: (record: AskRecord) => AskRecord) => {
        const record = store.get(press.id)!;
        if (record.requestId === sending.requestId && record.how !== "done") store.keep(next(record));
      };
      let sent: T;
      try { sent = await send(sending.requestId, () => change(moved)); }
      catch (error) { change((record) => ({ ...record, how: "unconfirmed", rev: record.rev + 1, reason: "The send ended without an answer" })); throw error; }
      if (sent.kind !== "sent") change((record) => ({ ...record, how: sent.kind as "queued", rev: record.rev + 1, ...("reason" in sent ? { reason: sent.reason } : {}) }));
      const { step: at, how, rev } = store.get(press.id)!;
      return { sent, ask: { step: at, how, rev } };
    },

    /** What the user says of an ask. It sends nothing. */
    async settle(press: AskPress, action: Settle): Promise<AskRefusal | undefined> {
      const now = await facts();
      if ("refused" in now) return now;
      const found = pressed(press, action, now.known, now.log);
      if ("refused" in found) return found;
      const { record } = found;
      try {
        store.set(action === "dismiss" ? { ...over(record), dismissed: true } : action === "arrived" ? moved(record)
          : { ...record, how: "refused", rev: record.rev + 1, reason: undefined, ...(sameRequest(recipientOf(record)) ? {} : { requestId: randomUUID() }) });
      } catch (error) { return { refused: error instanceof UnreadableRecord ? `${error.message}.` : "The choice could not be saved.", why: "unsaved" }; }
    },
  };
}
export type ProjectAskRules = ReturnType<typeof createProjectAsks>;
