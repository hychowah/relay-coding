// The left bar: the workspace menu, and the workspace's worktrees and sessions or the recent sessions in all projects.
import { canFinish } from './finish.js';
import { Explorer } from './code-browser.js';
import { AgentMark, BarIcon, Counts, StatusBadge, ago, api, html, pathOf, useArmed, useEffect, useNumberSetting, useRef, useState } from './ui.js';
import { WorkspaceMenu } from './workspace-menu.js';
import { ViewSwitch } from './view-switch.js';
import { WeeklyUsage } from './usage.js';

// Bind to the main pane. Leave text editing, terminal input, dividers, drawing and panning surfaces (touch-action: none)
// and a box a right swipe would scroll back alone. Buttons and links stay in: a swipe never taps them, and a
// conversation is mostly tool-call rows.
export function useBarSwipe(enabled, open) {
  const start = useRef(null);
  return {
    onTouchStart(event) {
      start.current = null;
      if (!enabled || event.touches.length !== 1 ||
          event.target.closest('input, textarea, select, [contenteditable], .terminal-box, [role="separator"]')) return;
      for (let node = event.target; node !== event.currentTarget; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.touchAction === 'none' || (node.scrollLeft > 0 && ['auto', 'scroll'].includes(style.overflowX))) return;
      }
      start.current = event.touches[0];
    },
    onTouchCancel() { start.current = null; },
    onTouchEnd(event) {
      const from = start.current;
      start.current = null;
      if (!enabled || !from || event.touches.length || event.changedTouches.length !== 1) return;
      const to = event.changedTouches[0];
      const dx = to.clientX - from.clientX;
      if (dx >= 60 && dx > 1.5 * Math.abs(to.clientY - from.clientY)) open();
    },
  };
}

