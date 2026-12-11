// The conversation one update stream follows, from checked input, and the watches an agent's conversation starts.
import type { Agent } from "./config.ts";

/** A watch's start: it calls its `onChange` on a change and gives its stop, or nothing to stop. */
type Start = () => Promise<(() => void) | undefined> | (() => void) | undefined;

/**
 * Starts the watches one after another, in the order given, and gives one stop for all of them. A start that fails
 * starts no more; the watches already started stay for the stop.
 */
export async function watchAll(starts: Start[]): Promise<() => void> {
  const stops: (() => void)[] = [];
  try {
    for (const start of starts) {
      const stop = await start();
      if (stop) stops.push(stop);
    }
  } catch { /* The ones started stay until the stop. */ }
  return () => { for (const stop of stops) stop(); };
}

/**
 * Follows at most one conversation and calls `onChange` when it changes, through `watch`, its agent's watch. `follow`
 * replaces the conversation followed, or with nothing follows none; follows run one at a time in the order called, and
 * each promise settles once its follow has. After `close()` settles no watch remains, also one that was still
 * starting, and later follows start none.
 */
export function createConversationFollow(watch: (conversation: { agent: Agent; id: string }, onChange: () => void) => Promise<() => void>,
  onChange: () => void) {
  let stop: (() => void) | undefined, closed = false, following = Promise.resolve();
  const follow = (conversation?: { agent: Agent; id: string }) => following = following.then(async () => {
    stop?.();
    stop = undefined;
    if (!conversation || closed) return;
    stop = await watch(conversation, onChange);
  }).catch(() => {});
  return {
    follow,
    close() { closed = true; return follow(); },
  };
}

export type ConversationFollow = ReturnType<typeof createConversationFollow>;
