// A project's orchestrator in the graph's panel: starting one, its settings, and a handover as it goes. The server
// decides every step and what can be pressed (`offers`, src/orchestrator.ts); this draws it and sends the press.
import { api, html, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { AgentSwitch, ChoiceMenu, TrustFolder, useSessionChoices } from './session-choices.js';
import { canStart, labelOf, saysOf, titleOf } from './takeover-words.js';

const FORWARD = ['continue', 'retry', 'remind', 'stop', 'dismiss']; // the first of these that is offered stands out

const conversationOf = (side) => { const [agent, id] = side.split(':'); return { agent, id }; };
/** Who has the role and where the takeover stands, to tell one state from the next. */
const standOf = ({ role, takeover }) => [role.kind, role.by, takeover?.id, takeover?.rev, takeover?.step].join();
const pathOfProject = (key) => key.slice('orchestrator:'.length);

/** Settings, start or handover of the project with key `project`. `context`: how full the orchestrator's session is.
    `within`: the session on whose panel it stands, which needs no link to itself. */
export function OrchestratorSection({ project, context, within, app, stamp }) {
  const path = pathOfProject(project);
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [editing, setEditing] = useReloadState(`orchestrator:${path}:editing`, () => false), [trust, setTrust] = useState(null);
  // What the user picked and the server has not saved yet. `unread`: a save went out, and no reading has shown since what came of it.
  const [picked, setPicked] = useState(null), [unread, setUnread] = useState(false);
  const shown = useRef(true), asked = useRef(0), wasFree = useRef(false);
  // What the error shown is about: it goes once the holder or the takeover is another. Undefined until the next reading tells.
  const about = useRef();
  const fail = (text, where) => { about.current = where; setError(text); };
  /** Reads the state. Answers whether it is the one now shown. */
  const load = async () => {
    const turn = ++asked.current, { ok, body } = await api(`/api/orchestrators?${new URLSearchParams({ project: path })}`);
    // An answer to an earlier question must not undo a later one.
    if (!shown.current || turn !== asked.current) return;
    if (ok) {
      about.current ??= standOf(body);
      // A reading without the mailbox tells nothing of the holder, so nothing changed by it.
      if (about.current !== standOf(body) && (body.role.kind !== 'unreadable' || about.current === 'unread')) setError('');
      setState(body);
      return true;
    } else if (!state) fail(body.error || 'The orchestrator’s settings could not be read.', 'unread');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  useEffect(() => { if (unread) { setUnread(false); setPicked(null); } }, [state]);
  /** One request of the user's. Answers whether it was taken, and whether the screen shows what came of it. */
  const request = async (url, fields, name, target) => {
    setBusy(true);
    setError('');
    recordActivity(name, { phase: 'started', target });
    const { ok, body, unanswered } = await api(url, fields);
    recordActivity(name, ok ? { phase: 'succeeded', target } : { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    // Without an answer the press may have counted: then the next reading shows it, and this no longer holds.
    if (shown.current && !ok && !body.trustDirectory) fail(body.error || 'The app did not take it.', unanswered ? standOf(state) : undefined);
    const [read] = await Promise.all([load(), app.reloadBar()]);
    if (shown.current) setBusy(false);
    return { ok, body, unanswered, read };
  };
  const send = (route, fields, name, target) => request(`/api/orchestrators/${route}`, { project: path, ...fields }, name, target);
  const press = (action, trustDirectory) => send('handover', { id: state.takeover.id, rev: state.takeover.rev, action, trustDirectory, permissionMode: state.choices?.permissionMode }, 'orchestrator.handover', action);
  const see = (side) => app.pick({ kind: 'session', tab: 'summary' }, conversationOf(side));
  const failure = error && html`<p class="error" role="status">${error}</p>`;
  if (!state) return html`<section class="orchestrator"><h3>Orchestrator</h3>${failure || html`<p class="quiet" role="status">Loading its settings…</p>`}</section>`;

  const { role, choices, workspace, takeover, auto, previous, texts, skipsApprovals, permissionLabel, unavailable } = state;
  const inMode = skipsApprovals ? ` in ${permissionLabel}` : '';
  // How full these agents' context is cannot be told, so automatic has nothing to go by.
  const uncounted = role.kind === 'held' && ['antigravity', 'opencode'].find((agent) => role.by.startsWith(`${agent}:`));
  const automatic = html`<label class="check"><input type="checkbox" checked=${auto} disabled=${busy || (uncounted && !auto)} onChange=${(event) => send('settings', { auto: event.target.checked }, 'orchestrator.automatic', event.target.checked ? 'on' : 'off')} />
    <span>Hand over by itself when the context is 80% full</span></label>`;
  // The choices stand at one place, so that what was typed outlives a change of state: a start message being edited any,
  // the first start's form a reading without the mailbox.
  const free = !takeover && (['released', 'never'].includes(role.kind) || (role.kind === 'unreadable' && wasFree.current));
  if (role.kind !== 'unreadable') wasFree.current = free;
  const startsLater = takeover ? ['waiting', 'asked', 'ready'].includes(takeover.step) : role.kind === 'held';
  const able = !unavailable && choices && workspace?.agents.length > 0, chooses = able && !free && (startsLater || editing);
  const next = chooses ? html`<${NextSession} key="next" project=${path} state=${state} busy=${busy} picked=${picked} pick=${(settings) => { setUnread(false); setPicked(settings); }}
      waits=${unread} editing=${editing} edit=${setEditing} save=${async (settings, fields) => {
        const { ok, unanswered, read } = await send('settings', fields, 'orchestrator.choices', agentTarget(fields.agent));
        if (!shown.current) return ok;
        // One picked meanwhile is saved next. A refused one goes, and the choices before it show again.
        if (read || !ok) setPicked((now) => now === settings || !ok ? null : now);
        if (!read && (ok || unanswered)) setUnread(true);
        if (!ok && settings) setError((why) => `Your choice was not saved. ${why}`);
        return ok;
      }} />`
    : able && free && html`<${FirstStart} key="first" project=${path} state=${state} busy=${busy} trust=${trust} off=${role.kind === 'unreadable'} submit=${async (fields) => {
      setTrust(null);
      const { body } = await send('start', fields, 'orchestrator.start', agentTarget(fields.agent));
      setTrust(body.trustDirectory ?? null);
    }} />`;
  const nowhere = state.gitSetup ? html`<${GitSetup} key=${state.gitSetup.id} folder=${state.gitSetup.folder} busy=${busy} initialize=${async () => {
    const { id, folder } = state.gitSetup;
    const { ok, unanswered } = await request(`/api/workspaces/${encodeURIComponent(id)}/initialize-git`, { confirmFolder: folder }, 'workspace.initialize-git');
    if (ok || unanswered) app.gitInitialized(id);
  }} />` : html`<p class="quiet">No workspace here lists this project as a Git repository on this computer, so the app starts no orchestrator for it.</p>`;
  // What starts a session uses the saved choices, so it waits until those are what the screen shows, and needs a workspace.
  const saving = chooses && !!(picked || unread), unsaved = saving || (chooses && editing), noStart = unsaved || !workspace;
  const saveFirst = chooses && editing && html`<p class="quiet">Save or cancel your start message first.</p>`;
  let before, presses, after;
  if (unavailable) before = html`<p class="error">${unavailable}</p>`;
  else if (takeover) {
    const main = FORWARD.find((offer) => takeover.offers.includes(offer)), untrusted = takeover.trustDirectory && choices?.agent === 'claude' && takeover.offers.includes('retry');
    const buttons = takeover.offers.filter((offer) => !(untrusted && offer === 'retry')); // trusting the folder is how it is tried again
    before = html`<div class="now ${takeover.needsUser ? 'needs' : ''}">
      <strong>${titleOf(takeover)}</strong>
      <p role="status">${saysOf(takeover)}</p>
      ${takeover.problem && !untrusted && html`<p class="quiet">${takeover.problem}</p>`}
      ${takeover.offers.includes('fresh') && html`<p class="quiet">Start fresh begins a new session without a handover. It gets the open messages and each session’s status, and takes the role from the old one.</p>`}
      ${takeover.session && takeover.session !== within && html`<p><button type="button" class="link" onClick=${() => see(takeover.session)}>See the new session</button></p>`}
    </div>`;
    presses = html`${untrusted && html`<${TrustFolder} directory=${takeover.trustDirectory} inMode=${inMode} disabled=${busy || noStart} approve=${() => press('retry', takeover.trustDirectory)} />`}
      ${buttons.length > 0 && html`<div class="actions" key=${`${takeover.step}:${buttons.join()}`}>${buttons.map((offer) => html`
        <button type="button" key=${offer} class=${offer === main ? 'primary' : ''} disabled=${busy || (noStart && canStart(offer, takeover))} onClick=${() => press(offer)}>${labelOf(offer, takeover, inMode)}</button>`)}</div>`}
      ${takeover.offers.some((offer) => canStart(offer, takeover)) && (workspace ? saveFirst : nowhere)}
      ${takeover.by === 'auto' && automatic}`;
  } else if (role.kind === 'unreadable') before = html`<p class="quiet" role="status">The coding mailbox could not be read just now, so nobody can say who has the role.</p>`;
  else if (role.kind !== 'held') before = !workspace && nowhere;
  else {
    const full = typeof context === 'number';
    before = html`${full && html`<div class="context-bar ${context >= .8 ? 'full' : ''}" role="img" aria-label=${`Context ${Math.round(context * 100)}% full`}><span style=${{ width: `${Math.round(context * 100)}%` }}></span></div>`}
      <p class="quiet">${full ? `Context is ${Math.round(context * 100)}% full. ` : ''}${within ? 'This session' : html`<button type="button" class="link" onClick=${() => see(role.by)}>Its session</button>`} has had the role since ${time(role.since)}.
        ${previous && html` It took over from <button type="button" class="link" onClick=${() => see(previous)}>the session before</button>.`}</p>`;
    presses = !workspace ? html`${nowhere}${auto && automatic}` : html`
      <div class="actions" key="held"><button type="button" class="primary" disabled=${busy || unsaved}
        onClick=${() => send('handover', { session: role.by, permissionMode: choices.permissionMode }, 'orchestrator.handover', 'begin')}>${saving ? 'Saving your choice…' : `Hand over to a new session${inMode}`}</button></div>
      ${saveFirst}
      ${automatic}
      ${uncounted ? html`<p class="quiet">${uncounted === 'opencode' ? 'The app cannot tell how full an OpenCode session’s context is' : 'Antigravity does not say how full its context is'}, so this ${auto ? 'waits for the next orchestrator' : 'cannot work for it'}.</p>`
        : skipsApprovals && html`<p class="quiet">The saved permission mode skips approvals, so the app asks you each time before it hands over.</p>`}`;
    after = workspace && html`<details><summary>What the app sends</summary><div class="receives"><span>To this session:</span><pre>${texts.request}</pre></div>
      <div class="receives"><span>To the new one:</span><pre>${`${choices.message}\n\n${texts.claim}`}</pre></div>
      <div class="receives"><span>To this session, if you cancel:</span><pre>${texts.keep}</pre></div>
      <div class="receives"><span>To the new one after Start fresh, in place of its last line:</span><pre>${texts.replace}</pre></div></details>`;
  }
  return html`<section class="orchestrator"><h3>${takeover?.from || (role.kind === 'held' && !takeover) ? 'Handover' : 'Orchestrator'}</h3>${before}${next}${failure}${presses}${after}</section>`;
}

/** Keep confirmation local to this panel and this workspace. Closing it or reloading cancels the choice. */
function GitSetup({ folder, busy, initialize }) {
  const [confirming, confirm] = useState(false);
  return html`<p class="quiet">${confirming ? 'Create a Git repository in this folder?' : 'An orchestrator needs a Git repository.'}</p>
    <p><code>${folder}</code></p>
    ${confirming && html`<p class="quiet">This creates a .git folder with main as the first branch. No files are staged or committed. You can start the orchestrator afterwards.</p>`}
    <div class="actions" key=${confirming ? 'confirm' : 'offer'}>
      ${confirming && html`<button type="button" disabled=${busy} onClick=${() => confirm(false)}>Cancel</button>`}
      <button type="button" class="primary" disabled=${busy} onClick=${() => {
        if (!confirming) return confirm(true);
        confirm(false);
        initialize();
      }}>${busy ? 'One moment…' : confirming ? 'Create repository' : 'Initialize Git'}</button>
    </div>`;
}

/** The agent, model, effort and permission mode, with what the mode does. `fieldOf(id)` gives a menu's field. */
const Choices = ({ agents, agent, chooseAgent, fieldOf, skips, modeNote, retry, disabled, menusOff }) => html`
  <${AgentSwitch} agents=${agents} chosen=${agent} choose=${chooseAgent} disabled=${disabled} />
  <div class="next-menus">${[['model', 'Model'], ['effort', 'Thinking effort'], ['permission', 'Permission']].map(([id, label]) => html`
    <${ChoiceMenu} key=${id} id=${`orchestrator-${id}`} label=${label} field=${fieldOf(id)} disabled=${disabled || menusOff} />`)}</div>
  ${modeNote && html`<p class="quiet">${modeNote}</p>`}
  ${skips && html`<p class="new-warning">${skips} skips approvals: the new session acts without asking you.</p>`}
  ${retry}`;

/** The app's own line under the start message. */
const Message = ({ text, setText, busy, claim }) => html`<label class="message">Start message<textarea rows="2" value=${text} disabled=${busy} onInput=${(event) => setText(event.target.value)} /></label>
  <div class="receives"><span>The app adds:</span><pre>${claim}</pre></div>`;

// What the next orchestrator starts with, for the button and automatic handover alike. The server keeps the choices, and each
// one picked here is saved at once: `picked` until then, so the screen never offers a start with others than it shows.
function NextSession({ project, state: { choices, workspace, texts, skipsApprovals, permissionLabel }, busy, picked, pick, waits, save, editing, edit }) {
  const { model = '', effort = '', agent, permissionMode, message } = choices;
  const { selection: { worktree: _, ...chosen }, agents, chooseAgent, fields, skipsApprovals: skips, modeNote, retry, ready } = useSessionChoices(`orchestrator:${project}`, workspace,
    { own: { settings: picked ?? { agent, model, effort, permissionMode }, set: pick } });
  // Another agent's own choices are known only once its list is read, and one save goes out at a time.
  const out = useRef(null), box = useRef(null), moved = useRef(false);
  useEffect(() => {
    if (!picked || picked === out.current || !ready || busy || waits) return;
    out.current = picked;
    save(picked, { ...chosen, message });
  }, [picked, ready, busy, waits]);
  useEffect(() => () => pick(null), []);
  // The pressed button goes with the press, so the keyboard goes on to what came in its place.
  const turn = (on) => { moved.current = true; edit(on); };
  useLayoutEffect(() => { if (moved.current) box.current.querySelector(editing ? 'textarea' : '.starts-with button').focus(); }, [editing]);
  const saved = { model: [model, model], effort: [effort, effort], permission: [permissionMode, permissionLabel] };
  // A saved choice shows as it is saved, also while the agent's list is not read or no longer has it.
  const fieldOf = (id) => {
    const field = fields.find((one) => one.id === id), [value, label] = saved[id];
    if (picked || (field ? field.value === value : !value)) return field;
    return { choose: () => {}, ...field, value, options: [...field?.options ?? [], ...field?.options.some((option) => option.id === value) ? [] : [{ id: value, label: label || 'Default' }]] };
  };
  return html`<div class="next" role="group" aria-label="The new session" ref=${box}><h4>The new session</h4>
    <${Choices} agents=${agents} agent=${picked ? chosen.agent : agent} chooseAgent=${(other) => other === agent && !busy ? pick(null) : chooseAgent(other)} fieldOf=${fieldOf}
      skips=${picked ? skips : skipsApprovals && permissionLabel} modeNote=${modeNote} retry=${retry} disabled=${busy && !picked} menusOff=${!ready} />
    ${editing ? html`<${EditMessage} project=${project} message=${message} claim=${texts.claim} busy=${busy || !!picked || waits} cancel=${() => turn(false)}
        submit=${async (text) => { if (await save(null, { agent, permissionMode, ...(model ? { model } : {}), ...(effort ? { effort } : {}), message: text })) turn(false); }} />`
      : html`<p class="starts-with"><span>${`Starts with “${message}”`}</span><button type="button" class="link" aria-label="Edit start message" onClick=${() => turn(true)}>Edit</button></p>`}</div>`;
}

function EditMessage({ project, message, claim, busy, cancel, submit }) {
  const [text, setText] = useReloadState(`orchestrator:${project}:message`, () => message);
  return html`<${Message} text=${text} setText=${setText} busy=${busy} claim=${claim} />
    <div class="actions" key="message"><button type="button" disabled=${busy} onClick=${cancel}>Cancel</button>
      <button type="button" class="primary" disabled=${busy || !text.trim()} onClick=${() => submit(text)}>Save message</button></div>`;
}

// The first start, from what was saved for this project. The + form keeps its own choices.
// `off`: it cannot be sent now, and what was typed stays. `trust`: the folder the last start needs the user to trust; the section keeps it, because this form goes while a start is tried.
function FirstStart({ project, state: { choices, workspace, texts }, busy, off, trust, submit }) {
  const { model = '', effort = '', agent, permissionMode, message } = choices;
  const { selection, agents, chooseAgent, fields, skipsApprovals, modeNote, modelNote, retry, ready } = useSessionChoices(`orchestrator:${project}`, workspace, { settings: { agent, model, effort, permissionMode } });
  const [text, setText] = useReloadState(`orchestrator:${project}:message`, () => message);
  const blocked = busy || off || !ready || !text.trim(), inMode = skipsApprovals ? ` in ${skipsApprovals}` : '';
  const send = (trustDirectory) => {
    const { worktree: _, ...chosen } = selection;
    return submit({ ...chosen, message: text, trustDirectory });
  };
  return html`<div class="next" role="group" aria-label="The new session"><h4>The new session</h4>
      <${Choices} agents=${agents} agent=${selection.agent} chooseAgent=${chooseAgent} fieldOf=${(id) => fields.find((field) => field.id === id)} skips=${skipsApprovals} modeNote=${modeNote} retry=${retry} disabled=${busy} />
      ${modelNote && html`<p class="quiet" role="status">${modelNote}</p>`}
      <${Message} text=${text} setText=${setText} busy=${busy} claim=${texts.claim} /></div>
    <p class="quiet">The new session starts in the project’s main worktree and then takes the role.</p>
    ${trust && selection.agent === 'claude' ? html`<${TrustFolder} directory=${trust} inMode=${inMode} disabled=${blocked} approve=${() => send(trust)} />` : ''}
    <div class="actions" key="form"><button type="button" class="primary" disabled=${blocked} onClick=${() => send()}>${busy ? 'One moment…' : `Start orchestrator${inMode}`}</button></div>`;
}
