// The workspace menu at the top of the left bar: the picker that shows the open workspace, and under it every workspace
// with what its agents are doing.
import { BarIcon, Fold, WorkingMark, html, useEffect, useRef, useState } from './ui.js';
import { workspaceActivity } from './workspace-activity.js';

export function WorkspaceMenu({ app, state }) {
  const [menu, setMenu] = useState(false);
  useEffect(() => { if (!state.barOpen) setMenu(false); }, [state.barOpen]);
  // A press anywhere outside the picker and its menu closes the menu; that press still does its own job.
  const picker = useRef(null), list = useRef(null);
  useEffect(() => {
    if (!menu) return;
    const outside = (event) => {
      if (!picker.current?.contains(event.target) && !list.current?.contains(event.target)) setMenu(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [menu]);
  const { workspaces, space, bar } = state;
  const workspace = workspaces.find((entry) => entry.id === space);
  const { byId: activity, elsewhere } = workspaceActivity(space, workspaces.map((entry) => entry.id));
  const choose = (id) => { setMenu(false); app.chooseSpace(id); };
  return html`<div class="workspace" ref=${picker}>
    <button type="button" class="workspace-picker" aria-expanded=${menu} onClick=${() => setMenu(!menu)}>
      <span class="workspace-name"><span class="picker-label"><${BarIcon} name="folder" /><span class="picker-text">Open workspace…</span>
        <${Activity} compact tally=${elsewhere} label=${space === 'all' ? 'In all workspaces' : 'In other workspaces'} /></span>
        <strong>${workspace?.name ?? 'All projects'}</strong>
        <small title=${bar?.folder ?? ''}>${space === 'all' ? 'Recent sessions' : bar?.device ? `${bar.device.name} · ${bar.folder}` : bar?.folder ?? ''}</small></span>
      <span class="chevron" aria-hidden="true"></span></button>
    <button type="button" class="icon hide-bar" aria-expanded="true" aria-controls="session-sidebar" title="Hide the sidebar" onClick=${app.toggleBar}>«</button>
  </div>
  <${Fold} open=${menu}><ul class="menu" ref=${list}>
    ${workspaces.map((entry) => { const busy = counts(activity.get(entry.id)); return html`<li key=${entry.id} class=${entry.id === space ? 'chosen' : ''}><button type="button" class="space" aria-label=${entry.name}
      aria-current=${entry.id === space ? 'true' : undefined}
      aria-describedby=${busy ? `activity-${entry.id}` : undefined} onClick=${() => choose(entry.id)}>
      <span class="space-name" title=${entry.name}>${entry.name}</span>${busy
        ? html`<${Activity} id=${`activity-${entry.id}`} tally=${activity.get(entry.id)} label=${entry.name} />`
        : html`<small class="space-folder" title=${entry.folderLabel}>${entry.folderLabel}</small>`}</button>
      <${Remove} onRemove=${() => app.removeWorkspace(entry.id)} /></li>`; })}
    <li class="menu-action ${space === 'all' ? 'chosen' : ''}"><button type="button" aria-current=${space === 'all' ? 'true' : undefined}
      onClick=${() => choose('all')}>Recent sessions in all projects</button></li>
    <li class="menu-action"><button type="button" onClick=${() => { setMenu(false); app.chooseFolder(); }}>Choose a folder…</button></li>
  </ul></${Fold}>`;
}

// Session counts and the finished flag for a workspace, or for the ones not shown. Nothing when there is none.
// The picker's narrow line shows only the numbers; its label and title say what they count.
const counts = (tally) => !!(tally?.working || tally?.waiting || tally?.finished);
function Activity({ id, tally, label, compact = false }) {
  if (!counts(tally)) return '';
  const finished = compact ? `${tally.finished} with an agent finished` : 'an agent finished';
  const text = `${label}: ${[tally.working && `${tally.working} working`, tally.waiting && `${tally.waiting} waiting for you`,
    tally.finished && finished].filter(Boolean).join(', ')}`;
  // The picker's badges are compact; a menu row says it in words on its second line.
  if (!compact) return html`<span class="workspace-status" id=${id} role="img" aria-label=${text} title=${text}>
    ${tally.working ? html`<span class="working"><${WorkingMark} />${tally.working} working</span>` : ''}
    ${tally.waiting ? html`<span class="waiting"><span class="dot"></span>${tally.waiting} waiting</span>` : ''}
    ${tally.finished ? html`<span class="finished">✓ Finished</span>` : ''}</span>`;
  return html`<span class="workspace-activity" id=${id} role="img" aria-label=${text} title=${text}>
    ${tally.working ? html`<span class="badge running"><${WorkingMark} />${tally.working}</span>` : ''}
    ${tally.waiting ? html`<span class="badge waiting">${tally.waiting}</span>` : ''}
    ${tally.finished ? html`<span class="badge finished">✓${tally.finished}</span>` : ''}</span>`;
}

// Forgets an added folder: the first click turns the button into a red Confirm in place, the second removes it.
// It grows to the left, so the pointer stays on it. Leaving it cancels.
function Remove({ onRemove }) {
  const [armed, setArmed] = useState(false);
  return html`<button type="button" class="remove ${armed ? 'armed' : ''}" title="Remove from this menu"
    onMouseLeave=${() => setArmed(false)} onClick=${() => armed ? onRemove() : setArmed(true)}>${armed ? 'Confirm' : '✕'}</button>`;
}
