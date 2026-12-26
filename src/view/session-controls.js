// Session identity and actions shared by the workbench header and conversation composer.
// Stop results belong to one navigation lifetime; confirmation also expires when its run no longer applies.
import { api, html, pathOf, permissionLabel, StatusBadge, useEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';

export function useSessionStop(path, session, app) {
  const current = useRef({ path }), [failure, setFailure] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  if (current.current.path !== path) current.current = { path };
  const canStop = !!session && !session.cannotSend && (['running', 'waiting'].includes(session.status)
    || (session.conversation?.agent === 'claude' && session.status === 'blocked'));
  let pending = confirmation?.owner === current.current && current.current.pending === confirmation ? confirmation : null;
  if (pending && (!canStop || (pending.turnStartedAt != null && session.turnStartedAt != null && pending.turnStartedAt !== session.turnStartedAt))) {
    pending.owner.pending = null;
    pending = null;
  }
  const stop = () => {
    const owner = current.current;
    if (!canStop || owner.pending || owner.submitting) return;
    owner.pending = { owner, endpoint: pathOf(session), turnStartedAt: session.turnStartedAt };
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
    const target = agentTarget(session?.conversation?.agent);
    owner.pending = null; owner.submitting = true;
    setConfirmation(null);
    recordActivity('session.stop', { phase: 'started', target });
    const { ok, body, unanswered } = await api(`${pending.endpoint}/stop`, {});
    if (ok) recordActivity('session.stop', { phase: 'succeeded', target });
    else recordActivity('session.stop', { phase: 'failed', target, code: unanswered ? 'network-error' : 'stop-failed' });
    if (current.current !== owner) return;
    owner.submitting = false;
    setFailure(ok ? null : { owner, message: body.error });
    app.refresh(); app.reloadBar();
  };
  return { stop, stopError: failure?.owner === current.current ? failure.message : '',
    stopConfirmation: pending && html`<${StopConfirmation} key=${path} onCancel=${cancel} onConfirm=${confirm} />` };
}

function StopConfirmation({ onCancel, onConfirm, title = 'Stop the current run?',
  description = "This will interrupt the agent's current work. Your draft will stay here.", confirmLabel = 'Stop run' }) {
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  return html`<dialog class="stop-dialog" ref=${dialog} aria-labelledby="stop-title" aria-describedby="stop-description"
    onCancel=${(event) => { event.preventDefault(); onCancel(); }}
    onKeyDown=${(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id="stop-title">${title}</h2>
    <p id="stop-description">${description}</p>
    <div class="composer-row"><span class="spacer"></span>
      <button type="button" onClick=${onCancel}>Cancel</button>
      <button type="button" class="stop" onClick=${onConfirm}>${confirmLabel}</button>
    </div>
  </dialog>`;
}

// Other running Claude Code sessions listed under this conversation's Claude Code name. Other sessions reach a session
// only by that name, so while any of these runs, the name reaches none of them reliably. A background one can be
// stopped here after confirmation; its conversation stays. One in a terminal is stopped there.
function Namesakes({ session, app }) {
  const [confirming, setConfirming] = useState(null), [stopping, setStopping] = useState(null), [error, setError] = useState('');
  const stop = async (namesake) => {
    setConfirming(null);
    setStopping(namesake.id);
    recordActivity('session.stop', { phase: 'started', target: 'namesake' });
    const { ok, body, unanswered } = await api(`${pathOf({ conversation: { agent: 'claude', id: namesake.id } })}/stop`, {});
    if (ok) recordActivity('session.stop', { phase: 'succeeded', target: 'namesake' });
    else recordActivity('session.stop', { phase: 'failed', target: 'namesake', code: unanswered ? 'network-error' : 'stop-failed' });
    setStopping(null);
    setError(ok ? '' : body.error || 'The session was not stopped.');
    app.refresh();
    app.reloadBar();
  };
  return html`<div class="session-namesakes">
    <p class="warning">Other running Claude Code sessions are also named <code>${session.claudeName}</code>.
      While they run, other sessions cannot reach this one by name.</p>
    <ul>${session.namesakes.map((namesake) => html`<li key=${namesake.id}><code>${namesake.id.slice(0, 8)}</code>
      <${StatusBadge} session=${namesake} />
      ${namesake.terminal ? html`<span class="quiet">in a terminal; stop it there</span>`
        : html`<button type="button" disabled=${stopping === namesake.id} onClick=${() => setConfirming(namesake)}>
          ${stopping === namesake.id ? 'Stopping…' : 'Stop'}</button>`}</li>`)}</ul>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    ${confirming && html`<${StopConfirmation} title=${`Stop session ${confirming.id.slice(0, 8)}?`}
      description="Claude Code stops that other session. Its conversation is kept and can be resumed." confirmLabel="Stop session"
      onCancel=${() => setConfirming(null)} onConfirm=${() => stop(confirming)} />`}
  </div>`;
}

export function SessionHeading({ session, app, busy, stop, stopError }) {
  // A wide screen shows the session's details in a card while the pointer rests on the title or the copy button, or
  // either has keyboard focus. A phone shows only the title row until the user opens the details with the toggle, which
  // also shows the header's layout controls (code.css). The title is the rename control at every width.
  const [open, setOpen] = useState(false);
  const rows = detailRows(session);
  return html`<div class=${open ? 'session-heading open' : 'session-heading'}>
    <div class="title-row">
      <div class="title-wrap">
        <${SessionName} session=${session} app=${app} />
        <${CopyDetails} text=${[session.title || 'Untitled session', ...rows.map(([key, value]) => `${key}: ${value}`)].join('\n')} />
        <div class="session-details"><div class="details-card">
          <dl>${rows.map(([key, value]) => html`<dt>${key}</dt><dd><code>${value}</code></dd>`)}</dl>
          <p class="quiet">Click the title to rename it · the copy button copies these details</p>
        </div></div>
      </div>
      <${StatusBadge} session=${session} />
      ${session.asked && html`<${NotWaiting} key=${pathOf(session)} session=${session} app=${app} />`}
      ${busy && !session.cannotSend && html`<button type="button" class="header-stop" onClick=${stop}>Stop</button>`}
      <button type="button" class="icon details-toggle" aria-expanded=${open} aria-label="Session details"
        title=${open ? 'Hide session details' : 'Show session details'} onClick=${() => setOpen(!open)}><span class="chevron" aria-hidden="true"></span></button>
    </div>
    ${session.namesakes && html`<${Namesakes} key=${pathOf(session)} session=${session} app=${app} />`}
    ${stopError && html`<p class="error session-stop-error" role="status">${stopError}</p>`}
  </div>`;
}

// The session's details as label and value pairs, in the order the card and the copied text show them. A Claude Code
// session's model and thinking effort are those the server chose for the header (`claudeSettings`); another agent's
// show only when its page names them.
function detailRows(session) {
  const rows = [[`${session.agentName} session ID`, session.conversation.id]];
  if (session.claudeName) rows.push(['Claude Code name', session.claudeName]);
  if (session.device) rows.push(['Device', session.device.name]);
  rows.push(['Branch', session.branch || 'no branch'], ['Directory', session.folder]);
  if (session.agent === 'claude') {
    const { model, effort, lastUsed } = session.claudeSettings ?? {};
    const shown = (value) => value === 'default' ? 'Default' : value || 'Unavailable';
    rows.push([lastUsed ? 'Last used model' : 'Model', shown(model)], ['Thinking effort', shown(effort)]);
  } else {
    if (session.model) rows.push(['Model', session.model]);
    if (session.effort) rows.push(['Thinking effort', session.effort]);
  }
  if (session.permissionMode) rows.push(['Permission', permissionLabel(session)]);
  return rows;
}

// Copies the session's title and details as text. A page served over plain HTTP has no clipboard API, so it falls back
// to the browser's copy command on a hidden text field.
function CopyDetails({ text }) {
  const [result, setResult] = useState(null), timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      const field = document.createElement('textarea');
      field.value = text;
      field.setAttribute('readonly', '');
      field.style.cssText = 'position: fixed; opacity: 0';
      document.body.append(field);
      field.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      field.remove();
    }
    setResult(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), 1500);
  };
  const tip = result === 'copied' ? 'Copied' : result === 'failed' ? 'Could not copy' : 'Copy session details';
  return html`<button type="button" class="ghost copy-details" aria-label=${tip} title=${tip} onClick=${copy}>
    ${result === 'copied'
      ? html`<svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10.5l4 4 8-9" /></svg>`
      : html`<svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="7" width="10" height="10" rx="2" /><path d="M13 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" /></svg>`}
  </button>`;
}

// A conversation left asking something: a Codex question, or a Claude Code reply that asks. The user sets
// it aside, so it no longer counts as waiting for them. Its status then comes from Claude Code or Codex, as without a
// question. A later question counts again. A Codex conversation's open follow-up question has its own card instead.
function NotWaiting({ session, app }) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const set = async () => {
    setSaving(true);
    recordActivity('session.not-waiting', { phase: 'started' });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/not-waiting`, { asked: session.asked });
    if (ok) recordActivity('session.not-waiting', { phase: 'succeeded' });
    else recordActivity('session.not-waiting', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
    setSaving(false);
    setError(ok ? '' : body.error || 'The choice could not be saved.');
    // Show the conversation as it is now: it may have asked something new since this snapshot.
    app.refresh();
    app.reloadBar();
  };
  return html`<button type="button" class="ghost" disabled=${saving} onClick=${set}
    title="Stop counting this question as waiting for you">Not waiting</button>
    ${error && html`<span class="error" role="alert">${error}</span>`}`;
}

