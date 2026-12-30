// A feature that sessions of several projects build together: how far each half is, what was decided, which merges first
// and what they said to each other, with one message to all of them (group-message.js).
import { duration, html, useEffect, useState } from './ui.js';
import { nobodyFor, lineFor, messageFor, postMessage } from './composer-send.js';
import { editGroupMessage, nextGroupMessage, onGroupMessage, openGroupMessage, sendGroupMessage, sentTo } from './group-message.js';
import { MessageList } from './messages.js';
import { StageBar, stageLabel } from './change-progress.js';

/** The feature a panel shows. A session that joins makes its key longer, so the panel follows to the larger one. */
export const featureOf = (features, key) => features.find((feature) => feature.key === key)
  ?? features.find((feature) => key.split('|').every((side) => feature.key.split('|').includes(side)));
/** The features `session` builds, by its key in the graph. */
export const featuresWith = (features, session) => features.filter(({ halves }) => halves.some(({ key }) => key === session));

export const listOf = (words) => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
const AWAY = { hidden: 'In a hidden workspace', unknown: 'This app does not find this session' };
export const halfName = (half, sessions) => half.name ?? (half.session ? half.session.title || 'Untitled session' : sessions.get(half.key)?.name) ?? 'A session';

export function SharedFeature({ feature, graph, sessions, stamp, app }) {
  const halves = feature.halves.map((half) => ({ ...half, session: half.session ?? (half.away ? undefined : sessions.get(half.key)?.session), name: halfName(half, sessions) }));
  const here = halves.filter(({ session }) => session), names = new Map(halves.map(({ key, name }) => [key, name]));
  const due = graph.lines.flatMap(({ due }) => due && names.has(due.from) && names.has(due.to) ? [due] : []);
  const decided = here.filter(({ session }) => session.report?.decided.length);
  const first = halves.find(({ key }) => key === feature.first), then = halves.filter((half) => half !== first).map(({ name }) => name);
  const messageAll = here.length > 1 && html`<${MessageAll} members=${feature.key.split('|')} halves=${here} whole=${here.length === halves.length} app=${app} />`;
  return html`<div class="overlay-body">
    <div class="halves">${halves.map(({ key, name, project, session, away }) => session ? html`<button type="button" class="half" key=${key} onClick=${() => app.pick({ kind: 'session', tab: 'summary' }, session.conversation)}>
        <span class="half-place"><span>${project}</span>${session.stage && html`<span>${stageLabel(session.stage)}</span>`}</span><strong>${name}</strong>
        ${session.stage && html`<${StageBar} stage=${session.stage} state=${session.state} bare />`}
        <span>${session.report?.now || session.lastReply || 'It has written no summary yet.'}</span></button>`
      : html`<div class="half" key=${key}><strong>${name}</strong><span class="quiet">${AWAY[away] ?? 'It just left the graph'}</span></div>`)}</div>
    ${due.map(({ from, to, at }) => html`<p class="due" key=${`${from}|${to}`}>${names.get(from)} waits for a reply from ${names.get(to)} for ${duration(Math.max(0, Date.now() - at))}</p>`)}
    <section><h3>Agreed</h3>${decided.map(({ key, name, session }) => html`<div key=${key}><p class="quiet">Decided in ${name}</p>${session.report.decided.map((text) => html`<p>${text}</p>`)}</div>`)}
      ${!decided.length && html`<p class="quiet">No decision is noted yet.</p>`}</section>
    <section><h3>Merge order</h3><p>${feature.first === 'disagree' ? 'The sessions name different ones to merge first. Ask them to agree before either merges.'
      : first ? `${first.name} merges first, then ${listOf(then)}.` : 'No session has said which merges first.'}</p></section>
    <section><h3>Messages between them</h3>${here.length > 1 ? html`<${MessageList} sides=${here.map(({ key }) => key)} names=${names} stamp=${stamp} />` : html`<p class="quiet">Only one of them shows here.</p>`}</section>
    ${!app.phone && messageAll}
  </div>${app.phone && messageAll}`;
}

