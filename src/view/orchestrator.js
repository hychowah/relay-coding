// A project's orchestrator in the graph's panel: starting one, its settings, and a handover as it goes. The server
// decides every step and what can be pressed (`offers`, src/orchestrator.ts); this draws it and sends the press.
import { AGENT_NAMES, api, html, time, useEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { TrustFolder, useSessionChoices } from './session-choices.js';
import { canStart, labelOf, saysOf } from './takeover-words.js';

const FORWARD = ['continue', 'retry', 'remind', 'stop', 'dismiss']; // the first of these that is offered stands out

const conversationOf = (side) => { const [agent, id] = side.split(':'); return { agent, id }; };
/** Who has the role and where the takeover stands, to tell one state from the next. */
const standOf = ({ role, takeover }) => [role.kind, role.by, takeover?.id, takeover?.rev, takeover?.step].join();
const pathOfProject = (key) => key.slice('orchestrator:'.length);

/** Settings, start or handover of the project with key `project`. `context`: how full the orchestrator's session is.
    `within`: the session on whose panel it stands, which needs no link to itself. */
export function OrchestratorSection({ project, context, within, app, stamp }) {
  const path = pathOfProject(project);
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [changing, setChanging] = useReloadState(`orchestrator:${path}:changing`, () => false), [trust, setTrust] = useState(null);
  const shown = useRef(true), asked = useRef(0), wasFree = useRef(false);
  // What the error shown is about: it goes once the holder or the takeover is another. Undefined until the next reading tells.
  const about = useRef();
  const fail = (text, where) => { about.current = where; setError(text); };
  const load = async () => {
    const turn = ++asked.current, { ok, body } = await api(`/api/orchestrators?${new URLSearchParams({ project: path })}`);
    // An answer to an earlier question must not undo a later one.
    if (!shown.current || turn !== asked.current) return;
    if (ok) {
      about.current ??= standOf(body);
      // A reading without the mailbox tells nothing of the holder, so nothing changed by it.
      if (about.current !== standOf(body) && (body.role.kind !== 'unreadable' || about.current === 'unread')) setError('');
      setState(body);
    } else if (!state) fail(body.error || 'The orchestrator’s settings could not be read.', 'unread');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  /** One request of the user's. Answers whether it was taken. */
  const send = async (route, fields, name, target) => {
    setBusy(true);
    setError('');
    recordActivity(name, { phase: 'started', target });
    const { ok, body, unanswered } = await api(`/api/orchestrators/${route}`, { project: path, ...fields });
    recordActivity(name, ok ? { phase: 'succeeded', target } : { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    // Without an answer the press may have counted: then the next reading shows it, and this no longer holds.
    if (shown.current && !ok && !body.trustDirectory) fail(body.error || 'The app did not take it.', unanswered ? standOf(state) : undefined);
    await Promise.all([load(), app.reloadBar()]);
    if (shown.current) setBusy(false);
    return { ok, body };
  };
  const press = (action, trustDirectory) => send('handover', { id: state.takeover.id, rev: state.takeover.rev, action, trustDirectory, permissionMode: state.choices?.permissionMode }, 'orchestrator.handover', action);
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
  // The form stands at one place, so that what was typed outlives a change of state: in a Change form any, in the first
  // start's a reading without the mailbox.
  const free = !takeover && (['released', 'never'].includes(role.kind) || (role.kind === 'unreadable' && wasFree.current));
  if (role.kind !== 'unreadable') wasFree.current = free;
  const open = !unavailable && workspace && choices && (free || changing);
  const form = open && html`<${ChoicesForm} key="choices" project=${path} state=${state} busy=${busy} ...${free ? {
    trust, off: role.kind === 'unreadable', label: 'Start orchestrator', note: 'The new session starts in the project’s main worktree and then takes the role.',
    submit: async (fields) => {
      setTrust(null);
      const { ok, body } = await send('start', fields, 'orchestrator.start', agentTarget(fields.agent));
      if (ok) setChanging(false);
      setTrust(body.trustDirectory ?? null);
    },
  } : { label: 'Save', cancel: () => setChanging(false),
    submit: async (fields) => { if ((await send('settings', fields, 'orchestrator.choices', agentTarget(fields.agent))).ok) setChanging(false); } }} />`;
  const startsAs = choices && workspace && !open && html`<p>A new session starts as ${chosen}. <button type="button" class="link" onClick=${() => setChanging(true)}>Change</button></p>`;
  const nowhere = html`<p class="quiet">No workspace here lists this project as a Git repository on this computer, so the app starts no orchestrator for it.</p>`;
  // What starts a session would use the saved choices, not the ones typed here, and needs a workspace.
  const unsaved = open && !free, noStart = unsaved || !workspace;
  const saveFirst = unsaved && html`<p class="quiet">Save or cancel your changes first.</p>`;
  let before, after;
  if (unavailable) before = html`<p class="error">${unavailable}</p>`;
  else if (takeover) {
    const main = FORWARD.find((offer) => takeover.offers.includes(offer)), untrusted = takeover.trustDirectory && choices?.agent === 'claude' && takeover.offers.includes('retry');
    const buttons = takeover.offers.filter((offer) => !(untrusted && offer === 'retry')); // trusting the folder is how it is tried again
    before = html`<div class="now ${takeover.needsUser ? 'needs' : ''}">
      <strong>${takeover.from ? 'Handover' : 'New orchestrator'}</strong>
      <p role="status">${saysOf(takeover)}</p>
      ${takeover.problem && !untrusted && html`<p class="quiet">${takeover.problem}</p>`}
      ${takeover.offers.includes('fresh') && html`<p class="quiet">Start fresh begins a new session without a handover. It gets the open messages and each session’s status, and takes the role from the old one.</p>`}
      ${takeover.session && takeover.session !== within && html`<p><button type="button" class="link" onClick=${() => see(takeover.session)}>See the new session</button></p>`}
      ${untrusted && html`<${TrustFolder} directory=${takeover.trustDirectory} inMode=${inMode} disabled=${busy || noStart} approve=${() => press('retry', takeover.trustDirectory)} />`}
      ${buttons.length > 0 && html`<div class="actions" key=${`${takeover.step}:${buttons.join()}`}>${buttons.map((offer) => html`
        <button type="button" key=${offer} class=${offer === main ? 'primary' : ''} disabled=${busy || (noStart && canStart(offer, takeover))} onClick=${() => press(offer)}>${labelOf(offer, takeover, inMode)}</button>`)}</div>`}
      ${takeover.offers.some((offer) => canStart(offer, takeover)) && (workspace ? saveFirst : nowhere)}
    </div>
    ${takeover.by === 'auto' && automatic}
    ${['waiting', 'asked', 'ready'].includes(takeover.step) && startsAs}`;
  } else if (role.kind === 'unreadable') before = html`<p class="quiet" role="status">The coding mailbox could not be read just now, so nobody can say who has the role.</p>`;
  else if (role.kind !== 'held') before = !workspace && nowhere;
  else {
    const full = typeof context === 'number';
    before = html`${full && html`<div class="context-bar ${context >= .8 ? 'full' : ''}" role="img" aria-label=${`Context ${Math.round(context * 100)}% full`}><span style=${{ width: `${Math.round(context * 100)}%` }}></span></div>`}
      <p>${full ? `Context is ${Math.round(context * 100)}% full. ` : ''}${within ? 'This session' : html`<button type="button" class="link" onClick=${() => see(role.by)}>Its session</button>`} has had the role since ${time(role.since)}.
        ${previous && html` It took over from <button type="button" class="link" onClick=${() => see(previous)}>the session before</button>.`}</p>
      ${!workspace ? html`${nowhere}${auto && automatic}` : html`
      <div class="actions" key="held"><button type="button" disabled=${busy || unsaved}
        onClick=${() => send('handover', { session: role.by, permissionMode: choices.permissionMode }, 'orchestrator.handover', 'begin')}>${`Hand over to a new session${inMode}`}</button></div>
      ${saveFirst}
      ${automatic}
      ${!counts ? html`<p class="quiet">Antigravity does not say how full its context is, so this ${auto ? 'waits for the next orchestrator' : 'cannot work for it'}.</p>`
        : skipsApprovals && html`<p class="quiet">The saved permission mode skips approvals, so the app asks you each time before it hands over.</p>`}
      ${startsAs}`}`;
    after = workspace && !open && html`<details><summary>What the app sends</summary><div class="receives"><span>To this session:</span><pre>${texts.request}</pre></div>
      <div class="receives"><span>To the new one:</span><pre>${`${choices.message}\n\n${texts.claim}`}</pre></div>
      <div class="receives"><span>To this session, if you cancel:</span><pre>${texts.keep}</pre></div>
      <div class="receives"><span>To the new one after Start fresh, in place of its last line:</span><pre>${texts.replace}</pre></div></details>`;
  }
  return html`<section class="orchestrator"><h3>${role.kind === 'held' && !takeover ? 'Session' : 'Orchestrator'}</h3>${before}${form}${after}${failure}</section>`;
}

// What a new orchestrator starts with, from what was saved for this project. The + form keeps its own choices.
// `off`: it cannot be sent now, and what was typed stays. `trust`: the folder the last start needs the user to trust; the section keeps it, because this form goes while a start is tried.
function ChoicesForm({ project, state: { choices, workspace, texts }, busy, off, trust, label, note, submit, cancel }) {
  const { model = '', effort = '', agent, permissionMode, message } = choices;
  const { selection, cards, pills, retry, ready } = useSessionChoices(`orchestrator:${project}`, workspace, { settings: { agent, model, effort, permissionMode } });
  const [text, setText] = useReloadState(`orchestrator:${project}:message`, () => message);
  const blocked = busy || off || !ready || !text.trim();
  const send = (trustDirectory) => {
    const { worktree: _, ...chosen } = selection;
    return submit({ ...chosen, message: text, trustDirectory });
  };
  return html`${cards}${pills}
    <label class="message">Start message<textarea rows="2" value=${text} disabled=${busy} onInput=${(event) => setText(event.target.value)} /></label>
    <div class="receives"><span>The app adds:</span><pre>${texts.claim}</pre></div>
    ${note && html`<p class="quiet">${note}</p>`}
    ${retry}
    ${trust && selection.agent === 'claude' ? html`<${TrustFolder} directory=${trust} disabled=${blocked} approve=${() => send(trust)} />` : ''}
    <div class="actions" key="form">${cancel && html`<button type="button" disabled=${busy} onClick=${cancel}>Cancel</button>`}
      <button type="button" class="primary" disabled=${blocked} onClick=${() => send()}>${busy ? 'One moment…' : label}</button></div>`;
}
