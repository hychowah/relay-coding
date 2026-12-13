// Replies and follow-ups for an existing session, with its draft kept in this browser (drafts.js).
import { AgentMark, api, html, pathOf, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { keepForReload, takeReloadValue, useHoldReload, useReloadState } from './refresh.js';
import { closeDraft, editDraft, openDraft, settleSend, showStatus, startSend, uuid } from './drafts.js';

function QuestionChoices({ question, selected, choose }) {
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

// Keep the original request ID when the user retries an unconfirmed Claude send after a refresh.
function useClaudeAttempt(key) {
  const attempt = useRef(null);
  useLayoutEffect(() => {
    attempt.current = takeReloadValue(key, () => null);
    return keepForReload(key, () => attempt.current);
  }, [key]);
  return attempt;
}

// Claude's daemon resolves the whole prompt with one string under its first question.
function GroupReply({ group, session, app }) {
  const key = `${pathOf(session)}:group:${group.id}`;
  const [answers, setAnswers] = useReloadState(key, () => group.questions.map(() => ''));
  const [sent, setSent] = useReloadState(`${key}:sent`, () => false);
  const [sending, setSending] = useState(false), [error, setError] = useReloadState(`${key}:error`, () => '');
  const attempt = useClaudeAttempt(`${key}:attempt`);
  const fields = useRef(null);
  const answered = answers.filter((answer) => answer.trim()).length;
  const complete = answered === answers.length;
  const nextUnanswered = answers.findIndex((answer) => !answer.trim());
  const showUnanswered = () => {
    const question = fields.current.children[nextUnanswered];
    question.querySelector('input, textarea').focus({ preventScroll: true });
    question.scrollIntoView({ block: 'start', inline: 'nearest' });
  };
  const text = group.questions.map((q, i) => `${i + 1}. ${q.text}\n${answers[i]}`).join('\n\n');
  // Relay's sandbox blocks native form submission before it dispatches a submit event.
  const sendAnswers = async () => {
    if (!complete || sending || sent) return;
    if (attempt.current?.text !== text) attempt.current = { text, requestId: uuid() };
    setSending(true);
    recordActivity('question.reply', { phase: 'started', target: 'group' });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/messages`, { ...attempt.current, answerTo: group.id });
    setSending(false);
    if (ok) {
      recordActivity('question.reply', { phase: 'succeeded', target: 'group' });
      setSent(true);
    } else recordActivity('question.reply', { phase: 'failed', target: 'group', code: unanswered ? 'network-error' : 'reply-failed' });
    setError(ok ? '' : body.error || 'Delivery was not confirmed. Check the conversation before trying again.');
    app.refresh();
    app.reloadBar();
  };
  if (sent) return html`<p class="quiet" role="status">Answers sent.</p>`;
  return html`<div class="composer group-reply">
    <strong>Claude has ${group.questions.length} questions</strong>
    <fieldset disabled=${sending}><div class="group-fields" ref=${fields}>
      ${group.questions.map((q, index) => {
        const edit = (value) => setAnswers((current) => current.map((answer, i) => i === index ? value : answer));
        return html`<div key=${q.id}>
          <${QuestionChoices} question=${q} selected=${answers[index]} choose=${edit} />
          <textarea rows="1" aria-label=${'Your answer to ' + q.text} placeholder="Choose an option or type your answer…"
            value=${answers[index]} onInput=${(e) => edit(e.target.value)} />
        </div>`;
      })}
      ${complete && html`<details><summary>Review combined reply</summary><pre>${text}</pre></details>`}
    </div></fieldset>
    <div class="composer-row"><span class="quiet" role="status">${answered} of ${answers.length} answered</span><span class="spacer"></span>
      ${complete ? html`<button type="button" class="primary" disabled=${sending} onClick=${sendAnswers}>${sending ? 'Sending…' : 'Send answers'}</button>`
        : html`<button type="button" onClick=${showUnanswered}>Go to question ${nextUnanswered + 1}</button>`}</div>
    ${error && html`<p class="error" role="status">${error}</p>`}
  </div>`;
}

// The snapshot keeps an answered question, and so this card and its notice, until the rollout shows the reply. A
// dismissed question leaves the next snapshot, so the conversation (`dismissed`) shows that notice.
export function FollowUp({ approval, session, app, dismissed }) {
  const key = `${pathOf(session)}:answer:${approval.requestId}`;
  const [text, edit] = useReloadState(key, () => '');
  const [busy, setBusy] = useState(false), [error, setError] = useReloadState(`${key}:error`, () => '');
  const [notice, setNotice] = useReloadState(`${key}:notice`, () => '');
  const submit = async (dismiss) => {
    if (busy || notice || (!dismiss && !text.trim())) return;
    setBusy(true);
    const activity = dismiss ? 'question.dismiss' : 'question.reply';
    const target = agentTarget(session.conversation?.agent);
    recordActivity(activity, { phase: 'started', target });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/questions/${encodeURIComponent(approval.requestId)}`, dismiss ? { dismiss: true } : { text });
    if (ok) recordActivity(activity, { phase: 'succeeded', target });
    else recordActivity(activity, { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    if (ok && dismiss) dismissed('Question dismissed.');
    else if (ok) setNotice('Reply submitted.');
    else setError(body.error || 'The question could not be updated.');
    await app.refresh();
    app.reloadBar();
    setBusy(false);
  };
  if (notice) return html`<p class="quiet" role="status">${notice}</p>`;
  return html`<form class="composer" onSubmit=${(e) => { e.preventDefault(); submit(false); }}>
    <${QuestionChoices} question=${approval.followUp} selected=${text} choose=${edit} />
    <textarea rows="2" aria-label="Your answer" placeholder="Choose an option or type your answer…" value=${text}
      disabled=${busy} onInput=${(e) => edit(e.target.value)} />
    <div class="composer-row"><span class="spacer"></span>
      <button type="button" disabled=${busy} onClick=${() => submit(true)}>Dismiss</button>
      <button type="submit" class="primary" disabled=${busy || !text.trim()}>Send reply</button></div>
    ${error && html`<p class="error" role="status">${error}</p>`}
  </form>`;
}

// Encode only after Send. Choosing, pasting and removing files stay local to this composer.
function readFiles(files) {
  return Promise.all(files.map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, mimeType: file.type || 'application/octet-stream',
      content: reader.result.slice(reader.result.indexOf(',') + 1) });
    reader.onerror = () => reject(new Error(`${file.name} could not be read. Remove it and attach it again.`));
    reader.readAsDataURL(file);
  })));
}

