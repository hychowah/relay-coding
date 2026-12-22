// A working preview follows one URL and reads it once per revision. Hosts without
// timestamps use the discovery tick. A refresh keeps the previous preview mounted.
import { api, html, useEffect, useLayoutEffect, useRef, useState, WorkingMark } from './ui.js';

// The worktree keeps the last few completed files across canvas and tab changes.
// Keep only one revision per preview URL. Each local file can be up to 8 MiB.
function remember(cache, url, revision, body) {
  cache.delete(url);
  cache.set(url, { revision, body });
  if (cache.size > 3) cache.delete(cache.keys().next().value);
}

export function useDesignText(browser, file) {
  const [doc, setDoc] = useState(null);
  const [attempt, restart] = useState(0);
  const url = file ? browser.url('text', { path: file, preview: '1' }) : null;
  const { discovery, designCache } = browser;
  const revision = discovery?.revisions?.[file];
  const pending = useRef(null), loaded = useRef(null);
  // A newer revision supersedes even a stalled read. A scan with no timestamps
  // must still let a slow read finish before it starts another.
  useLayoutEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
    loaded.current = null;
  }, [url, revision, attempt]);
  useLayoutEffect(() => {
    if (!url) { setDoc(null); return; }
    if (pending.current || (revision && loaded.current === revision)) return;
    const cached = designCache.get(url);
    if (revision && cached?.revision === revision) {
      loaded.current = revision;
      setDoc({ url, body: cached.body });
      return;
    }
    if (discovery) designCache.delete(url);
    const retry = () => {
      if (!discovery) browser.refresh();
      restart((n) => n + 1);
    };
    const started = performance.now();
    const load = { started, last: started, bytes: 0, retry };
    setDoc((old) => old?.url === url && typeof old.body.text === 'string' ? old : { url, body: { load } });
    // Files first needs a scan for the chosen tab. Retry that scan if it is still outstanding.
    if (!discovery) return;
    const controller = pending.current = new AbortController();
    const received = (bytes) => {
      load.bytes += bytes;
      load.last = performance.now();
    };
    api(url, undefined, controller.signal, received).then(({ ok, body }) => {
      if (controller.signal.aborted) return;
      pending.current = null;
      if (!ok || (typeof body.text !== 'string' && typeof body.unavailable !== 'string')) {
        loaded.current = null;
        setDoc({ url, body: { load: { retry, error: body.error || 'The design response was incomplete.' } } });
        return;
      }
      loaded.current = revision;
      if (revision && typeof body.text === 'string') remember(designCache, url, revision, body);
      const ready = { url, body };
      setDoc((old) => body.previewOnly && old?.body.load ? { url, body: { load: { preparing: true } }, ready } : ready);
    });
  }, [url, discovery, attempt]);
  // Give the large file's status a paint before parsing the HTML on the UI thread.
  useEffect(() => {
    if (doc?.ready) setDoc((current) => current === doc ? doc.ready : current);
  }, [doc]);
  return doc?.url === url ? doc.body : null;
}

// Sample this attempt here so neither a burst of chunks nor the clock redraws the workbench.
// Announce phase changes only. The byte count is decoded JSON, not a fraction of the HTML size.
function Transfer({ load }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, []);
  const now = performance.now();
  const idle = Math.floor((now - load.last) / 1000);
  const slow = idle >= 10;
  const bytes = load.bytes;
  const size = bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024
    ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
  return html`<div class="design-load">
    <strong role="status">${!slow && html`<${WorkingMark} />`}${slow ? 'No new data' : bytes ? 'Receiving design…' : 'Waiting for the design…'}</strong>
    <span>${size} received · ${Math.floor((now - load.started) / 1000)}s elapsed</span>
    ${slow && html`<span>Nothing received for ${idle}s. You can wait or retry.</span>
      <button type="button" class="primary" onClick=${load.retry}>Retry</button>`}
  </div>`;
}

// Both the full canvas and inline previews show the same feedback until they have a frame.
export function designStatus({ text, unavailable, load } = {}) {
  if (load?.preparing) return html`<div class="design-load"><strong role="status"><${WorkingMark} />Preparing preview…</strong></div>`;
  if (load?.error) return html`<div class="design-load"><strong role="status">${load.error}</strong>
    <button type="button" class="primary" onClick=${load.retry}>Retry</button></div>`;
  if (load) return html`<${Transfer} load=${load} />`;
  return html`<span role="status">${text === undefined ? unavailable || 'Waiting for the design…' : 'This file redirects. Preview is off.'}</span>`;
}
