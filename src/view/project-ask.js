// Bringing another project into a session's change: the card in the graph and the message box's Ask a project draw the
// same ask here, with the messages it sends. The server decides how far an ask is and what can be pressed (`offers`,
// src/project-asks.ts); this words it, and sends only on a press.
import { api, html, pathOf, time, useEffect, useRef, useState } from './ui.js';
import { nobodyFor, messageFor, postMessage } from './composer-send.js';
import { dropText, uuid } from './drafts.js';
import { compose, messageOf } from './mentions.js';
import { recordActivity } from './bridge.js';

const quoted = (text) => text.split('\n').map((line) => `> ${line}`).join('\n');
const tokenOf = (name) => `@${name.slice(0, 80)}`;
const addressOf = (key) => { const [agent, id] = key.split(':'); return { agent, id }; };
const other = ({ project, named }) => project?.name ?? named;

/** The messages of an ask, whole and in the user's own person, because they go as the user's: to the other project's orchestrator, to the asking session, and the one that keeps the change at home. */
const TEXTS = {
  ask: (ask, session) => compose(`I approve one change session in ${other(ask)} for this request from a session in ${ask.from}:

${quoted(ask.why)}

This approves starting that one session and nothing else: no merge, push, deploy or permission mode. Work out the details with ${session.instead?.to ? `the orchestrator of ${ask.from}, because the asking session cannot go on` : 'the asking session'}.`,
  [{ token: tokenOf((session.instead?.to ?? session).title || 'The asking session'), ...(session.instead?.to ?? session).conversation, workspace: ask.from }]),
  tell: (ask) => compose(`I asked the orchestrator of ${other(ask)} to start one change session for this request:

${quoted(ask.why)}

Work out the details with that orchestrator. If your status has needsProject for this, take it out.`,
  [{ token: tokenOf(`${other(ask)} orchestrator`), ...addressOf(ask.holder), workspace: other(ask) }]),
  keep: (ask) => `Keep this change in ${ask.from}. Do not ask ${other(ask)} for a change. Take needsProject out of your status and go on in ${ask.from}.`,
};

/** The same as who gets it reads it. The asking session's own go to its project's orchestrator where that session cannot get them. */
const textOf = (step, ask, session) => step === 'ask' ? TEXTS.ask(ask, session) : messageFor(session, TEXTS[step](ask, session), session.instead);

/** Sends the message of `step`. Answers the API's outcome; `ask` in its body says where the ask is then. */
const post = (ask, session, step) => postMessage(step === 'ask' ? ask.orchestrator : session, { text: textOf(step, ask, session), requestId: uuid(),
  projectAsk: { id: ask.id, rev: ask.rev, step, session: `${session.conversation.agent}:${session.conversation.id}`, ...(ask.begins && step === 'ask' ? { own: ask.begins } : {}) } }, [], step === 'ask' ? undefined : session.instead);
/** The orchestrator has the user's own words, so they leave the message box they came from, whether or not it shows. */
function took(ask, session) {
  const path = pathOf(session);
  if (ask.own) dropText(path, (text) => messageOf(path, text).trim() === ask.why);
}
/**
 * The user's Ask: the orchestrator first, and the asking session only once that has the message. It goes on when its card
 * closes. `had` hears at once when the orchestrator has it, because the second message may take long.
 */
async function askBoth(ask, session, had) {
  const first = await post(ask, session, 'ask'), now = first.body.ask;
  // One that waits in Antigravity's queue is not there yet.
  if (!first.ok || now?.step !== 'tell') return first;
  const second = now.how === 'open' ? post({ ...ask, rev: now.rev }, session, 'tell') : first;
  had();
  return second;
}

const PROBLEMS = {
  unknown: ({ named }) => `The app knows no project called “${named}”, so there is nobody to ask.`,
  several: ({ named }) => `More than one project is called “${named}”, so the app cannot tell which to ask.`,
  own: ({ named }) => `“${named}” is this session’s own project, so there is nobody else to ask.`,
  'no-orchestrator': (ask) => `${other(ask)} has no orchestrator to ask. Start one first, then ask here.`,
  'no-session': (ask) => `The session of ${other(ask)}’s orchestrator was not found on this computer, or can no longer get messages.`,
};
/** Where the ask stands, in words. */
function standing(ask, name) {
  const { step, how, problem, askedBefore } = ask, lead = `${other(ask)}’s orchestrator`, to = step === 'ask' ? lead : name;
  if (how === 'sending') return `The message to ${to} is on its way.`;
  if (how === 'queued') return `The message to ${to} waits in its queue.${step === 'ask' ? ` Once it is there, you can tell ${name}.` : ''}`;
  if (how === 'unconfirmed') return `Nobody can say whether the message to ${to} arrived. Look in its chat before you choose.${step === 'ask' ? ` ${name} was not told.` : ''}`;
  if (step === 'tell') return how === 'refused' ? `${lead} has your request, but ${name} was not told.` : `${lead} has your request. ${name} does not know yet.`;
  if (problem) return PROBLEMS[problem](ask);
  if (how === 'refused') return step === 'ask' ? `${lead} was not asked, and ${name} was not told.` : `${name} was not told.`;
  return askedBefore ? `You already asked ${other(ask)} for this session ${time(askedBefore)}.${ask.own ? ' The same words do not go again.' : ''}` : '';
}