// A whole pick or paste goes in, or none of it does; the files already chosen stay. The server checks the same limits.
function addFiles(current, added, { files, fileBytes, messageBytes }) {
  const next = [...current, ...added];
  const total = next.reduce((sum, file) => sum + file.size, 0);
  if (next.length > files || next.some((file) => !file.size || file.size > fileBytes) || total > messageBytes)
    return { error: `Attach up to ${files} nonempty files, ${fileBytes / (1024 * 1024)} MiB each and ${messageBytes / (1024 * 1024)} MiB in all.` };
  return { files: next };
}

// One chosen file. An image shows a preview made by this page from the user's own file; its URL lives as long as the chip.
function AttachmentChip({ file, remove, disabled }) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => { URL.revokeObjectURL(url); setPreview(null); };
  }, [file]);
  return html`<div class="attachment-chip">
    ${preview && html`<img class="attachment-preview" src=${preview} alt="" onError=${() => setPreview(null)} />`}
    <span class="attached-name" title=${file.name}>${file.name}</span>
    <button type="button" class="ghost" disabled=${disabled} aria-label=${'Remove ' + file.name} onClick=${remove}>Remove</button>
  </div>`;
}

export function Composer({ session, blocks, app, busy, stop, initial, initialFiles }) {
  const path = pathOf(session), key = `${path}:composer`;
  // The kept draft (drafts.js), unless the page opened this conversation with text or files of its own. A send
  // that settles while this composer shows the conversation reaches `settle`, whichever composer started it.
  const settle = useRef(null), settled = useRef((...outcome) => settle.current(...outcome)).current;
  const [opened] = useState(() => openDraft(path, session.status, settled));
  const kept = initial || initialFiles?.length || !opened.exists ? undefined : opened;
  const [files, setFiles] = useState(() => initialFiles?.length ? initialFiles : kept?.files ?? []), picker = useRef(null);
  const mounted = useRef(true);
  const [error, setError] = useReloadState(`${key}:error`, () => kept?.error ?? '');
  const [sending, setSending] = useState(opened.sending);
  // On a phone the composer folds behind a small button so the conversation has the screen (view.css); it opens with
  // text the page brought back, and folds again once a send is confirmed. Wider layouts always show it.
  const [open, setOpen] = useReloadState(`${key}:open`, () => !!initial || !!initialFiles?.length || !!kept?.text || !!kept?.files?.length), message = useRef(null);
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
  const stopped = session.status === 'stopped', queues = claude && session.status === 'running';
  const resumable = claude && stopped, [resuming, setResuming] = useState(false);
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
  useLayoutEffect(() => app.registerCodeDraft(pathOf(session), (selection) => {
    const reference = `Code from ${selection.file}:${selection.from}-${selection.to}\n\n${selection.text}`;
    edit(text ? `${text}\n\n${reference}` : reference);
    setOpen(true);
    requestAnimationFrame(() => document.querySelector('.chat-panel textarea[aria-label="Message"]')?.focus());
  }), [app, pathOf(session), text, question?.id]);
  const selectFiles = (added) => {
    if (sending || !added.length) return;
    const result = addFiles(files, [...added], session.attachmentLimits);
    if (result.error) {
      recordActivity('attachment.add', { phase: 'failed', code: 'limit-exceeded' });
      return setError(result.error);
    }
    recordActivity('attachment.add', { phase: 'succeeded' });
    setFiles(result.files);
    setError('');
  };
  const canSend = !!files.length || !!text.trim();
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
    const target = agentTarget(session.conversation?.agent);
    recordActivity('message.send', { phase: 'started', target });
    // A retry uses the same request ID until the draft or delivery choice changes.
    const requestId = startSend(path, { text, answerTo });
    // A text-only send leaves the editor open, so clear only the submitted text.
    const sent = text, sentFiles = files;
    const payload = { text, requestId };
    if (answerTo) payload.answerTo = answerTo;
    if (claude && stopped) payload.resume = true;
    if (claude && stopped && clearStale) payload.clearStaleClaim = true;
    let outcome = null;
    if (files.length) {
      try { payload.files = await readFiles(files); }
      catch (error) { outcome = { ok: false, body: { error: error.message }, read: true }; }
    }
    outcome ??= await api(`${path}/messages`, payload);
    if (outcome.ok) recordActivity('message.send', { phase: 'succeeded', target });
    else recordActivity('message.send', { phase: 'failed', target, code: outcome.read ? 'file-read-failed'
      : outcome.body.staleClaim ? 'stale-claim' : outcome.unanswered ? 'network-error' : 'send-failed' });
    if (!settleSend(path, outcome, { text: sent, files: sentFiles })) app.reloadBar();
  };
  // `failure`: what to show for a send that failed; the draft keeps it until its text changes or another send starts.
  settle.current = ({ ok, body, read }, failure, sent) => {
    setSending(false);
    // On a failure the error and the typed text stay.
    if (read) return setError(failure);
    if (!ok && body.staleClaim) { offerClear(stopped ? 'send' : 'resume', body.error); return app.refresh(); }
    if (!ok) { setError(failure); return app.refresh(); }
    setError('');
    setFiles([]);
    setOpen(false);
    app.sent();
    setQueued(body.status === 'queued' ? (body.attachmentId ? { attachmentId: body.attachmentId } : sent) : null);
    setDraft((current) => current.text === sent ? { ...current, text: '' } : current);
    app.reloadBar();
    app.refresh();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!promptChanged) send(replyTo);
    }
    if (event.key === 'Escape' && busy) { event.preventDefault(); stop(); }
  };
  const used = session.contextUsed;
  const asking = blocked && !!(question || session.prompt?.group);
  // A question shows its choices first, so only a plain message box takes the keyboard on opening.
  const unfold = () => {
    setOpen(true);
    if (!asking) requestAnimationFrame(() => message.current?.focus());
  };
  return html`<div class=${open ? 'composer-area' : 'composer-area folded'}><div class="column">
    <div class="composer-meta">
      ${session.branch ? html`<span class="chip"><span class="glyph">⑂</span> ${session.branch}</span>` : ''}
      ${used !== undefined ? html`<span class="context">Context <span class="meter"><span style=${{ width: `${Math.round(used * 100)}%` }}></span></span> ${Math.round(used * 100)}%</span>` : ''}
      <button type="button" class="ghost composer-fold" onClick=${() => setOpen(false)}>Hide</button>
    </div>
    ${blocked && session.prompt?.group && !session.cannotSend && html`<${GroupReply} key=${session.prompt.group.id}
      group=${session.prompt.group} session=${session} app=${app} />`}
    ${!session.cannotSend ? html`<div class="composer">
      ${files.length ? html`<div class="attachment-tray">${files.map((file) => html`<${AttachmentChip} file=${file} disabled=${sending}
        remove=${() => { setFiles(files.filter((chosen) => chosen !== file)); setError(''); }} />`)}</div>` : ''}
      ${replyTo ? html`<${QuestionChoices} question=${question} selected=${promptChanged ? undefined : text} choose=${edit} />` : ''}
      <textarea ref=${message} rows="2" value=${text} readOnly=${sending && !!files.length}
        onPaste=${(event) => {
          if (!session.attachmentLimits || !event.clipboardData?.files.length) return;
          event.preventDefault();
          selectFiles(event.clipboardData.files);
        }} onInput=${(event) => edit(event.target.value)} onKeyDown=${onKeyDown}
        placeholder=${files.length ? 'Add a caption (optional)…' : replyTo ? 'Choose an option or type your reply…' : `Give ${session.agentName} a follow-up task, or steer the current run…`}
        aria-label="Message"></textarea>
      <div class="composer-row">
        <${SettingsMenu} session=${session} app=${app} onStaleClaim=${(reason) => offerClear('resume', reason)} />
        ${session.attachmentLimits ? html`<input ref=${picker} type="file" multiple hidden onChange=${(event) => {
          selectFiles(event.target.files);
          event.target.value = '';
        }} />
        <button type="button" class="ghost" disabled=${sending} title="Attach pictures or files" onClick=${() => picker.current.click()}>Attach</button>` : ''}
        <span class="spacer"></span>
        ${busy ? html`<button type="button" class="icon stop" title="Stop (Esc)" onClick=${stop}>■</button>` : ''}
        ${blocked ? html`<button type="button" disabled=${sending} title="Dismiss the prompt and stop the run" onClick=${stop}>Stop run</button>` : ''}
        ${replyTo ? html`<button type="button" disabled=${sending || !canSend} onClick=${() => send()}>Queue follow-up</button>` : ''}
        ${resumable ? html`<button type="button" class=${staleOffer === 'resume' ? 'armed' : ''} aria-busy=${resuming} disabled=${resuming || sending}
          title=${staleOffer === 'resume' ? "Delete Claude Code's stale record of this conversation, then resume it" : 'Run this conversation again without sending a message'}
          onClick=${resume}>${resuming ? 'Resuming…' : staleOffer === 'resume' ? 'Clear stale record and resume' : 'Resume'}</button>` : ''}
        <button type="button" class=${staleOffer === 'send' && stopped ? 'primary armed' : 'primary'} aria-busy=${sending} disabled=${sending || resuming || !canSend || (replyTo && promptChanged)}
          onClick=${() => send(replyTo, staleOffer === 'send' && stopped && !replyTo)}>${sending ? 'Sending…' : replyTo ? 'Send reply' : stopped ? (staleOffer === 'send' ? 'Clear stale record, resume and send' : 'Resume and send') : closedQuestion ? 'Send as follow-up' : blocked && session.prompt?.group ? 'Queue follow-up' : queues || blocked ? 'Queue' : 'Send'}</button>
      </div>
    </div>` : html`<p class="quiet">${session.cannotSend}</p>`}
    ${!session.cannotSend && html`<div class="composer-foot">${stopped && claude ? html`<span>Resume runs this conversation again without a message. Resume and send runs it again under its own ID, then sends. Your draft stays here if either step fails.</span>` : closedQuestion ? html`<span>This question closed. Edit your draft or use the send button to start a new turn.</span>` : blocked
      ? html`<span>${promptChanged ? 'The question changed. Edit your reply or choose an option to answer it.' : 'Queued follow-ups wait until Claude can start its next turn.'}</span>`
      : html`<span class="spacer"></span><span>${busy ? 'Esc to stop · ' : ''}Enter to send · Shift+Enter for a new line</span>`}</div>`}
    ${error ? html`<p class="error" role="status">${error}</p>`
      : queued !== null ? html`<p class="quiet" role="status">Follow-up queued for Claude’s next turn.</p>` : ''}
    <button type="button" class=${asking ? 'composer-unfold primary' : 'composer-unfold'} onClick=${unfold}>
      <span aria-hidden="true">✎</span> ${asking ? 'Reply' : text.trim() || files.length ? 'Draft' : 'Message'}</button>
  </div></div>`;
}

