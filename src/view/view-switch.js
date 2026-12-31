// The switch between the Workspace screen and the graph of all projects, and the view this browser last chose. Part of the
// main bundle, so it works when the graph cannot load.
import { html } from './ui.js';
import { leftOf, useHeld } from './held-press.js';

const key = 'coding.view';
/** The view the user last chose in this browser. */
export function rememberedView() {
  try { return localStorage.getItem(key) === 'graph' ? 'graph' : 'workspace'; } catch { return 'workspace'; }
}
export function rememberView(view) {
  try { localStorage.setItem(key, view); } catch { /* This page only. */ }
}

/** `waiting`: the user's list For you, or nothing while it is not known. */
export function ViewSwitch({ view, choose, waiting }) {
  const { held } = useHeld(), left = waiting && leftOf(waiting, held).count; // the number on You, by the same rule
  return html`<div class="view-switch" role="group" aria-label="View">
  <button type="button" aria-pressed=${view === 'workspace'} onClick=${() => choose('workspace')}>Workspace</button>
  <button type="button" aria-pressed=${view === 'graph'} onClick=${() => choose('graph')}
    title=${left ? `${left} for you in the graph` : 'All projects, and who waits on whom'}>Graph${left ? html` <span class="count">${left}</span>` : ''}</button>
</div>`;
}
