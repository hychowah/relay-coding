// The page assistant's part of You (session-overlay.js): what it found, and its few settings. The server runs it and
// checks what it says (src/assistant.ts). All of that is drawn as text, apart from the cards of what waits, and none of
// it acts: a finding leads to its session, and only the user's press does anything.
import { AGENT_NAMES, api, html, pathOf, since, useEffect, useNumberSetting, useRef, useState } from './ui.js';
import { TrustFolder, useSessionChoices } from './session-choices.js';
import { Composer } from './composer.js';

const KINDS = { question: 'Still open?', problem: 'Possible problem', stopped: 'Stopped with work left', changed: 'Changed' };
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

/** `stamp` changes when the graph's answer or the assistant did. `runs` hears which session it has, or none, while it is on. */
export function Assistant({ app, stamp, runs }) {
  const [state, setState] = useState(null), [failure, setFailure] = useState(''), [busy, setBusy] = useState(false), [open, setOpen] = useState(false);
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
    const { ok, body } = await api(`/api/assistant/${action}`, fields), error = ok ? '' : body.error || 'This did not work. Try again.';
    await load();
    if (shown.current) { setBusy(false); setFailure(error); }
    return error;
  }
  const running = state?.on && !state.unavailable ? state.session : undefined;
  useEffect(() => runs?.(running), [running?.agent, running?.id]);
  if (!state) return failure && html`<section class="assistant"><h3>Assistant</h3><p class="error" role="status">${failure}</p></section>`;
  const { on, settings, session, checking, starting, checked, recap, items, problem, unavailable } = state, { trustDirectory } = problem ?? {};
  const failed = failure && html`<p class="error" role="status">${failure}</p>`;
  if (unavailable) return html`<section class="assistant"><h3>Assistant</h3><p class="error">${unavailable}</p></section>`;
  const fresh = !on && !checked && !session && !starting, start = (directory) => send('on', directory ? { trustDirectory: directory } : {});
  const form = (fresh || open) && html`<${Settings} state=${state} busy=${busy} on=${on} cancel=${fresh ? undefined : () => setOpen(false)}
    save=${async (chosen) => { const error = await send('settings', chosen) || (on ? '' : await send('on')); if (!error) setOpen(false); return error; }} />`;
  const says = !on ? 'Paused.' : checking ? `Checking since ${since(checking)}.` : checked ? `Checked ${since(checked)}. It looks every ${minutesOf(settings.minutes)} while something changes.`
    : session ? 'Its first check comes within a minute.' : busy || starting === 'now' ? 'Starting…' : '';
  return html`<section class="assistant"><h3>${checked ? 'Found by the assistant' : 'Assistant'}</h3>
    ${fresh && html`<p>It reads what your sessions write and tells you what you may have missed, such as a question under newer messages. It only reads: it has no tools and writes to no session.</p>`}
    ${recap && html`<p class="assistant-recap">${recap}</p>`}
    ${items.length > 0 && html`<ul>${items.map((item) => html`<li key=${item.id}>
      <strong>${KINDS[item.kind]}</strong>
      ${item.text && html`<p>${item.text}</p>`}
      <blockquote>${item.quote}</blockquote>
      <div class="foot"><button type="button" class="link" onClick=${() => app.pick({ kind: 'session', tab: 'summary' }, item.session.conversation)}>${item.session.title}</button><span>${item.session.project.name}</span>
        <button type="button" class="ghost" disabled=${busy} aria-label=${`Dismiss: ${item.text || item.quote}`} onClick=${() => send('dismiss', { id: item.id })}>Dismiss</button></div></li>`)}</ul>`}
    ${problem && !busy && html`<p class="error" role="status">${problem.text}${/[.?!]$/.test(problem.text) ? '' : '.'}</p>`}
    ${!fresh && says && html`<p class="quiet" role="status">${says}${!on && checked ? ` This is from ${since(checked)}.` : ''}</p>`}
    ${on && trustDirectory && html`<${TrustFolder} directory=${trustDirectory} disabled=${busy} approve=${() => start(trustDirectory)} />`}
    ${form}${!form && failed}
    ${!fresh && !open && html`<div class="actions">
      ${on ? html`${!session && !trustDirectory && html`<button type="button" class="primary" disabled=${busy || starting === 'now'} onClick=${() => start()}>${starting === 'unknown' ? 'Start again' : 'Try again'}</button>`}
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
