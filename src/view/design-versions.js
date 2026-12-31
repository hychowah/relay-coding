// The dialog stays bound to the worktree that opened it, even if the screen navigates.
// The editor only changes a private draft. Saving adds a child of the selected version.
import { api, html, useEffect, useRef, useState } from './ui.js';
import { useHoldReload } from './refresh.js';
import { DesignPreview } from './design.js';

const endpoint = (root) => `/api/workspaces/${encodeURIComponent(root.targetId)}/designs?` + new URLSearchParams({ worktree: root.folder });

// The worktree's version trees, and whether this host saves versions. A `paused` list keeps its last answer.
function useSavedDesigns(root, latest, paused) {
  const [writable, setWritable] = useState(false);
  const [list, setList] = useState([]), [error, setError] = useState('');
  useEffect(() => {
    if (paused) return;
    let closed = false;
    api(endpoint(root)).then(({ ok, body }) => {
      if (closed) return;
      if (ok) { setList(body.designs); setWritable(body.writable); }
      setError(ok ? '' : body.error);
    });
    return () => { closed = true; };
  }, [root.folder, root.targetId, paused, latest]);
  return { writable, list, error };
}

function NewDesign({ busy, openVersions }) {
  const [name, setName] = useState('');
  const create = () => {
    const file = /\.html?$/i.test(name.trim()) ? name.trim() : name.trim() + '.html';
    openVersions(file.startsWith('.design/') ? file : '.design/' + file);
    setName('');
  };
  // Closing the canvas gives the keyboard back to its Design button, which the rest of this key press would press.
  const enter = (e) => { if (e.key === 'Enter' && name.trim()) { e.preventDefault(); create(); } };
  return html`<div class="design-new">
    <input aria-label="Design filename" placeholder="New design, e.g. checkout.html" value=${name} disabled=${busy}
      onInput=${(e) => setName(e.target.value)} onKeyDown=${enter} />
    <button type="button" disabled=${busy || !name.trim()} onClick=${create}>New design</button>
  </div>`;
}

// The canvas's file menu: the version trees whose HTML the canvas does not list, as when it was deleted or never
// existed, and New design on a host that saves versions.
export function CanvasSavedDesigns({ root, files, busy, openVersions, children }) {
  const { writable, list, error } = useSavedDesigns(root);
  const others = list.filter(({ file }) => !files?.includes(file));
  return html`${others.length > 0 && html`<h3>Other saved versions</h3><ul aria-label="Other saved versions">${others.map(({ file, count }) => html`<li key=${file}>
      <button type="button" disabled=${busy} title=${file} onClick=${() => openVersions(file)}>
        <span>${file.replace(/^\.design\//, '')}</span><small>${count} ${count === 1 ? 'version' : 'versions'}</small></button></li>`)}</ul>`}
    ${children}
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${writable && html`<${NewDesign} busy=${busy} openVersions=${openVersions} />`}`;
}

export function SavedDesigns({ root, latest, openVersions, editingDesign }) {
  const { writable, list, error } = useSavedDesigns(root, latest, editingDesign);
  const recent = latest && list.find((entry) => entry.latest === latest);
  return html`<section>
    ${recent && html`<${SavedPreview} key=${recent.latest} root=${root} recent=${recent} openVersions=${openVersions} />`}
    <h3>Version trees</h3>
    <p class="quiet">Snapshots live in <code>.design/.versions/</code> in this worktree. Saves never overwrite the original HTML.</p>
    ${writable ? html`<${NewDesign} openVersions=${openVersions} />` : !error && html`<p class="quiet">Preview only</p>`}
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${list.map(({ file, count }) => html`<button class="design-file" key=${file} type="button" onClick=${() => openVersions(file)}>
      <code>${file}</code><span>${count} ${count === 1 ? 'version' : 'versions'} →</span></button>`)}
  </section>`;
}

function SavedPreview({ root, recent, openVersions }) {
  const [doc, setDoc] = useState(null);
  useEffect(() => {
    const query = new URLSearchParams({ file: recent.file, version: recent.latest });
    api(endpoint(root) + '&' + query).then(({ body }) => setDoc(body));
  }, []);
  return html`<section class="saved-preview">
    <button class="design-file" type="button" onClick=${() => openVersions(recent.file)}>
      <code>${recent.file}</code><span>Latest version →</span></button>
    ${doc?.source !== undefined ? html`<${DesignPreview} text=${doc.source} />` : html`<p>${doc?.error || 'Loading…'}</p>`}
  </section>`;
}

function VersionTree({ versions, selected, choose, busy }) {
  const children = new Map();
  versions.forEach((version, i) => {
    if (!children.has(version.parent)) children.set(version.parent, []);
    children.get(version.parent).push({ ...version, number: i + 1 });
  });
  const branch = (parent) => children.has(parent) && html`<ol>${children.get(parent).map((node) =>
    html`<li key=${node.id}>
      <button type="button" disabled=${busy || node.missing} aria-current=${selected === node.id ? 'true' : undefined}
        onClick=${() => choose(node)}>
        <strong>v${node.number}</strong><span>${node.title}${node.missing && ' (file missing)'}</span>
        <small>${new Date(node.created).toLocaleString()}</small>
      </button>${branch(node.id)}
    </li>`)}</ol>`;
  return html`<nav class="version-tree" aria-label="Version tree"><h3>Version tree</h3>
    ${versions.length > 0 && html`<p class="quiet">Choose any version to branch from it.</p>`}
    ${versions.length ? branch(null) : html`<p class="quiet">Save your first version to start the tree.</p>`}
  </nav>`;
}

