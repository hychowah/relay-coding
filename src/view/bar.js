// The left bar: the workspace menu, and the workspace's worktrees and sessions or the recent sessions in all projects.
import { Explorer } from './code-browser.js';
import { recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { AGENT_NAMES, AgentMark, BarIcon, Counts, StatusBadge, ago, api, html, pathOf, useEffect, useRef, useState } from './ui.js';
import { WorkspaceMenu } from './workspace-menu.js';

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

export function Bar({ app, state, current, browser, section, onSectionChange }) {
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
    <${WeeklyUsage} visible=${state.barOpen} />
  </aside>`;
}

// Read account usage while the sidebar shows. Closed, the panel shows each platform's weekly figure in one row; open, the
// full list. It keeps its last reading, across a deployment reload too, and shows it until a new one arrives. A reading
// the server is updating is asked for again shortly.
function WeeklyUsage({ visible }) {
  const [open, setOpen] = useState(false);
  const [usage, setUsage] = useReloadState('weekly-usage', () => null);
  useEffect(() => {
    if (!visible) return;
    let closed = false, loading = false, failed = false, timer;
    async function refresh() {
      if (document.hidden || loading) return;
      clearTimeout(timer);
      loading = true;
      const { ok, body, unanswered } = await api('/api/usage');
      loading = false;
      if (closed) return;
      if (ok) failed = false;
      else if (!failed) failed = recordActivity('usage.load', { phase: 'failed', code: unanswered ? 'network-error' : 'load-failed' });
      // A failed read keeps the last reading, except an account still being checked, which nothing will check until the
      // next ask: it and, with no reading yet, every account show Unavailable.
      setUsage((kept) => ok ? body : Object.fromEntries(Object.entries(kept ?? Object.fromEntries(Object.keys(AGENT_NAMES)
        .map((agent) => [agent, null]))).map(([agent, reading]) => [agent, reading?.pending ? null : reading])));
      timer = setTimeout(refresh, ok && body.updating ? 2_000 : 120_000);
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { closed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [visible]);

  return html`<section class="usage">
    <button type="button" aria-expanded=${open} onClick=${() => {
      const next = !open;
      setOpen(next);
      recordActivity('usage.toggle', { phase: 'succeeded', target: next ? 'open' : 'closed' });
    }}>
      <${BarIcon} name="usage" />Weekly usage <span class="chevron" aria-hidden="true"></span></button>
    ${!open && usage && html`<ul class="usage-summary usage-in" aria-label="Weekly usage by platform">${Object.keys(usage)
      .filter((agent) => agent !== 'updating').map((agent) => html`<${UsageSummary} key=${agent} agent=${agent} reading=${usage[agent]} />`)}</ul>`}
    ${!open && !usage && html`<p role="status">Checking limits…</p>`}
    ${open && (!usage ? html`<p role="status">Checking limits…</p>` : html`<ul class="usage-platforms usage-in" aria-label="Weekly usage by platform">${Object.keys(usage)
      .filter((agent) => agent !== 'updating').map((agent) => {
        const name = AGENT_NAMES[agent] ?? agent, reading = usage[agent];
        const read = readTime(reading), readAt = read && html`<small class="read-at">${read}</small>`;
        // An account whose limits come in groups of models (Antigravity's): its groups under its name.
        if (reading?.groups) return html`<li class="usage-row usage-groups" key=${agent}><${AgentMark} agent=${agent} /><strong>${name}</strong>
          ${readAt}
          <div class="usage-group-list">${reading.groups.map((group) => {
            const window = (kind) => group.windows.find((entry) => entry.window === kind);
            const week = window('weekly'), hours = window('5h');
            return html`<${Meter} key=${group.name} name=${group.name} week=${week}
              note=${hours ? `5-hour: ${left(hours)}% left` : ''} />`;
          })}</div></li>`;
        // An account whose first read is still running (Antigravity's, which no reading waits for).
        return html`<li class="usage-row" key=${agent}><${AgentMark} agent=${agent} />
          <${Meter} name=${name} week=${reading?.pending ? undefined : reading} checking=${!!reading?.pending} heading />${readAt}</li>`;
      })}</ul>`)}
  </section>`;
}

// One platform's weekly figure in the closed panel: its mark, the percentage left and a bar, with the time to the
// reset and what the past 24 hours used as the tooltip. An account whose limits come in groups shows its most used group's
// weekly window.
function UsageSummary({ agent, reading }) {
  const name = AGENT_NAMES[agent] ?? agent;
  let week = reading?.pending ? undefined : reading, group = '';
  if (reading?.groups) {
    const weeks = reading.groups.flatMap((entry) => entry.windows.filter((window) => window.window === 'weekly')
      .map((window) => ({ ...window, group: entry.name })));
    week = weeks.reduce((most, window) => !most || window.usedPercent > most.usedPercent ? window : most, null);
    group = week?.group ?? '';
  }
  const figure = reading?.pending ? 'Checking…' : week ? left(week) + '%' : 'Unavailable';
  const label = [name, group].filter(Boolean).join(' ');
  const tip = [name, group, reading?.pending ? 'Checking…' : !week ? 'Unavailable' : week.resetsAt && `Resets ${resetsIn(week.resetsAt)}`,
    week && pastDay(week), readTime(reading)].filter(Boolean).join(' · ');
  return html`<li title=${tip}>
    <span class="figure" role="img" aria-label=${`${label} ${week ? figure + ' left' : figure}`}><${AgentMark} agent=${agent} />${week ? figure : '–'}</span>
    <${UsageBar} week=${week} />
  </li>`;
}

const when = (at) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
// When a reading over five minutes old was read, such as one kept while the server does not answer or saved before its
// restart; nothing for a newer one, which the two-minute re-ask replaces.
const readTime = (reading) => reading?.readAt && Date.now() - reading.readAt >= 5 * 60_000 ? `Read ${when(reading.readAt)}` : '';
// What a window has left, to one decimal at most.
const left = (window) => +Math.min(100, Math.max(0, 100 - window.usedPercent)).toFixed(1);
// The time until a reset, in its two largest units: "in 3d 22h", "in 4h 12m", "in 9m".
function resetsIn(at) {
  const minutes = Math.max(0, Math.round((at - Date.now()) / 60_000)), days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24;
  return minutes < 1 ? 'now' : days ? `in ${days}d ${hours}h` : minutes >= 60 ? `in ${hours}h ${minutes % 60}m` : `in ${minutes}m`;
}
// What a window used in the past 24 hours, or over the shorter span the server's oldest reading covers: in full for a
// tooltip, short for the line under a bar.
function pastDay(window, short = false) {
  if (!(window.dayPercent > 0)) return '';
  const hours = Math.min(24, Math.max(1, Math.round((Date.now() - window.daySince) / 3_600_000)));
  return `${window.dayPercent < 1 ? '<1' : Math.round(window.dayPercent)}% used in ${short ? `${hours} h` : `the past ${hours === 1 ? 'hour' : `${hours} hours`}`}`;
}

// A window's bar: what is left, shading from the accent to the danger colour as it runs out, then, striped and set apart
// by a gap, what the past 24 hours used. An empty track when there is no window. The bar holds both figures, because each
// part's opening motion needs both.
function UsageBar({ week }) {
  const rest = week ? left(week) : 0, day = Math.min(week?.dayPercent ?? 0, 100 - rest);
  return html`<span class="usage-bar" style=${{ '--rest': `${rest}%`, '--day': `${day}%` }} aria-hidden="true"><span class="rest"></span>
    ${day > 0 && html`<span class=${rest ? 'day' : 'day alone'}></span>`}</span>`;
}

// One account's, or one group's, weekly figure left with its bar, then the time to its reset (the local time as its
// tooltip) and any note, and what the past 24 hours used beside a sample of its stripes; "Unavailable" when there is
// none, and "Checking…" while its first read runs. An account's name is a heading.
function Meter({ name, week, note, checking = false, heading = false }) {
  const figure = checking ? 'Checking…' : week ? left(week) + '% left' : 'Unavailable';
  const reset = week?.resetsAt && `Resets ${resetsIn(week.resetsAt)}`;
  const past = week && pastDay(week, true);
  return html`<div class="usage-meter">
    ${heading ? html`<strong title=${name}>${name}</strong>` : html`<span class="group-name" title=${name}>${name}</span>`}<span class="figure">${figure}</span>
    ${week && html`<${UsageBar} week=${week} />`}
    ${(reset || note || past) && html`<small>
      ${(reset || note) && html`<span title=${week?.resetsAt ? when(week.resetsAt) : undefined}>${[reset, note].filter(Boolean).join(' · ')}</span>`}
      ${past && html`<span class="past" title=${pastDay(week)}><i aria-hidden="true"></i>${past}</span>`}</small>`}
  </div>`;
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
  const input = useRef(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    // An incomplete number also reads as empty. Only a valid empty field turns cleanup off.
    if (saving || !input.current.reportValidity()) return;
    const { value, valueAsNumber } = input.current;
    setSaving(true);
    const { ok, body } = await api('/api/session-cleanup', { days: value === '' ? null : valueAsNumber });
    if (ok) { await refresh(); close(); }
    else { setError(body.error || 'The cleanup setting could not be saved.'); setSaving(false); }
  }
  return html`<div class="session-cleanup">
    <strong>Automatic cleanup</strong>
    <label>Days without activity
      <input ref=${input} type="number" min="1" step="1" placeholder="Off" defaultValue=${days ?? ''} disabled=${saving}
        onKeyDown=${(event) => {
          if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); save(); }
        }} /></label>
    <p>Move idle and stopped sessions to Finished across all projects. Pinned sessions stay put. History is kept.</p>
    <p>Leave blank to turn off.</p>
    ${error && html`<p class="error" role="alert">${error}</p>`}
    <div><button type="button" class="ghost" disabled=${saving} onClick=${close}>Cancel</button>
      <button type="button" class="primary" disabled=${saving} onClick=${save}>Save</button></div>
  </div>`;
}

// Lies over the badge of a row that asks, exactly its size (a button cannot hold another), and turns it into the action
// while a mouse rests on it or the keyboard is on it. For a finger or a pen the first tap turns it, the next one acts,
// and a press elsewhere turns it back: a phone reports the pointer, and an emulated mouse, leaving as each tap ends, so
// only a real mouse turns it back by leaving.
// Keyed by the question, so a tap that turned it for one question never acts on the next.
function NotWaitingLabel({ session, title, saving, act }) {
  const [armed, setArmed] = useState(false), button = useRef(null);
  useEffect(() => {
    if (!armed) return;
    const outside = (event) => { if (!button.current?.contains(event.target)) setArmed(false); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [armed]);
  const hover = (over) => (event) => { if (event.pointerType === 'mouse') setArmed(over); };
  return html`<button type="button" ref=${button} class="not-waiting ${armed ? 'armed' : ''}" aria-label=${`Mark as not waiting ${title}`}
    title="Stop counting this question as waiting for you" aria-disabled=${saving}
    onPointerEnter=${hover(true)} onPointerLeave=${hover(false)} onBlur=${() => setArmed(false)}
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
  const canFinish = !session.asking && ['idle', 'stopped'].includes(session.status);
  async function change(event, action) {
    if (saving) return;
    const button = event.currentTarget, row = button.parentElement;
    setSaving(true);
    await action();
    setSaving(false);
    // Keep the keyboard's place: on the button, or on its row once the button is gone.
    if (document.activeElement === document.body) (button.isConnected ? button : row.querySelector('.session')).focus({ preventScroll: true });
  }
  return html`<div class="session-row ${canFinish ? 'can-finish' : ''} ${pathOf(session) === current ? 'current' : ''}">
    <button type="button" class="session" aria-current=${pathOf(session) === current ? 'page' : undefined} onClick=${open}>
      <${AgentMark} agent=${session.conversation.agent} />
      <span class="title" title=${title}>${title}</span>
      <span class="session-meta"><${StatusBadge} session=${session} unread=${app.unread(session)} /><span class="sub" title=${source}>${source}</span>
        <span class="when">${session.lastUsedAt ? ago(session.lastUsedAt) : ''}</span></span>
    </button>
    ${session.asked && html`<${NotWaitingLabel} key=${`asked:${session.asked}`} session=${session} title=${title} saving=${saving}
      act=${(event) => change(event, () => app.notWaitingFromRow(session))} />`}
    ${canFinish && html`<button type="button" class="finish-session" aria-label=${finishLabel} title=${finished ? 'Restore to Recent' : 'Mark as finished'}
      aria-disabled=${saving} onClick=${(event) => change(event, () => app.finishSession(session, !finished))}>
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
