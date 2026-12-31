// New session over the graph: the + form's start (session-start.js) in the style of the graph's panels, with a menu for the project.
import { AGENT_NAMES, api, html, useEffect, useEscape, useLayoutEffect, useRef, useState } from './ui.js';
import { OptionMenu, ProjectMenu } from './menus.js';
import { ModelMenu } from './model-list.js';
import { noAgent } from './session.js';
import { TrustFolder } from './session-choices.js';
import { moveUnstarted, useSessionStart } from './session-start.js';

/** The workspaces a session can start in, those with sessions on the graph first, each with how many. */
function placesFor(workspaces, graph) {
  const counts = new Map((graph?.projects ?? []).map(({ key, sessions }) => [key, sessions.length]));
  const sessions = new Map((graph?.workspaces ?? []).flatMap(({ key, targets = [] }) => targets.map((id) => [id, counts.get(key) ?? 0])));
  return workspaces.filter(({ agents }) => agents.length).map((workspace) => ({ ...workspace, sessions: sessions.get(workspace.id) ?? 0 }))
    .sort((a, b) => !!b.sessions - !!a.sessions);
}

/** The workspace a session of the project with this key starts in, or undefined where none can. */
export function placeOf(workspaces, graph, key) {
  const targets = graph?.workspaces.find((workspace) => workspace.key === key)?.targets ?? [];
  return placesFor(workspaces, graph).find(({ id }) => targets.includes(id))?.id;
}

// Where it last stood on this page, with whatever is typed there.
let last = '';
/** The workspace it opens for: the open session's, if a panel shows one, else the last one here, else the sidebar's if the
 * graph shows sessions of it, else the first. */
export function placeToStart(workspaces, graph, conversation, space) {
  const places = placesFor(workspaces, graph);
  const beside = conversation && [...graph?.projects ?? [], ...graph?.quiet ?? []].find(({ orchestrator, sessions = [] }) => [orchestrator, ...sessions].some((session) => session?.conversation.id === conversation.id));
  return placeOf(workspaces, graph, beside?.key) ?? (places.find(({ id }) => id === last) ?? places.find(({ id, sessions }) => id === space && sessions) ?? places[0])?.id ?? '';
}

/** `targetId`: the workspace it opened for, and `choose(id)` changes it. `graph`: the last reading, for the counts. */
export function GraphNew({ app, targetId, workspaces, graph, choose, close }) {
  const box = useRef(null), places = placesFor(workspaces, graph);
  last = targetId;
  const chosen = places.find(({ id }) => id === targetId);
  useEscape(close);
  // Another project is another form, which took the button with it.
  const before = useRef(null);
  useLayoutEffect(() => {
    (before.current === null ? box.current : box.current.querySelector('.project-menu button'))?.focus({ preventScroll: true });
    before.current = targetId;
  }, [targetId]);
  const project = html`<section><h3>Project</h3><${ProjectMenu} workspaces=${places} value=${chosen?.id} choose=${(id) => { moveUnstarted(targetId, id); choose(id); }} /></section>`;
  return html`<div class="overlay-veil dim" aria-hidden="true" onClick=${close}></div>
    <div class="overlay-place new-place"><section class="overlay" ref=${box} role="dialog" aria-label="New session" tabindex="-1">
      ${chosen ? html`<${Form} key=${chosen.id} app=${app} place=${chosen} project=${project} close=${close} />`
        : html`<${Head} close=${close} /><div class="overlay-body">${places.length ? project : html`<p class="quiet">There is no workspace to start in. Add a folder in Workspace first.</p>`}</div>`}
    </section></div>`;
}

const Head = ({ close, children }) => html`<header class="overlay-head"><div class="overlay-title"><h2>New session</h2><p>${children}</p></div>
  <button type="button" class="icon overlay-close" aria-label="Close" onClick=${close}>✕</button></header>`;

