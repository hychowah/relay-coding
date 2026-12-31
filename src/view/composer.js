// Replies and follow-ups for an existing session, with its draft kept in this browser (drafts.js).
import { AgentMark, api, html, pathOf, permissionLabel, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useHoldReload, useReloadState } from './refresh.js';
import { closeDraft, editDraft, openDraft, settleSend, showStatus, startSend, wentTo } from './drafts.js';
import { useAnswer } from './answers.js';
import { forgetDraft, useHeld } from './held-press.js';
import { followUpKind, lineFor, messageFor, LOST, postMessage, receiverFor, waitsFor } from './composer-send.js';
import { AskAProject } from './project-ask.js';
import { useAttachments } from './attachments.js';
import { useMentions } from './mentions.js';
import { ModelList } from './model-list.js';

export function QuestionChoices({ question, selected, choose }) {
  const group = 'question-' + encodeURIComponent(question.id);
  return html`<div class="pending-question" role="radiogroup" aria-labelledby=${group}>
    <strong id=${group}>${question.text}</strong>
    ${question.options.map((option, index) => html`<label>
      <input type="radio" name=${group} value=${option.label} checked=${selected === option.label}
        aria-label=${option.label} aria-describedby=${option.description ? group + '-' + index : undefined}
        onChange=${() => choose(option.label)} />
      <span>${option.label}${option.description && html`<small id=${group + '-' + index}>${option.description}</small>`}</span>
    </label>`)}
  </div>`;
}

// Claude's daemon resolves the whole prompt with one string under its first question. Its button sends by a click handler:
// Relay's sandbox blocks native form submission before it dispatches a submit event.
export function GroupReply({ group, session, app, hold, failed }) {
  const combined = (answers) => group.questions.map((q, i) => `${i + 1}. ${q.text}\n${answers[i]}`).join('\n\n');
  // The draft's one text holds an answer per question.
  const answersIn = (text) => {
    try { const kept = JSON.parse(text); if (kept.length === group.questions.length) return kept; } catch { /* nothing typed yet */ }
    return group.questions.map(() => '');
  };
  const post = async (payload) => {
    recordActivity('question.reply', { phase: 'started', target: 'group' });
    const outcome = await api(`${pathOf(session)}/messages`, { ...payload, answerTo: group.id });
    recordActivity('question.reply', outcome.ok ? { phase: 'succeeded', target: 'group' }
      : { phase: 'failed', target: 'group', code: outcome.unanswered ? 'network-error' : 'reply-failed' });
    return outcome;
  };
  const answer = useAnswer(`${pathOf(session)}:group:${group.id}`, { post, message: (text) => combined(answersIn(text)),
    done: async () => { const read = app.refresh(); app.reloadBar(); if (hold) await read; }, hold: hold && ((_, run) => hold('Your answers', run)) });
  const answers = answersIn(answer.text), { sending, sent, error } = answer;
  const fields = useRef(null);
  const answered = answers.filter((own) => own.trim()).length;
  const complete = answered === answers.length;
  const nextUnanswered = answers.findIndex((own) => !own.trim());
  const showUnanswered = () => {
    const question = fields.current.children[nextUnanswered];
    question.querySelector('input, textarea').focus({ preventScroll: true });
    question.scrollIntoView({ block: 'start', inline: 'nearest' });
  };
  if (sent) return html`<p class="quiet" role="status">Answers sent.</p>`;
  return html`<div class="composer group-reply">
    <strong>Claude has ${group.questions.length} questions</strong>
    <fieldset disabled=${sending}><div class="group-fields" ref=${fields}>
      ${group.questions.map((q, index) => {
        const edit = (value) => {
          const next = answers.map((own, i) => i === index ? value : own);
          answer.edit(next.some(Boolean) ? JSON.stringify(next) : '');
        };
        return html`<div key=${q.id}>
          <${QuestionChoices} question=${q} selected=${answers[index]} choose=${edit} />
          <textarea rows="1" aria-label=${'Your answer to ' + q.text} placeholder="Choose an option or type your answer…"
            value=${answers[index]} onInput=${(e) => edit(e.target.value)} />
        </div>`;
      })}
      ${complete && html`<details><summary>Review combined reply</summary><pre>${combined(answers)}</pre></details>`}
    </div></fieldset>
    <div class="composer-row"><span class="quiet" role="status">${answered} of ${answers.length} answered</span><span class="spacer"></span>
      ${complete ? html`<button type="button" class="primary" disabled=${sending} onClick=${() => answer.send()}>${sending ? 'Sending…' : 'Send answers'}</button>`
        : html`<button type="button" onClick=${showUnanswered}>Go to question ${nextUnanswered + 1}</button>`}</div>
    ${error && !failed && html`<p class="error" role="status">${error}</p>`}
  </div>`;
}

