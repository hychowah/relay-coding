// Session identity and actions shared by the workbench header and conversation composer.
// Stop results belong to one navigation lifetime; confirmation also expires when its run no longer applies.
import { api, html, pathOf, StatusBadge, useEffect, useRef, useState } from './ui.js';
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
  // A phone shows only the title row until the user opens the rest, the header's layout controls included (code.css).
  // Wider layouts always show everything and hide the toggle.
  const [open, setOpen] = useState(false), toggleButton = useRef(null);
  const toggle = () => setOpen(!open);
  // The title opens the details only where the toggle shows, so a click on a wide screen changes nothing.
  const tapTitle = () => { if (toggleButton.current?.getClientRects().length) toggle(); };
  return html`<div class=${open ? 'session-heading open' : 'session-heading'}>
    <div class="title-row"><${SessionName} session=${session} app=${app} onTitle=${tapTitle} /><${StatusBadge} session=${session} />
      ${session.asked && html`<${NotWaiting} key=${pathOf(session)} session=${session} app=${app} />`}
      ${busy && !session.cannotSend && html`<button type="button" class="header-stop" onClick=${stop}>Stop</button>`}
      <button type="button" class="icon details-toggle" ref=${toggleButton} aria-expanded=${open} aria-label="Session details"
        title=${open ? 'Hide session details' : 'Show session details'} onClick=${toggle}><span class="chevron" aria-hidden="true"></span></button>
    </div>
    <div class="session-details">
      <span class="session-id quiet">${session.agentName} session ID: <code>${session.conversation.id}</code></span>
      ${session.claudeName && html`<span class="session-id quiet" title="Other Claude Code sessions reach it by this name">Claude Code name: <code>${session.claudeName}</code></span>`}
      <span class="session-location quiet" title=${session.folder}>Session: <code>${session.branch || 'no branch'}</code> / ${session.folder.split('/').filter(Boolean).at(-1) ?? ''}</span>
      ${session.agent === 'claude' && html`<${ClaudeSettings} session=${session} />`}
      ${session.namesakes && html`<${Namesakes} key=${pathOf(session)} session=${session} app=${app} />`}
    </div>
    ${stopError && html`<p class="error session-stop-error" role="status">${stopError}</p>`}
  </div>`;
}

// A Claude Code session's model and thinking effort, as the server chose them for the header (`claudeSettings`).
function ClaudeSettings({ session }) {
  const { model, effort, lastUsed } = session.claudeSettings ?? {};
  const shown = (value) => value === 'default' ? 'Default' : value || 'Unavailable';
  return html`<span class="session-model quiet">${lastUsed ? 'Last used model' : 'Model'}: <code>${shown(model)}</code>${' '}
    · Thinking effort: <code>${shown(effort)}</code></span>`;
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

function SessionName({ session, app, onTitle }) {
  const [name, setName] = useReloadState(`${pathOf(session)}:name`, () => null);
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
  // A conversation keeps its name only in this app; Claude Code and Codex keep their own.
  // A tap on the title opens the heading's details too; the toggle beside it is the control for keyboards and readers.
  if (!editing) return html`<h1 title=${session.title} onClick=${onTitle}>${session.title || 'Untitled session'}</h1>
    <button type="button" class="ghost" ref=${renameButton} onClick=${() => setName(session.title || '')}>Rename in this app</button>`;
  const save = async (event) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    recordActivity('session.rename', { phase: 'started' });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/rename`, { title: name });
    if (ok) {
      recordActivity('session.rename', { phase: 'succeeded' });
      app.reloadBar();
      await app.refresh();
      close();
    } else {
      recordActivity('session.rename', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
      setError(body.error || 'The name could not be saved.');
    }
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
    <span class="rename-hint quiet">Shown only in this app.${session.claudeName
      ? html` Other Claude Code sessions still reach it as <code>${session.claudeName}</code>.` : ''}</span>
  </form>`;
}
