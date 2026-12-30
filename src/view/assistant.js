// The page assistant's part of You (session-overlay.js): its summary, how it stands and its few settings. What it says of
// the decisions stands on their cards (for-you.js). The server runs it and checks what it says (src/assistant.ts), and
// all of it is drawn as text.
import { AGENT_NAMES, api, html, pathOf, since, useEffect, useNumberSetting, useRef, useState } from './ui.js';
import { TrustFolder, useSessionChoices } from './session-choices.js';
import { Composer } from './composer.js';

const SHARES = 'The text of all shown sessions goes to the chosen agent.';

/** The message box of the assistant's conversation at the bottom of a phone's You, the same as in its chat, which opens with the answer. */
export function AssistantBox({ session: { agent, id }, app, stamp }) {
  const path = pathOf({ conversation: { agent, id } }), [snapshot, setSnapshot] = useState(null), shown = useRef(true);
  const load = async () => { const { ok, body } = await api(path); if (shown.current && ok && body.session) setSnapshot(body); };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  // It is not the open session: it refreshes itself, and code goes to the open one. Registering for code draws the page again,
  // which with an `app` made anew at each drawing never ends.
  const own = { ...app, refresh: load, sent() {}, registerCodeDraft() {} };
  // Its chat has the button that stops a run at a prompt.
  return snapshot && snapshot.session.status !== 'blocked' && html`<${Composer} session=${snapshot.session} blocks=${snapshot.blocks} app=${own} busy=${false}
    panel=${{ reader: 'Assistant, reads only', placeholder: 'Ask what is going on', sent: () => app.pick({ kind: 'session', tab: 'chat' }, { agent, id }) }} />`;
}

const CHECKED = { nothing: 'Nothing changed since its last check.', soon: 'It checks as soon as it can.' };

