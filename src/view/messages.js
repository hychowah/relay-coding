// Messages between sessions, as the coding mailbox recorded them: their words, and the list the panel's views show.
import { api, duration, html, time, useEffect, useState } from './ui.js';

export const KIND_LABELS = { request: 'Request', brief: 'Brief', 'hand-back': 'Hand-back', findings: 'Findings', question: 'Question',
  answer: 'Answer', wait: 'Wait', merged: 'Merged', note: 'Note' };
const DELIVERY = { failed: 'Not delivered', unconfirmed: 'Delivery not confirmed. It may have arrived.', waiting: 'Waiting for the project’s next orchestrator', sending: 'Sending' };
/** Whether a message that should have arrived did not. A `wait` counts all the same (session-graph.ts). */
export const wasLost = ({ delivery, kind }) => delivery === 'failed' && kind !== 'wait';
export const deliveryNote = ({ kind, delivery, reason }) => delivery === 'accepted' ? '' : delivery === 'failed' && kind === 'wait' ? 'Recorded. The session was not woken for it.' : `${DELIVERY[delivery]}${reason ? `: ${reason}` : ''}`;

/** The newest messages among `sides`, oldest first, read again with each `stamp`. `onCount` hears how many show. */
export function MessageList({ sides, names, stamp, onCount }) {
  const [messages, setMessages] = useState(null), [error, setError] = useState('');
  const query = new URLSearchParams(sides.map((side) => ['side', side])).toString();
  useEffect(() => {
    let shown = true;
    api(`/api/graph/messages?${query}`).then(({ ok, body }) => {
      if (!shown) return;
      if (ok) { setMessages(body.messages); onCount?.(body.messages.length); }
      setError(ok ? '' : body.error || 'The messages could not be read.');
    });
    return () => { shown = false; };
  }, [stamp, query]);
  return html`${error && html`<p class="error" role="status">${error}</p>`}
    ${!messages && !error && html`<p class="quiet" role="status">Loading the messages…</p>`}
    ${messages?.length === 0 && html`<p class="quiet">None yet.</p>`}
    ${messages?.map((message) => html`<article class="mail" key=${message.id}><header><strong>${KIND_LABELS[message.kind]}</strong><span>from ${names.get(message.from) ?? 'a session'}</span><time>${time(message.at)}</time></header>
      <p>${message.text}</p>${message.replyDue && html`<p class="quiet">Waiting for a reply for ${duration(Math.max(0, Date.now() - message.at))}</p>`}
      ${deliveryNote(message) && html`<p class=${wasLost(message) ? 'error' : 'quiet'}>${deliveryNote(message)}</p>`}</article>`)}`;
}
