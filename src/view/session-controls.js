// Session identity and actions shared by the workbench header and conversation composer.
// Stop results belong to one navigation lifetime; late replies cannot affect the next session.
import { api, html, sessionPath, StatusBadge, useEffect, useRef, useState } from './ui.js';
import { useReloadState } from './refresh.js';

export function useSessionStop(path, session, app) {
  const current = useRef({ path }), [failure, setFailure] = useState(null);
  if (current.current.path !== path) current.current = { path };
  const stop = async () => {
    if (!session) return;
    const owner = current.current;
    const { ok, body } = await api(`${sessionPath(session)}/stop`, {});
    if (current.current !== owner) return;
    setFailure(ok ? null : { owner, message: body.error });
    app.refresh(); app.reloadBar();
  };
  return { stop, stopError: failure?.owner === current.current ? failure.message : '' };
}

export function SessionHeading({ session, app, busy, stop, stopError }) {
  const nativeId = session.conversation?.id || session.nativeSessionId;
  return html`<div class="session-heading">
    <div class="title-row"><${SessionName} session=${session} app=${app} /><${StatusBadge} session=${session} />
      <div class="header-actions">
        ${session.hapiUrl && html`<a class="button" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Open in hapi ↗</a>`}
        ${busy && session.canSend && html`<button type="button" onClick=${stop}>Stop</button>`}
      </div>
    </div>
    <div class="session-details">
      <span class="session-id quiet">${nativeId ? `${session.agentName} session ID` : 'hapi session ID'}: <code>${nativeId || session.id}</code></span>
      <span class="session-location quiet" title=${session.folder}>Session: <code>${session.branch || 'no branch'}</code> / ${session.folder.split('/').filter(Boolean).at(-1) ?? ''}</span>
    </div>
    ${stopError && html`<p class="error session-stop-error" role="status">${stopError}</p>`}
  </div>`;
}

function SessionName({ session, app }) {
  const [name, setName] = useReloadState(`${sessionPath(session)}:name`, () => null);
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const input = useRef(null), renameButton = useRef(null);
  const editing = name !== null;
  useEffect(() => {
    if (editing) { input.current.focus(); input.current.select(); }
  }, [editing]);
  const close = () => {
    setName(null);
    setError('');
    requestAnimationFrame(() => renameButton.current?.focus());
  };
  if (!editing) return html`<h1 title=${session.title}>${session.title || 'Untitled session'}</h1>
    <button type="button" class="ghost" ref=${renameButton} onClick=${() => setName(session.title || '')}>Rename</button>`;
  const save = async (event) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    const { ok, body } = await api(`${sessionPath(session)}/rename`, { title: name });
    if (ok) {
      app.reloadBar();
      await app.refresh();
      close();
    } else setError(body.error || 'The name could not be saved.');
    setSaving(false);
  };
  return html`<form class="rename-session" onSubmit=${save} onKeyDown=${(event) => {
    if (event.key === 'Escape' && !saving) close();
  }}>
    <input ref=${input} aria-label="Session name" value=${name} maxLength="200" disabled=${saving}
      onInput=${(event) => setName(event.target.value)} />
    <button type="submit" disabled=${saving || !name.trim()}>${saving ? 'Saving…' : 'Save'}</button>
    <button type="button" disabled=${saving} onClick=${close}>Cancel</button>
    ${error ? html`<span class="error" role="alert">${error}</span>` : ''}
  </form>`;
}
