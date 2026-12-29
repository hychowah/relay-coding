// Worktree-owned navigation survives session changes. Every request captures its root; late replies cannot
// replace the next worktree. Only relative paths and UI preferences survive a page reload.
import { api, DiffView, html, lazy, Markdown, onDevice, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { useMemo } from './preact.js';
import { recordActivity } from './bridge.js';
import { preserveScroll, useReloadState } from './refresh.js';
import { SavedDesigns } from './design-versions.js';
import { DesignList, DesignPreview, isDesign, isWorkingDesign } from './design.js';
import { useDesignText } from './design-load.js';
import { Changes } from './changes.js';

// CodeMirror is most of the screen's code, and only a file shown as code needs it.
const CodeView = lazy(() => import('./code-view.js'), 'CodeView', html`<p class="quiet explorer-note">Loading file…</p>`);

const isMarkdown = (file) => /\.(md|markdown)$/i.test(file);
const defaultMode = (file) => isMarkdown(file) ? 'preview' : 'code';
// Only the object's own keys: a file named `constructor` or `__proto__` has no saved mode.
const modeOf = (modes, file) => modes && Object.hasOwn(modes, file) ? modes[file] : defaultMode(file);

/**
 * Decides when the code pane reads, for all it shows. Answers `keepReading(read)`, which reads now, then every five
 * seconds while the pane and the page are in sight and at once when they come back, one read at a time, and answers how
 * to stop. The first read also happens behind the graph, so that a pane restored there is ready.
 */
function useReadsInSight(inSight) {
  const pane = useRef({ returns: new Set() }).current;
  pane.inSight = inSight;
  // Before the effects that start reading, whose first read is their own.
  useEffect(() => { if (inSight) for (const back of pane.returns) back(); }, [inSight]);
  return (read) => {
    let started = false, reading = false, again = false, stopped = false, timer;
    const run = async () => {
      if (reading || document.hidden) return;
      started = reading = true;
      do { again = false; await read(); } while (again && !stopped);
      reading = false;
    };
    const tick = () => { if (pane.inSight || !started) run(); };
    const repeat = () => { clearInterval(timer); timer = setInterval(tick, 5_000); };
    // A read from before the user left may miss what changed since, so another follows it.
    const back = () => { again = reading; run(); repeat(); };
    run();
    repeat();
    document.addEventListener('visibilitychange', tick);
    pane.returns.add(back);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', tick); pane.returns.delete(back); };
  };
}

/** `inSight`: whether Workspace shows, with the code pane or a count of what it holds. */
export function useCodeBrowser(root, inSight) {
  const id = root ? `${root.targetId}:${root.folder}` : '';
  const [saved, setSaved] = useReloadState('code-browser', () => ({}));
  const [contents, setContents] = useState(null), [changed, setChanged] = useState([]), [error, setError] = useState('');
  const [jump, setJump] = useState(null); // A consumed navigation intent, never a reload preference.
  const designCache = useMemo(() => new Map(), [id]);
  const [discovery, setDiscovery] = useState(null);
  const [revision, refresh] = useState(0);
  const keepReading = useReadsInSight(inSight);
  const current = saved[id] ?? { tabs: [], active: '', expanded: [''], positions: {}, modes: {}, pane: 'files' };
  const update = (patch) => setSaved((all) => ({ ...all, [id]: { ...all[id] ?? current, ...patch } }));
  const mode = modeOf(current.modes, current.active);
  const diff = mode === 'diff';
  // Never hand a preview-only response to the source editor when switching modes.
  const readMode = diff ? 'diff' : mode === 'preview' && isWorkingDesign(current.active) ? 'preview' : 'text';
  const setMode = (value) => {
    update({ modes: { ...current.modes, [current.active]: value } });
    recordActivity('file.mode', { phase: 'succeeded', target: value });
  };
  const base = root && `/api/workspaces/${encodeURIComponent(root.targetId)}`;
  const url = (what, params = {}) => `${base}/browser/${what}?` + new URLSearchParams({ worktree: root.folder, ...params });
  const gitUrl = (what, params = {}) => `${base}/worktrees/${what}?` + new URLSearchParams({ worktree: root.folder, ...params });
  // A deployment can restore a checkpoint from before Design, when only changes had a separate view.
  const pane = current.pane ?? (current.review ? 'changes' : 'files');
  const watch = readMode === 'preview' && pane === 'files' ? current.active : undefined;
  // Only the scan for this worktree and tab can tell if its HTML changed.
  const preview = useDesignText({ url, designCache, refresh: () => refresh((value) => value + 1),
    discovery: discovery?.id === id && discovery.watch === watch ? discovery : null }, watch);
  useEffect(() => {
    if (!root) return;
    const controller = new AbortController();
    const stop = keepReading(async () => {
      const { ok, body } = await api(url('designs', watch ? { watch } : {}), undefined, controller.signal);
      if (controller.signal.aborted) return;
      // A failed scan says nothing about the files, so this worktree keeps what the last good one found.
      setDiscovery((last) => ok ? { id, watch, files: body.files, revisions: body.revisions, latest: body.latest, truncated: body.truncated, error: '' }
        : { ...(last?.id === id ? last : { id, files: [] }), watch, error: body.error });
    });
    return () => { stop(); controller.abort(); };
  }, [id, revision, watch]);
  const open = (file, line, requestedMode) => {
    // Line navigation always reveals source; each tab otherwise retains its presentation.
    const mode = line ? 'code' : requestedMode ?? modeOf(current.modes, file);
    update({ tabs: current.tabs.includes(file) ? current.tabs : [...current.tabs, file], active: file, pane: 'files',
      modes: { ...current.modes, [file]: mode } });
    setJump(line ? { id, file, line, nonce: Date.now() } : null);
    recordActivity('file.open', { phase: 'succeeded', target: mode });
  };
  const close = (file) => {
    const tabs = current.tabs.filter((item) => item !== file), modes = { ...current.modes };
    delete modes[file];
    update({ tabs, modes, active: current.active === file ? tabs.at(-1) ?? '' : current.active });
    if (jump?.file === file) setJump(null);
    recordActivity('file.close', { phase: 'succeeded' });
  };
  useEffect(() => {
    let closed = false;
    setContents(null); setChanged([]); setError('');
    if (!root) return;
    const fileUrl = diff ? gitUrl('file', { file: current.active }) : url('text', { path: current.active });
    const stop = keepReading(async () => {
      const [files, doc] = await Promise.all([
        root.git ? api(gitUrl('changes')) : Promise.resolve({ ok: true, body: { changes: [] } }),
        current.pane !== 'design' && current.active && readMode !== 'preview' ? api(fileUrl) : Promise.resolve(null),
      ]);
      if (closed) return;
      setChanged(files.ok ? files.body.changes : []);
      setError(files.ok ? '' : files.body.error);
      if (doc) setContents(doc.ok ? { ...doc.body, file: current.active, root: id, readMode }
        : { unavailable: doc.body.error, file: current.active, root: id, readMode });
    });
    return () => { closed = true; stop(); };
  }, [id, current.active, current.pane === 'design', readMode, revision]);
  const remember = (file, position) => setSaved((all) => {
    const previous = all[id];
    return previous ? { ...all, [id]: { ...previous, positions: { ...previous.positions, [file]: { ...previous.positions?.[file], ...position } } } } : all;
  });
  return { root, id, ...current, designCache, discovery: discovery?.id === id ? discovery : null, pane, mode, diff, setMode, jump: jump?.id === id && jump.file === current.active ? jump : null,
    consumeJump: () => setJump(null),
    contents: readMode === 'preview' ? preview : contents?.root === id && contents.file === current.active && contents.readMode === readMode ? contents : null,
    changed, error, revision, url, update, open, close, remember, refresh: () => {
      refresh((value) => value + 1);
      recordActivity('files.refresh', { phase: 'succeeded' });
    } };
}

export function Explorer({ browser }) {
  const [query, setQuery] = useState(''), [scope, setScope] = useState('names');
  const [result, setResult] = useState(null), [error, setError] = useState('');
  useEffect(() => { setQuery(''); setResult(null); setError(''); }, [browser.id]);
  useEffect(() => {
    let closed = false;
    setResult(null); setError('');
    if (!query.trim() || !browser.root) return;
    const timer = setTimeout(async () => {
      const target = scope === 'text' ? 'text' : 'names';
      recordActivity('file.search', { phase: 'started', target });
      const { ok, body, unanswered } = await api(browser.url('search', { q: query, mode: scope }));
      if (!closed) {
        if (ok) {
          recordActivity('file.search', { phase: 'succeeded', target });
          setResult(body);
        } else {
          recordActivity('file.search', { phase: 'failed', target, code: unanswered ? 'network-error' : 'search-failed' });
          setError(body.error);
        }
      }
    }, 300);
    return () => { closed = true; clearTimeout(timer); };
  }, [query, scope, browser.id, browser.revision]);
  if (!browser.root) return html`<p class="quiet explorer-note">Select a workspace and worktree to browse code.</p>`;
  return html`<div class="explorer">
    <div class="file-search"><input aria-label="Search worktree" placeholder="Search this worktree…" value=${query} maxLength="200"
      onInput=${(event) => setQuery(event.target.value)} /><select aria-label="Search scope" value=${scope} onChange=${(event) => setScope(event.target.value)}>
      <option value="names">Filenames</option><option value="text">Text in files</option></select>
      <button type="button" class="ghost" title="Refresh files" aria-label="Refresh files" onClick=${browser.refresh}>↻</button></div>
    ${query.trim() ? html`<div class="search-results">
      <small class="quiet">${browser.root.git ? 'Tracked and unignored files' : 'Files in this folder'} · literal, case-insensitive</small>
      ${error ? html`<p class="error" role="status">${error}</p>` : !result ? html`<p class="quiet" role="status">Searching…</p>`
        : html`<p class="quiet" role="status">${result.results.length} results${result.truncated ? ' · partial results; narrow your search' : ''}${result.skipped ? ` · ${result.skipped} files unavailable` : ''}</p>
          ${result.results.map((match) => html`<button class="search-result" type="button" onClick=${() => browser.open(match.file, match.line)}>
            <span>${match.file}${match.line ? `:${match.line}` : ''}</span>${match.text !== undefined && html`<code>${match.text}</code>`}</button>`)}`}
    </div>` : html`<${Directory} key=${browser.id} browser=${browser} folder="" depth=${0} />`}
  </div>`;
}

function Directory({ browser, folder, depth }) {
  const [list, setList] = useState(null), [error, setError] = useState('');
  const open = browser.expanded.includes(folder);
  useEffect(() => {
    let closed = false;
    if (open) api(browser.url('directory', { path: folder })).then(({ ok, body }) => {
      if (!closed) { setList(ok ? body : null); setError(ok ? '' : body.error); }
    });
    return () => { closed = true; };
  }, [open, browser.id, browser.revision]);
  const toggle = () => browser.update({ expanded: open ? browser.expanded.filter((path) => path !== folder) : [...browser.expanded, folder] });
  return html`<div class="file-directory">
    ${folder && html`<button type="button" class="file-entry folder-entry" style=${{ paddingLeft: `${12 + (depth - 1) * 14}px` }} aria-expanded=${open} onClick=${toggle}>
      <span class="quiet">${open ? '⌄' : '›'}</span><span>▱</span>${folder.split('/').at(-1)}</button>`}
    ${open && html`<div>${error ? html`<p class="error explorer-note" role="status">${error}</p>` : !list ? html`<p class="quiet explorer-note">Loading…</p>`
      : html`${list.entries.map((entry) => {
        const file = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.kind === 'directory') return html`<${Directory} key=${file} browser=${browser} folder=${file} depth=${depth + 1} />`;
        const change = browser.changed.find((item) => item.file === file);
        return html`<button type="button" key=${file} class="file-entry ${browser.active === file ? 'current' : ''}"
          style=${{ paddingLeft: `${24 + depth * 14}px` }} disabled=${entry.kind !== 'file'}
          title=${entry.kind === 'link' ? 'Symbolic links are not followed.' : file} onClick=${() => browser.open(file)}>
          <span class="file-glyph">${entry.kind === 'link' ? '↗' : '·'}</span><span class="filename">${entry.name}</span>
          ${change && html`<span class="file-status">${change.status === 'untracked' ? 'U' : change.status[0].toUpperCase()}</span>`}</button>`;
      })}${!list.entries.length && html`<p class="quiet explorer-note">Empty folder.</p>`}
      ${list.truncated && html`<p class="quiet explorer-note">Showing the first 2,000 entries.</p>`}`}</div>`}
  </div>`;
}

// Preview owns its scroll checkpoint separately from source, while sharing the checked text snapshot.
function MarkdownPreview({ identity, text, position, remember }) {
  const host = useRef(null), callback = useRef(remember);
  callback.current = remember;
  useLayoutEffect(() => preserveScroll(`document-position:${identity}`, host.current,
    { top: position?.previewTop ?? 0, left: 0 }, (position) => callback.current({ previewTop: position.top })), [identity]);
  return html`<article class="markdown-preview" aria-label="Markdown preview" tabIndex="0" ref=${host}>
    <${Markdown} text=${text} document=${true} /></article>`;
}

export function CodePane({ browser, canAsk, onAsk, openVersions, editingDesign }) {
  const { active, contents, root } = browser;
  const previewable = isMarkdown(active) || isDesign(active);
  if (!root) return html`<div class="code-empty"><span class="code-empty-icon">⌘</span><h2>Browse your code</h2><p>Select a workspace to explore its files.</p></div>`;
  return html`<div class="code-pane">
    <div class="file-tabs" aria-label="Open files">${browser.tabs.map((file) => html`<div class="file-tab ${active === file ? 'current' : ''}" key=${file}>
      <button type="button" title=${file} aria-pressed=${active === file} onClick=${() => browser.open(file)}>${file.split('/').at(-1)}</button>
      <button type="button" aria-label=${`Close ${file}`} onClick=${() => browser.close(file)}>×</button></div>`)}</div>
    ${browser.pane === 'design' ? html`<${DesignList} key=${browser.id} browser=${browser} canAsk=${canAsk} onAsk=${onAsk} openVersions=${openVersions}>
        ${!onDevice(root.folder) && html`<${SavedDesigns} root=${root} latest=${browser.discovery?.latest} openVersions=${openVersions} editingDesign=${editingDesign} />`}
      </${DesignList}>`
      : browser.pane === 'changes' ? html`<${Changes} changes=${browser.changed} error=${browser.error} open=${browser.open} />`
      : !active ? html`<div class="code-empty"><span class="code-empty-icon">{ }</span><h2>${root.branch || 'Files'}</h2><p>Open a file from the sidebar, or search this worktree.</p><small>${onDevice(root.folder) ? 'Read only' : 'Only Save version adds files to this worktree.'}</small></div>`
      : html`<div class="breadcrumbs"><span>${active.split('/').join(' › ')}</span><span class="spacer"></span>
          ${isWorkingDesign(active) && !onDevice(root.folder) && html`<button type="button" disabled=${typeof contents?.text !== 'string' || contents.previewOnly}
            onClick=${() => openVersions(active, contents.text)}>Versions</button>`}
          ${previewable && html`<button type="button" aria-pressed=${browser.mode === 'preview'} onClick=${() => browser.setMode('preview')}>Preview</button>`}
          <button type="button" aria-pressed=${browser.mode === 'code'} onClick=${() => browser.setMode('code')}>${previewable ? 'Source' : 'Code'}</button>
          ${browser.changed.some((change) => change.file === active) && html`<button type="button" aria-pressed=${browser.diff} onClick=${() => browser.setMode('diff')}>Diff</button>`}</div>
        ${!contents ? html`<p class="quiet explorer-note">Loading file…</p>`
          : !contents.diff && browser.mode === 'preview' && isDesign(active) ? html`<${DesignPreview} key=${browser.id + ':' + active} file=${active}
              text=${contents.text} unavailable=${contents.unavailable} load=${contents.load}
              workingFile=${isWorkingDesign(active)} local=${!onDevice(root.folder)} canAsk=${canAsk && isWorkingDesign(active)} onAsk=${onAsk} />`
          : contents.unavailable ? html`<p class="quiet explorer-note" role="status">${contents.unavailable}</p>`
          : contents.diff ? html`<div class="code-diff"><${DiffView} diff=${contents.diff} />${!contents.diff.hunks.length && html`<p class="quiet explorer-note">${contents.diff.added || contents.diff.removed ? 'This diff is too large to display.' : 'No text changes to show.'}</p>`}</div>`
          : browser.mode === 'preview' ? html`<${MarkdownPreview} key=${browser.id + ':' + active} identity=${browser.id + ':' + active} text=${contents.text}
              position=${browser.positions[active]} remember=${(position) => browser.remember(active, position)} />`
          : html`<${CodeView} key=${browser.id + ':' + active} identity=${browser.id + ':' + active} file=${active} text=${contents.text} jump=${browser.jump} onJump=${browser.consumeJump} position=${browser.positions[active]}
            remember=${(position) => browser.remember(active, position)} canAsk=${canAsk} onAsk=${onAsk} />`}`}
  </div>`;
}