/**
 * One ask of `session`. `asked` hears, once a press shows it, that the orchestrator has the request; `reload` reads
 * where it stands again after each press. An ask that is over leaves with the next reading. `hold(words, run)` makes a
 * message wait in which the user can undo it (held-press.js), and `settled` hears that they said how one ended; a card
 * that has them has a Dismiss of its own too.
 */
export function ProjectAsk({ ask, session, app, reload, asked, hold, settled }) {
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  useEffect(() => setError(''), [ask.rev, ask.why]);
  const to = session.instead?.to, name = to?.title || session.title || 'this session', project = other(ask), { offers, orchestrator } = ask;
  const had = () => { took(ask, session); asked?.(); };
  /** Answers why nothing was done. What the server keeps says how a message ended; without that, nothing was sent, or the answer was lost. */
  const run = async (work) => {
    const { ok, body, unanswered } = await work();
    await reload();
    if (body.ask) return ok || !hold ? '' : 'It did not go through. Below is where your request stands.';
    return ok ? '' : body.askedBefore ? `You asked ${project} in these words ${time(body.askedBefore)}. Nothing was sent. You can ask in other words.`
      : unanswered ? 'The app did not answer. If this still offers to send, nothing was sent.' : body.error || 'The app did not take it.';
  };
  const press = async (action, work) => {
    setBusy(action);
    setError('');
    const failed = await run(work);
    if (!here.current) return;
    setError(failed);
    setBusy('');
  };
  const send = (action, label, work) => hold ? hold(label, () => run(work)) : press(action, work);
  const settle = (action) => press(action, async () => {
    recordActivity('project.ask', { phase: 'started', target: action });
    const outcome = await api(`${pathOf(session)}/asks`, { id: ask.id, rev: ask.rev, action });
    recordActivity('project.ask', outcome.ok ? { phase: 'succeeded', target: action } : { phase: 'failed', target: action, code: outcome.unanswered ? 'network-error' : 'request-failed' });
    if (outcome.ok) settled?.();
    if (outcome.ok && (ask.step === 'tell' || (ask.step === 'ask' && action === 'arrived'))) had();
    return outcome;
  });
  // Who got a message that already went, whoever would get the next one.
  const went = !ask.toldTo ? session.title || 'this session' : to && ask.toldTo === `${to.conversation.agent}:${to.conversation.id}` ? to.title : `the session that led ${ask.from} then`;
  const words = standing(ask, ask.step !== 'ask' && ['sending', 'queued', 'unconfirmed'].includes(ask.how) ? went : name), can = (offer) => offers.includes(offer);
  const button = (offer, label, work, primary) => can(offer) && html`<button type="button" key=${offer} class=${primary ? 'primary' : ''} disabled=${!!busy} onClick=${() => work(label)}>${busy === offer ? 'Sending…' : label}</button>`;
  const receives = (label, step) => html`<div class="receives"><span>${label}</span><pre>${textOf(step, ask, session)}</pre></div>`;
  const doubtful = ask.how === 'unconfirmed' && (ask.step === 'ask' ? ask.holder && addressOf(ask.holder) : ask.toldTo ? addressOf(ask.toldTo) : session.conversation);
  const texts = offers.some((offer) => TEXTS[offer]) && html`<div class="ask-texts">${can('ask') && html`${receives(`Ask ${project} sends its orchestrator:`, 'ask')}${receives(to ? `Then ${name}:` : 'Then this session:', 'tell')}`}
    ${can('tell') && receives(to ? `${name} receives:` : 'This session receives:', 'tell')}
    ${can('keep') && receives(`Keep it in ${ask.from} sends ${to ? name : 'this session'}:`, 'keep')}</div>`;
  // A phone has the messages folded, so that the buttons stay beside the request.
  return html`<p class="asked">${ask.why}</p>
    ${!app.phone && texts}
    <div class="ask-foot">
    ${to && offers.some((offer) => TEXTS[offer]) && html`<p>“${session.title || 'Untitled session'}” cannot go on, so ${name} gets the messages for it.</p>`}
    ${session.instead && !to && html`<p class="quiet">${nobodyFor(session.instead)}</p>`}
    ${words && html`<p role="status">${words}</p>`}
    ${ask.reason && html`<p class=${ask.how === 'refused' ? 'error' : 'quiet'}>${ask.reason}.</p>`}
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${offers.length > 0 && html`<div class="actions" key="actions">
      ${button('ask', `Ask ${project}`, (label) => send('ask', label, () => askBoth(ask, session, had)), true)}
      ${ask.problem === 'no-orchestrator' && ask.project && html`<button type="button" class="primary" disabled=${!!busy} title="Opens its settings. Nothing starts yet." onClick=${() => app.pick({ kind: 'project', key: ask.project.key, name: ask.project.name })}>Start orchestrator</button>`}
      ${button('tell', ask.how === 'refused' ? 'Send it again' : to ? `Tell ${name}` : 'Tell this session', (label) => send('tell', label, () => { const going = post(ask, session, 'tell'); had(); return going; }), true)}
      ${button('keep', `Keep it in ${ask.from}`, (label) => send('keep', label, () => post(ask, session, 'keep')))}
      ${doubtful && html`<button type="button" disabled=${!!busy} onClick=${() => app.pick({ kind: 'session', tab: 'chat' }, doubtful)}>Open its chat</button>`}
      ${button('arrived', 'It arrived', () => settle('arrived'))}
      ${button('missed', 'It did not arrive', () => settle('missed'))}
      ${!hold && button('dismiss', 'Dismiss', () => settle('dismiss'))}</div>`}</div>
    ${app.phone && texts && html`${can('ask') && html`<p class="quiet">Ask ${project} lets ${to ? name : 'this session'} talk to that orchestrator, and lets the orchestrator start one session for it.</p>`}
      <details class="ask-sends"><summary>What the app sends</summary>${texts}</details>`}`;
}

