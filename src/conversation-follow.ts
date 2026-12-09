// The conversation one update stream follows, from checked input: the watches that tell it changed.
import type { Agent } from "./config.ts";

/** Watches of a conversation's changes. Each starts watching, calls `onChange` on a change and gives its stop. */
export interface ConversationWatches {
  /** A Claude Code background job's saved model and effort; gives nothing to stop when no saved job matches. */
  saved(id: string, onChange: () => void): Promise<(() => void) | undefined>;
  /** The conversation's transcript. It calls `onChange` once it watches, since the transcript may have changed meanwhile. */
  transcript(agent: Agent, id: string, onChange: () => void): Promise<() => void>;
  /**
   * What this app holds of the conversation live: for Claude Code, the tool permission request its background session
   * holds for the screen; for Codex, its status and approvals on this app's connection.
   */
  live(agent: Agent, id: string, onChange: () => void): () => void;
}

/**
 * Follows at most one conversation and calls `onChange` when it changes. `follow` replaces the conversation followed,
 * or with nothing follows none; follows run one at a time in the order called, and each promise settles once its
 * follow has. After `close()` settles no watch remains, also one that was still starting, and later follows start none.
 */
export function createConversationFollow(watches: ConversationWatches, onChange: () => void) {
  let stop: (() => void) | undefined, closed = false, following = Promise.resolve();
  const follow = (conversation?: { agent: Agent; id: string }) => following = following.then(async () => {
    stop?.();
    stop = undefined;
    if (!conversation || closed) return;
    const { agent, id } = conversation;
    // Claude Code saves a job's choices only while it runs in the background, so a terminal session's job stays quiet.
    // The saved settings' watch starts first, so the transcript watch's first call also covers a change made meanwhile.
    const stopSaved = agent === "claude" ? await watches.saved(id, onChange) : undefined;
    const stopLive = watches.live(agent, id, onChange);
    stop = () => { stopSaved?.(); stopLive(); };
    const stopTranscript = await watches.transcript(agent, id, onChange);
    stop = () => { stopTranscript(); stopSaved?.(); stopLive(); };
  }).catch(() => {});
  return {
    follow,
    close() { closed = true; return follow(); },
  };
}

export type ConversationFollow = ReturnType<typeof createConversationFollow>;
