// What waits for the user, as cards that answer it: a session's question, a prompt or approval, and a session that
// stopped before it finished. Shared by You, Summary and Chat in the graph. An unsent answer is a draft of the card's
// own in drafts.js, so it survives closing the panel, and a retry of a failed send repeats its request.
import { Markdown, api, html, pathOf, since, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { FollowUp, GroupReply, QuestionChoices, postMessage } from './composer.js';
import { PermissionRequest, Step, pendingApprovals, pendingFollowUps } from './conversation.js';
import { closeDraft, editDraft, openDraft, settleSend, startSend } from './drafts.js';

const NO_FILES = [];
/** The one message Continue sends. */
const CONTINUE = 'Please continue from where you stopped. Finish the work that is left, or reply to the session that waits for you.';

/** The message that answers a session's question: it names the question, because the session may have moved on. */
function answerTo({ id, text }, answer) {
  const line = text.replace(/\s+/g, ' ').trim();
  return `Answer to your question “${line.length > 120 ? `${line.slice(0, 119)}…` : line}” (question ID ${id}):\n\n${answer.trim()}`;
}

/** An answer written on a card, kept under `key`. `message` makes what is sent from it; `extra` goes with the request. */
function useAnswer(key, session, app, { message = (text) => text.trim(), extra } = {}) {
  const settle = useRef(null), settled = useRef((...outcome) => settle.current(...outcome)).current;
  const [opened] = useState(() => openDraft(key, undefined, settled));
  const [text, setText] = useState(opened.text), [error, setError] = useState(opened.error);
  const [sending, setSending] = useState(opened.sending), [sent, setSent] = useState(false);
  const latest = useRef(text);
  latest.current = text;
  settle.current = ({ ok, body }, failure) => {
    setSending(false);
    if (ok) { setText(''); setSent(body.status === 'queued' ? 'queued' : 'sent'); }
    setError(ok ? '' : body.staleClaim ? `${body.error} Open the session in Workspace to resume it.` : failure);
  };
  useLayoutEffect(() => () => closeDraft(key, settled, { text: latest.current, files: NO_FILES }), []);
  const edit = (value) => {
    if (sending) return;
    setText(value);
    setError('');
    editDraft(key, { text: value, files: NO_FILES });
  };
  const send = async (own = text) => {
    if (sending || sent || !own.trim()) return;
    setSending(true);
    setError('');
    setText(own); // so closing the card keeps this send's draft, and with it the error and the request a retry repeats
    latest.current = own;
    const whole = message(own), requestId = startSend(key, { text: whole, draft: own, answerTo: extra?.answerTo });
    const outcome = await postMessage(session, { text: whole, requestId, ...extra });
    settleSend(key, outcome, { text: own, message: whole, files: NO_FILES });
    app.reloadBar();
  };
  return { text, edit, send, sending, sent, reopen: () => setSent(false), error, whole: text.trim() ? message(text) : '' };
}

const SENT = { sent: 'Sent.', queued: 'Queued for the session’s next turn.' };
const Outcome = ({ error, sent }) => error ? html`<p class="error" role="status">${error}</p>` : sent ? html`<p class="quiet" role="status">${SENT[sent]}</p>` : '';

// The frame of a card. `where` names the session, and links to it, when the card is not on that session's own panel.
const Card = ({ kind, where, see, when, children }) => html`<article class="waiting-card">
  <header><strong>${kind}</strong>${where && html`<span class="from" title=${where}>from ${where}</span><button type="button" class="link" onClick=${see}>See session</button>`}</header>
  ${when && html`<p class="when">${when}</p>`}
  ${children}
</article>`;

function QuestionCard({ item, session, app, ...frame }) {
  const answer = useAnswer(`question:${item.id}`, session, app, { message: (text) => answerTo(item, text), extra: { mailboxQuestion: item.id } });
  const [dismissing, setDismissing] = useState(false), [failure, setFailure] = useState('');
  const dismiss = async () => {
    setDismissing(true);
    recordActivity('question.dismiss', { phase: 'started', target: 'graph' });
    const { ok, body, unanswered } = await api(`/api/graph/questions/${encodeURIComponent(item.id)}/dismiss`, {});
    recordActivity('question.dismiss', ok ? { phase: 'succeeded', target: 'graph' } : { phase: 'failed', target: 'graph', code: unanswered ? 'network-error' : 'request-failed' });
    setFailure(ok ? '' : body.error || 'The choice could not be saved.');
    await app.reloadBar();
    setDismissing(false);
  };
  // An answer taken back out of the queue leaves the question open again.
  const waited = useRef(false);
  useEffect(() => { if (waited.current && !item.answering) answer.reopen(); waited.current = !!item.answering; }, [item.answering]);
  const later = item.laterMessages, busy = answer.sending || dismissing;
  return html`<${Card} kind=${item.answering ? 'Answer on its way' : 'Question'} ...${frame} when=${`Asked ${time(item.at)}${later ? `, before ${later} newer message${later === 1 ? '' : 's'}` : ''}`}>
    <p class="asked">${item.text}</p>
    ${item.answering ? html`<p class="quiet" role="status">Your answer waits in this session’s queue, or is being sent. To change it, remove it from the queue in Chat.</p>`
      : answer.sent ? '' : html`${item.choices.length > 0 && html`<div class="choices">${item.choices.map((choice) => html`<button type="button" aria-pressed=${answer.text === choice}
        disabled=${busy} onClick=${() => answer.edit(choice)}>${choice}</button>`)}</div>`}
      <textarea rows="2" aria-label="Your answer" placeholder=${item.choices.length ? 'Choose an answer or write your own…' : 'Write your answer…'} value=${answer.text}
        disabled=${busy} onInput=${(event) => answer.edit(event.target.value)} />
      ${answer.whole && html`<div class="receives"><span>The session receives:</span><pre>${answer.whole}</pre></div>`}
      <div class="actions"><button type="button" disabled=${busy} title="Take this question off your list. The session gets no message." onClick=${dismiss}>Dismiss</button>
        <button type="button" class="primary" disabled=${busy || !answer.text.trim()} onClick=${() => answer.send()}>${answer.sending ? 'Sending…' : 'Send answer'}</button></div>`}
    <${Outcome} error=${answer.error || failure} sent=${item.answering ? false : answer.sent} />
    ${answer.error && !item.answering && html`<p class="quiet">The question stays open. If Chat shows your answer, dismiss the question; otherwise send again.</p>`}
  </${Card}>`;
}

function HaltedCard({ item, session, app, ...frame }) {
  // Kept per stop: a retry repeats its request, and the next stop's Continue is a new message.
  const go = useAnswer(`continue:${session.key}:${session.replyRevision}`, session, app), [saving, setSaving] = useState(false), [failure, setFailure] = useState('');
  const next = session.report?.next ?? [], busy = go.sending || saving;
  const choose = async (choice) => {
    setSaving(true);
    const { ok, body } = await api(`${pathOf(session)}/graph`, { choice, replyRevision: session.replyRevision });
    setFailure(ok ? '' : body.error || 'The choice could not be saved.');
    await app.reloadBar();
    setSaving(false);
  };
  return html`<${Card} kind="Stopped before it finished" ...${frame} when=${`Last active ${since(item.at)}, with no question and nothing to wait for`}>
    ${next.length ? html`<p>Still to do:</p><ul>${next.map((step) => html`<li>${step}</li>`)}</ul>` : session.lastReply ? html`<p class="asked">${session.lastReply}</p>` : ''}
    ${go.sent ? '' : html`<div class="receives"><span>Continue sends:</span><pre>${CONTINUE}</pre></div>
      <div class="actions"><button type="button" class="primary" disabled=${busy} onClick=${() => go.send(CONTINUE)}>${go.sending ? 'Sending…' : 'Continue'}</button>
        <button type="button" disabled=${busy} title="Hide it from this list until tomorrow" onClick=${() => choose('later')}>Remind me tomorrow</button>
        <button type="button" disabled=${busy} title="Take it off the graph. The session and its worktree stay as they are." onClick=${() => choose('closed')}>Close</button></div>`}
    <${Outcome} error=${go.error || failure} sent=${go.sent} />
  </${Card}>`;
}

// A reply to the session's own words: one question of Claude Code's, whose options are choices here, or a reply that asks.
function Reply({ keyed, session, app, question, asked }) {
  const answer = useAnswer(keyed, session, app, question ? { extra: { answerTo: question.id } } : undefined);
  const [saving, setSaving] = useState(false), [failure, setFailure] = useState('');
  const notWaiting = async () => { setSaving(true); setFailure(await app.notWaiting(session)); setSaving(false); };
  if (answer.sent) return html`<${Outcome} sent=${answer.sent} />`;
  return html`${question && html`<${QuestionChoices} question=${question} selected=${answer.text} choose=${answer.edit} />`}
    <textarea rows="2" aria-label="Your answer" placeholder=${question ? 'Choose an option or type your answer…' : 'Write your answer…'} value=${answer.text}
      disabled=${answer.sending} onInput=${(event) => answer.edit(event.target.value)} />
    <div class="actions">${asked && html`<button type="button" disabled=${saving || answer.sending} title="Stop counting this question as waiting for you" onClick=${notWaiting}>Not waiting</button>`}
      <button type="button" class="primary" disabled=${answer.sending || !answer.text.trim()} onClick=${() => answer.send()}>${answer.sending ? 'Sending…' : 'Send answer'}</button></div>
    <${Outcome} error=${answer.error || failure} />`;
}

// A prompt, an approval or a reply that asks, from the conversation's own snapshot, with the controls the conversation
// itself has: what is asked shows whole, or can only be denied.
function RequestCard({ item, session, app, stamp, ...frame }) {
  const [snapshot, setSnapshot] = useState(null), [error, setError] = useState('');
  const shown = useRef(true), offered = useRef(false);
  const load = async () => {
    const { ok, body } = await api(pathOf(session));
    if (!shown.current) return;
    if (ok && body.session) setSnapshot(body);
    setError(ok && body.session ? '' : body.error || 'What it asks could not be read.');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  const own = { ...app, refresh: () => Promise.all([load(), app.reloadBar()]) }, asks = snapshot?.session, blocks = snapshot?.blocks ?? [];
  let body;
  if (!asks) body = html`<p class=${error ? 'error' : 'quiet'} role="status">${error || 'Reading what it asks…'}</p>`;
  else {
    const approvals = pendingApprovals(blocks), followUps = pendingFollowUps(blocks), { prompt } = asks;
    const last = blocks.findLast((block) => block.kind === 'agent')?.text;
    const answers = [
      asks.permissionRequest && html`<${PermissionRequest} key="permission" request=${asks.permissionRequest} session=${asks} app=${own} />`,
      ...approvals.map((step) => html`<${Step} key=${step.approval.requestId} step=${step} session=${asks} app=${own} />`),
      ...followUps.map((step) => html`<${FollowUp} key=${step.approval.requestId} approval=${step.approval} session=${asks} app=${own} dismissed=${() => {}} />`),
      !asks.cannotSend && prompt?.group && html`<${GroupReply} key=${prompt.group.id} group=${prompt.group} session=${asks} app=${own} />`,
      !asks.cannotSend && prompt?.question && html`<${Reply} key=${prompt.question.id} keyed=${`answer:${prompt.question.id}`} session=${asks} app=${own} question=${prompt.question} />`,
    ].filter(Boolean);
    if (!answers.length && asks.asked) answers.push(html`${last && html`<div class="asks"><${Markdown} text=${last} /></div>`}
      ${asks.cannotSend ? html`<p class="quiet">${asks.cannotSend}</p>` : html`<${Reply} key=${asks.asked} keyed=${`reply:${session.key}:${asks.asked}`} session=${asks} app=${own} asked />`}`);
    if (answers.length) offered.current = true;
    body = answers.length ? html`${answers}${error && html`<p class="error" role="status">${error}</p>`}`
      : offered.current ? html`<p class="quiet" role="status">Nothing more to answer here just now.</p>`
      : html`<p>${prompt?.reason || asks.cannotSend || 'It waits at a prompt. Open the session to answer it.'}</p>`;
  }
  return html`<${Card} kind="Needs your answer" ...${frame} when=${`Since ${time(item.at)}`}>${body}</${Card}>`;
}

const CARDS = { question: QuestionCard, request: RequestCard, halted: HaltedCard };
/**
 * The cards for `items`, some of the graph's `waiting`, in its order. `sessions` gives each its session by key. `see`
 * opens a session from its card, for a list of several sessions. `stamp` changes with each reading of the graph.
 */
export function WaitingList({ items, sessions, app, stamp, see }) {
  return items.map((item) => {
    const found = sessions.get(item.session);
    return found && html`<${CARDS[item.kind]} key=${`${item.kind}:${item.id ?? item.session}:${item.kind === 'halted' ? found.session.replyRevision : ''}`} item=${item} session=${found.session} app=${app} stamp=${stamp}
      where=${see && found.name} see=${() => see(item.session)} />`;
  });
}
