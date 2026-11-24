// The left bar: the workspace menu, and the workspace's worktrees and sessions or the recent sessions in all projects.
import { AgentMark, Counts, Fold, StatusBadge, ago, api, html, pathOf, useEffect, useState } from './ui.js';

export function Bar({ app, state, current }) {
  const [menu, setMenu] = useState(false);
  useEffect(() => { if (!state.barOpen) setMenu(false); }, [state.barOpen]);
  const { workspaces, space, bar, barError } = state;
  const workspace = workspaces.find((entry) => entry.id === space);
  const choose = (id) => { setMenu(false); app.chooseSpace(id); };
  const trees = space === 'all' ? [] : bar?.worktrees ?? [];
  // A session names its worktree by branch, or by folder when detached. A filter for a worktree that is gone shows all.
  const filter = trees.some((tree) => treeName(tree) === state.filter) ? state.filter : '';
  const sessions = (bar?.sessions ?? []).filter((session) => !filter || session.worktree === filter);
  const groups = !bar ? [] : space === 'all' ? bar.groups : [{ project: '', sessions }];
  const count = groups.reduce((sum, group) => sum + group.sessions.length, 0);
  const pinned = groups.flatMap((group) => group.sessions.filter((session) => session.pinned))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const row = (session) => html`<${Row} key=${pathOf(session)} session=${session} current=${current} app=${app} />`;
  const items = [];
  if (pinned.length) items.push(html`<h3 key="pinned" class="pinned-heading">Pinned</h3>`, ...pinned.map(row));
  for (const group of groups) {
    const recent = group.sessions.filter((session) => !session.pinned);
    if (!recent.length) continue;
    if (space === 'all') items.push(html`<h3 key=${'group:' + pathOf(recent[0])}>${group.project || 'Other folder'}</h3>`);
    else if (pinned.length) items.push(html`<h3 key="recent">Recent</h3>`);
    items.push(...recent.map(row));
  }
  const runs = (tree) => (bar?.sessions ?? []).some((session) => session.worktree === treeName(tree) && session.active);
  const here = (bar?.sessions ?? []).find((session) => pathOf(session) === current)?.worktree;
  return html`<aside class="bar" id="session-sidebar" aria-label="Session sidebar" inert=${!state.barOpen}>
    <div class="workspace">
      <span class="logo" aria-hidden="true">${'>_'}</span>
      <div class="workspace-name"><strong>${workspace?.name ?? 'All projects'}</strong>
        <small title=${bar?.folder ?? ''}>${space === 'all' ? 'Recent sessions' : bar?.folder ?? ''}</small></div>
      <button type="button" class="icon hide-bar" aria-expanded="true" aria-controls="session-sidebar" title="Hide the sidebar" onClick=${app.toggleBar}>«</button>
    </div>
    <button type="button" class="row" aria-expanded=${menu} onClick=${() => setMenu(!menu)}><span class="glyph">▭</span> Open workspace…</button>
    <${Fold} open=${menu}><ul class="menu">
      ${workspaces.map((entry) => html`<li><button type="button" class=${entry.id === space ? 'chosen' : ''} onClick=${() => choose(entry.id)}>${entry.name}</button>
        ${entry.added ? html`<${Remove} key=${entry.id} onRemove=${() => app.removeWorkspace(entry.id)} />` : ''}</li>`)}
      <li><button type="button" class=${space === 'all' ? 'chosen' : ''} onClick=${() => choose('all')}>Recent sessions in all projects</button></li>
      <li><button type="button" onClick=${() => { setMenu(false); app.chooseFolder(); }}>Choose a folder…</button></li>
    </ul></${Fold}>
    <div class="bar-body">
    ${trees.length ? html`<div class="section-title"><span>Worktrees</span><span class="count">${trees.length}</span></div>
      <div class="repo"><span class="glyph">▭</span> <strong>${workspace?.name}</strong>
        <span class="active">${trees.filter(runs).length} active</span></div>
      <ul class="trees">${trees.map((tree) => html`<li class=${treeName(tree) === here ? 'current' : ''}>
        <span class="tree-line"><span class="glyph">⑂</span> <code>${treeName(tree)}</code>${runs(tree) ? html`<span class="dot" title="Running"></span>` : ''}</span>
        <span class="tree-sub"><span>${tree.lastChangeAt ? `Updated ${ago(tree.lastChangeAt)}${ago(tree.lastChangeAt) === 'just now' ? '' : ' ago'}` : ''}</span>
          <${TreeCounts} tree=${tree} /></span></li>`)}</ul>` : ''}
    <div class="section-title"><span>Sessions</span><span class="count">${count}</span>
      ${space !== 'all' ? html`<button type="button" class="icon" title="New session" onClick=${app.newSession}>+</button>` : ''}</div>
    ${trees.length > 1 ? html`<select class="filter" aria-label="Worktree" value=${filter} onChange=${(event) => app.filterSessions(event.target.value)}>
      <option value="">All worktrees</option>${trees.map((tree) => html`<option value=${treeName(tree)}>${treeName(tree)}</option>`)}</select>` : ''}
    <div class="sessions">
      ${items}
      ${bar && !count ? html`<p class="quiet">No sessions yet.</p>` : ''}
      ${!bar && !barError ? html`<p class="quiet">Loading sessions…</p>` : ''}
    </div>
    </div>
    ${barError || bar?.warning ? html`<p class="bar-note" role="status">${barError || bar.warning}</p>` : ''}
    <${WeeklyUsage} visible=${state.barOpen} />
  </aside>`;
}

