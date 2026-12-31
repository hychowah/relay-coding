// For you in the panel over the graph: what needs the user, one decision open and the others as a line each (the server's
// src/for-you.ts lists them). A decision is answered with the controls its session has for it, and what the user presses
// waits a few seconds in which they can undo it (held-press.js). Where the assistant explained a decision, its words
// stand on the card, and the session's own are under Explain more. Shared by You, Summary and Chat. An unsent answer is a
// draft (answers.js): the conversation's own where it is the session's next message, else the card's.
import { api, html, pathOf, since, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { FollowUp, GroupReply, MessageQueue } from './composer.js';
import { cannotFor, LOST, lineFor, messageFor, postMessage, receiverFor } from './composer-send.js';
import { ProjectAsk } from './project-ask.js';
import { PERMISSION_READ_TIME, PermissionRequest, Step, pendingApprovals, pendingFollowUps } from './conversation.js';
import { useAnswer } from './answers.js';
import { draftText, showStatus } from './drafts.js';
import { forget, holdPress, matterOf, useHeld } from './held-press.js';
import { namesSessions } from './mentions.js';
import { saysOf } from './takeover-words.js';
import { ReplyText } from './reply.js';
import { FileCard } from './shown-files.js';

/** The one message Continue sends. */
const CONTINUE = 'Please continue from where you stopped. Finish the work that is left, or reply to the session that waits for you.';

/** What stands above the answer to a session's question: it names the question, because the session may have moved on. */
function aboveAnswer({ id, text }) {
  const line = text.replace(/\s+/g, ' ').trim();
  return `Answer to your question “${line.length > 120 ? `${line.slice(0, 119)}…` : line}” (question ID ${id}):`;
}

// How long the cards take no click after a form among them left or came: the next one moves under a pointer that was
// meant for the one that was there. As long as a new permission request waits.
const SETTLE = PERMISSION_READ_TIME;
// What a card's buttons stand in: its own row, an approval's, a grouped or follow-up answer's form, or a folder's trust.
const FORMS = '.actions, .answers, .approval, .composer, .trust';
// What gives a card its height: it moves the forms below when it comes or goes, also once its own form has gone.
const PARTS = `.waiting-card, .answers, .asks, .shown-file, .why, .more, .new-warning, ${FORMS}`;
/**
 * The ref of the list. It watches the forms themselves, because a card may lose its own and stay. A form added after the
 * others moves none, except in the orchestrator's section, which has more below it and whose buttons come late. Give a form that something may appear above a key: typing must not make it a new one.
 `arrives`: the list itself has just come up over something else.
 */
function useSettling(arrives) {
  const box = useRef(null);
  useLayoutEffect(() => {
    const list = box.current, forms = () => [...list.querySelectorAll(FORMS)], parts = () => [...list.querySelectorAll(PARTS)];
    let before = forms(), stood = parts(), timer;
    // Straight on the element, so no click falls between this drawing and the next. The keyboard stays where it is.
    const settle = () => {
      list.style.pointerEvents = 'none';
      clearTimeout(timer);
      timer = setTimeout(() => { list.style.pointerEvents = ''; }, SETTLE);
    };
    if (arrives) settle();
    const observer = new MutationObserver(() => {
      const now = forms(), stand = parts(), last = now.findLast((form) => before.includes(form));
      const above = (all) => all.slice(0, all.indexOf(last)), pushed = !!last && (above(stood).length !== above(stand).length || above(stood).some((part, index) => part !== stand[index]));
      const moved = pushed || (before.length ? before.some((form, index) => form !== now[index]) || now.some((form) => form.closest('.orchestrator') && !before.includes(form)) : now.length > 0);
      before = now;
      stood = stand;
      if (moved) settle();
    });
    observer.observe(list, { childList: true, subtree: true });
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, []);
  return box;
}

const SENT = { sent: 'Sent.', queued: 'Queued for the session’s next turn.' };
const Outcome = ({ error, sent }) => error ? html`<p class="error" role="status">${error}</p>` : sent ? html`<p class="quiet" role="status">${SENT[sent]}</p>` : '';
const Receives = ({ label = 'The session receives:', text }) => html`<div class="receives"><span>${label}</span><pre>${text}</pre></div>`;
/** The answers one press gives, each with a line on it where there is one. `explained`: what the assistant said they lead to, in their order, and which one it suggests.
    `to`: who gets them, where that can change. Other answers, or another receiver, are another form, so a press meant for the ones before does nothing (useSettling). */
const Answers = ({ answers, explained, to = '', disabled, press }) => html`<div class="answers" key=${[to, ...answers.map(({ label }) => label)].join('\n')}>${answers.map(({ label, about }, index) => { const leads = about || explained?.leads[index]; return html`<button type="button" key=${label} disabled=${disabled} onClick=${() => press(label)}>
  <strong>${label}${explained?.suggested === index && html` <em class="suggested">Suggested</em>`}</strong>${leads && html`<small>${leads}</small>`}</button>`; })}</div>`;
const short = (name) => name.length > 80 ? `${name.slice(0, 79)}…` : name;
/** Under answers whose words the assistant wrote. */
const Exactly = ({ to }) => html`<p class="receives">${short(to)} receives exactly the words you choose, as a message from you.</p>`;
/** The same where the session cannot get them and its project's orchestrator does. */
const Redirected = ({ name, to, line }) => html`<p class="receives">${receiverFor(name, to, line, 'the words you choose')}</p>`;
const Lost = () => html`<p class="quiet">${LOST} You can dismiss this.</p>`;
const isLost = ({ kind, instead }) => kind !== 'stopped' && kind !== 'project' && !!instead && !instead.to;
/** Names a receiver for `Answers`. */
const keyOf = (to) => to && `${to.conversation.agent}:${to.conversation.id}`;
/** The heading of a decision. What an approval asks is never put in the assistant's words. */
export const headOf = ({ kind, says, text, explained }) => explained && kind !== 'approval' ? explained.ask : kind === 'question' ? text : says;
/** The field for the user's own words. `other`: it stands under the answers of one press. `useAnswer` gives `answer`. */
function OwnWords({ answer, other, receives, disabled, note, skip }) {
  return html`<textarea rows="2" aria-label="Your answer" placeholder=${other ? 'Write another answer…' : 'Write your answer…'} value=${answer.text} disabled=${answer.sending} onInput=${(event) => answer.edit(event.target.value)} />
    ${receives && answer.whole && html`<${Receives} text=${answer.whole} />`}${note}
    <div class="actions" key="actions">${skip}<button type="button" class="primary" disabled=${disabled || answer.sending || !answer.text.trim()} onClick=${() => answer.send()}>${answer.sending ? 'Sending…' : 'Send answer'}</button></div>`;
}

// Each kind of decision has its body here. `hold(words, run)` makes a press wait, `failed` says that the card already tells why the last
// one failed, and `writing` that the user chose Other answer.

function Question({ item, session, name, app, hold, failed, writing }) {
  const { instead } = item, to = instead?.to, above = to ? lineFor(session, item.text) : aboveAnswer(item), [read, setRead] = useState(0); // the graph's readings after a send from here
  const answer = useAnswer(`question:${item.id}`, { hold, message: (text) => `${above}\n\n${text.trim()}`, done: async () => { await app.reloadBar(); setRead((count) => count + 1); },
    post: (payload) => postMessage(session, { ...payload, decision: item.id }, [], instead) });
  // Still listed with no answer on its way, as after one was taken out of the queue or the queue stopped: open again.
  const waited = useRef(false);
  useEffect(() => { if ((waited.current || read) && !item.answering) answer.reopen(); waited.current = !!item.answering; }, [item.answering, read]);
  const later = item.laterMessages, { choices } = item, error = failed ? '' : answer.error;
  return html`<p class="when">Asked ${time(item.at)}${later ? `, before ${later} newer message${later === 1 ? '' : 's'}` : ''}</p>
    ${item.also && html`<p class="also">It also wrote: <span>${item.also}</span></p>`}
    ${item.files?.map((file) => html`<${FileCard} key=${file.id} file=${file} from=${session.title} />`)}
    ${item.answering ? html`<p class="quiet" role="status">Your answer waits in ${to ? `the queue of ${short(to.title)}` : 'this session’s queue'}, or is being sent. To change it, remove it from the queue in ${to ? 'its chat' : 'Chat'}.</p>`
      : isLost(item) ? html`<${Lost} />` : answer.sent ? html`<${Outcome} sent=${answer.sent} />` : html`
        ${choices.length > 0 && html`<${Answers} to=${keyOf(to)} explained=${item.explained} answers=${choices.map((label) => ({ label }))} disabled=${answer.sending} press=${(label) => answer.send(label)} />`}
        ${(!choices.length || writing || answer.text) ? html`<${OwnWords} answer=${answer} other=${choices.length > 0} receives />` : to ? '' : html`<p class="receives">The session receives your answer under this line: “${above}”</p>`}
        ${to && html`<${Redirected} name=${name} to=${to} line=${above} />`}`}
    <${Outcome} error=${error} />
    ${(error || failed) && !item.answering && html`<p class="quiet">The question stays open. If Chat shows your answer, dismiss the question; otherwise send again.</p>`}`;
}

// The session needs another project. Its buttons send the messages the card shows (project-ask.js).
const Project = ({ item: { ask, answering }, session, app, hold }) => html`<p class="when">${answering ? 'Your request is on its way.' : `${ask.rev ? 'You answered' : 'In its status, written'} ${time(ask.at)}`}</p>
  <${ProjectAsk} ask=${ask} session=${session} app=${app} reload=${app.reloadBar} hold=${hold} settled=${() => forget(ask.id)} />`;

// What the assistant found. Its answers are messages to the session whose words it found, sent exactly as the buttons say.
// When that session cannot go on, its project's orchestrator gets them, under a line that says what they are about.
function Found({ item, session, name, app, hold, failed, writing }) {
  const { instead, quote } = item, to = instead?.to;
  const answer = useAnswer(item.id, { hold, message: (text) => messageFor(session, to ? text.trim() : text, instead, quote), post: (payload) => postMessage(session, { ...payload, decision: item.id }, [], instead), done: app.reloadBar }), { answers } = item.explained;
  if (item.answering || answer.sent) return html`<p class="quiet" role="status">It has your message.</p>`;
  if (isLost(item)) return html`<${Lost} /><${Outcome} error=${failed ? '' : answer.error} />`;
  return html`<${Answers} to=${keyOf(to)} explained=${item.explained} answers=${answers.map((label) => ({ label }))} disabled=${answer.sending} press=${(label) => answer.send(label)} />
    ${to ? html`<${Redirected} name=${name} to=${to} line=${lineFor(session, quote)} />` : html`<${Exactly} to=${name} />`}
    ${(writing || (answer.text && !answers.includes(answer.text))) && html`<${OwnWords} answer=${answer} other receives=${!!to} />`}
    <${Outcome} error=${failed ? '' : answer.error} />`;
}

function Stopped({ item, session, orchestrates, app, hold, failed, writing, more }) {
  // Kept per stop: a retry repeats its request, and the next stop's Continue is a new message.
  const go = useAnswer(`continue:${session.key}:${item.replyRevision}`, { hold, post: (payload) => postMessage(session, { ...payload, decision: item.id }), done: app.reloadBar });
  const next = session.report?.next ?? [], choose = async (choice) => {
    const { ok, body } = await api(`${pathOf(session)}/graph`, { choice, replyRevision: item.replyRevision });
    await app.reloadBar();
    return ok ? '' : body.error || 'The choice could not be saved.';
  };
  const end = orchestrates ? 'Close' : 'Mark as finished', press = (label) => label === 'Continue' ? go.send(CONTINUE, 'Continue') : hold(label, () => orchestrates ? choose('closed') : app.finishSession(session, true));
  return html`<p class="when">Last active ${since(item.at)}, with no question and nothing to wait for</p>
    ${!more ? '' : next.length ? html`<p>Still to do:</p><ul>${next.map((step) => html`<li>${step}</li>`)}</ul>` : session.lastReply ? html`<p class="asked">${session.lastReply}</p>` : ''}
    ${item.answering || go.sent ? html`<p class="quiet" role="status">It has your message.</p>` : html`${item.instead ? html`<p>${cannotFor(item.instead)} You can still read its chat.</p>` : html`<${Receives} label="Continue sends:" text=${CONTINUE} />`}
      <${Answers} explained=${item.explained} disabled=${go.sending} press=${press} answers=${[...item.instead ? [] : [{ label: 'Continue' }], { label: end, about: `${orchestrates ? 'It leaves the graph.' : 'It moves to Finished.'} ${item.instead ? 'The session stays as it is.' : 'The session and its worktree stay as they are.'}` }]} />
      ${!item.instead && (writing || (go.text && go.text !== CONTINUE)) && html`<${OwnWords} answer=${go} other />`}
      <div><button type="button" class="link" title="Hide it from this list until tomorrow" onClick=${async () => go.fail(await choose('later'))}>Remind me tomorrow</button></div>`}
    <${Outcome} error=${failed ? '' : go.error} />`;
}

// A reply to the session's own words: one question of Claude Code's, whose options are answers here, or a reply that
// asks. In the user's words it is the conversation's next message, so it is the conversation's own draft, as in Chat and in Workspace.
function Reply({ item, session, name, app, question, below, hold, failed, writing }) {
  const { instead, says } = item, to = instead?.to, path = pathOf(session), post = (payload) => question ? postMessage(session, { ...payload, answerTo: question.id }) : postMessage(session, { ...payload, decision: item.id }, [], instead);
  const message = (text) => messageFor(session, text, instead, says);
  // An option is not the draft: words the user left in the message box stay there.
  const option = useAnswer(`option:${item.id}`, { hold, post, message, done: app.refresh, question: question?.id });
  const own = !question && item.explained?.answers, given = own ? own.map((label) => ({ label })) : question?.options.map(({ label, description }) => ({ label, about: description }));
  const options = given?.length > 0 && html`<${Answers} to=${keyOf(to)} explained=${item.explained} disabled=${option.sending || !!option.sent} press=${(label) => option.send(label)} answers=${given} />${own && !to && html`<${Exactly} to=${name} />`}`;
  // The field stays once it stood here: an explanation that comes later must not take what the user writes in.
  const field = useRef(false);
  field.current ||= !own || !!failed || writing || !!draftText(path);
  if (isLost(item)) return html`<${Lost} />`;
  return html`${options}${to && html`<${Redirected} name=${name} to=${to} line=${lineFor(session, says)} />`}${option.sent ? html`<${Outcome} sent=${option.sent} />` : html`<${Outcome} error=${failed ? '' : option.error} />
    ${!field.current ? '' : below ? html`<p class="quiet">Answer ${options ? 'in your own words ' : ''}in the message box below.</p>` : html`<${ReplyHere} path=${path} session=${session} app=${app} question=${question} post=${post} message=${message} receives=${!!to} other=${!!options} hold=${hold} failed=${failed} />`}`}`;
}
function ReplyHere({ path, session, app, question, post, message, receives, other, hold, failed }) {
  const answer = useAnswer(path, { hold, post, message, question: question?.id, about: question?.id ?? session.asked, status: session.status, done: app.refresh });
  if (answer.sent) return html`<${Outcome} sent=${answer.sent} />`;
  // Only the message box shows files and the references of named sessions, and sends exactly what it shows.
  if (answer.files.length || namesSessions(path, answer.text)) return html`<p>Your unsent message to this session has ${answer.files.length ? 'files' : 'mentions of other sessions'}. Finish it in Chat.</p>
    <div class="actions" key="actions"><button type="button" class="primary" onClick=${() => app.pick({ kind: 'session', tab: 'chat' }, session.conversation)}>Open Chat</button></div>
    <${Outcome} error=${answer.error} />`;
  // Words left in the message box before this was asked answer it only once the user says so.
  const earlier = !!question && !!answer.text && answer.draftQuestion !== question.id;
  return html`<${OwnWords} answer=${answer} other=${other} receives=${receives} disabled=${earlier} note=${earlier && html`<p class="quiet">This is your unsent message from before the question. Edit it to answer.</p>`} />
    <${Outcome} error=${failed ? '' : answer.error} />`;
}

// A request or a reply that asks, from the conversation's own snapshot, with the controls the conversation itself has: what
// is asked shows whole, or can only be denied.
function Request({ item, session, name, app, stamp, below, hold, failed, writing, more }) {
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
  if (!asks) return html`<p class=${error ? 'error' : 'quiet'} role="status">${error || 'Reading what it asks…'}</p>`;
  const { permissionRequest, prompt, cannotSend } = asks, given = { session: asks, app: own, hold }, step = [...pendingApprovals(blocks), ...pendingFollowUps(blocks)].find(({ approval }) => approval.requestId === item.requestId);
  let body;
  if (item.kind === 'approval') body = permissionRequest?.requestId === item.requestId ? html`<${PermissionRequest} request=${permissionRequest} ...${given} />` : step && html`<${Step} step=${step} ...${given} />`;
  else if (item.kind === 'follow-up') body = step && html`<${FollowUp} approval=${step.approval} failed=${failed} ...${given} />`;
  else if (item.kind === 'prompt') body = html`<p>${prompt?.reason || cannotSend || 'It waits at a prompt. Open the session to answer it.'}</p>`;
  else if (item.kind === 'held') body = asks.messageQueue?.error && html`<${MessageQueue} queue=${asks.messageQueue} path=${pathOf(session)} refresh=${own.refresh} />`;
  else if (cannotSend) body = html`<p class="quiet">${cannotSend}</p>`;
  else if (item.kind === 'form') {
    if (prompt?.group?.id === item.requestId) body = html`<${GroupReply} group=${prompt.group} failed=${failed} ...${given} />`;
    else if (prompt?.question?.id === item.requestId) body = html`${item.explained && more && html`<div class="more"><p class="when">In its own words:</p><blockquote>${prompt.question.text}</blockquote></div>`}<${Reply} item=${item} name=${name} question=${prompt.question} below=${below} failed=${failed} ...${given} />`;
  } else if (asks.asked === item.asked) {
    const last = blocks.findLast((block) => block.kind === 'agent')?.text;
    body = html`${more && last && html`<div class="asks"><${ReplyText} text=${last} session=${asks} /></div>`}<${Reply} item=${item} name=${name} below=${below} failed=${failed} writing=${writing} ...${given} />`;
  }
  if (body) offered.current = true;
  return html`<p class="when">Since ${time(item.at)}</p>
    ${body || html`<p class="quiet" role="status">${offered.current ? 'Nothing more to answer here just now.' : 'This was just answered, or the session asks something else now.'}</p>`}
    ${error && html`<p class="error" role="status">${error}</p>`}`;
}

// A start or handover of an orchestrator that goes no further without the user. Its buttons stand in the panel's own section, with every message.
const Handover = ({ takeover, see }) => html`<p>${saysOf(takeover)}</p>${takeover.problem && html`<p class="asked">${takeover.problem}</p>`}
  <div class="actions" key="actions"><button type="button" class="primary" onClick=${see}>See what it needs</button></div>`;

// Messages of other sessions whose session is gone: nothing goes on, so each has only Remove.
const Undelivered = ({ item: { session: key, at, reason, queued }, app }) => html`<p class="when">Since ${time(at)}</p>
  <${MessageQueue} queue=${{ queued, error: reason }} path=${pathOf({ conversation: { agent: 'opencode', id: key.slice(key.indexOf(':') + 1) } })} refresh=${app.reloadBar} />`;

const BODIES = { undelivered: Undelivered, question: Question, found: Found, project: Project, stopped: Stopped, handover: Handover };
const LONG = 140; // characters of a heading that still reads as one

// What the assistant says of an approval stands under the request and its buttons, folded on a phone, so it can neither hide them nor pass for them.
const OnApproval = ({ explained: { why, leads, more }, phone }) => html`<details class="assistant-says" open=${!phone}><summary>What the assistant says about it</summary>
  <p>${why}</p>${['Approve', 'Deny'].map((label, index) => leads[index] && html`<p>${label}: ${leads[index]}</p>`)}${more && html`<p>${more}</p>`}</details>`;
/** The longer explanation, with the session's own words where the card does not show them itself. */
const More = ({ item: { kind, at, text, quote, explained } }) => html`<div class="more">${explained.more && html`<p>${explained.more}</p>`}
  ${(kind === 'question' || kind === 'found') && html`<p class="when">In its own words, ${time(at)}:</p><blockquote>${quote ? marked(text, quote) : text}</blockquote>`}</div>`;
function marked(text, quote) {
  const at = text.indexOf(quote);
  return at < 0 ? quote : html`${text.slice(0, at)}<mark>${quote}</mark>${text.slice(at + quote.length)}`;
}

/** The open decision. `where` names the session, and `see` opens it, when the card is not on that session's own panel. */
function Decision({ item, place, where, see, session, app, told, ...own }) {
  // One opened before it was explained keeps the session's own words in sight.
  const [more, setMore] = useState(!item.explained), [writing, setWriting] = useState(false), [busy, setBusy] = useState(false), [failure, setFailure] = useState('');
  const { back } = useHeld(), matter = matterOf(item), returned = back.get(matter);
  const hold = (words, run, draft) => holdPress({ id: matter, words, to: item.instead?.to?.title ?? own.name, session: item.session, draft, run });
  const put = async (action) => {
    setBusy(true);
    recordActivity(`decision.${action}`, { phase: 'started', target: 'graph' });
    const { ok, body, unanswered } = await api(`/api/for-you/${action}`, { id: item.id });
    recordActivity(`decision.${action}`, ok ? { phase: 'succeeded', target: 'graph' } : { phase: 'failed', target: 'graph', code: unanswered ? 'network-error' : 'request-failed' });
    if (ok) { forget(matter); own.moveOn?.(); }
    await app.reloadBar();
    setFailure(ok ? '' : body.error || 'The choice could not be saved.');
    setBusy(false);
  };
  const says = headOf(item), other = !isLost(item) && ((item.kind === 'question' && item.choices.length > 0) || (item.kind === 'reply' && !!item.explained?.answers) || (item.kind === 'stopped' && !item.instead) || item.kind === 'found');
  const { explained, what } = item, approval = item.kind === 'approval';
  return html`<article class="waiting-card decision" aria-label=${approval || !explained ? item.says : explained.ask}>
    <header><span class="from" title=${where}>${where ?? ''}</span>${see && item.kind !== 'handover' && item.kind !== 'undelivered' && html`<button type="button" class="link" onClick=${see}>See session</button>`}<span>${place}</span></header>
    <h4 class=${says.length > LONG ? 'long' : ''}>${says}</h4>
    ${!approval && (explained ? html`<p class="why">${explained.why}</p>` : what && !told && html`<p class="why quiet">${what}</p>`)}
    ${!approval && explained && more && html`<${More} item=${item} />`}
    ${returned && html`<p class="error" role="alert">Your answer “${returned.words}”: ${returned.reason}</p>`}
    <${BODIES[item.kind] ?? Request} item=${item} session=${session} app=${app} hold=${hold} failed=${!!returned} writing=${writing} more=${more} see=${see} ...${own} />
    ${approval && explained && html`<${OnApproval} explained=${explained} phone=${app.phone} />`}
    ${failure && html`<p class="error" role="status">${failure}</p>`}
    ${!item.answering && item.kind !== 'undelivered' && html`<footer>${explained && !approval && html`<button type="button" class="ghost" aria-expanded=${more} onClick=${() => setMore(!more)}>${more ? 'Explain less' : 'Explain more'}</button>`}${other && html`<button type="button" class="ghost" aria-pressed=${writing} onClick=${() => setWriting(!writing)}>Other answer</button>`}<span class="spacer"></span>
      ${own.moveOn && html`<button type="button" class="ghost" disabled=${busy} title="Put it at the end of the list" onClick=${() => put('later')}>Later</button>`}
      <button type="button" class="ghost" disabled=${busy} title="Take this off your list for good. The session gets no message." onClick=${() => put('dismiss')}>Dismiss</button></footer>`}
  </article>`;
}

/** Whether the small card on the graph can take the answer itself: one press of at most two, or of an approval's own. */
const isShort = ({ kind, choices, explained, instead }) => !isLost({ kind, instead }) && (kind === 'question' ? choices.length > 0 && choices.length < 3 : kind === 'reply' ? !!explained?.answers : ['found', 'stopped', 'approval'].includes(kind));
/**
 * One decision on a small card over the graph (graph-note.js), with the same body and so the same sending as in the list. What
 * does not show whole there, or takes more than one press, has only Open. `from` is its project, and `all` the words that lead to the list.
 */
export function Brief({ item, session, name, from, orchestrates, app, stamp, all, see, open, close }) {
  const box = useSettling(true), card = useRef(null), [tooBig, setTooBig] = useState(false), cut = tooBig || !isShort(item), { back } = useHeld(), matter = matterOf(item);
  // Before the first paint, and again when what it asks was read: a request that is cut or scrolls is not the whole one.
  useLayoutEffect(() => {
    if (cut) return;
    const whole = (part) => part.scrollHeight <= part.clientHeight + 1 && part.scrollWidth <= part.clientWidth + 1;
    const look = () => { if (![card.current, ...card.current.querySelectorAll('pre, .diff, .step.card .detail')].every(whole)) setTooBig(true); };
    const sizes = new ResizeObserver(look), changes = new MutationObserver(look);
    look();
    sizes.observe(box.current);
    changes.observe(box.current, { childList: true, subtree: true, characterData: true });
    addEventListener('resize', look);
    return () => { sizes.disconnect(); changes.disconnect(); removeEventListener('resize', look); };
  }, [cut]);
  const { explained, what, kind } = item, approval = kind === 'approval', returned = back.get(matter), why = !approval && (explained?.why ?? what);
  const where = whereOf({ name, project: from }), short = explained && { ...item, explained: { ...explained, leads: [], suggested: undefined } };
  return html`<section class="decision-brief ${cut ? 'cut' : ''}" aria-label="New for you" ref=${card}><div ref=${box}>
    <header><span title=${where}>${where}</span>${all && html`<button type="button" class="ghost" onClick=${see}>${all}</button>`}<button type="button" class="ghost overlay-close" aria-label="Close" onClick=${close}>✕</button></header>
    <div role="status"><h2>${headOf(item)}</h2></div>
    ${why && html`<p class="why quiet">${why}</p>`}
    ${cut ? html`<div class="actions" key="open"><button type="button" class="primary" onClick=${open}>Open</button></div>`
      : html`<${BODIES[kind] ?? Request} item=${short || item} session=${session} name=${name} orchestrates=${orchestrates} app=${app} stamp=${stamp} failed=${!!returned}
          hold=${(words, run, draft) => holdPress({ id: matter, words, to: item.instead?.to?.title ?? name, session: item.session, draft, run })} />`}</div></section>`;
}

/**
 * The decisions `items`, in their order: the first is open until the user opens another, and stays open when new ones come before it.
 * `sessions` gives each its session by key. `see` opens a decision's session, or its project's panel, for a list of several
 * sessions. Keep it mounted with no items too, so that a card that arrives settles. `stamp` changes with each reading of
 * the graph. `takeovers` gives a handover's project by key, only where the list can have one. `below`: the session's
 * message box stands under the list and takes its next message. `told`: what the session is for stands above the list. `first`: the matter that opens first, and `opens` hears which decision is open. `children` stand under the cards and settle with them.
 */
export function Deck({ items, sessions, takeovers, app, stamp, see, below, told, first = null, opens, children }) {
  const cards = items.flatMap((item) => {
    const takeover = item.kind === 'handover' && takeovers?.get(item.session), found = takeover ? { name: takeover.name } : item.kind === 'undelivered' ? { name: item.name } : sessions.get(item.session);
    return found && (item.kind !== 'handover' || takeover) ? [{ item, found, takeover: takeover?.takeover }] : [];
  });
  const { back, returned } = useHeld(), [, draw] = useState(0), current = useRef(first), seen = useRef(returned);
  // What an Undo or a failed send gave back opens again.
  if (returned !== seen.current && cards.some(({ item }) => matterOf(item) === returned.id)) { seen.current = returned; current.current = returned.id; }
  const open = cards.find(({ item }) => matterOf(item) === current.current) ?? cards.find(({ item }) => !item.answering) ?? cards[0];
  current.current = open ? matterOf(open.item) : null;
  useLayoutEffect(() => { opens?.(open?.item); }, [open?.item.id]);
  const box = useSettling(), picked = useRef(false), pick = (item) => { current.current = matterOf(item); picked.current = true; draw((count) => count + 1); };
  // The picked one opens at the top of the list, which may be out of sight above the line that was pressed.
  useLayoutEffect(() => { if (picked.current) box.current?.querySelector('.decision > header')?.scrollIntoView({ block: 'nearest' }); picked.current = false; });
  // A keyboard that opens leaves the cards less room: the field it writes in stays in sight.
  useEffect(() => {
    const keep = () => { if (box.current?.contains(document.activeElement)) document.activeElement.scrollIntoView({ block: 'nearest' }); };
    addEventListener('resize', keep);
    return () => removeEventListener('resize', keep);
  }, []);
  const opened = open && html`<${Decision} key=${matterOf(open.item)} item=${open.item} session=${open.found.session} name=${open.found.name} orchestrates=${open.found.orchestrates} takeover=${open.takeover} app=${app} stamp=${stamp} below=${below} told=${told}
    place=${cards.length > 1 ? `${cards.indexOf(open) + 1} of ${cards.length}` : ''} where=${see && whereOf(open.found)} see=${see && (() => see(open.item.session))} moveOn=${cards.length > 1 ? () => pick((cards.find((card) => card !== open && !card.item.answering) ?? cards.find((card) => card !== open)).item) : undefined} />`;
  return html`<div class="waiting-list" ref=${box}>${opened}
    ${cards.length > 1 && html`<ul class="decision-lines">${cards.filter((card) => card !== open).map(({ item, found }) => html`<li key=${item.id}><button type="button" onClick=${() => pick(item)}>
      <span>${headOf(item).replace(/\s+/g, ' ')}</span><small>${[see && found.name, item.answering ? 'your answer is on its way' : back.has(matterOf(item)) ? 'not sent' : item.later && 'later'].filter(Boolean).join(' · ')}</small></button></li>`)}</ul>`}
    ${children}</div>`;
}
const whereOf = ({ name, project }) => project && project !== name ? `${project} · ${name}` : name;
