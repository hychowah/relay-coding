// Worktree changes belong to the browser, independent of whether a conversation is selected.
import { html } from './ui.js';

export function Changes({ changes, error, open }) {
  return html`<div class="change-list"><h2>Changes against HEAD</h2>
    ${error && html`<p class="error">${error}</p>`}
    ${!changes.length && !error && html`<p class="quiet">No uncommitted changes.</p>`}
    ${changes.map((change) => html`<button type="button" onClick=${() => open(change.file, undefined, 'diff')}>
      <span class="file-status">${change.status === 'untracked' ? 'U' : change.status[0].toUpperCase()}</span><code>${change.file}</code><span class="spacer"></span>
      <span class="counts">+${change.added} −${change.removed}</span></button>`)}</div>`;
}
