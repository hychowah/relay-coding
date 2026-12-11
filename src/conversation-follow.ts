// The conversation one update stream follows, from checked input, through its agent's watch.
import type { Agent } from "./config.ts";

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