const conversationOf = ({ session: { conversation } }) => `${conversation.agent}:${conversation.id}`;
const WENT = { sending: 'Sending…', sent: 'Sent', queued: 'Queued' };
/** Who gets the message for a half, where its session cannot: its project's orchestrator, or nobody. */
const Receiver = ({ half: { session, session: { instead } } }) => instead && html`<p class="quiet">${instead.to ? `Cannot go on, so ${instead.to.title} gets it, under this line: “${lineFor(session)}”` : nobodyFor(instead)}</p>`;
/** `members`: the conversations of the whole feature, also those that do not show; `halves`: those that get the message. */
function MessageAll({ members, halves, whole, app }) {
  const [message, setMessage] = useState(() => openGroupMessage(members));
  useEffect(() => onGroupMessage((changed) => setMessage((shown) => shown.id === changed.id ? changed : shown)), []);
  const send = async (to) => {
    await sendGroupMessage({ ...message, members }, to.map(conversationOf), (side, { text, requestId }) => {
      const { session } = to.find((half) => conversationOf(half) === side), { instead } = session;
      return postMessage(session, { text: messageFor(session, text, instead), requestId }, [], instead).then((outcome) => ({ ...outcome, ...(instead?.to ? { agent: instead.to.conversation.agent } : {}) }));
    });
    await app.reloadBar();
  };
  // One that nobody can get a message for gets none; whether another gets it stands beside its name before the press.
  const takers = halves.filter(({ session: { instead } }) => !instead || instead.to), moved = halves.some(({ session: { instead } }) => instead);
  const all = moved ? listOf(takers.map((half) => half.session.instead?.to.title ?? half.name)) : !whole ? `the ${halves.length} sessions that show` : halves.length === 2 ? 'both sessions' : `all ${halves.length} sessions`;
  const sending = halves.some((half) => sentTo(message, conversationOf(half))?.how === 'sending');
  const field = (rows, placeholder) => html`<textarea aria-label=${`Message ${all}`} placeholder=${placeholder} rows=${rows} value=${message.text} onInput=${(event) => setMessage(editGroupMessage(message, members, event.target.value))}></textarea>`;
  const button = (label) => html`<button type="button" class="primary" aria-label=${`Send to ${all}`} disabled=${!message.text.trim() || !takers.length} onClick=${() => send(takers)}>${label}</button>`;
  // On a phone it is the panel's box at the bottom. Who gets the message stands beside its button, and once it is sent how it went for each.
  if (app.phone && !message.sent && takers.length) return html`<section class="message-all in-panel">${halves.filter(({ session }) => session.instead).map((half) => html`<div key=${conversationOf(half)}><strong>${half.name}</strong><${Receiver} half=${half} /></div>`)}<div class="composer">
    ${field(1, `Message ${all}`)}
    <div class="composer-row"><span class="quiet">To ${all}</span><span class="spacer"></span>${button('Send')}</div></div></section>`;
  return html`<section class="message-all ${app.phone ? 'in-panel' : ''}"><h3>Message ${all || 'the sessions'}</h3>
    ${message.sent ? html`<p class="said">${message.text}</p>`
      : takers.length > 0 && field(2)}
    <ul>${halves.map((half) => {
      const went = sentTo(message, conversationOf(half)), missing = message.sent && !WENT[went?.how], can = takers.includes(half);
      return html`<li key=${conversationOf(half)}><span><strong>${half.name}</strong> <span class="quiet">${half.project}</span>${!WENT[went?.how] && html`<${Receiver} half=${half} />`}</span>
        ${message.sent && html`<span role="status">${WENT[went?.how] ?? (went ? '' : 'Not sent')}</span>`}
        ${missing && html`${went && html`<p class="error" role="status">${went.error}</p>`}${can && html`<button type="button" onClick=${() => send([half])}>${went ? 'Send again' : 'Send'}</button>`}`}</li>`;
    })}</ul>
    <div class="actions">${message.sent ? html`<button type="button" disabled=${sending} onClick=${() => setMessage(nextGroupMessage(message, members))}>Write another message</button>`
      : takers.length > 0 && button(`Send to ${all}`)}</div>
  </section>`;
}
