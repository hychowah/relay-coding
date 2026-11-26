import { api, useLayoutEffect, useRef, useState } from './ui.js';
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

function indexSidechains(sidechains, project) {
  return sidechains && new Map(sidechains.map(({ parentId, blocks }) => [parentId, project ? blocks.map(project) : blocks]));
}

function combineSidechains(older, latest) {
  if (!older) return latest;
  if (!latest) return older;
  const byParent = new Map(older);
  for (const [parentId, blocks] of latest) {
    byParent.set(parentId, combineBlocks(byParent.get(parentId) ?? [], blocks));
  }
  return byParent;
}

function attachSidechains(blocks, sidechains) {
  const roots = new Map(blocks.map((block) => [block.id, block]));
  const moved = new Set();
  function attach(block, ancestors) {
    if (ancestors.has(block.id)) return block;
    // Hapi can project an unresolved child or its pending approval at the root.
    // Move that row under its parent once the parent is available.
    const root = ancestors.size && roots.get(block.id);
    if (root) {
      moved.add(block.id);
      block = combineBlock(block, root);
    }
    const detached = sidechains.get(block.id);
    if (block.kind !== 'step' || (!block.steps && !detached)) return block;
    const steps = detached ? combineBlocks(block.steps ?? [], detached) : block.steps;
    const parents = new Set(ancestors).add(block.id);
    return { ...block, steps: steps.map((child) => attach(child, parents)) };
  }
  return blocks.map((block) => attach(block, new Set())).filter((block) => !moved.has(block.id));
}

const anchorsWindow = (block) => block.kind !== 'step' && !block.queued;

function disconnected(range, previousRange) {
  const first = range.first, last = previousRange.last;
  return first.at > last.at || (first.at === last.at && first.seq > last.seq);
}

// Keep fetched pages for the current conversation and the rows that roll out of
// its live snapshot while a page is loading or already displayed.
export function useSessionHistory(path, snapshot, refresh) {
  const { blocks: latest, before: initialBefore, historyEpoch: epoch, historyRange: range, sidechains } = snapshot;
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const request = useRef(null);
  const previous = useRef({ snapshot, prefix: [], detached: null });
  useLayoutEffect(() => () => { request.current = null; }, []);
  const prior = previous.current;
  let { prefix, detached } = prior;
  let reset = false;
  if ((history || loading) && prior.snapshot !== snapshot && initialBefore !== prior.snapshot.before) {
    // Tool and result cards share an ID even when they occur on opposite ends of a page.
    const ids = new Set(latest.filter(anchorsWindow).map((block) => block.id));
    const overlap = prior.snapshot.blocks.findIndex((block) => anchorsWindow(block) && ids.has(block.id));
    reset = !!initialBefore && (range && prior.snapshot.historyRange
      ? disconnected(range, prior.snapshot.historyRange) : overlap < 0);
    const leaving = prior.snapshot.blocks.slice(0, overlap < 0 ? undefined : overlap);
    if (reset) {
      prefix = [];
      detached = null;
    } else {
      if (leaving.length) prefix = prefix.concat(leaving.filter((block) => !block.queued).map(archive));
      if (prior.snapshot.sidechains) detached = combineSidechains(detached, indexSidechains(prior.snapshot.sidechains));
    }
  }
  useLayoutEffect(() => {
    previous.current = { snapshot, prefix, detached };
    if (reset) {
      request.current = null;
      setHistory(null);
      setLoading(false);
      setError('');
    }
  });
  const pages = reset ? null : history;
  const before = pages ? pages.before : initialBefore;
  const blocks = useMemo(() => {
    const joined = pages?.blocks.length || prefix.length
      ? combineBlocks(combineBlocks(pages?.blocks ?? [], prefix), latest) : latest;
    if (!pages?.sidechains && !detached && !sidechains) return joined;
    const fragments = combineSidechains(pages?.sidechains, detached);
    return attachSidechains(joined, combineSidechains(fragments, indexSidechains(sidechains)));
  }, [pages, prefix, detached, latest, sidechains]);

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
      setHistory((current) => {
        const fragments = indexSidechains(body.sidechains, archive);
        return { before: body.before, blocks: combineBlocks(body.blocks.map(archive), current?.blocks ?? []),
          sidechains: combineSidechains(fragments, current?.sidechains) };
      });
      if (body.blocks.length) reveal();
    }
    setLoading(false);
  }

  return { blocks, before, error, loading, load };
}
