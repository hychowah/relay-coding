// Session identity and actions shared by the workbench header and conversation composer.
// Stop results belong to one navigation lifetime; confirmation also expires when its run no longer applies.
import { api, html, sessionPath, StatusBadge, useEffect, useRef, useState } from './ui.js';
import { useReloadState } from './refresh.js';

export function useSessionStop(path, session, app) {
  const current = useRef({ path }), [failure, setFailure] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  if (current.current.path !== path) current.current = { path };
  const canStop = session?.canSend && (['running', 'waiting'].includes(session.status)
    || (session.conversation?.agent === 'claude' && session.status === 'blocked'));
  let pending = confirmation?.owner === current.current && current.current.pending === confirmation ? confirmation : null;
  if (pending && (!canStop || (pending.turnStartedAt != null && session.turnStartedAt != null && pending.turnStartedAt !== session.turnStartedAt))) {
    pending.owner.pending = null;
    pending = null;
  }
  const stop = () => {
    const owner = current.current;
    if (!canStop || owner.pending || owner.submitting) return;
    owner.pending = { owner, endpoint: sessionPath(session), turnStartedAt: session.turnStartedAt };
    setConfirmation(owner.pending);
  };
  const cancel = () => {
    if (!pending || pending.owner.pending !== pending) return;
    pending.owner.pending = null;
    setConfirmation(null);
  };
  const confirm = async () => {
    if (!pending || current.current !== pending.owner || pending.owner.pending !== pending) return;
    const owner = pending.owner;
    owner.pending = null; owner.submitting = true;
    setConfirmation(null);
    const { ok, body } = await api(`${pending.endpoint}/stop`, {});
    if (current.current !== owner) return;
    owner.submitting = false;
    setFailure(ok ? null : { owner, message: body.error });
    app.refresh(); app.reloadBar();
  };
  return { stop, stopError: failure?.owner === current.current ? failure.message : '',
    stopConfirmation: pending && html`<${StopConfirmation} key=${path} onCancel=${cancel} onConfirm=${confirm} />` };
}

function StopConfirmation({ onCancel, onConfirm }) {
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  return html`<dialog class="stop-dialog" ref=${dialog} aria-labelledby="stop-title" aria-describedby="stop-description"
    onCancel=${(event) => { event.preventDefault(); onCancel(); }}
    onKeyDown=${(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id="stop-title">Stop the current run?</h2>
    <p id="stop-description">This will interrupt the agent's current work. Your draft will stay here.</p>
    <div class="composer-row"><span class="spacer"></span>
      <button type="button" onClick=${onCancel}>Cancel</button>
      <button type="button" class="stop" onClick=${onConfirm}>Stop run</button>
    </div>
  </dialog>`;
}

export function SessionHeading({ session, app, busy, stop, stopError }) {
  const nativeId = session.conversation?.id || session.nativeSessionId;
  return html`<div class="session-heading">
    <div class="title-row"><${SessionName} session=${session} app=${app} /><${StatusBadge} session=${session} />
      ${session.asking && session.asked && html`<${NotWaiting} key=${sessionPath(session)} session=${session} app=${app} />`}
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

// A conversation outside hapi left asking something: a Codex question, or a Claude Code reply that asks. The user sets
// it aside, so it no longer counts as waiting for them. Its status then comes from Claude Code or Codex, as without a
// question. A later question counts again. A Codex conversation attached to hapi answers through hapi's question card.
function NotWaiting({ session, app }) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const set = async () => {
    setSaving(true);
    const { ok, body } = await api(`${sessionPath(session)}/not-waiting`, { asked: session.asked });
    setSaving(false);
    setError(ok ? '' : body.error || 'The choice could not be saved.');
    // A refusal can mean the conversation changed since this snapshot: show its current state.
    app.refresh();
    app.reloadBar();
  };
  return html`<button type="button" class="ghost" disabled=${saving} onClick=${set}
    title="Stop counting this question as waiting for you">Not waiting</button>
    ${error && html`<span class="error" role="alert">${error}</span>`}`;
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
