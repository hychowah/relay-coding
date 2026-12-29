// While you were away: where the user left off and what their sessions did meanwhile, around the cards of what still
// waits for them, in the You panel (session-overlay.js). The server says what happened (`Graph.away`); the words are here.
import { api, html, time } from './ui.js';

export const awayTitle = 'While you were away';

const DID = {
  asked: 'asked you something',
  merged: 'was merged',
  stopped: 'stopped with work left',
  undelivered: 'could not deliver a message',
  findings: 'got review findings to fix',
  'handed-back': 'was handed back for review',
  started: 'started',
  active: 'had new activity',
};
const WAS = { asking: 'It was waiting for your answer.', working: 'It was working.', resting: 'It had finished its turn.' };

const Title = ({ of: { conversation, title }, app }) => html`<button type="button" class="link" onClick=${() => app.pick({ kind: 'session', tab: 'summary' }, conversation)}>${title}</button>`;

/** What stands above the waiting cards: the session the user was at, and the cards' heading. */
export function AwayLeft({ graph: { away: { left }, waiting, incomplete }, app }) {
  return html`${left && html`<section class="away-left"><h3>Where you left off</h3>
      <p>You were at <${Title} of=${left} app=${app} /> in ${left.projectName}. ${WAS[left.was] ?? ''}</p></section>`}
    <section class="away-waiting"><h3>Still waiting for you</h3>
      ${incomplete ? html`<p class="quiet">The mailbox could not be read just now, so this may not be all.</p>` : !waiting.length && html`<p class="quiet">Nothing is waiting for you.</p>`}</section>`;
}

/** What stands under the cards. */
export function AwayChanges({ away: { changed, more }, app }) {
  return html`<section class="away-changes"><h3>What changed</h3>
    ${changed.length ? html`<ul>${changed.map((change) => html`<li key=${change.conversation.id}><span><${Title} of=${change} app=${app} /> ${DID[change.kind]}.</span>
        <small>${change.projectName} · ${time(change.at)}</small></li>`)}</ul>` : html`<p class="quiet">Nothing changed.</p>`}
    ${more && html`<p class="quiet">And ${more} more ${more === 1 ? 'session' : 'sessions'}.</p>`}</section>`;
}

/** The way to the recap from You. Once read there, it opens by itself nowhere. */
export const RecapLink = ({ away: { id, from, to }, app }) => html`<button type="button" class="away-recap" onClick=${() => { api('/api/graph/away', { id }); app.pick({ kind: 'you', away: true }); }}>
  <strong>${awayTitle}</strong><small>${time(from)} to ${time(to)}</small></button>`;