// The title is a button that turns into a field: Enter or leaving the field saves, Escape keeps the old name.
// A conversation keeps its name only in this app; Claude Code and Codex keep their own.
function SessionName({ session, app }) {
  const [name, setName] = useReloadState(`${pathOf(session)}:name`, () => null);
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const input = useRef(null), titleButton = useRef(null), settled = useRef(false);
  const editing = name !== null;
  useEffect(() => {
    if (editing) { settled.current = false; input.current.focus(); input.current.select(); }
  }, [editing]);
  const close = () => {
    settled.current = true;
    setName(null);
    setError('');
    requestAnimationFrame(() => titleButton.current?.focus());
  };
  if (!editing) return html`<h1 title=${session.title}><button type="button" class="title-button" ref=${titleButton}
    aria-label=${`Rename ${session.title || 'Untitled session'}`} onClick=${() => setName(session.title || '')}>${session.title || 'Untitled session'}</button></h1>`;
  const save = async () => {
    if (settled.current || saving) return;
    if (!name.trim() || name.trim() === (session.title || '').trim()) return close();
    settled.current = true;
    setSaving(true);
    recordActivity('session.rename', { phase: 'started' });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/rename`, { title: name });
    setSaving(false);
    if (ok) {
      recordActivity('session.rename', { phase: 'succeeded' });
      app.reloadBar();
      await app.refresh();
      close();
    } else {
      recordActivity('session.rename', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
      settled.current = false;
      setError(body.error || 'The name could not be saved.');
    }
  };
  return html`<div class="rename-session">
    <input ref=${input} aria-label="Session name" value=${name} maxLength="200" disabled=${saving}
      onInput=${(event) => setName(event.target.value)} onBlur=${save}
      onKeyDown=${(event) => {
        if (event.key === 'Escape' && !saving) { event.stopPropagation(); close(); }
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); save(); }
      }} />
    ${saving ? html`<span class="quiet" role="status">Saving…</span>` : ''}
    ${error ? html`<span class="error" role="alert">${error}</span>` : ''}
    <span class="rename-hint quiet">Enter saves, Escape cancels. Shown only in this app.${session.claudeName
      ? html` Other Claude Code sessions still reach it as <code>${session.claudeName}</code>.` : ''}</span>
  </div>`;
}
