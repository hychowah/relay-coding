// A setting of the graph, in its header: after how many hours without a message a session at rest leaves the graph.
// The label turns into its field. What the setting hides is decided by the server (src/session-graph.ts).
import { api, html, useLayoutEffect, useNumberSetting, useRef, useState } from './ui.js';

/** `hours`: the setting as the graph last answered it, or nothing before that. `saved(hours)` follows a change. */
export function HideAfter({ hours, saved }) {
  const [open, setOpen] = useState(false), button = useRef(null), wasOpen = useRef(false);
  // The field takes the keyboard from the label, and gives it back.
  useLayoutEffect(() => {
    if (wasOpen.current && !open) button.current.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  if (open) return html`<${Field} hours=${hours} saved=${saved} close=${() => setOpen(false)} />`;
  // Its place is kept while the graph loads, so the switch beside it does not move.
  return html`<button type="button" ref=${button} class="hide-after-label" style=${hours ? undefined : { visibility: 'hidden' }}
    title="Change when a session at rest leaves the graph" onClick=${() => setOpen(true)}>Hide after ${hours ?? 24} h</button>`;
}

function Field({ hours, saved, close }) {
  const { saving, error, submit, field } = useNumberSetting(async (hours) => {
    const { ok, body } = await api('/api/graph/hide-after', { hours });
    if (!ok) return body.error || 'The setting could not be saved.';
    saved(hours);
    close();
  });
  useLayoutEffect(() => { field.ref.current.select(); }, []);
  return html`<div class="hide-after" role="group" aria-label="Hide sessions at rest"
    onKeyDown=${(event) => { if (event.key === 'Escape' && !saving) { event.preventDefault(); close(); } }}>
    <label>Hide after <input ...${field} min="1" max="720" required inputmode="numeric" aria-label="Hours without a message" defaultValue=${hours} readOnly=${saving} /> h</label>
    <button type="button" class="primary" disabled=${saving} onClick=${submit}>Save</button>
    <button type="button" class="ghost" disabled=${saving} onClick=${close}>Cancel</button>
    ${error ? html`<p class="error" role="alert">${error}</p>` : html`<p class="quiet">Working, asking, stopped and a project’s two newest stay.</p>`}
  </div>`;
}
