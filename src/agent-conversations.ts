import type { Block, FollowUp } from "./blocks.ts";

/** What a conversation is doing, as the list and the screen show it. */
export interface SessionActivity {
  status: "running" | "idle" | "waiting" | "blocked" | "stopped";
  /** It waits for the user's reply. With `waiting`: to a question of the agent's own form, which only an answer to that
      form takes. With `idle` or `stopped`: to its latest reply (reply-questions.ts), which any next message answers. */
  asking?: boolean;
  /** What it asks, as the id Not waiting sets aside. Only with `asking`, and absent when Not waiting cannot clear it:
      a follow-up question or a held request is answered or dismissed on its own card. */
  asked?: string;
  /** Messages other sessions sent it do not go on until the user says so (opencode-queue.ts). It can be so beside any status. */
  held?: true;
  /** A message to it now would first start or load it in its folder, because nothing runs it. Absent while something
      does, and when that cannot be told. */
  needsFolder?: true;
}

/** What runs in a conversation now, for an action that rests on it. */
export interface ConversationNow {
  folder: string;
  /** `turn`: it works, or its turn stands at a prompt, an approval or a question; `process`: it is idle and keeps a
      process, which a stop would end; `nothing`: a stop would end nothing. */
  runs: "turn" | "process" | "nothing";
  needsUser: boolean; // its turn stands at something for the user, or it ended and its last reply or a follow-up asks
  contextUsed?: number;
}

/** What each agent answers about its conversations. server.ts holds one entry per agent in its agents table, the only
    place that picks an agent. Start, send and stop are not here; they still branch on the agent in server.ts. */
export interface AgentConversations {
  /** Every conversation the sidebar may show, in any order, each with when it was last written. Reads no transcript.
      `warning`: agent state that could not be read; the candidates that could be read still come. `quiet`: as for `words`. Throws nothing. */
  candidates(quiet?: boolean): Promise<{ candidates: Candidate[]; warning?: string }>;
  /** The conversation's snapshot parts: its row, the agent's page and the position before that page.
      Undefined when it could not be found here. May throw `Unreadable` (agent-shared.ts) when agent state it needs
      exists but cannot be read now, so that is not taken for absent (Antigravity's unreadable list and OpenCode's unreadable or unsupported database do).
      Starts and attaches nothing. */
  read(id: string): Promise<Opened | undefined>;
  /** The same conversation as `read` answers it at that moment, without what only its page draws: no settings, models or plan
      are looked up, so no agent's program is asked for them. `quiet`: nothing that is seen is saved, as a page or the graph
      lets this app do. Undefined and throws as `read` does. */
  words(id: string, quiet?: boolean): Promise<Words | undefined>;
  /** What runs in it now, read afresh. Where `read` shows a conversation as idle because nothing was written for a
      while, an open turn counts here however quiet it is. Undefined when it could not be found here; throws `Unreadable`
      when that cannot be told now. Starts and attaches nothing. */
  now(id: string): Promise<ConversationNow | undefined>;
  /** What each of these conversations is called in its agent's own record, as its row has it, without those not found here. One
      question for all of them: the agent's records are listed once however many it names. May throw `Unreadable` as `read` does. */
  titles(ids: string[]): Promise<Map<string, string>>;
  /** The page before `before` (a position from `read` or `history`) as blocks; undefined when nothing is there. Throws
      `Unreadable` as `read` does. */
  history(id: string, before: number): Promise<{ blocks: Block[]; before: number | null } | undefined>;
  /** Whether the record itself shows that its beginning is gone. False also when that cannot be told; absent for an agent
      whose record never shows it. */
  startGone?(id: string): Promise<boolean>;
  /** Calls `onChange` once it watches and whenever what `read` answers may have changed, until the stop. */
  watch(id: string, onChange: () => void): Promise<() => void>;
}

/** One conversation as the sidebar orders and cuts it, read without opening its transcript. */
export interface Candidate {
  id: string; lastWriteAt: number;
  /** Report the folder of every root conversation to `accept` for menu ordering. `listed` says whether it took this folder.
      A listed row gives a position for Finish and a check for prompts or replies since that position.
      A row not listed comes back only while it runs or asks (it counts in its workspace's activity). A row the sidebar
      never shows (a subagent's) never comes back. */
  look(accept: (folder: string) => boolean): Promise<{
    row: Listed; listed: boolean; messages?: { end: number; since(after: number): Promise<boolean>; firstPrompt: FirstPrompt; answeredScript?: AnsweredScript } } | undefined>;
}