/** `stamp` changes when the graph's answer or the assistant did. `runs` hears which session it has, or none, while it is on. */
export function Assistant({ app, stamp, runs }) {
  const [state, setState] = useState(null), [failure, setFailure] = useState(''), [busy, setBusy] = useState(false), [open, setOpen] = useState(false), [told, setTold] = useState('');
  const asked = useRef(0), shown = useRef(true);
  const load = async () => {
    const mine = ++asked.current, { ok, body } = await api('/api/assistant');
    if (shown.current && mine === asked.current) { if (ok) setState(body); else setFailure(body.error || 'The assistant could not be read.'); }
  };
  useEffect(() => { load(); }, [stamp]);
  useEffect(() => () => { shown.current = false; }, []);
  /** Answers why it failed, or nothing. */
  async function send(action, fields = {}) {
    setBusy(true);
    setFailure('');
    setTold('');
    const { ok, body } = await api(`/api/assistant/${action}`, fields), error = ok ? '' : body.error || 'This did not work. Try again.';
    await load();
    if (shown.current) { setBusy(false); setFailure(error); if (ok) setTold(CHECKED[body.how] ?? ''); }
    return error;
  }
  const running = state?.on && !state.unavailable ? state.session : undefined;
  useEffect(() => runs?.(running), [running?.agent, running?.id]);
  if (!state) return failure && html`<section class="assistant"><h3>Assistant</h3><p class="error" role="status">${failure}</p></section>`;
  const { on, settings, session, checking, starting, checked, summary, problem, unfit, unavailable } = state, { trustDirectory } = problem ?? {};
  const failed = failure && html`<p class="error" role="status">${failure}</p>`;
  if (unavailable) return html`<section class="assistant"><h3>Assistant</h3><p class="error">${unavailable}</p></section>`;
  const fresh = !on && !checked && !session && !starting, start = (directory) => send('on', directory ? { trustDirectory: directory } : {});
  const form = (fresh || open) && html`<${Settings} state=${state} busy=${busy} on=${on} cancel=${fresh ? undefined : () => setOpen(false)}
    save=${async (chosen) => { const error = await send('settings', chosen) || (on ? '' : await send('on')); if (!error) setOpen(false); return error; }} />`;
  const says = !on ? 'Paused.' : checking ? `Checking since ${since(checking)}.` : checked ? `Checked ${since(checked)}. It looks every ${minutesOf(settings.minutes)} while something changes.`
    : session ? 'Its first check comes within a minute.' : busy || starting === 'now' ? 'Starting…' : '';
  return html`<section class="assistant"><h3>Assistant</h3>
    ${fresh && html`<p>It reads what your sessions write, explains in plain words what needs you, and finds what you may have missed. It has no tools and writes to no session: only your press on an answer sends one.</p>`}
    ${summary && html`<p class="assistant-recap">${summary}</p>`}
    ${unfit && !busy && html`<div class="assistant-trouble" role="status"><strong>It cannot run on ${AGENT_NAMES[settings.agent]} now</strong>
      <p>${unfit.version ? `This computer now has ${AGENT_NAMES[settings.agent]} ${unfit.version}. This app was not checked with that version, so it cannot promise that the assistant only reads.` : `The version of ${AGENT_NAMES[settings.agent]} could not be read, so this app cannot promise that the assistant only reads.`} What needs you stays in the list, in the words of your sessions.</p>
      ${unfit.other && html`<div class="actions"><button type="button" class="primary" onClick=${async () => { if (!await send('settings', { ...unfit.other, minutes: settings.minutes })) await start(); }}>Use ${AGENT_NAMES[unfit.other.agent]} instead</button></div>`}</div>`}
    ${problem && !busy && (!unfit || problem.unstopped) && html`<p class="error" role="status">${problem.text}${/[.?!]$/.test(problem.text) ? '' : '.'}</p>`}
    ${!fresh && says && html`<p class="quiet" role="status">${says}${!on && checked ? ` This is from ${since(checked)}.` : ''}</p>`}
    ${told && html`<p class="quiet" role="status">${told}</p>`}
    ${on && trustDirectory && html`<${TrustFolder} directory=${trustDirectory} disabled=${busy} approve=${() => start(trustDirectory)} />`}
    ${form}${!form && failed}
    ${!fresh && !open && html`<div class="actions">
      ${on ? html`${!session && !trustDirectory && html`<button type="button" class="primary" disabled=${busy || starting === 'now'} onClick=${() => start()}>${starting === 'unknown' ? 'Start again' : 'Try again'}</button>`}
          ${session && !unfit && html`<button type="button" disabled=${busy || !!checking} onClick=${() => send('check')}>Check now</button>`}
          ${session && html`<button type="button" onClick=${() => app.pick({ kind: 'session', tab: 'chat' }, session)}>${app.phone ? 'Open chat' : 'Ask'}</button>`}`
        : html`<button type="button" class="primary" disabled=${busy || starting === 'now'} onClick=${() => start()}>Turn on</button>`}
      ${!on && problem?.unstopped && html`<button type="button" disabled=${busy} onClick=${() => send('pause')}>Stop again</button>`}
      <button type="button" onClick=${() => { setFailure(''); setOpen(true); }}>Settings</button>
      ${on && html`<button type="button" onClick=${() => send('pause')}>Pause</button>`}</div>
      ${!on && html`<p class="quiet">${SHARES} It is ${AGENT_NAMES[settings.agent]}.</p>`}`}
  </section>`;
}

const minutesOf = (minutes) => minutes === 1 ? 'minute' : `${minutes} minutes`;

function Settings({ state: { settings: { agent, model = '', effort = '', minutes }, agents }, on, busy, cancel, save }) {
  const { selection, cards, pills, retry, ready } = useSessionChoices('assistant', { agents, worktrees: [], folder: '' }, { settings: { agent, model, effort }, bare: true });
  const { saving, error, submit, field } = useNumberSetting((value) => save({ agent: selection.agent, model: selection.model, effort: selection.effort, minutes: value }));
  return html`<div class="assistant-settings" role="group" aria-label="Assistant settings">${cards}${pills}
    <label class="every">Look every <input ...${field} min="1" max="1440" required inputmode="numeric" aria-label="Minutes between checks" defaultValue=${minutes} readOnly=${saving} /> minutes, and only when something changed</label>
    <p>${SHARES}</p>
    ${on && html`<p class="quiet">Another agent, model or effort begins a new session at the next check.</p>`}
    ${retry}${error && html`<p class="error" role="status">${error}</p>`}
    <div class="actions">${cancel && html`<button type="button" disabled=${saving} onClick=${cancel}>Cancel</button>`}
      <button type="button" class="primary" disabled=${busy || saving || !ready} onClick=${submit}>${saving ? 'One moment…' : on ? 'Save' : 'Turn on'}</button></div></div>`;
}
