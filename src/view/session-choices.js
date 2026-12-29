import { AGENT_NAMES, AgentMark, api, html, useEffect, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';

/** `inMode` names the permission mode on the button where nothing beside it does. */
export function TrustFolder({ directory, inMode = '', disabled, approve }) {
  return html`<div class="trust" role="group" aria-label="Workspace trust">
    <p>Trust <code>${directory}</code> for Claude Code? This allows its project settings and hooks to run.
      For a Git repository, trust includes its linked worktrees.</p>
    <button type="button" class="primary" disabled=${disabled} onClick=${approve}>${`Trust folder and start${inMode}`}</button>
  </div>`;
}

// The +, report, orchestrator and assistant forms submit exactly the choices they show. The orchestrator's and the
// assistant's are kept by the server (orchestrator.js, assistant.js), and never here. The
// assistant's is `bare`: no permission mode, and another agent begins at Default instead of the server's last. For the others only a confirmed start remembers them: the server keeps
// each agent's model and effort for every workspace and browser (`last` in its choices), and this browser keeps the
// workspace's worktree, agent and permission mode. `settings` holds a model or effort only once the user changes it
// here, '' for Default; until then the form shows the server's.
export function useSessionChoices(targetId, workspace, { settings: keptSettings, report = false, bare = false } = {}) {
  const storageKey = `coding-sessions:new-session:${targetId}`;
  const [settings, setSettings] = useReloadState(`new:${targetId}:settings`, () => {
    if (keptSettings) return keptSettings;
    try {
      const { worktree, agent, permissionMode } = JSON.parse(localStorage.getItem(storageKey)) ?? {};
      return { worktree, agent, permissionMode };
    } catch { return {}; } // Storage may be unavailable in an embedded browser.
  });
  // Report evidence may contain untrusted page content. A permission override belongs to this attempt only.
  const [reportMode, setReportMode] = useState('');
  const [choices, setChoices] = useState({}); // agent → {models, efforts, permissionModes, permissionMode?, last}
  const chosenAgent = workspace?.agents.includes(settings.agent) ? settings.agent : workspace?.agents[0];
  const loadChoices = async (agent) => {
    const { ok, body, unanswered } = await api(`/api/choices/${agent}`);
    if (!ok) recordActivity('choices.load', { phase: 'failed', target: agentTarget(agent), code: unanswered ? 'network-error' : 'load-failed' });
    setChoices((all) => ({ ...all, [agent]: ok ? body : null }));
  };
  useEffect(() => {
    if (chosenAgent && !choices[chosenAgent]) loadChoices(chosenAgent);
  }, [chosenAgent]);
  if (!workspace) return { settings };
  // A folder that is not a git worktree has no worktrees; its sessions start in the folder itself.
  const folder = workspace.worktrees.find((tree) => tree.folder === settings.worktree)?.folder ?? workspace.worktrees[0]?.folder ?? workspace.folder;
  // A Codex or Antigravity model has its own efforts; the list's efforts are for the default model (none for
  // Antigravity, whose own model this app does not know). A model change keeps the effort when the new model has it.
  // An Antigravity model with efforts names the one it takes (`effort`), shown chosen instead of Default, so the form
  // always sends the effort it shows.
  const list = choices[chosenAgent] ?? { models: [], efforts: [], last: {} };
  const agentSettings = settings.agent === chosenAgent ? settings : {};
  const { model = bare ? '' : list.last.model, effort = bare ? '' : list.last.effort } = agentSettings;
  const chosenModel = list.models.find((entry) => entry.id === model);
  const efforts = chosenModel?.efforts ?? list.efforts;
  const chosenEffort = efforts.includes(effort) ? effort : chosenModel?.effort ?? '';
  const chosenPermission = report ? reportMode || (chosenAgent === 'claude' ? 'manual' : 'default')
    : list.permissionModes?.find((mode) => mode.id === agentSettings.permissionMode)?.id ?? list.permissionMode ?? '';
  const workspaceMode = list.permissionModes?.find((mode) => mode.id === workspace.permissionMode)?.label ?? 'Default';
  const worktree = workspace.worktrees.length ? folder : settings.worktree;
  const change = (key) => (event) => setSettings({ ...agentSettings, worktree, agent: chosenAgent, [key]: event.target.value });
  // The embedded report form keeps choices inside the page, without a native popup over the web view.
  const pill = (label, value, options, onChange) => report ? html`
    <details name="report-setting" onToggle=${({ currentTarget: menu }) => {
      if (menu.open) menu.scrollIntoView({ block: 'start' });
    }}>
      <summary>${label}<span>${options.find((option) => option.id === value)?.label}<i class="chevron"></i></span></summary>
      ${options.map((option) => html`<button type="button" value=${option.id} aria-pressed=${option.id === value} onClick=${(event) => {
        onChange(event);
        const menu = event.currentTarget.closest('details');
        menu.open = false;
        menu.querySelector('summary').focus();
      }}>${option.label}</button>`)}
    </details>` : html`<label class="pill"
    title=${`${label}: ${options.find((option) => option.id === value)?.label ?? ''}`}><span>${label}</span><select value=${value} onChange=${onChange}>
    ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}</select><span class="chevron" aria-hidden="true"></span></label>`;
  const select = (label, value, options, onChange, defaultLabel = 'Default') =>
    pill(label, value, [...(defaultLabel ? [{ id: '', label: defaultLabel }] : []), ...options], onChange);
  const branch = (tree) => tree.branch || tree.folder.split('/').at(-1);
  const runsIn = workspace.worktrees.find((tree) => tree.folder === folder);
  const selection = { agent: chosenAgent, worktree: folder,
    ...(chosenModel ? { model: chosenModel.id } : {}), ...(chosenEffort ? { effort: chosenEffort } : {}),
    ...(chosenPermission ? { permissionMode: chosenPermission } : {}) };
  const remember = () => {
    // A form without a worktree picker leaves the + form's last worktree alone.
    try { localStorage.setItem(storageKey, JSON.stringify({ worktree, agent: chosenAgent,
      permissionMode: report ? agentSettings.permissionMode : selection.permissionMode })); }
    catch { /* The session still opens when the browser cannot save preferences. */ }
  };
  const cards = html`<div class="agent-cards" role="group" aria-label="Agent">${workspace.agents.map((agent) => html`<button type="button"
      aria-pressed=${agent === chosenAgent} onClick=${() => { setReportMode(''); setSettings({ worktree, agent }); }}>
      <span class="agent-tile"><${AgentMark} agent=${agent} /></span><strong>${AGENT_NAMES[agent] ?? agent}</strong></button>`)}</div>`;
  const pills = html`<div class="pills">
        ${workspace.worktrees.length ? pill('Worktree', folder, workspace.worktrees.map((tree) => ({ id: tree.folder, label: branch(tree) })), change('worktree')) : ''}
        ${select('Model', chosenModel?.id ?? '', list.models, change('model'))}
        ${efforts.length ? select('Effort', chosenEffort, efforts.map((id) => ({ id, label: id })), change('effort'),
          chosenModel?.effort ? '' : 'Default') : ''}
        ${!bare && list.permissionModes ? select('Permission', chosenPermission, list.permissionModes,
          report ? (event) => setReportMode(event.target.value) : change('permissionMode'),
          !report && chosenAgent === 'codex' ? `Workspace (${workspaceMode})` : '') : ''}
      </div>`;
  const retry = choices[chosenAgent] === null ? html`<p class="error" role="status">Could not load the session settings.
      <button type="button" onClick=${() => loadChoices(chosenAgent)}>Retry</button></p>` : '';
  return { settings, folder, selection, remember, cards, pills, retry, ready: !!choices[chosenAgent] && (!report || list.permissionModes.some((mode) => mode.id === chosenPermission)),
    resetReportMode: () => setReportMode(''),
    titlePrompt: !report && !workspace.device ? list.titlePrompt : undefined,
    attachmentLimits: list.attachmentLimits, runsIn, branch: branch(runsIn ?? { folder }) };
}