/**
 * The message box's Ask a project: the projects to ask, and the ask of the one chosen with `text`, what the user
 * wrote. An ask of this session that is not over stands first.
 */
export function AskAProject({ session, text, app }) {
  const [choices, setChoices] = useState(null), [error, setError] = useState(''), [chosen, setChosen] = useState(null), shown = useRef(true);
  const load = async () => {
    const { ok, body } = await api(`${pathOf(session)}/asks`);
    if (!shown.current) return;
    if (ok) {
      setChoices(body);
      // From here on it is one of `asks`, until it is over.
      setChosen((current) => current && body.asks.some(({ id }) => id === current.id) ? null : current);
    }
    setError(ok ? '' : body.error || 'The projects could not be read.');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, []);
  // A message on its way ends without this panel, as when Antigravity's queue delivers it.
  const moving = !!choices?.asks.some(({ offers }) => !offers.length);
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => { if (!document.hidden) load(); }, 3_000);
    return () => clearInterval(timer);
  }, [moving]);
  const reload = () => Promise.all([load(), app.refresh(), app.reloadBar()]);
  const why = text.trim(), asks = choices?.asks ?? [], picked = chosen && choices?.projects.find(({ path }) => path === chosen.path);
  const fresh = picked && !asks.some((ask) => ask.project?.key === picked.project.key) && { ...picked, id: chosen.id, why, begins: { project: picked.path, why } };
  const ready = fresh && (fresh.problem || (why && why.length <= choices.whyLength));
  return html`<div class="ask-project" role="group" aria-label="Ask a project">
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${!choices && !error && html`<p class="quiet" role="status">Reading the projects…</p>`}
    ${choices && html`<div class="ask-choices"><span>Ask the orchestrator of</span>${choices.projects.length ? choices.projects.map(({ path, project: { name } }) => html`<button type="button" key=${path} title=${path}
      aria-pressed=${chosen?.path === path} onClick=${() => setChosen({ path, id: uuid() })}>${name}</button>`) : html`<span class="quiet">No other project here.</span>`}</div>`}
    ${fresh && !ready && html`<p class="quiet">${why ? `Shorten your message to ${choices.whyLength.toLocaleString('en')} characters to ask with it.` : `Write below what ${picked.project.name} should change.`}</p>`}
    ${[...asks, ...ready ? [fresh] : []].map((ask) => html`<div class="waiting-card" key=${ask.id}><${ProjectAsk} ask=${ask} session=${session} app=${app} reload=${reload} asked=${() => { setChosen((current) => current?.id === ask.id ? null : current); load(); }} /></div>`)}
  </div>`;
}
