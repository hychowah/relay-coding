// A message that a conversation received, in the one look for its sender: the user's own in green as "You", and any other
// as a neutral card that names who wrote it. The server decided the sender (src/senders.ts), and here it is only drawn. A
// message that comes without one is never the user's.
import { AgentMark, html, time, useState } from './ui.js';
import { KIND_LABELS } from './messages.js';

const UNKNOWN = { by: 'unknown' };
const WHY = { script: 'A script started this session, and this message does not say who wrote it.', mixed: 'Several messages came as one, and not all of them are yours.' };

// What each kind of sender shows: a mark, a name, and a few quiet words.
function look(sender, agent, agentName) {
  switch (sender.by) {
    case 'session': return { mark: sender.agent ? html`<${AgentMark} agent=${sender.agent} />` : '↔', name: sender.name, note: sender.agentName };
    case 'script': return { mark: '{ }', name: 'Script', note: `calls itself “${sender.name}”` };
    case 'app': return sender.name ? { mark: '⌂', name: sender.name, note: 'the app that started this session' } : { mark: '⌂', name: 'Coding app', note: 'about the orchestrator role' };
    case 'program': return { mark: html`<${AgentMark} agent=${agent} />`, name: agentName, note: 'notice' };
    default: return { mark: '?', name: 'Sender not known' };
  }
}

/** Who sent a message: the name opens the sender's session where the app found it. */
function From({ sender, agent, agentName, app }) {
  const { mark, name, note } = look(sender, agent, agentName), { conversation, kind } = sender;
  return html`${typeof mark === 'string' ? html`<span class="glyph" aria-hidden="true">${mark}</span>` : mark}
    ${conversation ? html`<button type="button" class="sender-name" title="Open this session" onClick=${() => app.openChat(conversation)}>${name}<span aria-hidden="true"> ›</span></button>` : html`<strong class="sender-name">${name}</strong>`}
    ${note && html`<span class="quiet">${note}</span>`}
    ${kind && kind !== 'note' && html`<span class="chip">${KIND_LABELS[kind]}</span>`}`;
}

// Worked out from the words, so that nothing has to be measured: about what five lines hold on a desktop.
const isLong = (text) => text.length > 600 || text.split('\n').length > 8;

/** The words of a message that is not the user's. Closed, it shows what the sender wrote, a long one cut. Open, it shows the message exactly as sent. */
function Words({ text, words = text }) {
  const [open, setOpen] = useState(false), long = isLong(words);
  return html`<p class=${long && !open ? 'cut' : ''}>${open ? text : words}</p>
    ${(long || words !== text) && html`<button type="button" class="show-message" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? 'Show less' : long ? 'Show the whole message' : 'Show as sent'}</button>`}`;
}

/** A received message of the conversation. `block` is a signed block of docs/api.md. */
export function Received({ block: { text, words, sender = UNKNOWN, at, filenames }, session, app, arrival }) {
  const files = filenames?.map((name) => html`<span class="attached-name" title=${name}>${name}</span>`);
  if (sender.by === 'user') return html`<div class=${`received user${arrival}`}><div class="who"><strong>You</strong><span class="quiet">${time(at)}</span></div>
    ${text && html`<p>${words ?? text}</p>`}${sender.added && html`<div class="added"><strong>Added by the app</strong><p>${sender.added}</p></div>`}${files}</div>`;
  return html`<div class=${`received other by-${sender.by}${arrival}`}><div class="who"><${From} sender=${sender} agent=${session.agent} agentName=${session.agentName} app=${app} /><span class="quiet at">${time(at)}</span></div>
    ${sender.by === 'unknown' && WHY[sender.why] && html`<p class="why">${WHY[sender.why]}</p>`}
    ${text && html`<${Words} text=${text} words=${words} />`}${files}</div>`;
}

/** A message that waits to go into a conversation. The user's own needs no name there. */
export const Waiting = ({ entry: { text, sender = UNKNOWN }, app }) => sender.by === 'user' ? html`<div class="waits"><p>${text}</p></div>`
  : html`<div class="waits"><div class="who"><${From} sender=${sender} app=${app} /></div><${Words} text=${text} /></div>`;