/** When the first prompt after `time` (ms) that `counts` was written, if there is one. `end`: where this look stopped;
    given as `from` to a later look for the same, it reads only what was written since. */
export type FirstPrompt = (time: number, from: number, counts: (text: string) => boolean) => Promise<{ at?: number; end: number }>;

/** Whether only a script asked for the turn that the latest reply ended, so that reply went to it. Given only when the agent's
    record says that the reply ended its turn, which only Codex's does. It can read far back in the transcript. */
export type AnsweredScript = () => Promise<boolean>;

/** A conversation as the sidebar and its snapshot show it. Titles are untrusted text, which each agent bounds with
    `oneLine` (agent-shared.ts). `sent`: what its title is without a name, when another session wrote those words or they quote a session's name (`promptTitle`), also while it has a name, and `sender` the session whose message began it (`promptTitle`). `named`: the user gave the title in this app, which only this app's own rows say. `startedAt`: when it started (ms), or zero. `replyRevision`: the position of its latest
    readable agent output, or zero, and `lastReply` the start of that output on one line; `lastEntryAt`: when its latest
    message or step was written (ms), or zero. A row not listed may have none of the three.
    `activity`: what it is doing, one answer for its row, the workspace counts and its snapshot; `running`: its row
    shows as active. */
export interface Listed { id: string; title: string; sent?: string; sender?: string; named?: true; folder: string; startedAt: number; lastWriteAt: number; replyRevision: number; lastReply: string; lastEntryAt: number;
  activity: SessionActivity & { running: boolean } }

/** A conversation as its snapshot shows it. `before`: the position of the page's first record, when records come
    before it. */
export interface Opened { listed: Listed; before: number | null; page: ConversationPage }
/** What was said in it and what it waits for. */
export interface Words { listed: Listed; before: number | null; page: Pick<ConversationPage, "blocks" | "waits"> }

/** A tool permission request held for the user. All of it is untrusted text, shown whole: `tool` is the agent's name of the
    tool, `input` its input as indented JSON, `always` what Always allow applies, one line per rule, absent when the agent
    suggested nothing that this app can describe. */
export interface HeldPermission { requestId: string; tool: string; input: string; always?: string[] }

/** A prompt the turn stands at: `reason` says for what, with its one question or its several when they could be read. */
export interface PendingPrompt { reason: string; question?: FollowUp; group?: { id: string; questions: FollowUp[] } }

/** Messages that wait for the conversation, oldest first; one another session sent has its sender in `from`, as
    `provider:id`. `sending`: the one that goes out now; `error`: why they stopped, since `stoppedAt` (ms). */
export interface MessageQueue { queued: { requestId: string; from?: string; text: string }[]; canHold?: boolean; sending?: string; error?: string; stoppedAt?: number }

/** What an open conversation waits for, beside the requests on its blocks' steps. session-asks.ts makes what the user is
    asked from it, and the screen gets each under its name here (docs/api.md). */
export interface ConversationWaits { permissionRequest?: HeldPermission; prompt?: PendingPrompt; messageQueue?: MessageQueue }

/** The agent's part of a snapshot (docs/api.md). The route adds what this app knows: the conversation's name and
    its workspace place. */
export interface ConversationPage {
  /** The transcript's page as blocks, with the agent's open requests on their steps. */
  blocks: Block[];
  contextUsed?: number;
  turnStartedAt?: number;
  /** Why the screen cannot send to this conversation now, a phrase the screen shows as text; absent when it can. */
  cannotSend?: string;
  /** The header's model, effort and permission mode. Null: nothing reports it, or the agent shows it in `own`. */
  model: string | null; effort: string | null; permissionMode: string | null;
  /** What the composer offers for each. */
  choices: { models: { id: string; label: string }[]; efforts: readonly string[]; permissionModes: { id: string; label: string }[] };
  waits?: ConversationWaits;
  /** The session fields that only the screen draws and only this agent has, as docs/api.md names them, in the form the
      screen gets. The route spreads them under the common fields, so one named like a common field is not sent. Nothing
      but the screen reads them, so the type refuses the names of `ConversationWaits`: those go in `waits`. */
  own?: { [field: string]: unknown } & { [Name in keyof ConversationWaits]?: never };
}
