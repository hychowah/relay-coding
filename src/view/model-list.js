// OpenCode's models: hundreds, so a list with a search, grouped by provider. The list is read from OpenCode only when the
// user presses Load models. The composer shows it in its settings menu, the forms that start a session under a button.
import { api, html, lastActive, time, useLayoutEffect, useRef, usePressOutside, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { Chevron, Popup, touch } from './menus.js';
import { marked } from './workspace-menu.js';

const nameOf = (id) => id.slice(id.indexOf('/') + 1); // the group says the provider
/** Those with every word of `text` in their name, provider or id, each with the ranges to mark in its name and shown id. */
function search(models, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const inside = (shown) => words.flatMap((word) => { const at = shown.toLowerCase().indexOf(word); return at < 0 ? [] : [[at, at + word.length]]; });
  return models.filter(({ id, label, provider }) => { const all = `${label}\n${provider}\n${id}`.toLowerCase(); return words.every((word) => all.includes(word)); })
    .map((model) => ({ model, label: inside(model.label), id: inside(nameOf(model.id)) }));
}

/** Gives the keyboard to the list in `box`, unless a part of it has it, and shows the chosen row. Without a search field, or
 * on a touch screen, whose keyboard would cover the list, the list itself takes it, so that its keys work. */
function begin(box) {
  const list = box.querySelector('.model-list');
  if (!list.contains(document.activeElement)) (!touch && list.querySelector('input') || list).focus({ preventScroll: true });
  list.querySelector('.at')?.scrollIntoView({ block: 'center' });
}

/** `list`: {models, modelsAt, modelsOld} as the server last read it; `loaded` takes a new one. `value`: the model's id, or ''.
 * `own`: also offers OpenCode's own model, as ''. */
export function ModelList({ list, value, own = false, choose, close, loaded }) {
  const [text, setText] = useState(''), [at, setAt] = useState(-1), [loading, setLoading] = useState(false), [error, setError] = useState(''), box = useRef(null);
  const { models = [], modelsAt, modelsOld } = list ?? {}, found = search(models, text), typed = text.trim();
  const rows = [...own && !typed ? [{ model: { id: '', label: 'Default' }, label: [], id: [] }] : [], ...found];
  const chosen = rows.findIndex(({ model }) => model.id === (value ?? '')), active = Math.min(at < 0 ? Math.max(chosen, 0) : at, rows.length - 1);
  useLayoutEffect(() => begin(box.current.parentElement), [modelsAt, !list, loading]);
  useLayoutEffect(() => box.current.querySelector('.at')?.scrollIntoView({ block: 'nearest' }), [at, text]);
  const load = async () => {
    setLoading(true); setError('');
    const { ok, body, unanswered } = await api('/api/choices/opencode/models', {});
    if (!ok) recordActivity('choices.load', { phase: 'failed', target: agentTarget('opencode'), code: unanswered ? 'network-error' : 'load-failed' });
    setLoading(false);
    if (ok) loaded(body); else setError(body.error || 'The models could not be loaded.');
  };
  const keys = (event) => {
    if (event.isComposing || event.keyCode === 229) return; // the input method's own keys
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.target.tagName === 'BUTTON') return;
    else if (event.key === 'Enter') { event.preventDefault(); if (rows.length) choose(rows[active].model.id); }
    else if (step && rows.length) { event.preventDefault(); setAt((active + step + rows.length) % rows.length); }
  };
  const loadButton = (label, kind) => html`<button type="button" class=${kind} disabled=${loading} aria-busy=${loading} onClick=${load}>${loading ? 'Loading…' : label}</button>`;
  const slow = loading && html`<p class="quiet" role="status">OpenCode’s server starts. This takes a few seconds.</p>`;
  const failed = error && html`<p class="error" role="alert">${error}</p>`;
  if (!modelsAt) return html`<div class="model-list" tabindex="-1" ref=${box} onKeyDown=${keys}>
    ${list ? html`<p><strong>No list yet.</strong> Loading starts this app’s OpenCode server and runs your global OpenCode settings and plugins. It uses no tokens.</p>
      ${loadButton('Load models', 'primary')}` : html`<p class="quiet" role="status">Reading the list…</p>`}${slow}${failed}</div>`;
  const count = (provider, among) => among.filter((model) => model.provider === provider).length;
  return html`<div class="model-list" tabindex="-1" ref=${box} onKeyDown=${keys}>
    <label class="model-search"><input type="text" role="combobox" aria-label="Search models" aria-expanded="true" aria-autocomplete="list" aria-controls="model-rows" aria-activedescendant=${rows.length ? `model-${active}` : undefined}
      value=${text} placeholder="Search models" maxlength="200" autocomplete="off" autocapitalize="off" autocorrect=${false} spellcheck=${false} enterkeyhint="done"
      onInput=${(event) => { setText(event.target.value); setAt(event.target.value.trim() ? 0 : -1); }} />
      <small role="status">${typed ? `${found.length} found` : `${models.length} models`}</small></label>
    ${value && !models.some(({ id }) => id === value) && html`<p><strong>Now: ${value}</strong> Not in this list. OpenCode may no longer offer it.</p>`}
    ${typed && !found.length && html`<p><strong>No model matches “${typed}”.</strong> Added a provider since? Load the list again.</p>`}
    <div id="model-rows" role="listbox" class="menu-list" tabindex="-1" aria-label="Models">${rows.map(({ model, label, id }, index) => html`
      ${model.provider && model.provider !== rows[index - 1]?.model.provider && html`<div class="model-provider" role="presentation" key=${`of ${model.provider}`}><span>${model.provider}</span>
        <span>${typed ? `${count(model.provider, found.map((one) => one.model))} of ${count(model.provider, models)}` : count(model.provider, models)}</span></div>`}
      <div role="option" key=${model.id} id=${`model-${index}`} class=${index === active ? 'at' : ''} aria-selected=${index === chosen} onClick=${() => choose(model.id)}>
        <span class="menu-name">${marked(model.label, label)}${model.id ? html`<small class="model-id">${marked(nameOf(model.id), id)}</small>` : html`<small>The model your OpenCode settings choose</small>`}</span>
        <span class="menu-mark" aria-hidden="true">${index === chosen ? '✓' : ''}</span></div>`)}</div>
    <div class="model-foot"><span class=${modelsOld ? 'old' : ''} title=${time(modelsAt)}>${modelsOld ? `May be old: OpenCode was at work when it was loaded, ${lastActive(modelsAt)}.` : `Loaded ${lastActive(modelsAt)}`}</span>${loadButton('Load again', 'link')}</div>
    ${slow}${failed}</div>`;
}