export function Bar({ app, state, current, browser, section, onSectionChange, usage }) {
  const { space, bar, barError } = state;
  const trees = space === 'all' ? [] : bar?.worktrees ?? [];
  // A session names its worktree by branch, or by folder when detached. A filter for a worktree that is gone shows all.
  const filter = trees.some((tree) => treeName(tree) === state.filter) ? state.filter : '';
  const [settings, setSettings] = useState(false);
  const [showFinished, setFinished] = useState(false);
  const matches = (session) => !filter || session.worktree === filter;
  const sessions = (bar?.sessions ?? []).filter(matches);
  const finished = (bar?.finished ?? []).filter(matches);
  useEffect(() => { setFinished(false); }, [space]);
  useEffect(() => { if (!finished.length) setFinished(false); }, [finished.length]);
  const groups = !bar ? [] : space === 'all' ? bar.groups : [{ project: '', sessions }];
  const count = groups.reduce((sum, group) => sum + group.sessions.length, 0);
  const pinned = groups.flatMap((group) => group.sessions.filter((session) => session.pinned))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const row = (session) => html`<${Row} key=${pathOf(session)} session=${session} current=${current} app=${app} finished=${showFinished} />`;
  const items = [];
  if (showFinished) items.push(...finished.map(row));
  else if (pinned.length) items.push(html`<h3 key="pinned" class="pinned-heading">Pinned</h3>`, ...pinned.map(row));
  if (!showFinished) for (const group of groups) {
    const recent = group.sessions.filter((session) => !session.pinned);
    if (!recent.length) continue;
    if (space === 'all') items.push(html`<h3 key=${'group:' + pathOf(recent[0])}>${group.project || 'Other folder'}</h3>`);
    else if (pinned.length) items.push(html`<h3 key="recent">Recent</h3>`);
    items.push(...recent.map(row));
  }
  const activeTrees = new Set([...(bar?.sessions ?? []), ...(bar?.finished ?? [])].filter((session) => session.active).map((session) => session.worktree));
  return html`<aside class="bar" id="session-sidebar" aria-label="Session sidebar" inert=${!state.barOpen}>
    <${ViewSwitch} view="workspace" choose=${app.chooseView} waiting=${state.graphWaiting} />
    <${WorkspaceMenu} app=${app} state=${state} />
    <div class="bar-body">
    ${trees.length ? html`<details class="worktrees" open>
      <summary><${BarIcon} name="branch" />Worktrees <span class="count">${trees.length}</span>
        <span class="active">${trees.filter((tree) => activeTrees.has(treeName(tree))).length} active</span><span class="chevron" aria-hidden="true"></span></summary>
      <ul class="trees">${trees.map((tree) => html`<li key=${tree.folder} class=${browser.root?.folder === tree.folder ? 'current' : ''}>
        <button type="button" class="choose-worktree" aria-label=${`Browse ${treeName(tree)}`} onClick=${() => { onSectionChange('files'); app.chooseWorktree(tree); }}><span class="tree-line"><code title=${treeName(tree)}>${treeName(tree)}</code>${activeTrees.has(treeName(tree)) ? html`<span class="dot" role="img" aria-label="Active session" title="Active session"></span>` : ''}</span>
        <span class="tree-sub"><span>${tree.lastChangeAt ? `Updated ${ago(tree.lastChangeAt)}${ago(tree.lastChangeAt) === 'just now' ? '' : ' ago'}` : ''}</span>
          <${TreeCounts} tree=${tree} /></span></button></li>`)}</ul></details>` : ''}
    <nav class="sidebar-tabs" aria-label="Sidebar content">
      <button type="button" aria-pressed=${section === 'files'} onClick=${() => onSectionChange('files')}>Files</button>
      <button type="button" aria-pressed=${section === 'sessions'} onClick=${() => onSectionChange('sessions')}>Sessions <span class="count">${count + finished.length}</span></button>
      <span class="spacer"></span>${space !== 'all' && html`<button type="button" aria-label="New session" title="New session" onClick=${app.newSession}>+</button>`}
    </nav>
    <div hidden=${section !== 'files'}><${Explorer} browser=${browser} /></div>
    <div hidden=${section !== 'sessions'}>
    <div class="session-lists">
      <button type="button" aria-pressed=${!showFinished} onClick=${() => setFinished(false)}>Recent</button>
      <button type="button" aria-pressed=${showFinished} onClick=${() => setFinished(true)}>Finished <span class="count">${finished.length}</span></button>
      <button type="button" class="cleanup-toggle" aria-label="Session cleanup" title="Session cleanup" disabled=${!bar}
        aria-expanded=${settings} onClick=${() => setSettings(!settings)}><${BarIcon} name="settings" /></button>
    </div>
    ${settings && bar && html`<${Cleanup} days=${bar.cleanupDays} refresh=${app.refreshRows} close=${() => setSettings(false)} />`}
    ${trees.length > 1 ? html`<select class="filter" aria-label="Worktree" value=${filter} onChange=${(event) => app.filterSessions(event.target.value)}>
      <option value="">All worktrees</option>${trees.map((tree) => html`<option value=${treeName(tree)}>${treeName(tree)}</option>`)}</select>` : ''}
    <div class="sessions">
      ${items}
      ${bar && !items.length ? html`<p class="quiet">${bar.warning ? 'Sessions are unavailable.' : showFinished ? 'No finished sessions.' : 'No recent sessions.'}</p>` : ''}
      ${!bar && !barError ? html`<p class="quiet">Loading sessions…</p>` : ''}
    </div>
    </div></div>
    ${barError || bar?.warning ? html`<p class="bar-note" role="status">${barError || bar.warning}</p>` : ''}
    ${bar?.unreadable && html`<p class="bar-note" role="status">${bar.unreadable}</p>`}
    <${WeeklyUsage} usage=${usage} />
  </aside>`;
}

const treeName = (tree) => tree.branch || tree.folder.split('/').filter(Boolean).at(-1);

// Uncommitted work compared with HEAD. Untracked files count as files but not lines. No counts when git could not read it.
function TreeCounts({ tree }) {
  if (tree.files === undefined) return '';
  if (!tree.files) return html`<span class="quiet">Clean</span>`;
  const files = `${tree.files} file${tree.files === 1 ? '' : 's'}`;
  return html`<span title=${`${files} changed`}>${tree.added || tree.removed ? html`<${Counts} added=${tree.added} removed=${tree.removed} />` : files}</span>`;
}

