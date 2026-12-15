// The conversation pane: one session (conversation and composer), the new-session composer, or a draft.
import { AGENT_NAMES, AgentMark, api, html, useEffect, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { Conversation } from './conversation.js';
import { Composer } from './composer.js';
import { readFiles, useAttachments } from './attachments.js';
import { useHoldReload, useReloadState } from './refresh.js';

export const ShowBar = ({ app, barOpen }) => barOpen ? '' : html`<button type="button" class="icon show-bar" aria-controls="session-sidebar" aria-expanded="false" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`;

export function SessionView({ app, snapshot, error, notice, text, files, barOpen, busy, stop }) {
  useHoldReload(!!files?.length && !snapshot);
  const retry = error && html`<button type="button" onClick=${app.retrySnapshot}>Retry loading session</button>`;
  if (!snapshot) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${error ? 'error' : 'quiet'} role="status">${error || 'Loading the session…'}</p>
    ${retry}
    ${notice && html`<p class="quiet" role="status">${notice}</p>`}</div>`;
  const { session, blocks } = snapshot;
  return html`<div class="session-view">
    ${notice && html`<p class="quiet line" role="status">${notice}</p>`}
    ${error ? html`<p class="error line" role="status">${error} ${retry}</p>` : ''}
    <${Conversation} snapshot=${snapshot} app=${app} />
    <${Composer} session=${session} blocks=${blocks} app=${app} busy=${busy} stop=${stop} initial=${text} initialFiles=${files} />
  </div>`;
}

function TrustFolder({ directory, disabled, approve }) {
  return html`<div class="trust" role="group" aria-label="Workspace trust">
    <p>Trust <code>${directory}</code> for Claude Code? This allows its project settings and hooks to run.
      For a Git repository, trust includes its linked worktrees.</p>
    <button type="button" class="primary" disabled=${disabled} onClick=${approve}>Trust folder and start</button>
  </div>`;
}

// Each workspace's + form as the user left it, until a Start creates the session: leaving for another view and pressing
// + again brings it back. It lasts as long as this page; a reload for a new build keeps only the form on screen, so
// chosen files hold that reload off.
const unstarted = new Map(); // targetId → { text, name, settings, files }

/**
 * A new session from "+": in an existing worktree of the workspace, main by default, with an explicit Start.
 * Model and effort come from the server's lists for the agent; Default sends neither, so the agent's own applies (for
 * an Antigravity model, the first effort agy lists for it).
 * Codex inherits the workspace's permission mode unless the user chooses another.
 */
export function NewSession({ app, targetId, workspace, barError, barOpen }) {
  const kept = unstarted.get(targetId) ?? {};
  const [text, setText] = useReloadState(`new:${targetId}:text`, () => kept.text ?? '');
  // Claude Code's name for the new session, which other sessions use to reach it. Each name is for one session, so it
  // is not saved with the settings below.
  const [name, setName] = useReloadState(`new:${targetId}:name`, () => kept.name ?? '');
  const [error, setError] = useReloadState(`new:${targetId}:error`, () => ''), [busy, setBusy] = useState(false);
  const [trust, setTrust] = useState(null);
  // Files for the first message, as the composer's Attach and paste take them.
  const [files, setFiles] = useState(() => kept.files ?? []);
  useHoldReload(!!files.length);
  const storageKey = `coding-sessions:new-session:${targetId}`;
  const [settings, setSettings] = useReloadState(`new:${targetId}:settings`, () => {
    if (kept.settings) return kept.settings;
    try { return JSON.parse(localStorage.getItem(storageKey)) ?? {}; }
    catch { return {}; } // Storage may be unavailable in an embedded browser.
  });
  const [choices, setChoices] = useState({}); // agent → {models, efforts, permissionModes, permissionMode?}
  const chosenAgent = workspace?.agents.includes(settings.agent) ? settings.agent : workspace?.agents[0];
  const loadChoices = async (agent) => {
    const { ok, body, unanswered } = await api(`/api/choices/${agent}`);
    if (!ok) recordActivity('choices.load', { phase: 'failed', target: agentTarget(agent), code: unanswered ? 'network-error' : 'load-failed' });
    setChoices((all) => ({ ...all, [agent]: ok ? body : null }));
  };
  useEffect(() => {
    if (chosenAgent && !choices[chosenAgent]) loadChoices(chosenAgent);
  }, [chosenAgent]);
  useEffect(() => { if (targetId) unstarted.set(targetId, { text, name, settings, files }); }, [targetId, text, name, settings, files]);
  if (!targetId) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="quiet">Choose a session from the list, or open a workspace to start one.</p></div>`;
  if (!workspace) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${barError ? 'error' : 'quiet'} role="status">${barError || 'Loading the workspace…'}</p></div>`;
  // A folder that is not a git worktree has no worktrees; its sessions start in the folder itself.
  const folder = workspace.worktrees.find((tree) => tree.folder === settings.worktree)?.folder ?? workspace.worktrees[0]?.folder ?? workspace.folder;
  // A Codex or Antigravity model has its own efforts; the list's efforts are for the default model (none for
  // Antigravity, whose own model this app does not know). A model change keeps the effort when the new model has it.
  // An Antigravity model with efforts names the one it takes (`effort`), shown chosen instead of Default, so the form
  // always sends the effort it shows.
  const list = choices[chosenAgent] ?? { models: [], efforts: [] };
  const agentSettings = settings.agent === chosenAgent ? settings : {};
  const chosenModel = list.models.find((entry) => entry.id === agentSettings.model);
  const efforts = chosenModel?.efforts ?? list.efforts;
  const chosenEffort = efforts.includes(agentSettings.effort) ? agentSettings.effort : chosenModel?.effort ?? '';
  const chosenPermission = list.permissionModes?.find((mode) => mode.id === agentSettings.permissionMode)?.id ?? list.permissionMode ?? '';
  const workspaceMode = list.permissionModes?.find((mode) => mode.id === workspace.permissionMode)?.label ?? workspace.permissionMode;
  const change = (key) => (event) => setSettings({ ...agentSettings, worktree: folder, agent: chosenAgent, [key]: event.target.value });
  // Each setting is a pill: its name on the left, the chosen value on the right. The name labels the menu.
  // A long value is cut short in its pill, so the pill's title shows it whole.
  const pill = (label, value, options, onChange) => html`<label class="pill"
    title=${`${label}: ${options.find((option) => option.id === value)?.label ?? ''}`}><span>${label}</span><select value=${value} onChange=${onChange}>
    ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}</select><span class="chevron" aria-hidden="true"></span></label>`;
  const select = (label, value, options, onChange, defaultLabel = 'Default') =>
    pill(label, value, [...(defaultLabel ? [{ id: '', label: defaultLabel }] : []), ...options], onChange);
  const branch = (tree) => tree.branch || tree.folder.split('/').at(-1);
  const runsIn = workspace.worktrees.find((tree) => tree.folder === folder);
  const attachments = useAttachments({ files, setFiles, limits: list.attachmentLimits, disabled: busy, setError });
  const start = async (trustDirectory) => {
    setBusy(true);
    setTrust(null);
    const target = agentTarget(chosenAgent);
    recordActivity('session.start', { phase: 'started', target });
    let encoded;
    if (files.length) {
      try { encoded = await readFiles(files); }
      catch (failure) {
        setBusy(false);
        recordActivity('session.start', { phase: 'failed', target, code: 'file-read-failed' });
        return setError(failure.message);
      }
    }
    const selection = { agent: chosenAgent, worktree: folder,
      ...(chosenModel ? { model: chosenModel.id } : {}), ...(chosenEffort ? { effort: chosenEffort } : {}),
      ...(chosenPermission ? { permissionMode: chosenPermission } : {}) };
    const named = chosenAgent === 'claude' && name.trim() ? { name: name.trim() } : {};
    const { body, unanswered } = await api('/api/sessions', { targetId, ...selection, ...named, text, trustDirectory, ...(encoded ? { files: encoded } : {}) });
    setBusy(false);
    // A conversation opens when it started. Otherwise the text stays here with the reason.
    if (!body.agent) {
      if (body.trustDirectory) {
        recordActivity('session.start', { phase: 'failed', target, code: 'trust-required' });
        setError('');
        return setTrust({ folder, directory: body.trustDirectory });
      }
      recordActivity('session.start', { phase: 'failed', target, code: unanswered ? 'network-error' : 'start-failed' });
      return setError(body.error || 'The session was not started.');
    }
    recordActivity('session.start', { phase: 'succeeded', target });
    unstarted.delete(targetId);
    setFiles([]);
    try { localStorage.setItem(storageKey, JSON.stringify(selection)); }
    catch { /* The session still opens when the browser cannot save preferences. */ }
    app.reloadBar();
    return app.openConversation(body);
  };
  // A workspace on another device that allows no agent is only browsed.
  if (!workspace.agents.length) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class="quiet" role="status">${workspace.device ? `${workspace.name} on ${workspace.device.name} is only browsed: no agent runs there.` : 'No agent runs in this workspace.'}</p></div>`;
  return html`<div class="new-session start-form"><${ShowBar} app=${app} barOpen=${barOpen} />
    <div class="start-head"><h1>New session in ${workspace.name}${workspace.device ? ` on ${workspace.device.name}` : ''}</h1>
      <p class="quiet">Pick an agent and describe the task.</p></div>
    <div class="agent-cards" role="group" aria-label="Agent">${workspace.agents.map((agent) => html`<button type="button"
      aria-pressed=${agent === chosenAgent} onClick=${() => setSettings({ worktree: folder, agent })}>
      <span class="agent-tile"><${AgentMark} agent=${agent} /></span><strong>${AGENT_NAMES[agent] ?? agent}</strong></button>`)}</div>
    <div class="composer">
      ${chosenAgent === 'claude' ? html`<input class="session-name" aria-label="Name" title="Other Claude Code sessions reach it by this name"
        value=${name} maxLength="200" placeholder="Session name (optional)" onInput=${(event) => setName(event.target.value)} />` : ''}
      <textarea rows="5" value=${text} onInput=${(event) => setText(event.target.value)} aria-label="Request"
        placeholder="What should the session do?" onPaste=${attachments.onPaste}></textarea>
      ${attachments.tray}
      <div class="pills">
        ${workspace.worktrees.length ? pill('Worktree', folder, workspace.worktrees.map((tree) => ({ id: tree.folder, label: branch(tree) })), change('worktree')) : ''}
        ${select('Model', chosenModel?.id ?? '', list.models, change('model'))}
        ${efforts.length ? select('Effort', chosenEffort, efforts.map((id) => ({ id, label: id })), change('effort'),
          chosenModel?.effort ? '' : 'Default') : ''}
        ${list.permissionModes ? select('Permission', chosenPermission, list.permissionModes, change('permissionMode'),
          chosenAgent === 'codex' ? `Workspace (${workspaceMode})` : '') : ''}
      </div>
      <div class="composer-row">${attachments.attach('attach', html`<svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none"
          stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M16 9.5l-6 6a4 4 0 0 1-5.7-5.7l6.5-6.5a2.7 2.7 0 0 1 3.8 3.8l-6.4 6.4a1.3 1.3 0 0 1-1.9-1.9L12 5.9" /></svg>Attach`)}
        <span class="runs-in quiet">Runs in <code>${runsIn ? '⑂ ' : ''}${branch(runsIn ?? { folder })}</code></span>
        <button type="button" class="primary" disabled=${busy || !choices[chosenAgent] || !text.trim()} onClick=${() => start()}>${busy ? 'Starting…' : 'Start'}</button></div></div>
    ${choices[chosenAgent] === null ? html`<p class="error" role="status">Could not load the session settings.
      <button type="button" onClick=${() => loadChoices(chosenAgent)}>Retry</button></p>` : ''}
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
    const activity = action === 'start' ? 'draft.start' : 'draft.discard';
    const target = agentTarget(draft.agent);
    recordActivity(activity, { phase: 'started', target });
    const { ok, body, unanswered } = await api(`/api/drafts/${encodeURIComponent(draft.draftId)}/${action}`, action === 'start' ? { text, trustDirectory } : {});
    setBusy(false);
    if (body.trustDirectory) recordActivity(activity, { phase: 'failed', target, code: 'trust-required' });
    else if (!ok) recordActivity(activity, { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    else recordActivity(activity, { phase: 'succeeded', target });
    setError(body.error || '');
    setDirectory(body.trustDirectory);
    if (body.draft) app.showDraft(body.draft);
    if (body.draft?.conversation) app.reloadBar();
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
        : draft.status === 'discarded' ? 'This request was discarded. Nothing was started.'
        // A started draft with no conversation is one an earlier build started in hapi.
        : draft.status === 'started' ? 'This request started a session that this app does not open.' : draft.reason}</p>
      <details><summary>Request</summary><pre class="output">${draft.request}</pre></details>`}
    ${directory && draft.status === 'draft'
      ? html`<${TrustFolder} directory=${directory} disabled=${busy || !text.trim()} approve=${() => act('start', directory)} />`
      : error ? html`<p class="error" role="status">${error}</p>` : ''}
  </div>`;
}
