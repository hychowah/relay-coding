// "Choose a folder…": a folder browser that adds the chosen folder to the workspace menu. It shows folder names only.
import { api, html, useEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';

export function FolderPicker({ app }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  const [{ folder, typed }, setLocation] = useReloadState('folders', () => ({ folder: '', typed: '' }));
  const [listing, setListing] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  // The server starts at the home folder when none is given.
  const open = async (folder, restoring = false) => {
    const { ok, body, unanswered } = await api(`/api/folders${folder ? `?${new URLSearchParams({ folder })}` : ''}`);
    if (!ok) {
      recordActivity('folder.browse', { phase: 'failed', code: unanswered ? 'network-error' : 'browse-failed' });
      return setError(body.error || 'This folder cannot be opened.');
    }
    setListing(body);
    setLocation((current) => ({ folder: body.folder, typed: restoring ? current.typed : body.folder }));
    setError('');
  };
  useEffect(() => { open(folder, !!folder); }, []);
  const use = async () => {
    setBusy(true);
    recordActivity('workspace.add', { phase: 'started' });
    const { ok, body, unanswered } = await api('/api/workspaces', { folder: listing.folder });
    setBusy(false);
    if (ok) {
      recordActivity('workspace.add', { phase: 'succeeded' });
      app.addWorkspace(body.workspace);
    } else {
      recordActivity('workspace.add', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
      setError(body.error || 'The folder was not added.');
    }
  };
  const child = (name) => `${listing.folder.replace(/\/$/, '')}/${name}`;
  return html`<dialog class="folder-dialog" ref=${dialog} aria-labelledby="folder-picker-title" onCancel=${(event) => {
    event.preventDefault(); if (!busy) app.closeFolder();
  }}><div class="new-session folder-picker">
    <button type="button" class="folder-cancel" disabled=${busy} onClick=${app.closeFolder}>Cancel</button>
    <h1 id="folder-picker-title">Choose a folder</h1>
    <p class="quiet">Open a folder to use it as a workspace. Sessions you start there run in that folder.</p>
    <div class="path-row">
      <input type="text" value=${typed} aria-label="Folder path" spellcheck="false" placeholder="/path/to/folder"
        onInput=${(event) => setLocation({ folder, typed: event.target.value })} onKeyDown=${(event) => { if (event.key === 'Enter') open(typed.trim()); }} />
      <button type="button" disabled=${!typed.trim()} onClick=${() => open(typed.trim())}>Go</button>
    </div>
    ${error ? html`<p class="error" role="status">${error}</p>` : ''}
    ${listing ? html`<ul class="folders">
      ${listing.parent ? html`<li><button type="button" onClick=${() => open(listing.parent)}><span class="glyph">↑</span> Up</button></li>` : ''}
      ${listing.folders.map((name) => html`<li><button type="button" class=${name.startsWith('.') ? 'quiet' : ''} onClick=${() => open(child(name))}>
        <span class="glyph">▭</span> ${name}</button></li>`)}
      ${listing.folders.length ? '' : html`<li class="quiet">No folders inside.</li>`}
    </ul>
    <div class="composer-row"><code class="chosen-folder">${listing.folder}</code><span class="spacer"></span>
      <button type="button" class="primary" disabled=${busy} onClick=${use}>Use this folder</button></div>` : ''}
  </div></dialog>`;
}
