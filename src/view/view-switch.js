// The switch between today's screen and the graph of all projects, and the view this browser last chose. Part of the
// main bundle, so it works when the graph cannot load.
import { html } from './ui.js';

const key = 'coding.view';
/** The view the user last chose in this browser. */
export function rememberedView() {
  try { return localStorage.getItem(key) === 'graph' ? 'graph' : 'workspace'; } catch { return 'workspace'; }
}
export function rememberView(view) {
  try { localStorage.setItem(key, view); } catch { /* This page only. */ }
}

/** `waiting`: how much waits for the user in the projects the graph shows, or nothing when it is not known. */
export const ViewSwitch = ({ view, choose, waiting }) => html`<div class="view-switch" role="group" aria-label="View">
  <button type="button" aria-pressed=${view === 'workspace'} onClick=${() => choose('workspace')}>Workspace</button>
  <button type="button" aria-pressed=${view === 'graph'} onClick=${() => choose('graph')}
    title=${waiting ? `${waiting} waiting for you in the graph` : 'All projects, and who waits on whom'}>Graph${waiting ? html` <span class="count">${waiting}</span>` : ''}</button>
</div>`;