// The snapshot keeps an answered question, and so this card and its notice, until the rollout shows the reply. A
// dismissed question leaves the next snapshot, so the conversation (`dismissed`) shows that notice; without it the form has no Dismiss.
export function FollowUp({ approval, session, app, dismissed, hold, failed }) {
  const target = agentTarget(session.conversation?.agent);
  const post = async (activity, payload) => {
    recordActivity(activity, { phase: 'started', target });
    const outcome = await api(`${pathOf(session)}/questions/${encodeURIComponent(approval.requestId)}`, payload);
    recordActivity(activity, outcome.ok ? { phase: 'succeeded', target } : { phase: 'failed', target, code: outcome.unanswered ? 'network-error' : 'request-failed' });
    return outcome;
  };
  const refresh = async () => { await app.refresh(); app.reloadBar(); };
  const answer = useAnswer(`${pathOf(session)}:answer:${approval.requestId}`, { post: ({ text }) => post('question.reply', { text }), done: refresh, hold });
  const [dismissing, setDismissing] = useState(false), { text, edit, error } = answer, busy = answer.sending || dismissing;
  const dismiss = async () => {
    setDismissing(true);
    const { ok, body } = await post('question.dismiss', { dismiss: true });
    if (ok) dismissed('Question dismissed.');
    answer.fail(ok ? '' : body.error || 'The question could not be updated.');
    await refresh();
    setDismissing(false);
  };
  if (answer.sent) return html`<p class="quiet" role="status">Reply submitted.</p>`;
  return html`<div class="composer">
    <${QuestionChoices} question=${approval.followUp} selected=${text} choose=${edit} />
    <textarea rows="2" aria-label="Your answer" placeholder="Choose an option or type your answer…" value=${text}
      disabled=${busy} onInput=${(e) => edit(e.target.value)} />
    <div class="composer-row"><span class="spacer"></span>
      ${dismissed && html`<button type="button" disabled=${busy} onClick=${dismiss}>Dismiss</button>`}
      <button type="button" class="primary" disabled=${busy || !text.trim()} onClick=${() => answer.send()}>Send reply</button></div>
    ${error && !failed && html`<p class="error" role="status">${error}</p>`}
  </div>`;
}

/** The messages that wait to go into a conversation, or that stopped, and why. OpenCode's come from other sessions, so the
    user can make them wait (`canHold`), which lets the user's own message go first. `sender`: who wrote one, where the card does not say it. */
