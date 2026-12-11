import type { Block } from "./blocks.ts";
import type { Conversation, SessionActivity, Transcript } from "./transcripts.ts";

/** What each agent defines of its conversations for the sidebar and the conversation page. server.ts holds one
    entry per agent in its agents table, the only place that picks an agent's rule. Listing, history, watches,
    start, send and stop are not here: they still branch on the agent in server.ts and transcripts.ts. */
export interface AgentConversations {
  /** What the conversation is doing: one answer for its sidebar row, the workspace counts and its page.
      `running`: its row shows as active. Reads only the conversation given and what this app already holds. */
  activity(conversation: Conversation): SessionActivity & { running: boolean };
  /** The agent's part of the conversation's snapshot, from the transcript just read. Starts and attaches
      nothing. State it cannot read is left out; it does not reject for it. */
  page(transcript: Transcript): Promise<ConversationPage>;
}

/** The agent's part of a snapshot (docs/api.md). The route adds what this app knows: the conversation's name,
    its workspace place and the transcript's cursor. */
export interface ConversationPage {
  /** The transcript's page as blocks, with the agent's open requests on their steps. */
  blocks: Block[];
  contextUsed?: number;
  /** The status and `asking` that `activity` gives for this conversation. */
  activity: SessionActivity;
  /** What Not waiting would set aside: the question or reply the page shows as waiting for the user. */
  asked?: string;
  turnStartedAt?: number;
  /** Why the screen cannot send to this conversation now, a phrase the screen shows as text; absent when it can. */
  cannotSend?: string;
  /** The header's model, effort and permission mode. Null: nothing reports it, or the agent shows it in `own`. */
  model: string | null; effort: string | null; permissionMode: string | null;
  /** What the composer offers for each. */
  choices: { models: { id: string; label: string }[]; efforts: readonly string[]; permissionModes: { id: string; label: string }[] };
  /** The session fields only this agent has, as docs/api.md names them, in the form the screen gets. The route
      spreads them under the common fields, so one named like a common field is not sent. */
  own?: object;
}
