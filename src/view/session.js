// The right side: one session (header, conversation, composer), the new-session composer, or a draft.
import { AgentMark, Counts, DiffView, Fold, Markdown, StatusBadge, WorkingMark, ago, api, duration, html, sessionPath, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { Composer, FollowUp } from './composer.js';
import { keepForReload, takeReloadValue, useHoldReload, useReloadState } from './refresh.js';

export const ShowBar = ({ app, barOpen }) => barOpen ? '' : html`<button type="button" class="icon show-bar" aria-controls="session-sidebar" aria-expanded="false" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`;

function SessionName({ session, app }) {
  const [name, setName] = useReloadState(`${sessionPath(session)}:name`, () => null);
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
    const { ok, body } = await api(`${sessionPath(session)}/rename`, { title: name });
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

export function SessionView({ app, snapshot, error, notice, text, file, barOpen }) {
  const [stopError, setStopError] = useState('');
  useHoldReload(!!file && !snapshot);
  if (!snapshot) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${error ? 'error' : 'quiet'} role="status">${error || 'Loading the session…'}</p>
    ${notice && html`<p class="quiet" role="status">${notice}</p>`}</div>`;
  const { session, blocks, earlier } = snapshot;
  const nativeId = session.conversation?.id || session.nativeSessionId;
  const busy = session.status === 'running' || session.status === 'waiting';
  const stop = async () => {
    const { ok, body } = await api(`${sessionPath(session)}/stop`, {});
    setStopError(ok ? '' : body.error);
    app.refresh();
    app.reloadBar();
  };
  return html`<div class="session-view">
    <header class="session-header">
      <${ShowBar} app=${app} barOpen=${barOpen} />
      <div class="heading">
        <div class="title-row"><${SessionName} session=${session} app=${app} /><${StatusBadge} session=${session} /></div>
        <div class="session-id quiet">${nativeId ? `${session.agentName} session ID` : 'hapi session ID'}: <code>${nativeId || session.id}</code></div>
        <div class="where"><span class="glyph">⑂</span> <code>${session.branch || 'no branch'}</code>
          <span class="quiet"> / ${session.folder.split('/').filter(Boolean).at(-1) ?? ''}</span></div>
      </div>
      <div class="header-actions">
        ${session.hapiUrl ? html`<a class="button" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Open in hapi ↗</a>` : ''}
        ${busy && session.canSend ? html`<button type="button" onClick=${stop}>Stop</button>` : ''}
      </div>
    </header>
    ${notice && html`<p class="quiet line" role="status">${notice}</p>`}
    ${error || stopError ? html`<p class="error line" role="status">${error || stopError}</p>` : ''}
    <${Conversation} session=${session} blocks=${blocks} earlier=${earlier} app=${app} />
    <${Composer} session=${session} blocks=${blocks} app=${app} busy=${busy} stop=${stop} initial=${text} initialFile=${file} />
  </div>`;
}

function Conversation({ session, blocks, earlier, app }) {
  const key = `${sessionPath(session)}:scroll`;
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
  return html`<p class="activity running"><${WorkingMark} />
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

function Approval({ step, session, app }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  if (step.approval.followUp) return html`<${FollowUp} key=${step.approval.requestId} approval=${step.approval} session=${session} app=${app} />`;
  if (step.approval.question) return html`<div class="approval"><span>This question waits for your answer.</span>
    <a class="button" href=${session.hapiUrl} target="_blank" rel="noopener noreferrer">Answer in hapi ↗</a></div>`;
  const answer = async (decision) => {
    setBusy(true);
    const { ok, body } = await api(`${sessionPath(session)}/approvals/${encodeURIComponent(step.approval.requestId)}`, { decision });
    setBusy(false);
    setError(ok ? '' : body.error);
    app.refresh();
  };
  return html`<div class="approval"><span>${session.agentName} asks to ${step.title.toLowerCase()} ${step.detail}.</span>
    <button type="button" class="primary" disabled=${busy} onClick=${() => answer('approve')}>Approve</button>
    <button type="button" disabled=${busy} onClick=${() => answer('deny')}>Deny</button>
    ${error ? html`<p class="error">${error}</p>` : ''}</div>`;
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
