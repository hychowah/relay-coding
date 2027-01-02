import type { AgentConversations, FirstPrompt, Listed, SessionActivity } from "./agent-conversations.ts";
import { agentNames, type Agent } from "./config.ts";
import { LOCAL_DEVICE, placeOf } from "./devices.ts";
import type { ConversationNames, ConversationPins, SessionCleanup } from "./store.ts";

const LISTED_SESSIONS = 30;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? "";
/** A conversation with its activity and this app's name (`named`: the user gave it here) and pin; `running` is its agent's answer: its row shows as active. */
type Row = SessionActivity & Pick<Listed, "id" | "sent" | "sender" | "named" | "folder" | "lastWriteAt" | "replyRevision">
  & { agent: Agent; running: boolean; title: string; pinned: boolean };
// `onDevice` marks a conversation in a folder on another device, which the coding mailbox cannot reach.
export const listed = ({ agent, id, title, folder, running, lastWriteAt, status, asking, asked, held, pinned, replyRevision }: Row) => ({
    conversation: { agent, id }, title, folder: lastName(folder), agentName: agentNames[agent], active: running, lastUsedAt: lastWriteAt, status,
    ...(replyRevision ? { replyRevision } : {}), ...(asking ? { asking } : {}), ...(asked ? { asked } : {}), ...(held ? { held } : {}), ...(pinned ? { pinned } : {}),
    ...(placeOf(folder).device !== LOCAL_DEVICE ? { onDevice: true } : {}) });

// A row's own identity, the same in every listing: its conversation's agent and id.
const activityKey = (row: Row) => `${row.agent}:${row.id}`;

/** Visible workspaces in menu order, with their worktrees refreshed for the sessions' folders. */
type Placement = (folders: string[]) => Promise<{ id: string; folders: string[] }[]>;
/** Whether a conversation waits for the user: a prompt, an approval, a question, or messages to it that stopped. */
export const needsUser = (row: SessionActivity) => !!row.asking || !!row.held || row.status === "waiting" || row.status === "blocked";
const live = (row: SessionActivity) => needsUser(row) || row.status === "running";
async function activityByWorkspace(rows: Row[], latest: Map<string, number>, place: Placement) {
  const spaces = await place([...latest.keys()]);
  // A repository and an added worktree can list the same session. Both move up, but count each live session once.
  const workspaceOrder = spaces.map(({ id, folders }) => ({
    id, at: folders.reduce((last, folder) => Math.max(last, latest.get(folder) ?? 0), 0),
  })).sort((a, b) => b.at - a.at).map(({ id }) => id);
  const workspaces = new Map<string, { id: string; working: string[]; waiting: string[] }>();
  for (const row of rows) {
    if (!live(row)) continue;
    const id = spaces.find((space) => space.folders.includes(row.folder))?.id;
    if (!id) continue;
    const entry = workspaces.get(id) ?? { id, working: [], waiting: [] };
    entry[needsUser(row) ? "waiting" : "working"].push(activityKey(row));
    workspaces.set(id, entry);
  }
  return { activity: [...workspaces.values()], workspaceOrder };
}

/** Finishing never hides a turn, a prompt or an approval. An idle worker may still have a process, and its reply may ask
    something: the user's Finish then ends that question (reply-questions.ts). */
export const canFinish = (activity: SessionActivity) => activity.status === "idle" || activity.status === "stopped";

/** A conversation in the listing without a cut. `uncertain`: its agent could not say which conversations run, so a row
    that looks idle may be working. `finished`: by hand or by automatic cleanup, as the sidebar decides it. `firstPrompt` reads
    the transcript, unlike the rest. */
export type FullRow = Row & Pick<Listed, "startedAt" | "lastReply" | "lastEntryAt" | "cutOff"> & Pick<SessionActivity, "needsFolder"> & { uncertain: boolean; finished: boolean; firstPrompt?: FirstPrompt };

type Conversation = { agent: Agent; id: string; folder: string };
/** One that `all` left out, by what is known without its transcript. `read` opens that. Its row never asks: what needs the
    user is in the listing anyway, and a question that its agent no longer looks for, because it is too old, does not come back.
    `cleaned`: automatic cleanup finished it, which a read would only confirm. */