// Read account usage while the expanded panel is visible in the sidebar.
function WeeklyUsage({ visible }) {
  const [open, setOpen] = useState(false);
  const [usage, setUsage] = useState(null);
  useEffect(() => {
    if (!open || !visible) return;
    let closed = false, loading = false;
    async function refresh() {
      if (document.hidden || loading) return;
      loading = true;
      const { ok, body } = await api('/api/usage');
      loading = false;
      if (!closed) setUsage(ok ? body : {});
    }
    refresh();
    const timer = setInterval(refresh, 120_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { closed = true; clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [open, visible]);

  return html`<section class="usage">
    <button type="button" aria-expanded=${open} onClick=${() => { setUsage(null); setOpen(!open); }}>
      Weekly usage <span aria-hidden="true">${open ? '▾' : '▸'}</span></button>
    ${open && (!usage ? html`<p role="status">Checking limits…</p>` : ['claude', 'codex'].map((agent) => {
      const name = agent === 'claude' ? 'Claude Code' : 'Codex', week = usage[agent];
      return html`<div class="usage-row" key=${agent}>
        <strong>${name}</strong><span>${week ? week.usedPercent + '% used' : 'Unavailable'}</span>
        ${week && html`<progress aria-label=${name + ' weekly usage'} value=${week.usedPercent} max="100" />`}
        ${week?.resetsAt && html`<small>Resets ${new Date(week.resetsAt).toLocaleString(undefined, {
          month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</small>`}
      </div>`;
    }))}
  </section>`;
}

// Forgets an added folder: the first click turns the button into a red Confirm in place, the second removes it.
// It grows to the left, so the pointer stays on it. Leaving it cancels.
function Remove({ onRemove }) {
  const [armed, setArmed] = useState(false);
  return html`<button type="button" class="remove ${armed ? 'armed' : ''}" title="Remove from this menu"
    onMouseLeave=${() => setArmed(false)} onClick=${() => armed ? onRemove() : setArmed(true)}>${armed ? 'Confirm' : '✕'}</button>`;
}

const treeName = (tree) => tree.branch || tree.folder.split('/').filter(Boolean).at(-1);

// Uncommitted work compared with HEAD. Untracked files count as files but not lines. No counts when git could not read it.
function TreeCounts({ tree }) {
  if (tree.files === undefined) return '';
  if (!tree.files) return html`<span class="quiet">Clean</span>`;
  const files = `${tree.files} file${tree.files === 1 ? '' : 's'}`;
  return html`<span title=${`${files} changed`}>${tree.added || tree.removed ? html`<${Counts} added=${tree.added} removed=${tree.removed} />` : files}</span>`;
}

// A hapi session, or a conversation started outside hapi.
function Row({ session, current, app }) {
  const where = session.worktree ?? session.folder;
  const open = session.conversation ? () => app.openConversation(session.conversation) : () => app.openSession(session.sessionId);
  const [saving, setSaving] = useState(false);
  const title = session.title || session.folder || 'Untitled session';
  const pinLabel = `${session.pinned ? 'Unpin' : 'Pin'} ${title}`;
  async function pin(event) {
    if (saving) return;
    const button = event.currentTarget;
    setSaving(true);
    await app.pinSession(session);
    setSaving(false);
    if (button.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true });
  }
  return html`<div class="session-row ${pathOf(session) === current ? 'current' : ''}">
    <button type="button" class="session" aria-current=${pathOf(session) === current ? 'page' : undefined} onClick=${open}>
      <${AgentMark} agent=${session.agent} />
      <span class="title">${title}</span>
      <span class="when">${session.lastUsedAt ? ago(session.lastUsedAt) : ''}</span>
      <span class="session-meta"><${StatusBadge} session=${session} unread=${app.unread(session)} /><span class="sub">${session.agent}${where ? html` · <code>${where}</code>` : ''}${session.conversation ? ' · outside hapi' : ''}</span></span>
    </button>
    <button type="button" class="pin-session" aria-label=${pinLabel} title=${pinLabel} aria-disabled=${saving}
      data-pinned=${!!session.pinned} onClick=${pin}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7"
        stroke-linecap="round" stroke-linejoin="round" fill=${session.pinned ? 'currentColor' : 'none'}>
        <path d="M8 3h8l-1 7 3 3v2H6v-2l3-3z"/><path d="M12 15v6"/>
      </svg>
    </button>
  </div>`;
}
