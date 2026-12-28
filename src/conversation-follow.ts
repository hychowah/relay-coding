// What one update stream follows, from checked input: a conversation, through its agent's watch, or the graph's mailbox.

/**
 * Follows at most one thing at a time and calls `onChange` when it changes, through `watch`. `follow` replaces what is
 * followed, or with nothing follows none; follows run one at a time in the order called, and
 * each promise settles once its follow has. After `close()` settles no watch remains, also one that was still
 * starting, and later follows start none.
 */
export function createFollow<Followed>(watch: (followed: Followed, onChange: () => void) => Promise<() => void>,
  onChange: () => void) {
  let stop: (() => void) | undefined, closed = false, following = Promise.resolve();
  const follow = (followed?: Followed) => following = following.then(async () => {
    stop?.();
    stop = undefined;
    if (followed === undefined || closed) return;
    stop = await watch(followed, onChange);
  }).catch(() => {});
  return {
    follow,
    close() { closed = true; return follow(); },
  };
}