// One menu for model, effort and permission mode, using the choices in the snapshot.
function SettingsMenu({ session, app, onStaleClaim }) {
  const [open, setOpen] = useState(false), [error, setError] = useState(''), [saving, setSaving] = useState(null);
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
  // The idle pin shows for a saved background job; on an unchecked Claude Code version it is greyed out with the reason.
  const retainable = typeof session.keepRunningWhenIdle === 'boolean', retentionNote = session.keepRunningUnavailable;
  if (!models.length && !efforts.length && !permissionModes.length && !retainable && !retentionNote)
    return html`<span class="settings quiet"><${AgentMark} agent=${session.agent} /> ${session.agentName}</span>`;
  const SETTING_TARGETS = { model: 'model', effort: 'effort', permissionMode: 'permission-mode', keepRunningWhenIdle: 'keep-running' };
  const change = async (key, value) => {
    setSaving({ key, value });
    setError('');
    const target = SETTING_TARGETS[key];
    recordActivity('session.setting', { phase: 'started', target });
    const retention = key === 'keepRunningWhenIdle';
    const { ok, body, unanswered } = retention
      ? await api(`${pathOf(session)}/keep-running`, { enabled: value })
      : await api(`${pathOf(session)}/settings`, { [key]: value });
    if (ok) recordActivity('session.setting', { phase: 'succeeded', target });
    else recordActivity('session.setting', { phase: 'failed', target, code: body.staleClaim ? 'stale-claim' : unanswered ? 'network-error' : 'setting-failed' });
    // A stale record: the composer's Resume offers to clear it; the setting is chosen again after the resume.
    if (!ok && body.staleClaim) onStaleClaim(body.error);
    setError(ok ? '' : body.staleClaim ? 'Resume below offers to clear a stale record first. Once the conversation runs, change the setting again.'
      : body.error || 'The setting could not be changed.');
    await app.refresh();
    if (resumes && !retention) app.reloadBar();
    setSaving(null);
  };
  const select = (label, key, value, options) => options.length ? html`<label>${label}
    <select value=${value ?? ''} disabled=${!!saving || !!session.settingsUnavailable} onChange=${(event) => change(key, event.target.value || null)}>
      ${!value ? (options.some((option) => option.id === '') ? '' : html`<option value="" disabled>${directClaude ? `Choose ${label.toLowerCase()}` : 'Default'}</option>`)
        : !options.some((option) => option.id === value) ? html`<option value=${value} disabled>${value}</option>` : ''}
      ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}
    </select></label>` : '';
  const mode = permissionModes.find((option) => option.id === session.permissionMode)?.label ?? session.permissionMode;
  const summary = [session.model, session.effort, mode || (permissionModes.length ? 'Permissions' : '')].filter(Boolean).join(' · ');
  const note = saving ? 'Applying setting…' : session.settingsUnavailable || session.settingsNote
    || (resumes ? 'Changing model or effort resumes Claude Code without sending a message.' : '');
  return html`<div class="settings">
    <button type="button" class="ghost" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${AgentMark} agent=${session.agent} /> ${session.agentName}${summary ? ` · ${summary}` : ''} ⌄</button>
    <div class="settings-menu" hidden=${!open} inert=${!open}>
      ${select('Model', 'model', session.model, modelOptions)}
      ${select('Effort', 'effort', session.effort, efforts.map((effort) => ({ id: effort, label: effort })))}
      ${select('Permission mode', 'permissionMode', session.permissionMode, permissionModes)}
      ${(retainable || retentionNote) && html`<label class="retention-choice">
        <input type="checkbox" checked=${saving?.key === 'keepRunningWhenIdle' ? saving.value : !!session.keepRunningWhenIdle} disabled=${!!saving || !retainable}
          onChange=${(event) => change('keepRunningWhenIdle', event.target.checked)} />Keep running when idle</label>`}
      ${retentionNote ? html`<small>${retentionNote}</small>` : ''}
      ${resumes && retainable && html`<small>Idle protection applies the next time this session runs.</small>`}
      ${note ? html`<p class="quiet" role="status">${note}</p>` : ''}
      ${error ? html`<p class="error" role="alert">${error}</p>` : ''}
    </div>
  </div>`;
}