export function MessageQueue({ queue, path, refresh }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const post = async (action, input) => {
    setBusy(true);
    const { ok, body } = await api(`${path}/${action}`, input);
    setError(ok ? '' : body.error || 'That could not be done. Try again.');
    setBusy(false);
    refresh();
  };
  return html`<div class="message-queue" role="status">
    <strong>${queue.error ? 'Stopped' : 'Queued'} (${queue.queued.length})</strong>
    ${queue.canHold && html`<button type="button" class=${queue.error ? 'primary' : 'ghost'} disabled=${busy || (!!queue.error && !!queue.sending)}
      title=${queue.error ? '' : 'Keep these messages until you choose Go on, so that yours can go first'} onClick=${() => post('queue', { hold: !queue.error })}>${queue.error ? 'Go on' : 'Hold'}</button>`}
    ${queue.error && html`<span class="error"> ${queue.error}</span>`}
    <ol>${queue.queued.map(({ requestId, sender, text }) => html`<li key=${requestId}>
      <button class="ghost" type="button" disabled=${busy || queue.sending === requestId}
        onClick=${() => post('withdraw', { requestId })}>${queue.sending === requestId ? 'Sending…' : 'Remove'}</button>
      <span>${sender && html`<small class="quiet">From ${sender}</small><br />`}${text}</span></li>`)}</ol>
    ${error && html`<p class="error" role="alert">${error}</p>`}
  </div>`;
}

/**
 * `panel`: the box stands at the bottom of a phone's panel over the graph, where the cards above it draw what waits, so it
 * draws no grouped questions. There `aside` says that a card has an answer field of its own: a box not in use then waits
 * folded, so that one field shows for a question.
 */
