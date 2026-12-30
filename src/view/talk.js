// What the user asks the page assistant, in You (session-overlay.js): the box, the conversation the server keeps
// (src/assistant-talk.ts), and on a phone the steps through an answer on the graph. The numbers on the graph are
// graph.js's. All of an answer is drawn as text, and a message it offers goes only on the user's press, with Undo.
import { api, html, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { keepForReload, takeReloadValue, useReloadState } from './refresh.js';
import { holdPress, useHeld } from './held-press.js';
import { nobodyFor, lineFor, messageFor, postMessage } from './composer-send.js';
import { sendError, uuid } from './drafts.js';

const ANY = ['What should I do first?', 'Who waits for whom?'], ONE = ['What is left to do?', 'Write a message that gets it going'];
const GONE = 'A session that left the graph';
const edits = new Map(takeReloadValue('talk-edits', () => [])); // by question: the message as the user changed it
keepForReload('talk-edits', () => [...edits]);
const asks = (id) => `asked:${id}`; // as the server's message route knows it

/** The conversation as last read, while `on`; `stamp` changes with the graph's answer and the assistant. */
export function useTalk(on, stamp) {
  const [state, setState] = useState(null), newest = useRef(0);
  const load = async () => { const mine = ++newest.current, { ok, body } = await api('/api/assistant'); if (mine === newest.current) setState((now) => ok ? body : now ?? { talk: [], failure: body.error || 'The conversation could not be read.' }); };
  useEffect(() => { if (on) load(); else setState(null); return () => { newest.current++; }; }, [on, stamp]);
  return { state, load, busy: !!state?.talk.some(({ state }) => ['waits', 'asked'].includes(state)) };
}

/** The box at the foot of You. `about`: the one session it asks about, by key. */
export function AskBox({ about, busy, sessions, app, load, focus }) {
  const [text, setText] = useReloadState('ask-box', () => ''), [sending, setSending] = useState(false), [error, setError] = useState(''), field = useRef(null);
  const name = about && (sessions.get(about)?.name ?? GONE), off = busy || sending;
  useEffect(() => { if (focus && !app.phone) field.current.focus(); }, [focus, about]);
  const ask = async (question, typed) => {
    if (off || !question.trim()) return;
    setSending(true);
    setError('');
    const { ok, body } = await api('/api/assistant/ask', { question, ...(about ? { about } : {}) });
    setSending(false);
    if (!ok) { setError(body.error || 'The question was not sent. Try again.'); return; }
    if (typed) setText((now) => now === question ? '' : now);
    if (focus) load(); else app.pick({ kind: 'you', ask: true });
  };
  const onKeyDown = (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !app.phone) { event.preventDefault(); ask(text, true); } };
  return html`<div class="ask-box">
    ${focus && html`<div class="ask-ideas">${(about ? ONE : ANY).map((idea) => html`<button type="button" disabled=${off} onClick=${() => ask(idea)}>${idea}</button>`)}</div>`}
    <div class="composer">
      ${about && html`<p class="ask-about"><span title=${name}>About ${name}</span><button type="button" class="ghost" onClick=${() => app.pick({ kind: 'you', ask: true })}>Ask about all</button></p>`}
      <textarea ref=${field} rows="1" maxlength="2000" value=${text} aria-label="Question" placeholder=${about ? 'Ask about this session' : 'Ask about your sessions'} onInput=${(event) => setText(event.target.value)} onKeyDown=${onKeyDown}></textarea>
      <div class="composer-row"><span class="quiet">Assistant, only reads</span><span class="spacer"></span>
        <button type="button" class="primary" disabled=${off || !text.trim()} onClick=${() => ask(text, true)}>Ask</button></div>
    </div>
    ${error && html`<p class="error" role="status">${error}</p>`}</div>`;
}

/** The conversation, oldest first. `shown` is the id of the question whose answer the graph has numbers for, and `show` changes that: by itself to the newest answer. */
export function Talk({ talk: { state }, shown, show, sessions, count, app }) {
  const end = useRef(null), turns = state?.talk ?? [], last = turns.at(-1), newest = turns.findLast(({ answer }) => answer);
  useLayoutEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [last?.id, last?.state]);
  useEffect(() => { if (state) show(newest?.id); }, [newest?.id, !!state]);
  const pending = ['waits', 'asked'].includes(last?.state);
  return html`<div class="overlay-body talk">
    <button type="button" class="talk-decisions" onClick=${() => app.pick({ kind: 'you' })}>${count === undefined ? 'For you' : count ? html`<b>${count}</b> ${count === 1 ? 'decision' : 'decisions'} for you` : 'Nothing needs you'}<span class="chevron" aria-hidden="true"></span></button>
    ${state?.failure && html`<p class="error" role="status">${state.failure}</p>`}
    ${state && !state.failure && !state.on && html`<p class="quiet">The assistant is paused. Turn it on in For you to ask something.</p>`}
    ${state?.on && !turns.length && html`<p class="quiet">Ask anything about your sessions. The assistant reads what they wrote and what it noted of them.</p>`}
    ${turns.map((turn) => html`<${Turn} key=${turn.id} turn=${turn} checking=${state.checking} stuck=${!!state.problem} shown=${turn.id === shown} show=${() => show(turn.id)} sessions=${sessions} app=${app} />`)}
    ${pending && state.problem && html`<p class="error" role="status">${state.problem.text}${/[.?!]$/.test(state.problem.text) ? '' : '.'}</p>`}
    <div ref=${end}></div></div>`;
}