function Cleanup({ days, refresh, close }) {
  // An empty field turns cleanup off.
  const { saving, error, submit, field } = useNumberSetting(async (days) => {
    const { ok, body } = await api('/api/session-cleanup', { days });
    if (!ok) return body.error || 'The cleanup setting could not be saved.';
    await refresh();
    close();
  });
  return html`<div class="session-cleanup">
    <strong>Automatic cleanup</strong>
    <label>Days without activity
      <input ...${field} min="1" placeholder="Off" defaultValue=${days ?? ''} disabled=${saving} /></label>
    <p>Move idle and stopped sessions to Finished across all projects. Pinned sessions stay put. History is kept.</p>
    <p>Leave blank to turn off.</p>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    <div><button type="button" class="ghost" disabled=${saving} onClick=${close}>Cancel</button>
      <button type="button" class="primary" disabled=${saving} onClick=${submit}>Save</button></div>
  </div>`;
}

// Lies over the badge of a row that asks, exactly its size (a button cannot hold another), and turns it into the action
// while a mouse rests on it or the keyboard is on it. For a finger or a pen the first tap turns it and the next one acts.
// Keyed by the question, so a tap that turned it for one question never acts on the next.
function NotWaitingLabel({ session, title, saving, act }) {
  const { armed, setArmed, disarms } = useArmed();
  return html`<button type="button" ...${disarms} class="not-waiting ${armed ? 'armed' : ''}" aria-label=${`Mark as not waiting ${title}`}
    title="Stop counting this question as waiting for you" aria-disabled=${saving}
    onPointerEnter=${(event) => { if (event.pointerType === 'mouse') setArmed(true); }} onBlur=${() => setArmed(false)}
    onFocus=${(event) => { if (event.currentTarget.matches(':focus-visible')) setArmed(true); }}
    onClick=${(event) => armed ? act(event) : setArmed(true)}><${StatusBadge} session=${session} /><span class="badge">Mark as not waiting</span></button>`;
}

function Row({ session, current, app, finished }) {
  const where = session.worktree ?? session.folder;
  const source = [session.agentName, where].filter(Boolean).join(' · ');
  const open = () => app.openConversation(session.conversation);
  const [saving, setSaving] = useState(false);
  const title = session.title || session.folder || 'Untitled session';
  const pinLabel = `${session.pinned ? 'Unpin' : 'Pin'} ${title}`;
  const finishLabel = `${finished ? 'Restore' : 'Mark as finished'} ${title}`;
  const rests = canFinish(session.status);
  async function change(event, action) {
    if (saving) return;
    const button = event.currentTarget, row = button.parentElement;
    setSaving(true);
    await action();
    setSaving(false);
    // Keep the keyboard's place: on the button, or on its row once the button is gone.
    if (document.activeElement === document.body) (button.isConnected ? button : row.querySelector('.session')).focus({ preventScroll: true });
  }
  return html`<div class="session-row ${rests ? 'can-finish' : ''} ${pathOf(session) === current ? 'current' : ''}">
    <button type="button" class="session" aria-current=${pathOf(session) === current ? 'page' : undefined} onClick=${open}>
      <${AgentMark} agent=${session.conversation.agent} />
      <span class="title" title=${title}>${title}</span>
      <span class="session-meta"><${StatusBadge} session=${session} unread=${app.unread(session)} /><span class="sub" title=${source}>${source}</span>
        <span class="when">${session.lastUsedAt ? ago(session.lastUsedAt) : ''}</span></span>
    </button>
    ${session.asked && html`<${NotWaitingLabel} key=${`asked:${session.asked}`} session=${session} title=${title} saving=${saving}
      act=${(event) => change(event, () => app.notWaitingFromRow(session))} />`}
    ${rests && html`<button type="button" class="finish-session" aria-label=${finishLabel} title=${finished ? 'Restore to Recent' : 'Mark as finished'}
      aria-disabled=${saving} onClick=${(event) => change(event, () => app.finishFromRow(session, !finished))}>
      <${BarIcon} name=${finished ? 'restore' : 'finish'} /></button>`}
    ${!finished && html`<button type="button" class="pin-session" aria-label=${pinLabel} title=${pinLabel} aria-disabled=${saving}
      data-pinned=${!!session.pinned} onClick=${(event) => change(event, () => app.pinSession(session))}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7"
        stroke-linecap="round" stroke-linejoin="round" fill=${session.pinned ? 'currentColor' : 'none'}>
        <path d="M8 3h8l-1 7 3 3v2H6v-2l3-3z"/><path d="M12 15v6"/>
      </svg>
    </button>`}
  </div>`;
}
