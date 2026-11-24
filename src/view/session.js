// The right side: one session (header, conversation, composer), the new-session composer, or a draft.
import { AgentMark, Counts, DiffView, Fold, Markdown, StatusBadge, ago, api, duration, html, pathOf, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { Changes } from './changes.js';
import { TerminalTab } from './terminal.js';
import { keepForReload, takeReloadValue, useHoldReload, useReloadState } from './refresh.js';

// Where a session's or a conversation's actions go.
const base = (session) => pathOf({ sessionId: session.id, conversation: session.conversation });
export const ShowBar = ({ app, barOpen }) => barOpen ? '' : html`<button type="button" class="icon show-bar" aria-controls="session-sidebar" aria-expanded="false" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`;

function SessionName({ session, app }) {
  const [name, setName] = useReloadState(`${base(session)}:name`, () => null);
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const input = useRef(null), renameButton = useRef(null);
  const editing = name !== null;
  useEffect(() => {
    if (editing) { input.current.focus(); input.current.select(); }
  }, [editing]);
  const close = () => {
    setName(null);
    setError('');
    requestAnimationFrame(() => renameButton.current?.focus());
  };
  if (!editing) return html`<h1>${session.title || 'Untitled session'}</h1>
    <button type="button" class="ghost" ref=${renameButton} onClick=${() => setName(session.title || '')}>Rename</button>`;
  const save = async (event) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    const { ok, body } = await api(`${base(session)}/rename`, { title: name });
    if (ok) {
      app.reloadBar();
      await app.refresh();
      close();
    } else setError(body.error || 'The name could not be saved.');
    setSaving(false);
  };
  return html`<form class="rename-session" onSubmit=${save} onKeyDown=${(event) => {
    if (event.key === 'Escape' && !saving) close();
  }}>
    <input ref=${input} aria-label="Session name" value=${name} maxLength="200" disabled=${saving}
      onInput=${(event) => setName(event.target.value)} />
    <button type="submit" disabled=${saving || !name.trim()}>${saving ? 'Saving…' : 'Save'}</button>
    <button type="button" disabled=${saving} onClick=${close}>Cancel</button>
    ${error ? html`<span class="error" role="alert">${error}</span>` : ''}
  </form>`;
}

// Arrow keys explore the tabs. Enter or Space activates the focused tab, including Terminal.
function focusTab(event) {
  const tabs = Array.from(event.currentTarget.querySelectorAll('[role="tab"]'));
  const index = tabs.indexOf(event.target);
  const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
    Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined || index < 0) return;
  event.preventDefault();
  tabs[next].focus();
}

