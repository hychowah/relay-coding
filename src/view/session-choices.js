import { AGENT_NAMES, AgentMark, api, html, useEffect, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { ModelMenu } from './model-list.js';
import { OptionMenu } from './menus.js';

/** `inMode` names the permission mode on the button where nothing beside it does. */
export function TrustFolder({ directory, inMode = '', disabled, approve }) {
  return html`<div class="trust" role="group" aria-label="Workspace trust">
    <p>Trust <code>${directory}</code> for Claude Code? This allows its project settings and hooks to run.
      For a Git repository, trust includes its linked worktrees.</p>
    <button type="button" class="primary" disabled=${disabled} onClick=${approve}>${`Trust folder and start${inMode}`}</button>
  </div>`;
}

/** The agents as one switch, in the graph's panels. */
export const AgentSwitch = ({ agents, chosen, choose, disabled }) => html`<div class="view-switch new-agent" role="group" aria-label="Agent">${agents.map((agent) => html`<button type="button" key=${agent} aria-pressed=${agent === chosen} disabled=${disabled}
  onClick=${() => { if (agent !== chosen) choose(agent); }}>${AGENT_NAMES[agent] ?? agent}</button>`)}</div>`;
/** One of the form's `fields` as a menu of the graph's panels. Without the field there is nothing to choose, and it says Default. */
export const ChoiceMenu = ({ id, label, field, disabled }) => field?.list ? html`<${ModelMenu} ...${field} disabled=${disabled} />`
  : html`<${OptionMenu} ...${field ?? { options: [{ id: '', label: 'Default' }], value: '' }} id=${id} label=${label} disabled=${disabled || !field} />`;

// The +, report, orchestrator and assistant forms submit exactly the choices they show. The orchestrator's and the
// assistant's are kept by the server (orchestrator.js, assistant.js), and never here. The
// assistant's is `bare`: no permission mode, and another agent begins at Default instead of the server's last. For the others only a confirmed start remembers them: the server keeps
// each agent's model and effort for every workspace and browser (`last` in its choices), and this browser keeps the
// workspace's worktree, agent and permission mode. `settings` holds a model or effort only once the user changes it
// here, '' for Default; until then the form shows the server's. `own` holds them for a form whose choices are kept
// elsewhere: a new session's (session-start.js), and the next orchestrator's (orchestrator.js), which are the server's saved ones or those
// being saved. A caller always or never gives it.
const storageKey = (targetId) => `coding-sessions:new-session:${targetId}`;
/** What this browser keeps for the workspace: the worktree, agent and permission mode last started with. */
export function rememberedSettings(targetId) {
  try {
    const { worktree, agent, permissionMode } = JSON.parse(localStorage.getItem(storageKey(targetId))) ?? {};
    return { worktree, agent, permissionMode };
  } catch { return {}; } // Storage may be unavailable in an embedded browser.
}
export function useSessionChoices(targetId, workspace, { own, settings: keptSettings, report = false, bare = false } = {}) {
  const [settings, setSettings] = own ? [own.settings, own.set] : useReloadState(`new:${targetId}:settings`, () => keptSettings ?? rememberedSettings(targetId));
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
  if (!workspace?.agents.length) return {};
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
  const loadedModels = (read) => setChoices((all) => ({ ...all, opencode: { ...all.opencode, ...read } }));
  const change = (key) => (value) => setSettings({ ...agentSettings, worktree, agent: chosenAgent, [key]: value });
  // The embedded report form keeps choices inside the page, without a native popup over the web view.
  const pill = ({ label, value, options, choose, list, loaded }) => list ? html`<${ModelMenu} pill ...${{ label, value, list, choose, loaded }} />` : report ? html`
    <details name="report-setting" onToggle=${({ currentTarget: menu }) => {
      if (menu.open) menu.scrollIntoView({ block: 'start' });
    }}>
      <summary>${label}<span>${options.find((option) => option.id === value)?.label}<i class="chevron"></i></span></summary>
      ${options.map((option) => html`<button type="button" value=${option.id} aria-pressed=${option.id === value} onClick=${(event) => {
        choose(option.id);
        const menu = event.currentTarget.closest('details');
        menu.open = false;
        menu.querySelector('summary').focus();
      }}>${option.label}</button>`)}
    </details>` : html`<label class="pill"
    title=${`${label}: ${options.find((option) => option.id === value)?.label ?? ''}`}><span>${label}</span><select value=${value} onChange=${(event) => choose(event.target.value)}>
    ${options.map((option) => html`<option value=${option.id}>${option.label}</option>`)}</select><span class="chevron" aria-hidden="true"></span></label>`;
  const field = (id, label, value, options, choose, defaultLabel = 'Default') =>
    ({ id, label, value, options: [...(defaultLabel ? [{ id: '', label: defaultLabel }] : []), ...options], choose });
  const branch = (tree) => tree.branch || tree.folder.split('/').at(-1);
  const runsIn = workspace.worktrees.find((tree) => tree.folder === folder);
  const selection = { agent: chosenAgent, worktree: folder,
    ...(chosenModel ? { model: chosenModel.id } : {}), ...(chosenEffort ? { effort: chosenEffort } : {}),
    ...(chosenPermission ? { permissionMode: chosenPermission } : {}) };
  const remember = () => {
    // A form without a worktree picker leaves the + form's last worktree alone.
    try { localStorage.setItem(storageKey(targetId), JSON.stringify({ worktree, agent: chosenAgent,
      permissionMode: report ? agentSettings.permissionMode : selection.permissionMode })); }
    catch { /* The session still opens when the browser cannot save preferences. */ }
  };
  const chooseAgent = (agent) => { setReportMode(''); setSettings({ worktree, agent }); };
  const cards = html`<div class="agent-cards" role="group" aria-label="Agent">${workspace.agents.map((agent) => html`<button type="button"
      aria-pressed=${agent === chosenAgent} onClick=${() => chooseAgent(agent)}>
      <span class="agent-tile"><${AgentMark} agent=${agent} /></span><strong>${AGENT_NAMES[agent] ?? agent}</strong></button>`)}</div>`;
  // What the form chooses besides the agent, for a form that draws it in its own way.
  const fields = [
    ...workspace.worktrees.length ? [field('worktree', 'Worktree', folder, workspace.worktrees.map((tree) => ({ id: tree.folder, label: branch(tree) })), change('worktree'), '')] : [],
    // OpenCode's are too many for a menu of options. The report form starts none of its sessions.
    ...chosenAgent !== 'opencode' ? [field('model', 'Model', chosenModel?.id ?? '', list.models, change('model'))]
      : !report && choices.opencode ? [{ ...field('model', 'Model', chosenModel?.id ?? '', [], change('model')), list, loaded: loadedModels }] : [],
    ...efforts.length ? [field('effort', 'Effort', chosenEffort, efforts.map((id) => ({ id, label: id })), change('effort'), chosenModel?.effort ? '' : 'Default')] : [],
    ...!bare && list.permissionModes ? [field('permission', 'Permission', chosenPermission, list.permissionModes, report ? setReportMode : change('permissionMode'),
      !report && chosenAgent === 'codex' ? `Workspace (${workspaceMode})` : '')] : [],
  ];
  // What the chosen mode does, where its name does not say it.
  const modeNote = list.permissionModes?.find((mode) => mode.id === chosenPermission)?.note;
  // Never another model than the last one without a word.
  const modelNote = chosenAgent === 'opencode' && !report && model && !chosenModel && `${model} was used last and is not in the list now, so this session starts with OpenCode’s own model.`;
  const pills = html`<div class="pills">${fields.map(pill)}</div>${modelNote && html`<p class="quiet mode-note" role="status">${modelNote}</p>`}${modeNote && html`<p class="quiet mode-note">${modeNote}</p>`}`;
  // The mode it starts in when that one skips approvals: the workspace's where the form sends none.
  const skipsApprovals = list.permissionModes?.find((mode) => mode.skipsApprovals && mode.id === (chosenPermission || workspace.permissionMode))?.label;
  const retry = choices[chosenAgent] === null ? html`<p class="error" role="status">Could not load the session settings.
      <button type="button" onClick=${() => loadChoices(chosenAgent)}>Retry</button></p>` : '';
  return { folder, selection, remember, cards, pills, agents: workspace.agents, chooseAgent, fields, skipsApprovals, modeNote, modelNote, retry, ready: !!choices[chosenAgent] && (!report || list.permissionModes.some((mode) => mode.id === chosenPermission)),
    resetReportMode: () => setReportMode(''),
    titlePrompt: !report && !workspace.device ? list.titlePrompt : undefined,
    attachmentLimits: list.attachmentLimits, runsIn, branch: branch(runsIn ?? { folder }) };
}