export function VersionDialog({ root, file, snapshot, close }) {
  const dialog = useRef(null);
  const [writable, setWritable] = useState(false);
  const [versions, setVersions] = useState([]), [base, setBase] = useState(null);
  const [original, setOriginal] = useState(''), [source, setSource] = useState(''), [title, setTitle] = useState('');
  const [editing, setEditing] = useState(false), [busy, setBusy] = useState(true), [error, setError] = useState('');
  const [discard, setDiscard] = useState(null);
  const [copied, setCopied] = useState(null);
  const url = endpoint(root), history = url + '&' + new URLSearchParams({ file });
  const dirty = source !== original || !!title;
  useHoldReload(dirty);
  const load = (node, text, edit = false) => {
    setCopied(null);
    setBase(node); setSource(text); setOriginal(text); setTitle(''); setEditing(edit);
    setBusy(false); setError('');
  };
  const choose = async (node) => {
    setBusy(true);
    const { ok, body } = await api(history + '&version=' + node.id);
    if (ok) load(node, body.source);
    else { setBusy(false); setError(body.error); }
  };
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    api(history).then(({ ok, body }) => {
      if (!ok) { setError(body.error); setBusy(false); return; }
      setWritable(body.writable);
      setVersions(body.versions);
      const latest = body.versions.findLast((v) => !v.missing) ?? null;
      if (snapshot !== undefined) load(latest, snapshot);
      else if (latest) choose(latest);
      else load(body.versions.at(-1) ?? null, '', true);
    });
    return () => element.close();
  }, []);
  const leave = (action) => {
    if (busy) return;
    if (dirty) setDiscard(() => action);
    else action();
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(source); setCopied(source); }
    catch { setEditing(true); setError('Select the HTML and use your browser’s Copy command.'); }
  };
  const save = async () => {
    setBusy(true);
    const { ok, body } = await api(url, { file, parent: base?.id ?? null, title, source });
    if (!ok || !body.version || !Array.isArray(body.versions)) {
      if (Array.isArray(body.versions)) { setVersions(body.versions); setBase(null); }
      setBusy(false);
      setError(ok || !body.error ? 'Save could not be confirmed. Check the tree before trying again.' : body.error);
      return;
    }
    setVersions(body.versions);
    load(body.version, source);
  };
  return html`<dialog class="versions" ref=${dialog} aria-label="Design versions"
    onKeyDown=${(e) => { if (e.key === 'Escape') e.stopPropagation(); }}
    onCancel=${(e) => { e.preventDefault(); discard ? setDiscard(null) : leave(close); }}>
    <header><strong>${file}</strong>
      <span class="quiet">${dirty ? 'Unsaved changes' : snapshot !== undefined && snapshot === source ? 'Open file snapshot' : ''}</span>
      <button type="button" disabled=${busy} onClick=${() => leave(close)}>Close</button></header>
    ${discard ? html`<div class="version-bar" role="alert">Discard unsaved changes?
      <button type="button" onClick=${() => setDiscard(null)}>Keep editing</button>
      <button type="button" onClick=${() => { setDiscard(null); discard(); }}>Discard changes</button></div>` : null}
    ${error && html`<p class="error line" role="alert">${error}</p>`}
    <div class="version-body" inert=${!!discard}>
      <${VersionTree} versions=${versions} selected=${base?.id} choose=${(node) => leave(() => choose(node))} busy=${busy} />
      <div class="version-content">
        <div class="version-bar">
          <button type="button" aria-pressed=${!editing} onClick=${() => setEditing(false)}>Preview</button>
          <button type="button" aria-pressed=${editing} onClick=${() => setEditing(true)}>${writable ? 'Edit HTML' : 'HTML'}</button>
          <button type="button" disabled=${busy || !source} onClick=${copy}>${copied === source ? 'Copied' : 'Copy HTML'}</button>
          ${snapshot !== undefined && html`<button type="button" disabled=${busy || source === snapshot}
            onClick=${() => leave(() => { setSource(snapshot); setTitle(''); setEditing(false); })}>Use open file</button>`}
          ${versions.length ? html`<label>Parent <select disabled=${busy} value=${base?.id ?? ''}
            onChange=${(e) => { setBase(versions.find((v) => v.id === Number(e.target.value))); setError(''); }}>
            ${!base && html`<option value="" disabled>Choose a version</option>`}
            ${versions.map((v, i) => html`<option key=${v.id} value=${v.id}>v${i + 1} · ${v.title}</option>`)}
          </select></label>` : html`<span class="quiet">${busy ? 'Loading…' : 'First version'}</span>`}
        </div>
        ${editing ? html`<textarea readOnly=${!writable} aria-label="Design HTML" spellcheck="false" disabled=${busy} value=${source}
          placeholder="Write or paste standalone HTML with inline CSS…" onInput=${(e) => setSource(e.target.value)}></textarea>`
          : html`<${DesignPreview} file=${file} text=${source} />`}
        ${writable && html`<div class="version-bar">
          <input aria-label="Version name" maxlength="100" placeholder="Name this version" disabled=${busy}
            value=${title} onInput=${(e) => setTitle(e.target.value)} />
          <button type="button" class="primary" disabled=${busy || (versions.length > 0 && !base) || !source.trim() || !title.trim()} onClick=${save}>Save version</button>
        </div>`}
      </div>
    </div>
  </dialog>`;
}