export function SessionView({ app, path, snapshot, error, text, file, barOpen, tree }) {
  const [stopError, setStopError] = useState(''), [changes, setChanges] = useState(null);
  const [selected, setTab] = useReloadState(`${path}:tab`, () => 'conversation');
  // Once opened, the terminal stays while this session is shown, hidden behind the other tabs, so its shell keeps running.
  const [terminalOpened, setTerminalOpened] = useState(false);
  useHoldReload(!!file && !snapshot);
  const choose = (name) => { setTab(name); if (name === 'terminal') setTerminalOpened(true); };
  if (!snapshot) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${error ? 'error' : 'quiet'} role="status">${error || 'Loading the session…'}</p></div>`;
  const { session, blocks, earlier } = snapshot;
  const tabs = [{ name: 'conversation', label: 'Conversation', glyph: '>_' }];
  if (session.worktree) tabs.push({ name: 'changes', label: 'Changes', glyph: '▤' });
  if (!session.conversation) tabs.push({ name: 'terminal', label: 'Terminal', glyph: '$' });
  // Returning to a session after a reload requires a fresh user click to open a shell.
  const tab = selected === 'terminal' && !terminalOpened || !tabs.some(({ name }) => name === selected) ? 'conversation' : selected;
  // The open tab's own list, else the bar's count, which is as fresh as the bar.
  const changeCount = tab === 'changes' && changes ? changes.length : tree?.files;
  const busy = session.status === 'running' || session.status === 'waiting';
  const stop = async () => {
    const { ok, body } = await api(`${base(session)}/stop`, {});
    setStopError(ok ? '' : body.error);
    app.refresh();
    app.reloadBar();
  };
  return html`<div class="session-view">
    <header class="session-header">
      <${ShowBar} app=${app} barOpen=${barOpen} />
      <div class="heading">
        <div class="title-row"><${SessionName} session=${session} app=${app} /><${StatusBadge} session=${session} /></div>
        <div class="where"><span class="glyph">⑂</span> <code>${session.branch || 'no branch'}</code>
          <span class="quiet"> / ${session.folder.split('/').filter(Boolean).at(-1) ?? ''}</span></div>
      </div>
      <div class="header-actions">
        ${session.hapiUrl ? html`<a class="button" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Open in hapi ↗</a>` : ''}
        ${busy && session.canSend ? html`<button type="button" onClick=${stop}>Stop</button>` : ''}
      </div>
    </header>
    <nav class="tabs">
      <div class="tab-track" role="tablist" aria-label="Session views" onKeyDown=${focusTab}
        style=${{ '--tab-count': tabs.length, '--tab-index': tabs.findIndex((item) => item.name === tab) }}>
        ${tabs.map(({ name, label, glyph }) => html`<button key=${name} type="button" role="tab" class="tab ${tab === name ? 'current' : ''}"
          aria-selected=${tab === name} tabIndex=${tab === name ? 0 : -1} onClick=${() => choose(name)}>
          <span class="glyph" aria-hidden="true">${glyph}</span> ${label}${name === 'changes' && changeCount !== undefined ? html` <span class="quiet">${changeCount}</span>` : ''}</button>`)}
      </div>
      <span class="quiet started">Session started ${session.startedAt ? ago(session.startedAt) + (ago(session.startedAt) === 'just now' ? '' : ' ago') : ''}</span>
    </nav>
    ${error || stopError ? html`<p class="error line" role="status">${error || stopError}</p>` : ''}
    ${tab === 'changes' ? html`<${Changes} session=${session} snapshot=${snapshot} list=${changes} setList=${setChanges} />`
      : tab === 'conversation' ? html`<${Conversation} session=${session} blocks=${blocks} earlier=${earlier} app=${app} />` : ''}
    ${terminalOpened ? html`<${TerminalTab} session=${session} hidden=${tab !== 'terminal'} />` : ''}
    <${Composer} session=${session} blocks=${blocks} app=${app} busy=${busy} stop=${stop} initial=${text} initialFile=${file} />
  </div>`;
}

function Conversation({ session, blocks, earlier, app }) {
  const key = `${base(session)}:scroll`;
  const [position] = useState(() => takeReloadValue(key, () => null));
  const scroller = useRef(null), stick = useRef(position?.stick ?? true);
  useLayoutEffect(() => {
    if (position && !stick.current) scroller.current.scrollTop = position.top;
    return keepForReload(key, () => ({ top: scroller.current.scrollTop, stick: stick.current }));
  }, [key]);
  const markVisible = () => {
    const el = scroller.current;
    if (session.replyRevision && el?.clientHeight && !document.hidden && !el.closest('[inert]') && el.scrollHeight - el.scrollTop - el.clientHeight <= 2)
      app.markRead(session);
  };
  const onScroll = ({ currentTarget: el }) => {
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    markVisible();
  };
  const items = group(blocks), previousTail = useRef(undefined);
  const boundary = items.findIndex((item) => item.id === previousTail.current);
  const appended = previousTail.current === null || boundary >= 0;
  useLayoutEffect(() => {
    previousTail.current = items.at(-1)?.id ?? null;
    if (stick.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    markVisible();
  });
  useEffect(() => {
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [session]);
  return html`<div class="conversation" ref=${scroller} onScroll=${onScroll}><div class="column">
    ${!earlier ? '' : session.hapiUrl ? html`<a class="earlier" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Earlier messages in hapi ↗</a>`
      : html`<p class="earlier quiet">Earlier messages are not shown.</p>`}
    <p class="day">${session.startedAt ? new Date(session.startedAt).toLocaleDateString([], { dateStyle: 'medium' }) : ''} · <code>${session.folder}</code></p>
    ${items.map((block, index, all) => html`<${Block} arriving=${appended && index > boundary} key=${block.id} block=${block} previous=${all[index - 1]} session=${session} app=${app} />`)}
    <${Activity} session=${session} blocks=${blocks} />
  </div></div>`;
}

// The last line of the conversation: whether the agent still works, and for how long. The page refetches a
// working snapshot (main.js); this only ticks the elapsed time from the turn's start.
function Activity({ session, blocks }) {
  const { status } = session, [, tick] = useState(0);
  useEffect(() => {
    if (status !== 'running') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [status]);
  if (session.asking) return html`<p class="activity waiting">Waiting for your reply</p>`;
  if (status === 'waiting') return html`<p class="activity waiting">Waiting for your approval</p>`;
  if (status === 'blocked') return (session.prompt?.question || session.prompt?.group) && session.canSend ? '' : html`<p class="activity waiting">${session.prompt?.reason || 'Claude Code is waiting for input.'}</p>`;
  if (status === 'stopped') return html`<p class="activity quiet">Not running</p>`;
  if (status !== 'running') {
    const reply = blocks.findLast((block) => block.kind !== 'user')?.at;
    return html`<p class="activity quiet">Idle${reply ? ` · last reply ${ago(reply)}${ago(reply) === 'just now' ? '' : ' ago'}` : ''}</p>`;
  }
  const since = session.turnStartedAt ?? blocks.findLast((block) => block.kind === 'user')?.at;
  const last = blocks.at(-1), step = last?.kind === 'step' && last.state === 'running' ? last : null;
  return html`<p class="activity running"><span class="pulse" aria-hidden="true"></span>
    <span>${session.agentName} is working</span>${step ? html`<span class="quiet">·</span> <span class="step-title">${step.title}</span> <code class="detail">${step.detail}</code>` : ''}
    <span class="step-end">${since ? duration(Math.max(0, Math.floor((Date.now() - since) / 1000) * 1000)) : ''}</span></p>`;
}

// Finished neighbouring steps of the same kind fold into one line. Steps with diffs, approvals or child steps stay apart.
function group(blocks) {
  const out = [];
  const plain = (block) => block.kind === 'step' && block.state === 'completed' && !block.diffs && !block.approval && !block.steps;
  for (const block of blocks) {
    const last = out.at(-1);
    if (plain(block) && last && (last.kind === 'group' || plain(last)) && last.title === block.title) {
      if (last.kind === 'group') last.members.push(block);
      else out[out.length - 1] = { kind: 'group', id: last.id, title: last.title, members: [last, block] };
    } else out.push(block);
  }
  return out;
}

function Block({ block, previous, session, app, arriving }) {
  // Only messages appended to an open transcript enter. Restoring a tab draws its history at rest.
  const arrival = useRef(arriving).current ? ' arriving' : '';
  if (block.kind === 'user') return html`<div class=${'user' + arrival}><div class="who"><span>You</span><span class="quiet">${time(block.at)}</span></div>${block.text && html`<p>${block.text}</p>`}
    ${block.filenames?.map((name) => html`<span class="attached-name" title=${name}>${name}</span>`)}</div>`;
  if (block.kind === 'agent') return html`<div class=${'agent' + arrival}>
    ${!previous || previous.kind === 'user' ? html`<div class="who"><${AgentMark} agent=${session.agent} /> <strong>${session.agentName}</strong>
      ${block.model ? html`<span class="chip">${block.model}</span>` : ''}<span class="quiet">${time(block.at)}</span></div>` : ''}
    <${Markdown} text=${block.text} /></div>`;
  if (block.kind === 'note') {
    if (block.type === 'thinking') return html`<details class="note thinking"><summary>Thinking</summary><p>${block.text}</p></details>`;
    return html`<p class="note ${block.type}">${block.text}</p>`;
  }
  if (block.kind === 'group') return html`<${Step} step=${{ ...block.members[0], detail: `${block.members[0].detail} and ${block.members.length - 1} more`,
    durationMs: block.members.reduce((sum, member) => sum + (member.durationMs ?? 0), 0), output: undefined, steps: block.members }} session=${session} app=${app} />`;
  return html`<${Step} step=${block} session=${session} app=${app} />`;
}

const ICON = { completed: '✓', running: '•', pending: '◦', error: '✕' };

function Step({ step, session, app }) {
  const lines = (step.diffs ?? []).reduce((sum, diff) => sum + diff.hunks.reduce((count, hunk) => count + hunk.lines.length, 0), 0);
  const [open, setOpen] = useState(lines > 0 && lines <= 30);
  const body = step.diffs || step.output || step.steps;
  const added = (step.diffs ?? []).reduce((sum, diff) => sum + diff.added, 0), removed = (step.diffs ?? []).reduce((sum, diff) => sum + diff.removed, 0);
  return html`<div class="step ${step.state} ${step.diffs ? 'card' : ''} ${open ? 'open' : ''}">
    <button type="button" class="step-line" onClick=${() => body && setOpen(!open)} aria-expanded=${body ? open : undefined}>
      <span class="state">${ICON[step.state]}</span>
      <span class="step-title">${step.title}</span> ${!step.approval?.followUp && html`<code class="detail">${step.detail}</code>`}
      <span class="step-end">${step.diffs ? html`<${Counts} added=${added} removed=${removed} />` : ''}
        ${step.durationMs !== undefined ? duration(step.durationMs) : ''}${body ? html`<span class="chevron" aria-hidden="true"></span>` : ''}</span>
    </button>
    ${body ? html`<${Fold} open=${open}>${open && html`<div class="step-body">
      ${(step.diffs ?? []).map((diff) => html`${step.diffs.length > 1 ? html`<p class="file">${diff.file}</p>` : ''}<${DiffView} diff=${diff} />`)}
      ${step.output ? html`<pre class="output">${step.output}</pre>` : ''}
      ${step.steps ? html`<div class="children">${step.steps.map((child, index, all) => html`<${Block} key=${child.id} block=${child} previous=${all[index - 1]} session=${session} app=${app} />`)}</div>` : ''}
    </div>`}</${Fold}>` : ''}
    ${step.approval?.state === 'pending' ? html`<${Approval} step=${step} session=${session} app=${app} />` : ''}
  </div>`;
}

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
  const key = `${base(session)}:group:${group.id}`;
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
  const submit = async (event) => {
    event.preventDefault();
    if (!complete || sending || sent) return;
    if (attempt.current?.text !== text) attempt.current = { text, requestId: uuid() };
    setSending(true);
    const { ok, body } = await api(`${base(session)}/messages`, { ...attempt.current, answerTo: group.id });
    setSending(false);
    if (ok) setSent(true);
    setError(ok ? '' : body.error || 'Delivery was not confirmed. Check the conversation before trying again.');
    app.refresh();
    app.reloadBar();
  };
  if (sent) return html`<p class="quiet" role="status">Answers sent.</p>`;
  return html`<form class="composer group-reply" onSubmit=${submit}>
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
      ${complete ? html`<button type="submit" class="primary" disabled=${sending}>${sending ? 'Sending…' : 'Send answers'}</button>`
        : html`<button type="button" onClick=${showUnanswered}>Go to question ${nextUnanswered + 1}</button>`}</div>
    ${error && html`<p class="error" role="status">${error}</p>`}
  </form>`;
}

function FollowUp({ approval, session, app }) {
  const key = `${base(session)}:answer:${approval.requestId}`;
  const [text, edit] = useReloadState(key, () => '');
  const [busy, setBusy] = useState(false), [error, setError] = useReloadState(`${key}:error`, () => '');
  const [notice, setNotice] = useReloadState(`${key}:notice`, () => '');
  const submit = async (dismiss) => {
    if (busy || notice || (!dismiss && !text.trim())) return;
    setBusy(true);
    const { ok, body } = await api(`${base(session)}/questions/${encodeURIComponent(approval.requestId)}`, dismiss ? { dismiss: true } : { text });
    if (ok) setNotice(dismiss ? 'Question dismissed.' : 'Reply submitted.');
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

function Approval({ step, session, app }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  if (step.approval.followUp) return html`<${FollowUp} key=${step.approval.requestId} approval=${step.approval} session=${session} app=${app} />`;
  if (step.approval.question) return html`<div class="approval"><span>This question waits for your answer.</span>
    <a class="button" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Answer in hapi ↗</a></div>`;
  const answer = async (decision) => {
    setBusy(true);
    const { ok, body } = await api(`${base(session)}/approvals/${encodeURIComponent(step.approval.requestId)}`, { decision });
    setBusy(false);
    setError(ok ? '' : body.error);
    app.refresh();
  };
  return html`<div class="approval"><span>${session.agentName} asks to ${step.title.toLowerCase()} ${step.detail}.</span>
    <button type="button" class="primary" disabled=${busy} onClick=${() => answer('approve')}>Approve</button>
    <button type="button" disabled=${busy} onClick=${() => answer('deny')}>Deny</button>
    ${error ? html`<p class="error">${error}</p>` : ''}</div>`;
}

// crypto.randomUUID needs a secure context, which a remote client over plain HTTP is not.
const uuid = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,
  (c) => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

// Encode only after Send. Choosing, pasting and removing a file stay local to this composer.
function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, mimeType: file.type || 'application/octet-stream',
      content: reader.result.slice(reader.result.indexOf(',') + 1) });
    reader.onerror = () => reject(new Error('The file could not be read. Choose it again.'));
    reader.readAsDataURL(file);
  });
}

function Composer({ session, blocks, app, busy, stop, initial, initialFile }) {
  const key = `${base(session)}:composer`;
  const [file, setFile] = useState(initialFile ?? null), picker = useRef(null);
  const mounted = useRef(true);
  useLayoutEffect(() => () => { mounted.current = false; }, []);
  const [error, setError] = useReloadState(`${key}:error`, () => ''), [sending, setSending] = useState(false);
  useHoldReload(!!file);
  // The text of a message queued behind a working Claude Code turn, until the conversation shows it.
  const [queued, setQueued] = useReloadState(`${key}:queue`, () => null);
  useEffect(() => {
    if (queued !== null && blocks.findLast((block) => block.kind === 'user')?.text.trim() === queued.trim()) setQueued(null);
  }, [blocks, queued]);
  // A retry uses the same request id for the same text and delivery choice.
  const attempt = useClaudeAttempt(`${key}:attempt`);
  const claude = session.conversation?.agent === 'claude';
  const blocked = claude && session.status === 'blocked';
  const question = blocked ? session.prompt?.question : null;
  const [{ text, draftQuestion }, setDraft] = useReloadState(key, () => ({ text: initial ?? '', draftQuestion: question?.id }));
  const promptChanged = !!text && draftQuestion !== question?.id;
  const closedQuestion = promptChanged && !question;
  // A stopped session is resumed, or woken, before the send; a working Claude Code one reads it at its next pause.
  const stopped = session.status === 'stopped', queues = claude && session.status === 'running';
  const edit = (value) => {
    setDraft({ text: value, draftQuestion: question?.id });
    if (attempt.current?.text !== value) attempt.current = null;
  };
  const selectFile = (files) => {
    if (sending || !files.length) return;
    const selected = files[0];
    if (files.length > 1) return setError('Attach one file per message.');
    if (!selected.size || selected.size > session.maxAttachmentBytes)
      return setError(`Choose a nonempty file of ${session.maxAttachmentBytes / (1024 * 1024)} MiB or less.`);
    setFile(selected);
    setError('');
  };
  const canSend = !!file || !!text.trim();
  const send = async (answerTo) => {
    if (!canSend || sending || (answerTo && promptChanged)) return;
    setSending(true);
    if (claude && (attempt.current?.text !== text || attempt.current?.answerTo !== answerTo))
      attempt.current = { text, answerTo, requestId: uuid() };
    // A text-only send leaves the editor open, so clear only the submitted text.
    const sent = text;
    const payload = { text };
    if (answerTo) payload.answerTo = answerTo;
    if (claude) payload.requestId = attempt.current.requestId;
    if (file) {
      try { payload.file = await readFile(file); }
      catch (error) { setSending(false); setError(error.message); return; }
    }
    const { ok, body } = await api(`${base(session)}/messages`, payload);
    if (!mounted.current) { app.reloadBar(); return; }
    setSending(false);
    // On a failure the error and the typed text stay: here, or on the session a resume moved to.
    if (!ok && body.sessionId && body.sessionId !== session.id) return app.openSession(body.sessionId, { notice: body.error, text, file });
    if (!ok) { setError(body.error || 'The send could not be confirmed. Check the conversation before trying again.'); return app.refresh(); }
    setError('');
    setFile(null);
    app.sent();
    setQueued(body.status === 'queued' ? sent : null);
    if (attempt.current?.text === sent) attempt.current = null;
    setDraft((current) => current.text === sent ? { ...current, text: '' } : current);
    app.reloadBar();
    // Resuming can give a hapi session a new id.
    if (body.sessionId && body.sessionId !== session.id) app.openSession(body.sessionId);
    else app.refresh();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!promptChanged) send(question?.id);
    }
    if (event.key === 'Escape' && busy) { event.preventDefault(); stop(); }
  };
  const used = session.contextUsed;
  return html`<div class="composer-area"><div class="column">
    <div class="composer-meta">
      ${session.branch ? html`<span class="chip"><span class="glyph">⑂</span> ${session.branch}</span>` : ''}
      ${used !== undefined ? html`<span class="context">Context <span class="meter"><span style=${{ width: `${Math.round(used * 100)}%` }}></span></span> ${Math.round(used * 100)}%</span>` : ''}
    </div>
    ${blocked && session.prompt?.group && session.canSend && html`<${GroupReply} key=${session.prompt.group.id}
      group=${session.prompt.group} session=${session} app=${app} />`}
    ${session.canSend ? html`<div class="composer">
      ${file ? html`<div class="selected-file"><span class="attached-name" title=${file.name}>${file.name}</span>
        <button type="button" class="ghost" disabled=${sending} aria-label=${'Remove ' + file.name} onClick=${() => { setFile(null); setError(''); }}>Remove</button></div>` : ''}
      ${question ? html`<${QuestionChoices} question=${question} selected=${promptChanged ? undefined : text} choose=${edit} />` : ''}
      <textarea rows="2" value=${text} readOnly=${sending && !!file}
        onPaste=${(event) => {
          if (!session.maxAttachmentBytes || !event.clipboardData?.files.length) return;
          event.preventDefault();
          selectFile(event.clipboardData.files);
        }} onInput=${(event) => edit(event.target.value)} onKeyDown=${onKeyDown}
        placeholder=${question ? 'Choose an option or type your reply…' : `Give ${session.agentName} a follow-up task, or steer the current run…`}
        aria-label="Message"></textarea>
      <div class="composer-row">
        <${SettingsMenu} session=${session} app=${app} />
        ${session.maxAttachmentBytes ? html`<input ref=${picker} type="file" hidden onChange=${(event) => {
          selectFile(event.target.files);
          event.target.value = '';
        }} />
        <button type="button" class="ghost" disabled=${sending} title="Attach a picture or file" onClick=${() => picker.current.click()}>Attach</button>` : ''}
        <span class="spacer"></span>
        ${busy ? html`<button type="button" class="icon stop" title="Stop (Esc)" onClick=${stop}>■</button>` : ''}
        ${blocked ? html`<button type="button" disabled=${sending} title="Dismiss the prompt and stop the run" onClick=${stop}>Stop run</button>` : ''}
        ${question ? html`<button type="button" disabled=${sending || !canSend} onClick=${() => send()}>Queue follow-up</button>` : ''}
        <button type="button" class="primary" aria-busy=${sending} disabled=${sending || !canSend || (question && promptChanged)} onClick=${() => send(question?.id)}>${sending ? 'Sending…' : question ? 'Send reply' : stopped ? 'Resume and send' : closedQuestion ? 'Send as follow-up' : blocked && session.prompt?.group ? 'Queue follow-up' : queues || blocked ? 'Queue' : 'Send'}</button>
      </div>
    </div>` : html`<p class="quiet">To type here, run /bg in its terminal.</p>`}
    ${session.canSend && html`<div class="composer-foot">${closedQuestion ? html`<span>This question closed. Edit your draft or use the send button to start a new turn.</span>` : blocked
      ? html`<span>${promptChanged ? 'The question changed. Edit your reply or choose an option to answer it.' : 'Queued follow-ups wait until Claude can start its next turn.'}</span>`
      : html`<span class="spacer"></span><span>${busy ? 'Esc to stop · ' : ''}Enter to send · Shift+Enter for a new line</span>`}</div>`}
    ${error ? html`<p class="error" role="status">${error}</p>`
      : queued !== null ? html`<p class="quiet" role="status">Follow-up queued for Claude’s next turn.</p>` : ''}
  </div></div>`;
}

// One menu for model, effort and permission mode, using the choices in the snapshot.
function SettingsMenu({ session, app }) {
  const [open, setOpen] = useState(false), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const directClaude = session.conversation?.agent === 'claude';
  const resumes = directClaude && session.status === 'stopped';
  const { models, efforts, permissionModes } = session.choices;
  if (!models.length && !efforts.length && !permissionModes.length)
    return html`<span class="settings quiet"><${AgentMark} agent=${session.agent} /> ${session.agentName}</span>`;
  const change = async (key, value) => {
    setSaving(true);
    setError('');
    const { ok, body } = await api(`${base(session)}/settings`, { [key]: value });
    setError(ok ? '' : body.error || 'The setting could not be changed.');
    await app.refresh();
    if (resumes) app.reloadBar();
    setSaving(false);
  };
  const select = (label, key, value, options) => options.length ? html`<label>${label}
    <select value=${value ?? ''} disabled=${saving || !!session.settingsUnavailable} onChange=${(event) => change(key, event.target.value)}>
      ${!value ? html`<option value="" disabled>${directClaude ? `Choose ${label.toLowerCase()}` : 'Default'}</option>`
        : !options.some((option) => option.id === value) ? html`<option value=${value} disabled>${value}</option>` : ''}
      ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}
    </select></label>` : '';
  const mode = permissionModes.find((option) => option.id === session.permissionMode)?.label ?? session.permissionMode;
  const summary = [session.model, session.effort, mode || (permissionModes.length ? 'Permissions' : '')].filter(Boolean).join(' · ');
  const note = saving ? 'Applying setting…' : session.settingsUnavailable
    || (resumes ? 'Choosing a setting resumes Claude Code without sending a message.' : '');
  return html`<div class="settings">
    <button type="button" class="ghost" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${AgentMark} agent=${session.agent} /> ${session.agentName}${summary ? ` · ${summary}` : ''} ⌄</button>
    <div class="settings-menu" hidden=${!open} inert=${!open}>
      ${select('Model', 'model', session.model, models)}
      ${select('Effort', 'effort', session.effort, efforts.map((effort) => ({ id: effort, label: effort })))}
      ${select('Permission mode', 'permissionMode', session.permissionMode, permissionModes)}
      ${note ? html`<p class="quiet" role="status">${note}</p>` : ''}
      ${error ? html`<p class="error" role="alert">${error}</p>` : ''}
    </div>
  </div>`;
}

function TrustFolder({ directory, disabled, approve }) {
  return html`<div role="group" aria-label="Workspace trust">
    <p>Trust <code>${directory}</code> for Claude Code? This allows its project settings and hooks to run.
      For a Git repository, trust includes its linked worktrees.</p>
    <button type="button" disabled=${disabled} onClick=${approve}>Trust folder and start</button>
  </div>`;
}

/**
 * A new session from "+": in an existing worktree of the workspace, main by default, with an explicit Start.
 * Model and effort come from the server's lists for the agent; Default sends neither, so the agent's own applies.
 * Codex inherits the workspace's permission mode unless the user chooses another.
 */
export function NewSession({ app, targetId, workspace, barError, barOpen }) {
  const [text, setText] = useReloadState(`new:${targetId}:text`, () => '');
  const [error, setError] = useReloadState(`new:${targetId}:error`, () => ''), [busy, setBusy] = useState(false);
  const [trust, setTrust] = useState(null);
  const storageKey = `coding-sessions:new-session:${targetId}`;
  const [settings, setSettings] = useReloadState(`new:${targetId}:settings`, () => {
    try { return JSON.parse(localStorage.getItem(storageKey)) ?? {}; }
    catch { return {}; } // Storage may be unavailable in an embedded browser.
  });
  const [choices, setChoices] = useState({}); // agent → {models, efforts, permissionModes, permissionMode?}
  const chosenAgent = workspace?.agents.includes(settings.agent) ? settings.agent : workspace?.agents[0];
  const loadChoices = async (agent) => {
    const { ok, body } = await api(`/api/choices/${agent}`);
    setChoices((all) => ({ ...all, [agent]: ok ? body : null }));
  };
  useEffect(() => {
    if (chosenAgent && !choices[chosenAgent]) loadChoices(chosenAgent);
  }, [chosenAgent]);
  if (!targetId) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="quiet">Choose a session from the list, or open a workspace to start one.</p></div>`;
  if (!workspace) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${barError ? 'error' : 'quiet'} role="status">${barError || 'Loading the workspace…'}</p></div>`;
  // A folder that is not a git worktree has no worktrees; its sessions start in the folder itself.
  const folder = workspace.worktrees.find((tree) => tree.folder === settings.worktree)?.folder ?? workspace.worktrees[0]?.folder ?? workspace.folder;
  // A Codex model has its own efforts; the list's efforts are for the default model.
  const list = choices[chosenAgent] ?? { models: [], efforts: [] };
  const agentSettings = settings.agent === chosenAgent ? settings : {};
  const chosenModel = list.models.find((entry) => entry.id === agentSettings.model);
  const efforts = chosenModel?.efforts ?? list.efforts, chosenEffort = efforts.includes(agentSettings.effort) ? agentSettings.effort : '';
  const chosenPermission = list.permissionModes?.find((mode) => mode.id === agentSettings.permissionMode)?.id ?? list.permissionMode ?? '';
  const workspaceMode = list.permissionModes?.find((mode) => mode.id === workspace.permissionMode)?.label ?? workspace.permissionMode;
  const change = (key) => (event) => setSettings({ ...agentSettings, worktree: folder, agent: chosenAgent, [key]: event.target.value });
  const select = (label, value, options, onChange, defaultLabel = 'Default') => html`<label>${label} <select value=${value} onChange=${onChange}>
    ${defaultLabel ? html`<option value="">${defaultLabel}</option>` : ''}${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}</select></label>`;
  const start = async (trustDirectory) => {
    setBusy(true);
    setTrust(null);
    const selection = { agent: chosenAgent, worktree: folder,
      ...(chosenModel ? { model: chosenModel.id } : {}), ...(chosenEffort ? { effort: chosenEffort } : {}),
      ...(chosenPermission ? { permissionMode: chosenPermission } : {}) };
    const { body } = await api('/api/sessions', { targetId, ...selection, text, trustDirectory });
    setBusy(false);
    // A session opens when it exists, with the reason if the request did not reach it. Otherwise the text stays here.
    if (!body.agent && !body.sessionId) {
      if (body.trustDirectory) {
        setError('');
        return setTrust({ folder, directory: body.trustDirectory });
      }
      return setError(body.error || 'The session was not started.');
    }
    try { localStorage.setItem(storageKey, JSON.stringify(selection)); }
    catch { /* The session still opens when the browser cannot save preferences. */ }
    app.reloadBar();
    if (body.agent) return app.openConversation(body);
    return app.openSession(body.sessionId, body.error ? { notice: body.error, text } : {});
  };
  return html`<div class="new-session"><${ShowBar} app=${app} barOpen=${barOpen} />
    <h1>New session in ${workspace.name}</h1>
    <div class="fields">
      ${workspace.worktrees.length ? html`<label>Worktree <select value=${folder} onChange=${change('worktree')}>
        ${workspace.worktrees.map((tree) => html`<option value=${tree.folder}>${tree.branch || tree.folder.split('/').at(-1)}</option>`)}</select></label>` : ''}
      <label>Agent <select value=${chosenAgent} onChange=${(event) => setSettings({ worktree: folder, agent: event.target.value })}>
        ${workspace.agents.map((name) => html`<option value=${name}>${name === 'codex' ? 'Codex' : 'Claude Code'}</option>`)}</select></label>
      ${select('Model', chosenModel?.id ?? '', list.models, change('model'))}
      ${select('Effort', chosenEffort, efforts.map((id) => ({ id, label: id })), change('effort'))}
      ${list.permissionModes ? select('Permission', chosenPermission, list.permissionModes, change('permissionMode'),
        chosenAgent === 'codex' ? `Workspace (${workspaceMode})` : '') : ''}
    </div>
    ${choices[chosenAgent] === null ? html`<p class="error" role="status">Could not load the session settings.
      <button type="button" onClick=${() => loadChoices(chosenAgent)}>Retry</button></p>` : ''}
    <div class="composer"><textarea rows="6" value=${text} onInput=${(event) => setText(event.target.value)} aria-label="Request"
      placeholder="What should the session do?"></textarea>
      <div class="composer-row"><span class="spacer"></span>
        <button type="button" class="primary" disabled=${busy || !choices[chosenAgent] || !text.trim()} onClick=${() => start()}>${busy ? 'Starting…' : 'Start'}</button></div></div>
    ${trust?.folder === folder && chosenAgent === 'claude'
      ? html`<${TrustFolder} directory=${trust.directory} disabled=${busy || !text.trim()} approve=${() => start(trust.directory)} />`
      : error ? html`<p class="error" role="status">${error}</p>` : ''}
  </div>`;
}

/** A draft the agent saved: the new-session composer filled in. Nothing starts until the user presses Start. */
export function DraftView({ app, draft, barOpen }) {
  const [text, setText] = useReloadState(`draft:${draft.draftId}`, () => draft.request);
  const [error, setError] = useReloadState(`draft:${draft.draftId}:error`, () => ''), [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState(null);
  const act = async (action, trustDirectory) => {
    setDirectory(null);
    setBusy(true);
    const { body } = await api(`/api/drafts/${encodeURIComponent(draft.draftId)}/${action}`, action === 'start' ? { text, trustDirectory } : {});
    setBusy(false);
    setError(body.error || '');
    setDirectory(body.trustDirectory);
    if (body.draft) app.showDraft(body.draft);
    if (body.draft?.sessionId || body.draft?.conversation) app.reloadBar();
  };
  return html`<div class="new-session"><${ShowBar} app=${app} barOpen=${barOpen} />
    <h1>${draft.title}</h1>
    <p class="quiet">${draft.target.name} · ${draft.agentName} · permission mode ${draft.permissionMode}</p>
    ${draft.status === 'draft' ? html`
      <p class="quiet">Read the request and edit it if needed. Start sends exactly this text to a new session. Nothing starts until you press Start.</p>
      <div class="composer"><textarea rows="12" value=${text} onInput=${(event) => setText(event.target.value)} aria-label="Request"></textarea>
        <div class="composer-row"><span class="spacer"></span>
          <button type="button" disabled=${busy} onClick=${() => act('discard')}>Discard</button>
          <button type="button" class="primary" disabled=${busy || !text.trim()} onClick=${() => act('start')}>${busy ? 'Starting…' : 'Start'}</button></div></div>`
    : html`<p class=${draft.status === 'failed' ? 'error' : ''}>${draft.status === 'starting' ? 'Starting the session. Reopen this request to see the result.'
        : draft.status === 'discarded' ? 'This request was discarded. Nothing was started.' : draft.reason}</p>
      <details><summary>Request</summary><pre class="output">${draft.request}</pre></details>`}
    ${directory && draft.status === 'draft'
      ? html`<${TrustFolder} directory=${directory} disabled=${busy || !text.trim()} approve=${() => act('start', directory)} />`
      : error ? html`<p class="error" role="status">${error}</p>` : ''}
  </div>`;
}
