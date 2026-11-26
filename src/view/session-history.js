import { api, useLayoutEffect, useRef, useState } from './ui.js';
import { useMemo } from './preact.js';

function archive(block) {
  if (block.kind !== 'step' || (!block.approval && !block.steps)) return block;
  return { ...block, approval: block.approval?.state === 'pending' ? undefined : block.approval, steps: block.steps?.map(archive) };
}

// A tool call and its result can fall on different pages. Keep the original row
// and its call details, and apply the later result and approval state.
function combineBlocks(older, latest) {
  const blocks = new Map(older.map((block) => [block.id, block]));
  for (const block of latest) {
    const earlier = blocks.get(block.id);
    const joined = earlier?.kind === 'step' && block.kind === 'step';
    blocks.set(block.id, joined ? { ...earlier, ...block, at: earlier.at, title: earlier.title,
      detail: earlier.detail, approval: block.approval } : block);
  }
  return [...blocks.values()];
}

// Keep fetched pages for the current conversation and the rows that roll out of
// its live snapshot while a page is loading or already displayed.
export function useSessionHistory(path, latest, initialBefore, epoch, refresh) {
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const request = useRef(null);
  const previous = useRef({ latest, before: initialBefore, prefix: [] });
  useLayoutEffect(() => () => { request.current = null; }, []);
  let prefix = previous.current.prefix, reset = false;
  if ((history || loading) && previous.current.latest !== latest) {
    const prior = previous.current.latest;
    const ids = new Set(latest.map((block) => block.id));
    const overlap = prior.findIndex((block) => ids.has(block.id));
    // Tool IDs can span pages, including approval cards synthesized outside the live window.
    const sharesMessage = prior.some((block) => block.kind !== 'step' && ids.has(block.id));
    reset = !!initialBefore && initialBefore !== previous.current.before && !sharesMessage;
    const leaving = prior.slice(0, overlap < 0 ? undefined : overlap);
    if (reset) prefix = [];
    else if (leaving.length) prefix = prefix.concat(leaving.map(archive));
  }
  useLayoutEffect(() => {
    previous.current = { latest, before: initialBefore, prefix };
    if (reset) {
      request.current = null;
      setHistory(null);
      setLoading(false);
      setError('');
    }
  });
  const pages = reset ? null : history;
  const before = pages ? pages.before : initialBefore;
  const blocks = useMemo(() => pages?.blocks.length || prefix.length
    ? combineBlocks(combineBlocks(pages?.blocks ?? [], prefix), latest) : latest, [pages, prefix, latest]);

  async function load(reveal) {
    if (!before || request.current) return;
    const pending = {};
    request.current = pending;
    setLoading(true);
    setError('');
    const { ok, body } = await api(`${path}/history?before=${encodeURIComponent(before)}`);
    if (request.current !== pending) return;
    request.current = null;
    if (!ok || !Array.isArray(body.blocks)) setError(body.error || 'Earlier messages could not be loaded.');
    else if (body.historyEpoch !== epoch) {
      setError('Conversation history changed. Try again after it refreshes.');
      refresh();
    } else {
      setHistory((current) => ({ before: body.before, blocks: combineBlocks(body.blocks.map(archive), current?.blocks ?? []) }));
      if (body.blocks.length) reveal();
    }
    setLoading(false);
  }

  return { blocks, before, error, loading, load };
}