function Form({ app, place, project, close }) {
  const [workspace, setWorkspace] = useState(null), [failure, setFailure] = useState('');
  const read = async () => {
    setFailure('');
    const { ok, body } = await api(`/api/workspaces/${encodeURIComponent(place.id)}`);
    if (ok) setWorkspace(body); else setFailure(body.error || 'The workspace could not be read.');
  };
  useEffect(() => { read(); }, []);
  const { text, setText, name, setName, error, starting, blocked, asksTrust, start, attachments, choices } = useSessionStart(place.id, workspace, app.startedInGraph);
  const { selection, agents, chooseAgent, fields, skipsApprovals, modeNote, modelNote, retry, titlePrompt, branch } = choices;
  const [more, setMore] = useState(!!name), field = (id) => fields.find((field) => field.id === id);
  // Seldom changed, so they wait behind the line that states the worktree. A name that is set shows.
  const worktree = selection && field('worktree'), named = selection?.agent === 'claude', extra = [worktree && 'worktree', named && 'name'].filter(Boolean).join(' and ');
  const menu = (id, label) => { const shown = field(id); return shown?.list ? html`<${ModelMenu} key=${id} ...${shown} disabled=${starting} />` : html`<${OptionMenu} key=${id} ...${shown ?? { options: [{ id: '', label: 'Default' }], value: '' }} id=${`new-${id}`} label=${label} disabled=${starting || !shown} />`; };
  const inMode = skipsApprovals ? ` in ${skipsApprovals}` : '';
  return html`<${Head} close=${close}>${selection && html`<span>Runs in ${workspace.name}${workspace.device ? ` on ${workspace.device.name}` : ''} on ${branch}</span>
      ${extra && html`<button type="button" class="link" aria-expanded=${more} onClick=${() => setMore(!more)}>${`Change ${extra}`}</button>`}`}</${Head}>
    <div class="overlay-body new-body">
      ${project}
      ${failure ? html`<p class="error" role="alert">${failure} <button type="button" onClick=${read}>Try again</button></p>` : !workspace ? html`<p class="quiet" role="status">Loading the workspace…</p>`
        : !selection ? html`<p class="quiet" role="status">${noAgent(workspace)}</p>` : html`
      ${extra && (more || (named && name)) && html`<div class="new-extra">
        ${more && worktree && html`<${OptionMenu} ...${worktree} id="new-worktree" disabled=${starting} />`}
        ${named && html`<label class="new-name"><span class="menu-label">Name (optional)</span><input aria-label="Name" title="Other Claude Code sessions reach it by this name" value=${name} maxLength="200" onInput=${(event) => { setMore(true); setName(event.target.value); }} /></label>`}</div>`}
      <section><h3>Agent</h3><div class="view-switch new-agent" role="group" aria-label="Agent">${agents.map((agent) => html`<button type="button" key=${agent} aria-pressed=${agent === selection.agent} disabled=${starting}
        onClick=${() => { if (agent !== selection.agent) chooseAgent(agent); }}>${AGENT_NAMES[agent] ?? agent}</button>`)}</div></section>
      <div class="new-foot">
        <div class="new-settings">${menu('model', 'Model')}${menu('effort', 'Thinking effort')}${menu('permission', 'Permission')}</div>
        ${modelNote && html`<p class="quiet mode-note" role="status">${modelNote}</p>`}
        ${retry}
        <div class="new-message"><textarea rows="4" aria-label="Request" placeholder="What should the session do?" value=${text} onInput=${(event) => setText(event.target.value)} onPaste=${attachments.onPaste}></textarea>
          ${attachments.tray}
          <div class="new-actions">${attachments.attach('ghost')}<button type="button" class="primary" disabled=${blocked} onClick=${() => start()}>${starting ? 'Starting…' : `Start${inMode}`}</button></div></div>
        ${modeNote && html`<p class="quiet mode-note">${modeNote}</p>`}
        ${skipsApprovals && html`<p class="new-warning">${skipsApprovals} skips approvals: the session acts without asking you.</p>`}
        ${titlePrompt && html`<small class="quiet">One extra Codex request uses the first turn and its attachments. <q>${titlePrompt}</q></small>`}
        ${asksTrust ? html`<${TrustFolder} directory=${asksTrust} inMode=${inMode} disabled=${blocked} approve=${() => start(asksTrust)} />` : error && html`<p class="error" role="alert">${error}</p>`}
      </div>`}
    </div>`;
}
