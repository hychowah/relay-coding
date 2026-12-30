// What waits for the user, as cards that answer it: a session's question, its need for another project, a prompt or approval, and a session that
// stopped before it finished; and a card for an orchestrator's handover that needs them, which only leads to its buttons.
// Shared by You, Summary and Chat in the graph. An unsent answer is a draft
// (answers.js): the conversation's own where it is the session's next message, else the card's.
import { api, html, pathOf, since, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { FollowUp, GroupReply, QuestionChoices } from './composer.js';
import { postMessage } from './composer-send.js';
import { ProjectAsk } from './project-ask.js';
import { PERMISSION_READ_TIME, PermissionRequest, Step, pendingApprovals, pendingFollowUps } from './conversation.js';
import { useAnswer } from './answers.js';
import { showStatus } from './drafts.js';
import { namesSessions } from './mentions.js';
import { saysOf } from './takeover-words.js';
import { ReplyText } from './reply.js';
import { FileCard } from './shown-files.js';

/** The one message Continue sends. */
const CONTINUE = 'Please continue from where you stopped. Finish the work that is left, or reply to the session that waits for you.';

/** The message that answers a session's question: it names the question, because the session may have moved on. */
function answerTo({ id, text }, answer) {
  const line = text.replace(/\s+/g, ' ').trim();
  return `Answer to your question “${line.length > 120 ? `${line.slice(0, 119)}…` : line}” (question ID ${id}):\n\n${answer.trim()}`;
}

// How long the cards take no click after a form among them left or came: the next one moves under a pointer that was
// meant for the one that was there. As long as a new permission request waits.
const SETTLE = PERMISSION_READ_TIME;
// What a card's buttons stand in: its own row, an approval's, a grouped or follow-up answer's form, or a folder's trust.
const FORMS = '.actions, .approval, .composer, .trust';
// What gives a card its height: it moves the forms below when it comes or goes, also once its own form has gone.
const PARTS = `.waiting-card, .asks, .shown-file, ${FORMS}`;
/**
 * The ref of the list. It watches the forms themselves, because a card may lose its own and stay. A form added after the
 * others moves none, except in the orchestrator's section, which has more below it and whose buttons come late. Give a form that something may appear above a key: typing must not make it a new one.
 */
function useSettling() {
  const box = useRef(null);
  useLayoutEffect(() => {
    const list = box.current, forms = () => [...list.querySelectorAll(FORMS)], parts = () => [...list.querySelectorAll(PARTS)];
    let before = forms(), stood = parts(), timer;
    const observer = new MutationObserver(() => {
      const now = forms(), stand = parts(), last = now.findLast((form) => before.includes(form));
      const above = (all) => all.slice(0, all.indexOf(last)), pushed = !!last && (above(stood).length !== above(stand).length || above(stood).some((part, index) => part !== stand[index]));
      const moved = pushed || (before.length ? before.some((form, index) => form !== now[index]) || now.some((form) => form.closest('.orchestrator') && !before.includes(form)) : now.length > 0);
      before = now;
      stood = stand;
      if (!moved) return;
      // Straight on the element, so no click falls between this drawing and the next. The keyboard stays where it is.
      list.style.pointerEvents = 'none';
      clearTimeout(timer);
      timer = setTimeout(() => { list.style.pointerEvents = ''; }, SETTLE);
    });
    observer.observe(list, { childList: true, subtree: true });
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, []);
  return box;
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
  const [read, setRead] = useState(0); // the graph's readings after a send from here
  const answer = useAnswer(`question:${item.id}`, { message: (text) => answerTo(item, text), done: async () => { await app.reloadBar(); setRead((count) => count + 1); },
    post: (payload) => postMessage(session, { ...payload, mailboxQuestion: item.id }) });
  const [dismissing, setDismissing] = useState(false), [failure, setFailure] = useState('');
  const edit = (text) => { setFailure(''); answer.edit(text); }, send = () => { setFailure(''); answer.send(); };
  const dismiss = async () => {
    setDismissing(true);
    recordActivity('question.dismiss', { phase: 'started', target: 'graph' });
    const { ok, body, unanswered } = await api(`/api/graph/questions/${encodeURIComponent(item.id)}/dismiss`, {});
    recordActivity('question.dismiss', ok ? { phase: 'succeeded', target: 'graph' } : { phase: 'failed', target: 'graph', code: unanswered ? 'network-error' : 'request-failed' });
    setFailure(ok ? '' : body.error || 'The choice could not be saved.');
    await app.reloadBar();
    setDismissing(false);
  };
  // Still listed with no answer on its way, as after one was taken out of the queue or the queue stopped: open again.
  const waited = useRef(false);
  useEffect(() => { if ((waited.current || read) && !item.answering) answer.reopen(); waited.current = !!item.answering; }, [item.answering, read]);
  const later = item.laterMessages, busy = answer.sending || dismissing;
  return html`<${Card} kind=${item.answering ? 'Answer on its way' : 'Question'} ...${frame} when=${`Asked ${time(item.at)}${later ? `, before ${later} newer message${later === 1 ? '' : 's'}` : ''}`}>
    <p class="asked">${item.text}</p>
    ${item.files?.map((file) => html`<${FileCard} key=${file.id} file=${file} from=${session.title} />`)}
    ${item.answering ? html`<p class="quiet" role="status">Your answer waits in this session’s queue, or is being sent. To change it, remove it from the queue in Chat.</p>`
      : answer.sent ? '' : html`${item.choices.length > 0 && html`<div class="choices">${item.choices.map((choice) => html`<button type="button" aria-pressed=${answer.text === choice}
        disabled=${busy} onClick=${() => edit(choice)}>${choice}</button>`)}</div>`}
      <textarea rows="2" aria-label="Your answer" placeholder=${item.choices.length ? 'Choose an answer or write your own…' : 'Write your answer…'} value=${answer.text}
        disabled=${busy} onInput=${(event) => edit(event.target.value)} />
      ${answer.whole && html`<div class="receives"><span>The session receives:</span><pre>${answer.whole}</pre></div>`}
      <div class="actions" key="actions"><button type="button" disabled=${busy} title="Take this question off your list. The session gets no message." onClick=${dismiss}>Dismiss</button>
        <button type="button" class="primary" disabled=${busy || !answer.text.trim()} onClick=${send}>${answer.sending ? 'Sending…' : 'Send answer'}</button></div>`}
    <${Outcome} error=${failure || answer.error} sent=${item.answering ? false : answer.sent} />
    ${answer.error && !failure && !item.answering && html`<p class="quiet">The question stays open. If Chat shows your answer, dismiss the question; otherwise send again.</p>`}
  </${Card}>`;
}

// The session needs another project. Its buttons send the messages the card shows (project-ask.js).
const ProjectCard = ({ item: { ask, answering }, session, app, stamp: _, ...frame }) => html`<${Card} kind=${answering ? 'Your request is on its way' : 'Needs another project'} ...${frame}
  when=${(!app.phone || frame.where || ask.rev > 0) && `${ask.rev ? 'You answered' : 'In its status, written'} ${time(ask.at)}`}><${ProjectAsk} ask=${ask} session=${session} app=${app} reload=${app.reloadBar} /></${Card}>`;

function HaltedCard({ item, session, name, orchestrates, app, ...frame }) {
  // Kept per stop: a retry repeats its request, and the next stop's Continue is a new message.
  const go = useAnswer(`continue:${session.key}:${session.replyRevision}`, { post: (payload) => postMessage(session, payload), done: app.reloadBar }), [saving, setSaving] = useState(false);
  const next = session.report?.next ?? [], busy = go.sending || saving;
  const choose = async (choice) => {
    setSaving(true);
    const { ok, body } = await api(`${pathOf(session)}/graph`, { choice, replyRevision: session.replyRevision });
    go.fail(ok ? '' : body.error || 'The choice could not be saved.');
    await app.reloadBar();
    setSaving(false);
  };
  return html`<${Card} kind="Stopped before it finished" ...${frame} when=${`Last active ${since(item.at)}, with no question and nothing to wait for`}>
    ${next.length ? html`<p>Still to do:</p><ul>${next.map((step) => html`<li>${step}</li>`)}</ul>` : session.lastReply ? html`<p class="asked">${session.lastReply}</p>` : ''}
    ${go.sent ? '' : html`<div class="receives"><span>Continue sends:</span><pre>${CONTINUE}</pre></div>
      <div class="actions" key="actions"><button type="button" class="primary" disabled=${busy} onClick=${() => go.send(CONTINUE)}>${go.sending ? 'Sending…' : 'Continue'}</button>
        <button type="button" disabled=${busy} title="Hide it from this list until tomorrow" onClick=${() => choose('later')}>Remind me tomorrow</button>
        ${orchestrates ? html`<button type="button" disabled=${busy} title="Take it off the graph. The session and its worktree stay as they are." onClick=${() => choose('closed')}>Close</button>`
          : html`<button type="button" disabled=${busy} title="Move it to Finished. The session and its worktree stay as they are." onClick=${() => app.finishInGraph({ session, name })}>Mark as finished</button>`}</div>`}
    <${Outcome} error=${go.error} sent=${go.sent} />
  </${Card}>`;
}

// A reply to the session's own words: one question of Claude Code's, whose options are choices here, or a reply that
// asks. It is the conversation's next message, so it is the conversation's own draft, as in Chat and in Workspace.
function Reply({ session, app, question, asked, below }) {
  return below ? html`<${ReplyBelow} session=${session} app=${app} question=${question} asked=${asked} />` : html`<${ReplyHere} session=${session} app=${app} question=${question} asked=${asked} />`;
}
// Where the panel has the conversation's message box, that is its one field: it holds the same draft, and names the question.
function ReplyBelow({ session, app, question, asked }) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const notWaiting = async () => { setSaving(true); setError(await app.notWaiting(session)); setSaving(false); };
  return html`${question && html`<p class="asked">${question.text}</p>`}<p class="quiet">Answer in the message box below.</p>
    ${asked && html`<div class="actions" key="actions"><button type="button" disabled=${saving} title="Stop counting this question as waiting for you" onClick=${notWaiting}>Not waiting</button></div>`}
    <${Outcome} error=${error} />`;
}
function ReplyHere({ session, app, question, asked }) {
  const path = pathOf(session);
  const answer = useAnswer(path, { question: question?.id, about: question?.id ?? session.asked, status: session.status, done: app.refresh,
    post: (payload) => postMessage(session, question ? { ...payload, answerTo: question.id } : payload) });
  const [saving, setSaving] = useState(false);
  const notWaiting = async () => { setSaving(true); answer.fail(await app.notWaiting(session)); setSaving(false); };
  if (answer.sent) return html`<${Outcome} sent=${answer.sent} />`;
  const skip = asked && html`<button type="button" disabled=${saving || answer.sending} title="Stop counting this question as waiting for you" onClick=${notWaiting}>Not waiting</button>`;
  // Only the message box shows files and the references of named sessions, and sends exactly what it shows.
  if (answer.files.length || namesSessions(path, answer.text)) return html`<p>Your unsent message to this session has ${answer.files.length ? 'files' : 'mentions of other sessions'}. Finish it in Chat.</p>
    <div class="actions" key="actions">${skip}<button type="button" class="primary" onClick=${() => app.pick({ kind: 'session', tab: 'chat' }, session.conversation)}>Open Chat</button></div>
    <${Outcome} error=${answer.error} />`;
  // Words left in the message box before this was asked answer it only once the user says so.
  const earlier = !!question && !!answer.text && answer.draftQuestion !== question.id;
  return html`${question && html`<${QuestionChoices} question=${question} selected=${earlier ? undefined : answer.text} choose=${answer.edit} />`}
    <textarea rows="2" aria-label="Your answer" placeholder=${question ? 'Choose an option or type your answer…' : 'Write your answer…'} value=${answer.text}
      disabled=${answer.sending} onInput=${(event) => answer.edit(event.target.value)} />
    ${earlier && html`<p class="quiet">This is your unsent message from before the question. Choose an option or edit it to answer.</p>`}
    <div class="actions" key="actions">${skip}
      <button type="button" class="primary" disabled=${answer.sending || earlier || !answer.text.trim()} onClick=${() => answer.send()}>${answer.sending ? 'Sending…' : 'Send answer'}</button></div>
    <${Outcome} error=${answer.error} />`;
}

// A prompt, an approval or a reply that asks, from the conversation's own snapshot, with the controls the conversation
// itself has: what is asked shows whole, or can only be denied.
function RequestCard({ item, session, app, stamp, below, ...frame }) {
  const [snapshot, setSnapshot] = useState(null), [error, setError] = useState('');
  const shown = useRef(true), offered = useRef(false);
  const load = async () => {
    const { ok, body } = await api(pathOf(session));
    if (!shown.current) return;
    // Before the drawing, which may close the form that shows the draft.
    if (ok && body.session) { showStatus(pathOf(session), body.session.status); setSnapshot(body); }
    setError(ok && body.session ? '' : body.error || 'What it asks could not be read.');
  };
  useEffect(() => { shown.current = true; load(); return () => { shown.current = false; }; }, [stamp]);
  const own = { ...app, refresh: () => Promise.all([load(), app.reloadBar()]) }, asks = snapshot?.session, blocks = snapshot?.blocks ?? [];
  const approvals = pendingApprovals(blocks), permission = asks?.permissionRequest, followUps = pendingFollowUps(blocks), prompt = asks?.prompt;
  let body;
  if (!asks) body = html`<p class=${error ? 'error' : 'quiet'} role="status">${error || 'Reading what it asks…'}</p>`;
  else {
    const last = blocks.findLast((block) => block.kind === 'agent')?.text;
    const answers = [
      permission && html`<${PermissionRequest} key="permission" request=${permission} session=${asks} app=${own} />`,
      ...approvals.map((step) => html`<${Step} key=${step.approval.requestId} step=${step} session=${asks} app=${own} />`),
      ...followUps.map((step) => html`<${FollowUp} key=${step.approval.requestId} approval=${step.approval} session=${asks} app=${own} dismissed=${() => {}} />`),
      !asks.cannotSend && prompt?.group && html`<${GroupReply} key=${prompt.group.id} group=${prompt.group} session=${asks} app=${own} />`,
      !asks.cannotSend && prompt?.question && html`<${Reply} key=${prompt.question.id} session=${asks} app=${own} question=${prompt.question} below=${below} />`,
    ].filter(Boolean);
    if (!answers.length && asks.asked) answers.push(html`${last && html`<div class="asks"><${ReplyText} text=${last} session=${asks} /></div>`}
      ${asks.cannotSend ? html`<p class="quiet">${asks.cannotSend}</p>` : html`<${Reply} key=${asks.asked} session=${asks} app=${own} asked below=${below} />`}`);
    if (answers.length) offered.current = true;
    body = answers.length ? html`${answers}${error && html`<p class="error" role="status">${error}</p>`}`
      : offered.current ? html`<p class="quiet" role="status">Nothing more to answer here just now.</p>`
      : html`<p>${prompt?.reason || asks.cannotSend || 'It waits at a prompt. Open the session to answer it.'}</p>`;
  }
  return html`<${Card} kind="Needs your answer" ...${frame} when=${`Since ${time(item.at)}`}>${body}</${Card}>`;
}

// A start or handover of an orchestrator that goes no further without the user. Its buttons stand in the panel's own section.
const HandoverCard = ({ takeover, see, ...frame }) => html`<${Card} kind=${takeover.from ? 'Handover needs you' : 'New orchestrator needs you'} ...${frame} see=${see}>
  <p>${saysOf(takeover)}</p>${takeover.problem && html`<p class="asked">${takeover.problem}</p>`}
</${Card}>`;

const CARDS = { question: QuestionCard, project: ProjectCard, request: RequestCard, halted: HaltedCard };
/**
 * The cards for `items`, some of the graph's `waiting`, in its order. `sessions` gives each its session by key. `see`
 * opens a card's session, or its project's panel, for a list of several sessions. Keep it mounted with no items too, so that a card that
 * arrives settles. `stamp` changes with each reading of the graph. `takeovers` gives a handover's project by key, only
 * where the list has cards of these. `below`: the session's message box stands under the list and takes its next message. `children` stand under the cards and settle with them.
 */
export function WaitingList({ items, sessions, takeovers, app, stamp, see, below, children }) {
  const cards = items.flatMap((item) => {
    if (item.kind === 'handover') {
      const project = takeovers?.get(item.session);
      return project ? [{ item, found: { name: project.name }, takeover: project.takeover, key: `handover:${project.takeover.id}` }] : [];
    }
    const found = sessions.get(item.session);
    return found ? [{ item, found, key: `${item.kind}:${item.id ?? item.ask?.id ?? item.session}:${item.kind === 'halted' ? found.session.replyRevision : ''}` }] : [];
  });
  const box = useSettling();
  // A keyboard that opens leaves the cards less room: the field it writes in stays in sight.
  useEffect(() => {
    const keep = () => { if (box.current?.contains(document.activeElement)) document.activeElement.scrollIntoView({ block: 'nearest' }); };
    addEventListener('resize', keep);
    return () => removeEventListener('resize', keep);
  }, []);
  return html`<div class="waiting-list" ref=${box}>${cards.map(({ item, found, takeover, key }) => html`<${takeover ? HandoverCard : CARDS[item.kind]} key=${key} item=${item} session=${found.session} name=${found.name} orchestrates=${found.orchestrates} takeover=${takeover} app=${app} stamp=${stamp} below=${below}
    where=${see && found.name} see=${() => see(item.session)} />`)}${children}</div>`;
}