/** The button of a form that starts a session, as a `pill` or as the graph's menus, with the list under it. */
export function ModelMenu({ label, value, list, choose, loaded, disabled, pill = false }) {
  const [open, setOpen] = useState(false), box = useRef(null), button = useRef(null);
  const name = list.models.find(({ id }) => id === value)?.label ?? (value || 'Default');
  const close = () => { setOpen(false); button.current.focus({ preventScroll: true }); };
  usePressOutside(open, box, () => setOpen(false));
  useLayoutEffect(() => { if (open) begin(box.current); }, [open]); // the popup shows only after the list in it is drawn
  return html`<div class="option-menu" ref=${box} onKeyDown=${(event) => { if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close(); } }}>
    <button ref=${button} type="button" class=${pill ? 'pill' : 'menu-button'} aria-haspopup="dialog" aria-expanded=${open} aria-label=${`${label}: ${name}`} disabled=${disabled} onClick=${() => setOpen(!open)}>
      <span class="menu-label">${label}</span><span class="menu-value"><span title=${name}>${name}</span>${pill ? html`<span class="chevron" aria-hidden="true"></span>` : html`<${Chevron} />`}</span></button>
    ${open && html`<${Popup} box=${box} className="model-popup"><${ModelList} own list=${list} value=${value} loaded=${loaded} close=${close} choose=${(id) => { close(); choose(id); }} /></${Popup}>`}
  </div>`;
}