export function Composer({ session, blocks, app, busy, stop, initial, initialFiles, panel }) {
  const path = pathOf(session), key = `${path}:composer`;
  // The kept draft (drafts.js), unless the page opened this conversation with text or files of its own. A send
  // that settles while this composer shows the conversation reaches `settle`, whichever composer started it.
  const settle = useRef(null), settled = useRef((...outcome) => settle.current(...outcome)).current;
  const [opened] = useState(() => openDraft(path, session.status, settled, (gone) => setDraft((current) => current.text === gone ? { ...current, text: '' } : current)));
  const kept = initial || initialFiles?.length || !opened.exists ? undefined : opened;
  const [files, setFiles] = useState(() => initialFiles?.length ? initialFiles : kept?.files ?? []);
  const mounted = useRef(true);
  const [error, setError] = useReloadState(`${key}:error`, () => kept?.error ?? '');
  // Out, or held by a card that sends this same draft (held-press.js), so that it goes once.
  const { held } = useHeld(), [isOut, setSending] = useState(opened.sending), sending = isOut || held.some(({ draft }) => draft === path);
  // On a phone the composer folds behind a small button so the conversation has the screen (view.css); it opens with
  // text the page brought back, and folds again once a send is confirmed. Wider layouts always show it.
  const [open, setOpen] = useReloadState(`${key}:open`, () => !panel && (!!initial || !!initialFiles?.length || !!kept?.text || !!kept?.files?.length)), message = useRef(null);
  useHoldReload(!!files.length);
  // Keep the queue notice until the conversation shows the submitted follow-up.
  const [queued, setQueued] = useReloadState(`${key}:queue`, () => null);
  useEffect(() => {
    if (queued === null) return;
    const shown = typeof queued === 'string'
      ? blocks.findLast((block) => block.kind === 'user')?.text.trim() === queued.trim()
      : blocks.some((block) => block.kind === 'user' && block.attachmentId === queued.attachmentId);
    if (shown) setQueued(null);
  }, [blocks, queued]);
  const claude = session.conversation?.agent === 'claude';
  const blocked = claude && session.status === 'blocked';
  const question = blocked ? session.prompt?.question : null;
  const [{ text, draftQuestion }, setDraft] = useReloadState(key, () => kept
    ? { text: kept.text, draftQuestion: kept.draftQuestion } : { text: initial ?? '', draftQuestion: question?.id });
  // A change of text or files gives the next send a new request ID (drafts.js).
  useLayoutEffect(() => editDraft(path, { text, draftQuestion, files }), [text, draftQuestion, files]);
  useLayoutEffect(() => showStatus(path, session.status), [session.status]);
  const latest = useRef(null);
  latest.current = { text, draftQuestion, files };
  useLayoutEffect(() => () => { mounted.current = false; closeDraft(path, settled, latest.current); }, []);
  const replyTo = files.length ? undefined : question?.id;
  const promptChanged = !files.length && !!text && draftQuestion !== question?.id;
  const closedQuestion = promptChanged && !question;
  // Resume and send: a stopped Claude Code conversation is resumed only when this send asks for it, and the server delivers only after the resume is confirmed. Resume alone sends nothing.
  const stopped = session.status === 'stopped';
  const pending = session.messageQueue;
  const kind = followUpKind(session), queues = kind === 'queue', queueAgy = queues && !claude;
  // Not without its folder, where a resume can only fail.
  const resumable = kind === 'resume' && !session.instead, [resuming, setResuming] = useState(false);
  // When Claude Code would answer a resume with a copy because of a stale record, the button the user pressed becomes
  // a confirmation ('resume' or 'send') for about 10 seconds. Only a click on it confirms; Enter never does.
  const [offer, setOffer] = useState(null), staleOffer = offer?.button ?? null, offerText = useRef('');
  useEffect(() => {
    if (!offer) return;
    // When the offer lapses, its instruction goes too, unless another message replaced it.
    const timer = setTimeout(() => {
      setOffer(null);
      setError((current) => current === offerText.current ? '' : current);
    }, 10_000);
    return () => clearTimeout(timer);
  }, [offer]);
  useEffect(() => setOffer(null), [pathOf(session)]);
  const offerClear = (button, reason) => {
    setOffer({ button });
    offerText.current = `${reason} Choose ${button === 'send' ? 'Clear stale record, resume and send' : 'Clear stale record and resume'} to delete that record and resume.`;
    setError(offerText.current);
  };
  const edit = (value) => setDraft({ text: value, draftQuestion: question?.id });
  // A screen-only insertion appends to the current draft. It never invokes send or chooses a session.
  // While sending, appending would keep the submitted text in the draft after delivery.
  useLayoutEffect(() => {
    if (sending) return;
    return app.registerCodeDraft(path, (reference) => {
      setDraft(({ text }) => ({ text: text ? `${text}\n\n${reference}` : reference, draftQuestion: question?.id }));
      setOpen(true);
      requestAnimationFrame(() => message.current?.focus());
    });
  }, [app, path, sending, question?.id]);
  const attachments = useAttachments({ files, setFiles, limits: session.attachmentLimits, disabled: sending, setError });
  // A session that cannot get the message: `to`, its project's orchestrator, gets it, or nobody does.
  const { instead } = session, to = instead?.to, lost = !!instead && !to, went = !sending && wentTo(path);
  // Sessions named with @: the message a send carries adds their references under the typed text (mentions.js).
  const mentions = useMentions({ path, session, app, text, setText: edit, textarea: message, disabled: sending });
  const waits = to ? '' : waitsFor(session), filled = !!files.length || !!text.trim(), canSend = filled && !lost && !waits;
  // Another project's orchestrator, asked with the message as written. A session on another device, or an OpenCode one, has no mailbox to answer with, and one that gets no message cannot go on with the answer.
  const canAsk = !session.device && session.conversation?.agent !== 'opencode' && !instead && !files.length, [asking, setAsking] = useState(false);
  // The draft and files stay as they are. The refreshed snapshot shows Send once Claude Code lists the worker.
  const resume = async () => {
    if (resuming || sending) return;
    setResuming(true);
    const confirmed = staleOffer === 'resume';
    const target = confirmed ? 'clear-stale' : 'resume';
    setOffer(null);
    recordActivity('session.resume', { phase: 'started', target });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/resume`, confirmed ? { clearStaleClaim: true } : {});
    if (ok) recordActivity('session.resume', { phase: 'succeeded', target });
    else recordActivity('session.resume', { phase: 'failed', target, code: body.staleClaim ? 'stale-claim' : unanswered ? 'network-error' : 'resume-failed' });
    if (!mounted.current) { app.reloadBar(); return; }
    if (!ok && body.staleClaim) offerClear('resume', body.error);
    else setError(ok ? '' : body.error || 'Claude Code did not resume this conversation.');
    await app.refresh();
    app.reloadBar();
    if (mounted.current) setResuming(false);
  };
  // `clearStale`: the click on the send button while it offers to clear a stale record.
  const send = async (answerTo, clearStale = false) => {
    if (!canSend || sending || resuming || (answerTo && promptChanged)) return;
    setSending(true);
    setOffer(null);
    forgetDraft(path);
    // A retry uses the same request ID until the draft, its mentions or delivery choice changes.
    const delivered = messageFor(session, mentions.message, instead, instead?.about);
    const requestId = startSend(path, { text: delivered, draft: text, own: mentions.message, answerTo });
    // A text-only send leaves the editor open, so clear only the submitted text.
    const sent = text, sentFiles = files;
    const payload = { text: delivered, requestId };
    if (answerTo) payload.answerTo = answerTo;
    if (instead?.about && session.asked) payload.asked = session.asked;
    if (resumable && clearStale) payload.clearStaleClaim = true;
    const outcome = await postMessage(session, payload, files, instead);
    if (!settleSend(path, outcome, { text: sent, message: delivered, files: sentFiles })) app.reloadBar();
  };
  // `failure`: what to show for a send that failed; the draft keeps it until its text changes or another send starts.
  // `delivered`: the message the send carried, with any mentions' references; the queued notice waits for the
  // conversation to show it.
  settle.current = ({ ok, body, read, went }, failure, sent, delivered = sent, about, sentFiles) => {
    setSending(false);
    // On a failure the error and the typed text stay.
    if (read) return setError(failure);
    if (!ok && body.staleClaim) { offerClear(stopped ? 'send' : 'resume', body.error); return app.refresh(); }
    if (!ok) { setError(failure); return app.refresh(); }
    setError('');
    // A card may have sent the draft's text while files were added here.
    setFiles((current) => current === sentFiles ? [] : current);
    if (latest.current.text === sent && latest.current.files === sentFiles) setOpen(false);
    app.sent();
    setQueued(claude && !went && body.status === 'queued' ? (body.attachmentId ? { attachmentId: body.attachmentId } : delivered) : null);
    setDraft((current) => current.text === sent ? { ...current, text: '' } : current);
    app.reloadBar();
    app.refresh();
  };
  const onKeyDown = (event) => {
    if (mentions.onKeyDown(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!promptChanged || to) send(replyTo);
    }
    if (event.key === 'Escape' && busy) { event.preventDefault(); stop(); }
  };
  const used = session.contextUsed;
  const prompted = blocked && !!(question || session.prompt?.group);
  // A question shows its choices first, so only a plain message box takes the keyboard on opening.
  const unfold = () => {
    setOpen(true);
    if (!prompted) requestAnimationFrame(() => message.current?.focus());
  };
  return html`<div class="composer-area ${panel ? 'in-panel' : ''} ${open || (panel && !panel.aside) ? '' : 'folded'}"><div class="column">
    ${(!panel || panel.aside) && html`<div class="composer-meta">
      ${panel ? '' : html`${session.branch ? html`<span class="chip"><span class="glyph">⑂</span> ${session.branch}</span>` : ''}
      ${used !== undefined ? html`<span class="context">Context <span class="meter"><span style=${{ width: `${Math.round(used * 100)}%` }}></span></span> ${Math.round(used * 100)}%</span>` : ''}`}
      <button type="button" class="ghost composer-fold" onClick=${() => setOpen(false)}>Hide</button>
    </div>`}
    ${pending && html`<${MessageQueue} queue=${pending} path=${path} refresh=${app.refresh} />`}
    ${!panel && blocked && session.prompt?.group && !session.cannotSend && html`<${GroupReply} key=${session.prompt.group.id}
      group=${session.prompt.group} session=${session} app=${app} />`}
    ${to && !session.cannotSend && html`<p class="receives">${receiverFor(session.title, to, lineFor(session, instead.about), 'your message')}</p>`}
    ${lost && !session.cannotSend && html`<p class="quiet">${LOST}${filled ? ' Your draft stays here.' : ''}</p>`}
    ${session.settingsWarning && html`<p class="settings-warning" role="status">${session.settingsNote}</p>`}
    ${asking && canAsk && !session.cannotSend && html`<${AskAProject} key=${path} session=${session} text=${mentions.message} app=${app} />`}
    ${!session.cannotSend ? html`<div class="composer">
      ${mentions.picker}
      ${attachments.tray}
      ${replyTo ? html`<${QuestionChoices} question=${question} selected=${promptChanged ? undefined : text} choose=${edit} />` : ''}
      ${(!lost || filled) && html`<textarea ref=${message} rows=${panel ? 1 : 2} value=${text} readOnly=${lost || (sending && !!files.length)}
        onPaste=${attachments.onPaste} onFocus=${() => panel && setOpen(true)} onInput=${(event) => { edit(event.target.value); mentions.track(); }} onKeyDown=${onKeyDown}
        onKeyUp=${mentions.track} onClick=${mentions.track} onBlur=${mentions.onBlur} ...${mentions.textareaProps}
        placeholder=${files.length ? 'Add a caption (optional)…' : to ? `Write to ${to.title}…` : panel ? panel.placeholder : replyTo ? 'Choose an option or type your reply…' : queueAgy ? 'Queue a follow-up for the next turn…' : session.conversation?.agent === 'opencode' ? 'Give OpenCode a follow-up task…' : `Give ${session.agentName} a follow-up task, or ${mentions.available ? 'type @ to mention a session' : 'steer the current run'}…`}
        aria-label="Message"></textarea>`}
      ${mentions.block}
      <div class="composer-row">
        <${SettingsMenu} session=${session} app=${app} onStaleClaim=${(reason) => offerClear('resume', reason)} />
        ${!lost && attachments.attach('ghost')}
        ${canAsk && html`<button type="button" class="ghost" aria-expanded=${asking} onClick=${() => setAsking(!asking)}>Ask a project</button>`}
        <span class="spacer"></span>
        ${busy ? html`<button type="button" class="icon stop" title="Stop (Esc)" onClick=${stop}>■</button>` : ''}
        ${blocked ? html`<button type="button" disabled=${sending} title="Dismiss the prompt and stop the run" onClick=${stop}>Stop run</button>` : ''}
        ${replyTo ? html`<button type="button" disabled=${sending || !canSend} onClick=${() => send()}>Queue follow-up</button>` : ''}
        ${resumable ? html`<button type="button" class=${staleOffer === 'resume' ? 'armed' : ''} aria-busy=${resuming} disabled=${resuming || sending}
          title=${staleOffer === 'resume' ? "Delete Claude Code's stale record of this conversation, then resume it" : 'Run this conversation again without sending a message'}
          onClick=${resume}>${resuming ? 'Resuming…' : staleOffer === 'resume' ? 'Clear stale record and resume' : 'Resume'}</button>` : ''}
        ${!lost && html`<button type="button" class=${staleOffer === 'send' && stopped ? 'primary armed' : 'primary'} aria-busy=${sending} disabled=${sending || resuming || !canSend || (replyTo && promptChanged)}
          onClick=${() => send(replyTo, staleOffer === 'send' && stopped && !replyTo)}>${sending ? 'Sending…' : to ? `Send to ${to.title}` : replyTo ? 'Send reply' : stopped ? (staleOffer === 'send' ? 'Clear stale record, resume and send' : 'Resume and send') : closedQuestion ? 'Send as follow-up' : blocked && session.prompt?.group ? 'Queue follow-up' : queues || blocked ? 'Queue' : 'Send'}</button>`}
      </div>
    </div>` : html`<p class="quiet">${session.cannotSend}</p>`}
    ${!session.cannotSend && !lost && (!panel || promptChanged || (question && files.length > 0)) && html`<div class="composer-foot">${panel && question && files.length ? html`<span>A message with files waits for the next turn. It does not answer the question.</span>` : to ? html`<span class="spacer"></span><span>Enter to send · Shift+Enter for a new line</span>` : stopped && claude ? html`<span>Resume runs this conversation again without a message. Resume and send runs it again under its own ID, then sends. Your draft stays here if either step fails.</span>` : closedQuestion ? html`<span>This question closed. Edit your draft or use the send button to start a new turn.</span>` : blocked
      ? html`<span>${promptChanged ? 'The question changed. Edit your reply or choose an option to answer it.' : 'Queued follow-ups wait until Claude can start its next turn.'}</span>`
      : html`<span class="spacer"></span><span>${busy ? 'Esc to stop · ' : ''}${waits || html`Enter to ${queueAgy ? 'queue' : 'send'} · Shift+Enter for a new line`}</span>`}</div>`}
    ${error ? html`<p class="error" role="status">${error}</p>`
      : went ? html`<p class="quiet" role="status">Sent to ${went.title}. It does not show in this chat. <button type="button" class="link" onClick=${() => app.openChat(went.conversation)}>Open its chat</button></p>`
      : queued !== null ? html`<p class="quiet" role="status">Follow-up queued for Claude’s next turn.</p>` : ''}
    <button type="button" class=${prompted ? 'composer-unfold primary' : 'composer-unfold'} onClick=${unfold}>
      <span aria-hidden="true">✎</span> ${prompted || (panel && session.asked) ? 'Reply' : text.trim() || files.length ? 'Draft' : 'Message'}</button>
  </div></div>`;
}

// One menu for model, effort and permission mode, using the choices in the snapshot.
function SettingsMenu({ session, app, onStaleClaim }) {
  const [open, setOpen] = useState(false), [error, setError] = useState(''), [saving, setSaving] = useState(null);
  // OpenCode's models, as the server last read them; they show in this menu's place while the user chooses one.
  const manyModels = session.agent === 'opencode', [list, setList] = useState(null), [listing, setListing] = useState(false), [listError, setListError] = useState(''), modelButton = useRef(null), returns = useRef(false);
  useEffect(() => {
    if (!manyModels || !open) return setListing(false);
    let current = true;
    api('/api/choices/opencode').then(({ ok, body }) => { if (current) { if (ok) setList(body); setListError(ok ? '' : body.error || 'The models could not be read. Open this menu again.'); } });
    return () => { current = false; };
  }, [manyModels, open]);
  const closeList = () => { returns.current = true; setListing(false); };
  // The keyboard goes back to the Model button, which is off while the choice is saved.
  useEffect(() => {
    if (!returns.current || listing || saving) return;
    returns.current = false;
    if (document.activeElement === document.body) modelButton.current?.focus({ preventScroll: true });
  }, [listing, saving]);
  const directClaude = session.conversation?.agent === 'claude';
  const resumes = directClaude && session.status === 'stopped';
  const { models, efforts, permissionModes } = session.choices;
  // Keep Antigravity's current model (sent as null): this app stops choosing, and agy keeps the conversation's model.
  // Offered whenever there is a model to choose or leave, so a recorded model agy refuses can be left even when agy
  // lists none.
  const modelOptions = session.agent === 'antigravity' && (session.model || models.length)
    ? [{ id: '', label: 'Keep Antigravity’s current model' }, ...models] : models;
  // A page never waits for agy's model list, so one read before the list first arrives (as every open page is, right
  // after a restart) has none. Ask the + form's route, which waits for it, and draw the page again once agy listed some.
  const awaitingModels = session.agent === 'antigravity' && !models.length;
  useEffect(() => {
    if (!awaitingModels) return;
    let current = true;
    api('/api/choices/antigravity').then(({ ok, body }) => { if (current && ok && body.models?.length) app.refresh(); });
    return () => { current = false; };
  }, [awaitingModels, pathOf(session)]);
  if (!models.length && !efforts.length && !permissionModes.length)
    return html`<span class="settings quiet"><${AgentMark} agent=${session.agent} /> ${session.agentName}</span>`;
  const SETTING_TARGETS = { model: 'model', effort: 'effort', permissionMode: 'permission-mode' };
  const change = async (key, value) => {
    setSaving({ key, value });
    setError('');
    const target = SETTING_TARGETS[key];
    recordActivity('session.setting', { phase: 'started', target });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/settings`, { [key]: value });
    if (ok) recordActivity('session.setting', { phase: 'succeeded', target });
    else recordActivity('session.setting', { phase: 'failed', target, code: body.staleClaim ? 'stale-claim' : unanswered ? 'network-error' : 'setting-failed' });
    // A stale record: the composer's Resume offers to clear it; the setting is chosen again after the resume.
    if (!ok && body.staleClaim) onStaleClaim(body.error);
    setError(ok ? '' : body.staleClaim ? 'Resume below offers to clear a stale record first. Once the conversation runs, change the setting again.'
      : body.error || 'The setting could not be changed.');
    await app.refresh();
    if (resumes) app.reloadBar();
    setSaving(null);
  };
  const select = (label, key, value, options) => options.length ? html`<label>${label}
    <select value=${value ?? ''} disabled=${!!saving || !!session.settingsUnavailable} onChange=${(event) => change(key, event.target.value || null)}>
      ${!value ? (options.some((option) => option.id === '') ? '' : html`<option value="" disabled>${directClaude ? `Choose ${label.toLowerCase()}` : 'Default'}</option>`)
        : !options.some((option) => option.id === value) ? html`<option value=${value} disabled>${value}</option>` : ''}
      ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}
    </select></label>` : '';
  const mode = permissionLabel(session);
  const summary = [session.model, session.effort, mode || (permissionModes.length ? 'Permissions' : ''), session.settingsWaiting && 'from your next message'].filter(Boolean).join(' · ');
  const note = saving ? 'Applying setting…' : session.settingsUnavailable || session.settingsNote
    || (resumes ? 'Changing model or effort resumes Claude Code without sending a message.' : '');
  return html`<div class="settings">
    <button type="button" class="ghost" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${AgentMark} agent=${session.agent} /> ${session.agentName}${summary ? ` · ${summary}` : ''} ⌄</button>
    <div class="settings-menu" hidden=${!open} inert=${!open}>
      ${listing ? html`<div class="model-head"><button type="button" class="icon" aria-label="Back to the settings" onClick=${closeList}>‹</button><strong>Model</strong></div>
        <${ModelList} list=${list} value=${session.model} close=${closeList} loaded=${(read) => { setList(read); app.refresh(); }}
          choose=${(id) => { closeList(); if (id !== session.model) change('model', id); }} />` : html`
      ${manyModels ? html`<label>Model<button type="button" class="model-button" ref=${modelButton} disabled=${!!saving || !!session.settingsUnavailable} onClick=${() => setListing(true)}>
        <span>${list?.models.find(({ id }) => id === session.model)?.label ?? session.model ?? 'Default'}</span><span aria-hidden="true">⌄</span></button></label>`
        : select('Model', 'model', session.model, modelOptions)}
      ${select('Effort', 'effort', session.effort, [...session.agent === 'opencode' && efforts.length ? [{ id: '', label: 'Default' }] : [], ...efforts.map((effort) => ({ id: effort, label: effort }))])}
      ${select('Permission mode', 'permissionMode', session.permissionMode, permissionModes)}
      ${note ? html`<p class="quiet" role="status">${note}</p>` : ''}`}
      ${error || listError ? html`<p class="error" role="alert">${error || listError}</p>` : ''}
    </div>
  </div>`;
}
