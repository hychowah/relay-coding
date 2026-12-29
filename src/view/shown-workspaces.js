// Which workspaces the graph shows, in its header: the label says how many are hidden and what waits for the user there,
// and opens the list to change it. What hiding takes away is decided by the server (src/session-graph.ts).
import { api, html, useEffect, useLayoutEffect, useRef, useState } from './ui.js';

/** The label's words, from the graph's `workspaces`: "All workspaces", "2 hidden" and how much waits there. */
export function hiddenWords(workspaces) {
  const hidden = workspaces.filter((workspace) => workspace.hidden), waiting = hidden.reduce((sum, workspace) => sum + (workspace.waiting ?? 0), 0);
  return { hidden: hidden.length ? `${hidden.length} hidden` : 'All workspaces', waiting: waiting ? `${waiting} waiting` : '' };
}

/**
 * `graph`: the last reading, or nothing before that. `saved(project, hidden)` follows a change and answers once the
 * graph was read again. On a phone the graph's other setting comes as `children` and shows above the list, and `note`
 * names it under the label, unless something waits: that comes first, and a wider label would push the graph down.
 */
export function ShownWorkspaces({ graph, saved, note, children }) {
  const [open, setOpen] = useState(false), box = useRef(null), button = useRef(null), wasOpen = useRef(false);
  // What the user pressed, until a reading begun after its save shows it: an earlier one must not turn it back. It is
  // kept here, because a save can outlast the list.
  const [pressed, setPressed] = useState(new Map()), [error, setError] = useState(''), sending = useRef(Promise.resolve());
  const change = (project, hidden) => {
    const press = { hidden };
    setPressed((all) => new Map(all).set(project, press));
    setError('');
    // One after another, so the last press on a workspace is the one that stays.
    sending.current = sending.current.then(async () => {
      const { ok, body } = await api('/api/graph/hidden', { project, hidden });
      if (!ok) setError(body.error || 'The setting could not be saved.');
      const read = ok && saved(project, hidden);
      const settle = () => setPressed((all) => { if (all.get(project) !== press) return all; const left = new Map(all); left.delete(project); return left; });
      if (read) read.then(settle); else settle();
    });
  };
  const close = () => { setOpen(false); setError(''); };
  useEffect(() => {
    if (!open && !error) return;
    // A press outside closes the list, or the error of a save that outlasted it, and still does its own job.
    const outside = (event) => { if (!box.current.contains(event.target)) close(); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open, !!error]);
  // The list takes the keyboard from the label, and gives it back unless the keyboard left the list by itself.
  useLayoutEffect(() => {
    if (open) box.current.querySelector('input[type=checkbox]')?.focus({ preventScroll: true });
    else if (wasOpen.current && [null, document.body].includes(document.activeElement)) button.current.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  const { hidden, waiting } = hiddenWords(graph?.workspaces ?? []);
  // Its place is kept while the graph loads, so the switch beside it does not move.
  return html`<div class="shown-workspaces" ref=${box} style=${graph ? undefined : { visibility: 'hidden' }}
    onKeyDown=${(event) => { if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close(); } }}
    onfocusout=${(event) => { if (open && event.relatedTarget && !box.current.contains(event.relatedTarget)) { wasOpen.current = false; close(); } }}>
    <button type="button" ref=${button} class="shown-workspaces-label" aria-expanded=${open} title="Choose which workspaces the graph shows" onClick=${() => { setError(''); setOpen(!open); }}>
      ${hidden}${note ? html` <small>${waiting ? html`<strong>${waiting}</strong>` : note}</small>` : waiting && html`, <strong>${waiting}</strong>`}</button>
    ${open && html`<${List} graph=${graph} pressed=${pressed} change=${change} error=${error}>${children}</${List}>`}
    ${!open && error && html`<div class="shown-list"><p class="error" role="alert">${error}</p></div>`}
  </div>`;
}

// It takes the keyboard after a press between its rows, so Escape still reaches it.
function List({ graph, pressed, change, error, children }) {
  const rows = useRef([]);
  // While the list is open its rows keep their places, and one that leaves the graph with its press stays to press again.
  const now = new Map(graph.workspaces.map((workspace) => [workspace.project, workspace]));
  rows.current = [...rows.current.map(({ project, name }) => now.get(project) ?? { project, name }),
    ...graph.workspaces.filter(({ project }) => !rows.current.some((row) => row.project === project))];
  const repeated = (name) => rows.current.filter((row) => row.name === name).length > 1;
  return html`<div class="shown-list" role="group" aria-label="Workspaces in the graph" tabindex="-1">
    ${children}
    <p class="quiet">The graph shows the checked workspaces. Work in the others goes on.</p>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    ${graph.incomplete && rows.current.some(({ hidden }) => hidden) && html`<p class="quiet">The mailbox could not be read just now, so more may wait in the hidden ones.</p>`}
    ${rows.current.map(({ project, name, hidden, waiting }) => {
      const shows = !(pressed.get(project)?.hidden ?? hidden);
      return html`<label key=${project} title=${project} class=${shows ? '' : 'hidden-workspace'}><input type="checkbox" checked=${shows} onChange=${(event) => change(project, !event.target.checked)} />
        <span class="shown-name">${name}${repeated(name) && html`<small>${project}</small>`}</span>${!shows && waiting > 0 && html`<strong>${waiting} waiting</strong>`}</label>`;
    })}
    ${!rows.current.length && html`<p>There is no workspace yet.</p>`}
  </div>`;
}