export interface OlderConversation extends Conversation { lastWriteAt: number; cleaned?: true; read(): Promise<FullRow | undefined> }

/**
 * The two listings over the same candidates.
 *
 * `sidebar`: manual finishes free a Recent slot. Automatic cleanup filters the same Recent selection at any age
 * setting, so it never pulls in older questions. A manual choice brings a session to the front of its list,
 * without changing the transcript's age or the workspace order. Pins beyond the recent cut still show.
 * Activity counts include conversations outside either list. An agent with an uncertain roster stays visible.
 * One that `leaveEnded` names shows only while it works, needs the user or is pinned, or while its agent cannot say what
 * runs; otherwise it takes no place in either list.
 *
 * `all`: every conversation `wanted` takes, of any age and whatever the sidebar's cuts, and every one that works or
 * needs the user. A finished one says so, also where the sidebar's limits leave it out of Finished. No order. `older` has the
 * rest, the newest write first. `unread`: the agents with a `warning`, so a conversation of theirs that is missing may exist. `quiet`: as for the agents' `words`.
 */
export function createSessionList(agents: Record<Agent, Pick<AgentConversations, "candidates">>, pins: ConversationPins, names: ConversationNames,
  cleanup: SessionCleanup, place: Placement) {
  const rowOf = (agent: Agent, { id, title, sent, sender, folder, lastWriteAt, replyRevision, activity: { running, status, asking, asked, held } }: Listed): Row =>
    ({ agent, id, title: names.get(agent, id) ?? title, ...(sent ? { sent } : {}), ...(sender ? { sender } : {}), ...(names.get(agent, id) ? { named: true as const } : {}), folder, running, lastWriteAt, replyRevision, status, asking, asked, ...(held ? { held } : {}), pinned: pins.has(agent, id) });
  const candidates = (quiet: boolean) => Promise.all((Object.entries(agents) as [Agent, Pick<AgentConversations, "candidates">][])
    .map(async ([agent, conversations]) => ({ agent, ...await conversations.candidates(quiet) })));
  // Listings that overlap share one gathering, the costly part of each, and a quiet one only with its like.
  const gathering = new Map<boolean, ReturnType<typeof candidates>>();
  const gather = (quiet = false) => {
    const under = gathering.get(quiet);
    if (under) return under;
    const own = candidates(quiet).finally(() => { if (gathering.get(quiet) === own) gathering.delete(quiet); });
    gathering.set(quiet, own);
    return own;
  };
  const warningOf = (answers: { warning?: string }[]) => answers.flatMap(({ warning }) => warning ? [warning] : []).join(" ") || undefined;
  type Answer = { agent: Agent; candidate: { id: string; lastWriteAt: number }; warning?: string };
  /** The one rule of what is finished, for a listing that begins now. */
  function finishing() {
    const now = Date.now();
    return { days: cleanup.days, of({ agent, candidate: { id, lastWriteAt }, warning }: Answer) {
      const at = cleanup.restsSince(agent, id, lastWriteAt), finishesAt = cleanup.finishesAt(agent, id, lastWriteAt, pins.has(agent, id));
      const revision = warning ? undefined : cleanup.choice(agent, id)?.finishedAtByte;
      const cleaned = !warning && finishesAt <= now;
      return { at, byHand: revision !== undefined, cleaned,
        /** How the looked-at row is finished, if it is. A newer message ends a finish by hand. */
        async how(row: Row, messages: { since(after: number): Promise<boolean> } | undefined): Promise<"hand" | "cleanup" | undefined> {
          if (!canFinish(row)) return;
          if (revision !== undefined && messages && !await messages.since(revision).catch(() => true)) return "hand";
          // Only a conversation that still runs asks past this time (reply-questions.ts), and one whose agent cannot say
          // what runs may do so.
          if (!row.asking && !row.held && cleaned) return "cleanup";
        } };
    } };
  }
  async function all(wanted: (conversation: Conversation & { lastWriteAt: number }) => boolean, quiet = false) {
    const answers = await gather(quiet), rows: FullRow[] = [], older: OlderConversation[] = [], { of } = finishing();
    // One conversation can have files in two folders; the newest is the one it goes on in.
    const latest = new Map<string, number>();
    for (const { agent, candidates } of answers) for (const { id, lastWriteAt } of candidates) latest.set(`${agent}:${id}`, Math.max(lastWriteAt, latest.get(`${agent}:${id}`) ?? 0));
    for (const { agent, candidates, warning } of answers) for (const candidate of candidates) {
      const { id, lastWriteAt, look } = candidate;
      if (latest.get(`${agent}:${id}`) !== lastWriteAt) continue;
      latest.delete(`${agent}:${id}`);
      const ends = of({ agent, candidate, warning });
      let at: string | undefined;
      let looked = await look((folder) => { at = folder; return wanted({ agent, id, folder, lastWriteAt }); });
      if (at === undefined) continue;
      const taken = async ({ row: found, messages }: NonNullable<typeof looked>): Promise<FullRow> => {
        const row = rowOf(agent, found), finished = !!await ends.how(row, messages);
        return { ...row, startedAt: found.startedAt, lastReply: found.lastReply, lastEntryAt: found.lastEntryAt, uncertain: !!warning, finished, ...(found.activity.needsFolder ? { needsFolder: true as const } : {}), ...(found.cutOff ? { cutOff: true as const } : {}), firstPrompt: messages?.firstPrompt };
      };
      // A row it did not list has no reply, so one that shows all the same is looked at again.
      if (looked && !looked.listed && live(rowOf(agent, looked.row))) looked = await look(() => true);
      if (looked?.listed) rows.push(await taken(looked));
      else older.push({ agent, id, folder: at, lastWriteAt, ...(ends.cleaned ? { cleaned: true as const } : {}), read: async () => {
        const again = await look(() => true), row = again?.listed ? await taken(again) : undefined;
        return row && needsUser(row) ? { ...row, status: "idle", asking: undefined, asked: undefined, held: undefined } : row;
      } });
    }
    return { rows, older: older.sort((a, b) => b.lastWriteAt - a.lastWriteAt), warning: warningOf(answers), unread: new Set(answers.flatMap(({ agent, warning }) => warning ? [agent] : [])) };
  }
  async function sidebar(accept: (folder: string) => boolean = () => true, leaveEnded: (agent: Agent, id: string) => boolean = () => false) {
    const answers = await gather();
    const { days, of } = finishing();
    const candidates = answers.flatMap(({ agent, candidates, warning }) =>
      candidates.map((candidate) => ({ agent, candidate, warning, ...of({ agent, candidate, warning }) }))).sort((a, b) => b.at - a.at);
    const rows: Row[] = [], finished: Row[] = [], unlisted: Row[] = [];
    // Track the two cuts before cleanup. Neither a lookup nor its activity depends on the age setting.
    let recentCount = 0, manualCount = 0;
    const latest = new Map<string, number>();
    for (const { agent, candidate, warning, byHand, how } of candidates) {
      const pinned = pins.has(agent, candidate.id);
      const inRecent = pinned || recentCount < LISTED_SESSIONS;
      const listable = inRecent || (byHand && manualCount < LISTED_SESSIONS);
      const look = (mayList: boolean) => candidate.look((folder) => {
        latest.set(folder, Math.max(latest.get(folder) ?? 0, candidate.lastWriteAt));
        return mayList && listable && accept(folder);
      });
      // First looked at like one beyond the cut, so an ended one costs no more than those.
      const onlyLive = !pinned && !warning && leaveEnded(agent, candidate.id);
      let looked = await look(!onlyLive);
      if (onlyLive && looked && live(rowOf(agent, looked.row))) looked = await look(true);
      if (!looked) continue;
      const row = rowOf(agent, looked.row);
      if (!looked.listed) {
        unlisted.push(row);
        continue;
      }
      const done = await how(row, looked.messages);
      if (done === "hand") manualCount++;
      else if (inRecent) recentCount++;
      else {
        unlisted.push(row);
        continue;
      }
      if (done) {
        if (finished.length < LISTED_SESSIONS) finished.push(row);
      } else rows.push(row);
    }
    return { rows, finished, days, ...await activityByWorkspace([...rows, ...unlisted], latest, place), warning: warningOf(answers) };
  }
  return { sidebar, all,
    /** The user just did something: a listing asked for from now on shows it, so it joins no gathering begun before. */
    changed() { gathering.clear(); } };
}
