// A project's orchestrator in the graph's panel: starting one, its settings, and a handover as it goes. The server
// decides every step and what can be pressed (`offers`, src/orchestrator.ts); this draws it and sends the press.
import { AGENT_NAMES, api, html, time, useEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { TrustFolder, useSessionChoices } from './session-choices.js';
import { labelOf, saysOf } from './takeover-words.js';

const FORWARD = ['continue', 'retry', 'remind', 'stop', 'dismiss']; // the first of these that is offered stands out

const conversationOf = (side) => { const [agent, id] = side.split(':'); return { agent, id }; };
const pathOfProject = (key) => key.slice('orchestrator:'.length);

/** Settings, start or handover of the project with key `project`. `context`: how full the orchestrator's session is.
    `within`: the session on whose panel it stands, which needs no link to itself. */
export function OrchestratorSection({ project, context, within, app, stamp }) {
  const path = pathOfProject(project);
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [changing, setChanging] = useState(false), [trust, setTrust] = useState(null);
  const shown = useRef(true), asked = useRef(0);
  const load = async () => {
    const turn = ++asked.current, { ok, body } = await api(`/api/orchestrators?${new URLSearchParams({ project: path })}`);
    // An answer to an earlier question must not undo a later one.
    if (!shown.current || turn !== asked.current) return;
    if (ok) { if (!state) setError(''); setState(body); } else if (!state) setError(body.error || 'The orchestrator’s settings could not be read.');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  /** One request of the user's. Answers whether it was taken. */
  const send = async (route, fields, name, target) => {
    setBusy(true);
    setError('');
    recordActivity(name, { phase: 'started', target });
    const { ok, body, unanswered } = await api(`/api/orchestrators/${route}`, { project: path, ...fields });
    recordActivity(name, ok ? { phase: 'succeeded', target } : { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    await Promise.all([load(), app.reloadBar()]);
    if (!shown.current) return { ok, body };
    setError(ok || body.trustDirectory ? '' : body.error || 'The app did not take it.');
    setBusy(false);
    return { ok, body };
  };
  const press = (action, trustDirectory) => send('handover', { id: state.takeover.id, rev: state.takeover.rev, action, trustDirectory }, 'orchestrator.handover', action);
  const see = (side) => app.pick({ kind: 'session', tab: 'summary' }, conversationOf(side));
  const failure = error && html`<p class="error" role="status">${error}</p>`;
  if (!state) return html`<section class="orchestrator"><h3>Orchestrator</h3>${failure || html`<p class="quiet" role="status">Loading its settings…</p>`}</section>`;

  const { role, choices, workspace, takeover, auto, previous, texts, skipsApprovals, permissionLabel, unavailable } = state;
  const inMode = skipsApprovals ? ` in ${permissionLabel}` : '';
  const chosen = choices && [AGENT_NAMES[choices.agent] ?? choices.agent, choices.model, choices.effort, permissionLabel].filter(Boolean).join(', ');
  // Antigravity does not say how full its context is, so automatic has nothing to go by.
  const counts = !role.by?.startsWith('antigravity:');
  const automatic = html`<label class="check"><input type="checkbox" checked=${auto} disabled=${busy || (!counts && !auto)} onChange=${(event) => send('settings', { auto: event.target.checked }, 'orchestrator.automatic', event.target.checked ? 'on' : 'off')} />
    <span>Hand over by itself when the context is 80% full</span></label>`;
  const startsAs = choices && workspace && (changing ? html`<${ChoicesForm} project=${path} state=${state} busy=${busy} label="Save" cancel=${() => setChanging(false)}
      submit=${async (fields) => { const sent = await send('settings', fields, 'orchestrator.choices', agentTarget(fields.agent)); if (sent.ok) setChanging(false); return sent; }} />`
    : html`<p>A new session starts as ${chosen}. <button type="button" class="link" onClick=${() => setChanging(true)}>Change</button></p>`);
  const nowhere = html`<p class="quiet">No workspace here lists this project as a Git repository on this computer, so the app starts no orchestrator for it.</p>`;
  let body;
  if (unavailable) body = html`<p class="error">${unavailable}</p>`;
  else if (takeover) {
    const main = FORWARD.find((offer) => takeover.offers.includes(offer)), untrusted = takeover.trustDirectory && choices?.agent === 'claude' && takeover.offers.includes('retry');
    const buttons = takeover.offers.filter((offer) => !(untrusted && offer === 'retry')); // trusting the folder is how it is tried again
    body = html`<div class="now ${takeover.needsUser ? 'needs' : ''}">
      <strong>${takeover.from ? 'Handover' : 'New orchestrator'}</strong>
      <p role="status">${saysOf(takeover)}</p>
      ${takeover.problem && !untrusted && html`<p class="quiet">${takeover.problem}</p>`}
      ${takeover.offers.includes('fresh') && html`<p class="quiet">Start fresh begins a new session without a handover. It gets the open messages and each session’s status, and takes the role from the old one.</p>`}
      ${takeover.session && takeover.session !== within && html`<p><button type="button" class="link" onClick=${() => see(takeover.session)}>See the new session</button></p>`}
      ${untrusted && html`<${TrustFolder} directory=${takeover.trustDirectory} inMode=${inMode} disabled=${busy} approve=${() => press('retry', takeover.trustDirectory)} />`}
      ${buttons.length > 0 && html`<div class="actions" key=${`${takeover.step}:${buttons.join()}`}>${buttons.map((offer) => html`
        <button type="button" key=${offer} class=${offer === main ? 'primary' : ''} disabled=${busy} onClick=${() => press(offer)}>${labelOf(offer, takeover, inMode)}</button>`)}</div>`}
    </div>
    ${takeover.by === 'auto' && automatic}
    ${['waiting', 'asked', 'ready'].includes(takeover.step) && startsAs}`;
  } else if (role.kind === 'unreadable') body = html`<p class="quiet">The coding mailbox could not be read just now, so nobody can say who has the role.</p>`;
  else if (!workspace && role.kind !== 'held') body = nowhere;
  else if (role.kind !== 'held') body = html`<${ChoicesForm} project=${path} state=${state} busy=${busy} trust=${trust} label="Start orchestrator"
      note="The new session starts in the project’s main worktree and then takes the role." submit=${async (fields) => { setTrust(null); const sent = await send('start', fields, 'orchestrator.start', agentTarget(fields.agent)); setTrust(sent.body.trustDirectory ?? null); }} />`;
  else {
    const full = typeof context === 'number';
    body = html`${full && html`<div class="context-bar ${context >= .8 ? 'full' : ''}" role="img" aria-label=${`Context ${Math.round(context * 100)}% full`}><span style=${{ width: `${Math.round(context * 100)}%` }}></span></div>`}
      <p>${full ? `Context is ${Math.round(context * 100)}% full. ` : ''}${within ? 'This session' : html`<button type="button" class="link" onClick=${() => see(role.by)}>Its session</button>`} has had the role since ${time(role.since)}.
        ${previous && html` It took over from <button type="button" class="link" onClick=${() => see(previous)}>the session before</button>.`}</p>
      ${!workspace ? html`${nowhere}${auto && automatic}` : html`
      <div class="actions" key="held"><button type="button" disabled=${busy} onClick=${() => send('handover', { session: role.by }, 'orchestrator.handover', 'begin')}>${`Hand over to a new session${inMode}`}</button></div>
      ${automatic}
      ${!counts ? html`<p class="quiet">Antigravity does not say how full its context is, so this cannot work for it.</p>`
        : skipsApprovals && html`<p class="quiet">The saved permission mode skips approvals, so the app asks you each time before it hands over.</p>`}
      ${startsAs}
      ${!changing && html`<details><summary>What the app sends</summary><div class="receives"><span>To this session:</span><pre>${texts.request}</pre></div>
        <div class="receives"><span>To the new one:</span><pre>${`${choices.message}\n\n${texts.claim}`}</pre></div>
        <div class="receives"><span>To this session, if you cancel:</span><pre>${texts.keep}</pre></div>
        <div class="receives"><span>To the new one after Start fresh, in place of its last line:</span><pre>${texts.replace}</pre></div></details>`}`}`;
  }
  return html`<section class="orchestrator"><h3>${role.kind === 'held' && !takeover ? 'Session' : 'Orchestrator'}</h3>${body}${failure}</section>`;
}

// What a new orchestrator starts with, from what was saved for this project. The + form keeps its own choices.
// `trust`: the folder the last start needs the user to trust; the section keeps it, because this form goes while a start is tried.
function ChoicesForm({ project, state: { choices, workspace, texts }, busy, trust, label, note, submit, cancel }) {
  const { model = '', effort = '', agent, permissionMode, message } = choices;
  const { selection, cards, pills, retry, ready } = useSessionChoices(`orchestrator:${project}`, workspace, { settings: { agent, model, effort, permissionMode } });
  const [text, setText] = useReloadState(`orchestrator:${project}:message`, () => message);
  const send = (trustDirectory) => {
    const { worktree: _, ...chosen } = selection;
    return submit({ ...chosen, message: text, trustDirectory });
  };
  return html`${cards}${pills}
    <label class="message">Start message<textarea rows="2" value=${text} disabled=${busy} onInput=${(event) => setText(event.target.value)} /></label>
    <div class="receives"><span>The app adds:</span><pre>${texts.claim}</pre></div>
    ${note && html`<p class="quiet">${note}</p>`}
    ${retry}
    ${trust && selection.agent === 'claude' ? html`<${TrustFolder} directory=${trust} disabled=${busy || !text.trim()} approve=${() => send(trust)} />` : ''}
    <div class="actions" key="form">${cancel && html`<button type="button" disabled=${busy} onClick=${cancel}>Cancel</button>`}
      <button type="button" class="primary" disabled=${busy || !ready || !text.trim()} onClick=${() => send()}>${busy ? 'One moment…' : label}</button></div>`;
}