function Turn({ turn: { id, at, question, about, state, answer, failed, sent, went }, checking, stuck, shown, show, sessions, app }) {
  const nameOf = (key) => sessions.get(key)?.name ?? GONE;
  const see = (key) => app.pick({ kind: 'session', tab: 'summary' }, sessions.get(key).session.conversation);
  return html`<article class="turn" aria-label=${question}>
    <p class="asked" title=${time(at)}>${about && html`<small>About ${nameOf(about)}</small>`}${question}</p>
    ${state === 'waits' && html`<p class="quiet" role="status">${checking ? 'It finishes a check first. Your question goes right after it.' : stuck ? 'Your question goes when the assistant runs again. Look under For you.' : 'Your question goes in a moment.'}</p>`}
    ${state === 'asked' && html`<p class="quiet" role="status">Reading what your sessions wrote…</p>`}
    ${state === 'lost' && html`<p class="error">No answer came. Ask again if you still need it.</p>`}
    ${failed && html`<p class="error">${failed}.</p>`}
    ${answer && html`<div role="status"><p class="lead">${answer.lead}</p></div>
      ${answer.points.length > 0 && html`<ol class="points">${answer.points.map(({ text, session, at }, index) => html`<li><span class="point-number" aria-hidden="true">${index + 1}</span><div><p>${text}</p>
        ${sessions.has(session) ? html`<button type="button" class="link" onClick=${() => see(session)}>${nameOf(session)}, ${time(at)}</button>` : html`<small>${GONE}, ${time(at)}</small>`}</div></li>`)}</ol>
        ${(app.phone || !shown) && html`<div class="actions"><button type="button" onClick=${() => { show(); if (app.phone) app.pick({ kind: 'you', ask: true, shows: 0 }); }}>Show on the graph</button></div>`}`}
      ${answer.message && html`<${Offer} id=${id} message=${answer.message} sent=${sent} went=${went} to=${sessions.get(answer.message.session)} app=${app} />`}`}
  </article>`;
}

/** The message it wrote for a session, which the user may change, send or leave. */
function Offer({ id, message, sent, went, to, app }) {
  const [text, setText] = useState(edits.get(id) ?? message.text), [busy, setBusy] = useState(false), [error, setError] = useState(''), { held } = useHeld(), instead = to?.session.instead, lead = instead?.to, own = to?.name ?? GONE, name = sent && sent !== 'dropped' ? went ?? own : lead?.title ?? own;
  if (sent) return html`<p class="quiet" role="status">${{ sending: `Sending the message to ${name}…`, sent: `Sent to ${name}.`, dropped: 'You discarded the message it wrote.', unknown: `It is not known whether the message reached ${name}. Look in its chat before you write again.` }[sent]}</p>`;
  if (held.some((press) => press.id === asks(id))) return html`<p class="quiet">The message goes to ${name} in a moment.</p>`;
  const send = () => holdPress({ id: asks(id), words: text.length > 80 ? `${text.slice(0, 79)}…` : text, to: name, session: message.session, run: async () => {
    const outcome = await postMessage(to.session, { text: messageFor(to.session, text, instead), requestId: uuid(), decision: asks(id) }, [], instead);
    await app.reloadBar();
    return outcome.ok ? '' : sendError(outcome);
  } });
  const discard = async () => {
    setBusy(true);
    const { ok, body } = await api('/api/assistant/discard', { id });
    setBusy(false);
    setError(ok ? '' : body.error || 'This could not be saved.');
  };
  return html`<div class="waiting-card offer" role="group" aria-label=${`Message to ${name}`}><p>Message to <strong>${name}</strong></p>
    <textarea rows="4" aria-label=${`Message to ${name}`} value=${text} onInput=${(event) => { edits.set(id, event.target.value); setText(event.target.value); }}></textarea>
    <div class="actions">${!(instead && !lead) && html`<button type="button" class="primary" disabled=${busy || !to || !text.trim()} onClick=${send}>Send</button>`}<button type="button" disabled=${busy} onClick=${discard}>Discard</button></div>
    ${lead && html`<p class="receives">“${to.name}” cannot go on, so ${name} gets this message, under this line: “${lineFor(to.session)}”</p>`}
    <p class="quiet">${instead && !lead ? nobodyFor(instead) : to ? 'Nothing goes before you press Send. Then you have 5 seconds to undo it.' : 'This session left the graph, so the message cannot go from here.'}</p>
    ${error && html`<p class="error" role="status">${error}</p>`}</div>`;
}

/** The numbers an answer puts on the graph, by session. */
export const marksOf = (points) => {
  const marks = new Map();
  points.forEach(({ about }, index) => { for (const key of about) marks.set(key, [...marks.get(key) ?? [], index + 1]); });
  return marks;
};

/** On a phone, one point of the answer under the graph that shows its sessions. */
export function TalkSteps({ points, at, app }) {
  const { text, about } = points[at], go = (to) => app.pick({ kind: 'you', ask: true, shows: to }), box = useRef(null);
  useLayoutEffect(() => {
    const places = [...box.current.parentElement.querySelectorAll('[data-place]')];
    places.find(({ dataset }) => about.includes(dataset.place))?.scrollIntoView({ block: 'center' });
  }, [at]);
  return html`<section class="talk-steps" ref=${box} role="region" aria-label="The answer on the graph">
    <div role="status"><p><span class="point-number">${at + 1}</span>${text}</p></div>
    <div><button type="button" class="link" onClick=${() => app.pick({ kind: 'you', ask: true })}>Back to the answer</button><span class="quiet">${at + 1} of ${points.length}</span>
      <button type="button" aria-label="Previous point" disabled=${!at} onClick=${() => go(at - 1)}>‹</button><button type="button" aria-label="Next point" disabled=${at === points.length - 1} onClick=${() => go(at + 1)}>›</button></div></section>`;
}
