import { api, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { useMemo } from './preact.js';

function archive(block) {
  if (block.kind !== 'step' || (!block.approval && !block.steps)) return block;
  return { ...block, approval: block.approval?.state === 'pending' ? undefined : block.approval, steps: block.steps?.map(archive) };
}

// A tool call and its result can fall on different pages. Keep the original row
// and its call details, and apply the later result and approval state.
function combineBlock(earlier, latest) {
  if (earlier?.kind !== 'step' || latest.kind !== 'step') return latest;
  return { ...earlier, ...latest, at: earlier.at, title: earlier.title, detail: earlier.detail, approval: latest.approval,
    steps: earlier.steps && latest.steps ? combineBlocks(earlier.steps, latest.steps) : latest.steps ?? earlier.steps };
}

function combineBlocks(older, latest) {
  const blocks = new Map(older.map((block) => [block.id, block]));
  for (const block of latest) blocks.set(block.id, combineBlock(blocks.get(block.id), block));
  return [...blocks.values()];
}

const anchorsWindow = (block) => block.kind !== 'step';

// Keep fetched pages for the current conversation and the rows that roll out of
// its live snapshot while a page is loading or already displayed.
export function useSessionHistory(path, snapshot) {
  const { blocks: latest, before: initialBefore } = snapshot;
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const request = useRef(null);
  const previous = useRef({ snapshot, prefix: [] });
  useLayoutEffect(() => () => { request.current = null; }, []);
  const prior = previous.current;
  let { prefix } = prior;
  let reset = false;
  if ((history || loading) && prior.snapshot !== snapshot && initialBefore !== prior.snapshot.before) {
    // Tool and result cards share an ID even when they occur on opposite ends of a page.
    const ids = new Set(latest.filter(anchorsWindow).map((block) => block.id));
    const overlap = prior.snapshot.blocks.findIndex((block) => anchorsWindow(block) && ids.has(block.id));
    reset = !!initialBefore && overlap < 0;
    const leaving = prior.snapshot.blocks.slice(0, overlap < 0 ? undefined : overlap);
    if (reset) prefix = [];
    else if (leaving.length) prefix = prefix.concat(leaving.map(archive));
  }
  useLayoutEffect(() => {
    previous.current = { snapshot, prefix };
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
    recordActivity('history.load', { phase: 'started' });
    const { ok, body, unanswered } = await api(`${path}/history?before=${encodeURIComponent(before)}`);
    if (request.current !== pending) return;
    request.current = null;
    if (!ok || !Array.isArray(body.blocks)) {
      recordActivity('history.load', { phase: 'failed', code: unanswered ? 'network-error' : 'load-failed' });
      setError(body.error || 'Earlier messages could not be loaded.');
    } else {
      recordActivity('history.load', { phase: 'succeeded' });
      setHistory((current) => ({ before: body.before, blocks: combineBlocks(body.blocks.map(archive), current?.blocks ?? []) }));
      if (body.blocks.length) reveal();
    }
    setLoading(false);
  }

  return { blocks, before, error, loading, load };
}
