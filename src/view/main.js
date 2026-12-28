// The screen: the bar on the left, one session or conversation (or the new-session composer, or a draft) on the
// right. The server owns the session model; this page draws its snapshots and fetches one again when an event
// stream says it changed. Context: home reports its workspace's target id, a conversation its agent and id, a draft
// its id; never paths, titles or messages.
import { api, html, oneAtATime, pathOf, render } from './ui.js';
import { useCodeBrowser } from './code-browser.js';
import { ResizeHandle, Workbench } from './workbench.js';
import { useReloadState } from './refresh.js';
import { Bar, useBarSwipe } from './bar.js';
import { observe } from './workspace-activity.js';
import { noteStatus } from './drafts.js';
import { DraftView, NewSession, SessionView, ShowBar } from './session.js';
import { SessionHeading, useSessionStop } from './session-controls.js';
import { FolderPicker } from './folders.js';
import { agentTarget, connectBridge, recordActivity } from './bridge.js';
import { connectUpdates } from './updates.js';
import { restored, watchVersion } from './refresh.js';

if (new URLSearchParams(location.search).has('reportForm')) {
  const { mountReportForm } = await import('./report-form.js');
  mountReportForm();
} else {
const narrow = matchMedia('(max-width: 760px)');
const state = {
  workspaces: [], // [{id, name, agents, added?}]: visible targets and added folders in menu order
  space: 'all', // a target id, or 'all' for recent sessions in all projects
  bar: null, barError: '',
  filter: '', // the sessions shown in a workspace: '' for all worktrees, or one worktree's name
  newSessionNumber: 0, // Each explicit + remounts the form, clearing its error and trust prompt; its unstarted request returns.
  route: { view: 'home' }, // or {view: 'conversation', agent, id}, {view: 'draft', draftId, draft}
  snapshot: null, snapshotError: '', notice: '', text: '',
  barOpen: !narrow.matches, browserRoot: null, alignedPath: '', folderPickerOpen: false,
};
let bridge;
const codeDrafts = new Map();

const draw = () => render(html`<${App} />`, document.getElementById('root'));
// Read positions belong to this browser, keyed by the same path in every sidebar. Keep
// them in memory too when the embedding browser doesn't allow persistent storage.
const readPositions = new Map(), readPrefix = 'coding.read:';
function readPosition(path) {
  const here = readPositions.get(path) || 0;
  try { return Math.max(here, Number(localStorage.getItem(readPrefix + path)) || 0); }
  catch { return here; }
}
function markRead(session) {
  const path = pathOf(session);
  if (!(session.replyRevision > readPosition(path))) return;
  readPositions.set(path, session.replyRevision);
  try { localStorage.setItem(readPrefix + path, String(session.replyRevision)); } catch { /* memory only */ }
  queueMicrotask(draw);
}
window.addEventListener('storage', (event) => { if (event.key?.startsWith(readPrefix)) draw(); });
const update = (patch) => { Object.assign(state, patch); draw(); };
// The conversation the right side shows. A started draft shows its conversation.
function showing() {
  const { route } = state;
  return route.view === 'conversation' ? { conversation: route } : route.draft ?? {};
}
// The API path of what the right side shows, which its bar row shares.
function opened() {
  const open = showing();
  return open.conversation && pathOf(open);
}

function context() {
  const { route, space } = state;
  if (route.view === 'conversation') return { viewId: 'conversation', state: { agent: route.agent, id: route.id } };
  if (route.view === 'draft') return { viewId: 'draft', state: { draftId: route.draftId } };
  return space === 'all' ? { viewId: 'home' } : { viewId: 'home', state: { targetId: space } };
}

// A snapshot is read again when its transcript says it changed, and after an agent's last write nothing
// may say so. So while it works and the page is visible, it is read every 5 s, as often as the server asks
// Claude Code which conversations run, until it is idle or stopped or another view opens.
const WORKING = ['running', 'waiting', 'blocked'];
let recheck, snapshotRequest;
const loadSnapshot = oneAtATime(async () => {
  clearTimeout(recheck);
  await readSnapshot();
  if (!document.hidden && WORKING.includes(state.snapshot?.session?.status)) recheck = setTimeout(loadSnapshot, 5_000);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && WORKING.includes(state.snapshot?.session?.status)) loadSnapshot();
  refreshRows();
});

let snapshotFailed = false;
async function readSnapshot() {
  const path = opened();
  if (!path) return;
  const request = snapshotRequest = new AbortController();
  // A slow read can still succeed. Only navigation and an explicit retry supersede it.
  const warning = setTimeout(() => {
    if (request === snapshotRequest) update({ snapshotError: 'The session is taking longer than usual to load.' });
  }, 15_000);
  const { ok, body, unanswered } = await api(path, undefined, request.signal);
  clearTimeout(warning);
  if (request !== snapshotRequest || path !== opened()) return;
  snapshotRequest = null;
  if (!ok || !body?.session) {
    if (!snapshotFailed) snapshotFailed = recordActivity('conversation.load', { phase: 'failed', code: unanswered ? 'network-error' : 'load-failed' });
    return update({ snapshotError: body?.error || 'The session could not be read.' }); // the last snapshot stays
  }
  snapshotFailed = false;
  // The open session's title and running state also show in the bar, without reloading it.
  const listed = barSessions().find((session) => pathOf(session) === path);
  if (listed) {
    listed.title = body.session.title;
    listed.status = body.session.status;
    listed.asking = body.session.asking;
    listed.asked = body.session.asked;
    listed.replyRevision = Math.max(listed.replyRevision || 0, body.session.replyRevision || 0);
  }
  if (state.alignedPath !== path) {
    state.alignedPath = path;
    const session = body.session;
    state.browserRoot = session.targetId && session.worktree
      ? { targetId: session.targetId, folder: session.worktree, branch: session.branch, git: session.hasGit !== false } : null;
    if (session.targetId && state.space !== session.targetId) {
      Object.assign(state, { space: session.targetId, bar: null, filter: '' }); loadBar();
    }
  }
  update({ snapshot: body, snapshotError: '' });
}

// While a conversation is shown, the update stream follows it: its transcript watch starting, the file
// changing or, for a Claude Code background job, its saved model or effort changing refreshes it.
function followed() {
  const { conversation } = showing();
  return conversation ? { agent: conversation.agent, id: conversation.id } : null;
}

const barSessions = (bar = state.bar) => !bar ? [] :
  [...(bar.groups ? bar.groups.flatMap((group) => group.sessions) : bar.sessions), ...(bar.finished ?? [])];
let barRequest, fullBarRequested = false, barFailed = false;
const readBar = oneAtATime(async () => {
  const space = state.space;
  const controller = new AbortController();
  barRequest = { space, controller };
  const rowsOnly = space !== 'all' && !!state.bar && !fullBarRequested;
  fullBarRequested = false;
  const path = space === 'all' ? '/api/sessions' : `/api/workspaces/${encodeURIComponent(space)}${rowsOnly ? '?sessions=only' : ''}`;
  // Allow for browser connection queues and sequential Git and agent lookups.
  const timeout = setTimeout(() => controller.abort(), 60_000);
  const { ok, body, unanswered } = await api(path, undefined, controller.signal);
  clearTimeout(timeout);
  if (barRequest?.controller !== controller) return;
  barRequest = null;
  if (space !== state.space || (rowsOnly && !state.bar)) return;
  if (!ok) {
    if (!barFailed) barFailed = recordActivity('workspace.load', { phase: 'failed', target: space === 'all' ? 'all' : 'workspace', code: unanswered ? 'network-error' : 'load-failed' });
    return update({ barError: body.error || 'The sessions could not be listed.' });
  }
  barFailed = false;
  observe(body, space);
  const order = new Map(body.workspaceOrder.map((id, index) => [id, index]));
  state.workspaces.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  // A listing with a warning could not tell which Claude Code conversations run, so it shows them stopped.
  if (!body.warning) for (const session of barSessions(body)) noteStatus(pathOf(session), session.status);
  const current = barSessions(body).find((session) => pathOf(session) === opened());
  const shown = state.snapshot?.session;
  if (shown && current && (current.status !== shown.status || current.asking !== shown.asking || current.replyRevision > (shown.replyRevision || 0))) loadSnapshot();
  update({ bar: rowsOnly ? { ...state.bar, sessions: body.sessions, finished: body.finished, cleanupDays: body.cleanupDays, warning: body.warning } : body, barError: '' });
});
const loadBar = () => {
  if (barRequest && barRequest.space !== state.space) {
    barRequest.controller.abort();
    barRequest = null;
  }
  fullBarRequested = true;
  return readBar();
};
// Conversations can change without an event, even while a different one is open.
const refreshRows = () => { if (state.barOpen && !document.hidden && !barRequest) readBar(); };
setInterval(refreshRows, 15_000);

function go(route, patch = {}) {
  const before = opened();
  // A notice and a composer text belong to the view they were opened with.
  Object.assign(state, { route, notice: '', text: '', files: [], ...patch });
  // Opening a view keeps the code pane's worktree, and so its terminal. Choosing a workspace or worktree, or a
  // presented home view of another workspace, changes it; an opened session or conversation aligns it once its
  // snapshot arrives.
  if (opened() !== before) {
    // A stalled read must release the queue immediately, even if the user switches back before it settles.
    snapshotRequest?.abort();
    snapshotRequest = null;
    snapshotFailed = false;
    Object.assign(state, { snapshot: null, snapshotError: '', alignedPath: patch.alignedPath ?? '' });
  }
  if (narrow.matches) state.barOpen = false;
  updates.follow(followed());
  draw();
  return loadSnapshot();
}
// The user's own view changes are published; present() must not publish.
const byUser = (route, patch) => { go(route, patch); bridge?.updateContext(context()); };

/** What the views may do. */
const app = {
  unread: (row) => row.replyRevision > readPosition(pathOf(row)),
  markRead,
  // `notice` is a reason to show on the opened session, such as a request that did not reach it, and `text`
  // what its composer starts with, so the user can send that request again.
  openConversation: ({ agent, id }, keepWorktree = false) => {
    // A design destination may belong to another listing of this exact folder.
    const alignedPath = keepWorktree ? pathOf({ conversation: { agent, id } }) : '';
    byUser({ view: 'conversation', agent, id }, { alignedPath });
    recordActivity('conversation.open', { phase: 'succeeded', target: agentTarget(agent) });
  },
  chooseSpace(space) {
    barFailed = false;
    const patch = { space, bar: null, barError: '', filter: '', browserRoot: null, alignedPath: opened() || '' };
    if (opened()) update(patch);
    else byUser({ view: 'home' }, patch);
    recordActivity('workspace.select', { phase: 'succeeded', target: space === 'all' ? 'all' : 'workspace' });
    loadBar();
  },
  newSession: () => {
    byUser({ view: 'new' }, { newSessionNumber: state.newSessionNumber + 1 });
    recordActivity('session.new', { phase: 'succeeded' });
  },
  chooseWorktree(tree) {
    update({ browserRoot: { targetId: state.space, folder: tree.folder, branch: tree.branch, git: true }, alignedPath: opened() || '' });
    recordActivity('worktree.select', { phase: 'succeeded' });
  },
  registerCodeDraft(path, insert) {
    codeDrafts.set(path, insert);
    queueMicrotask(draw);
    return () => {
      if (codeDrafts.get(path) !== insert) return;
      codeDrafts.delete(path);
      queueMicrotask(draw);
    };
  },
  canAskCode() { return codeDrafts.has(opened()); },
  // A workspace's name as the menu shows it, for a mention's reference (mentions.js).
  workspaceName: (id) => state.workspaces.find((entry) => entry.id === id)?.name ?? '',
  askCode(reference) { codeDrafts.get(opened())?.(reference); },
  chooseFolder: () => update({ folderPickerOpen: true }),
  closeFolder: () => update({ folderPickerOpen: false }),
  addWorkspace(workspace) {
    if (!state.workspaces.some((entry) => entry.id === workspace.id)) state.workspaces = [...state.workspaces, workspace];
    update({ folderPickerOpen: false });
    // Adding a workspace must not replace an unstarted form or its text either.
    if (!opened() && ['new', 'draft'].includes(state.route.view)) return;
    app.chooseSpace(workspace.id);
  },
  async removeWorkspace(id) {
    recordActivity('workspace.remove', { phase: 'started' });
    const { ok, body, unanswered } = await api(`/api/workspaces/${encodeURIComponent(id)}/remove`, {});
    if (!ok) {
      recordActivity('workspace.remove', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
      return update({ barError: body.error || 'The folder was not removed.' });
    }
    recordActivity('workspace.remove', { phase: 'succeeded' });
    state.workspaces = state.workspaces.filter((entry) => entry.id !== id);
    if (state.space === id) app.chooseSpace(state.workspaces[0]?.id ?? 'all');
    else draw();
  },
  async finishSession(session, finished) {
    const space = state.space;
    const { ok, body } = await api(`${pathOf(session)}/finish`, { finished, lastUsedAt: session.lastUsedAt });
    if (ok) await readBar();
    else if (space === state.space) update({ barError: body.error || 'The session list could not be updated.' });
  },
  // Set aside what the session asks, as its row or header showed it (`asked`). Its latest reply then counts as read in
  // this browser, so the row goes quiet instead of turning to Unread reply. Gives why it could not be saved, else ''.
  async notWaiting(session) {
    recordActivity('session.not-waiting', { phase: 'started' });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/not-waiting`, { asked: session.asked });
    if (!ok) {
      recordActivity('session.not-waiting', { phase: 'failed', code: unanswered ? 'network-error' : 'request-failed' });
      return body.error || 'The choice could not be saved.';
    }
    recordActivity('session.not-waiting', { phase: 'succeeded' });
    markRead(session);
    // Show the session as it is now: it may have asked something new since.
    if (pathOf(session) === opened()) loadSnapshot();
    await readBar();
    return '';
  },
  // The same from a sidebar row, which shows a failure in the sidebar's note as the other row actions do.
  async notWaitingFromRow(session) {
    const space = state.space, barError = await app.notWaiting(session);
    if (barError && space === state.space) update({ barError });
  },
  refreshRows: readBar,
  async pinSession(session) {
    const space = state.space, target = session.pinned ? 'unpin' : 'pin';
    recordActivity('session.pin', { phase: 'started', target });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/pin`, { pinned: !session.pinned });
    if (!ok) {
      recordActivity('session.pin', { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
      if (space === state.space) update({ barError: body.error || 'The pin could not be saved.' });
      return;
    }
    recordActivity('session.pin', { phase: 'succeeded', target });
    await loadBar();
  },
  showDraft: (draft) => go({ view: 'draft', draftId: draft.draftId, draft }),
  sent: () => update({ notice: '', files: [], text: '' }),
  refresh: loadSnapshot,
  retrySnapshot() {
    snapshotRequest?.abort();
    snapshotRequest = null;
    update({ snapshotError: '' });
    return loadSnapshot();
  },
  // After the user's own start, send or stop.
  reloadBar: loadBar,
  toggleBar() {
    update({ barOpen: !state.barOpen });
    recordActivity('sidebar.toggle', { phase: 'succeeded', target: state.barOpen ? 'open' : 'closed' });
    document.querySelector(state.barOpen ? '.hide-bar' : '.show-bar')?.focus({ preventScroll: true });
    refreshRows();
  },
  filterSessions: (filter) => {
    update({ filter });
    recordActivity('sessions.filter', { phase: 'succeeded', target: filter ? 'worktree' : 'all' });
  },
};

function App() {
  const { route, snapshot, snapshotError, notice, text, barOpen, space, bar, barError } = state;
  const path = opened();
  const swipe = useBarSwipe(narrow.matches && !barOpen, app.toggleBar);
  const [barWidth, setBarWidth] = useReloadState('code-sidebar-width', () => 280);
  const [stored, setMode] = useReloadState('code-layout-mode', () => 'focus');
  // Build, with code beside the conversation, is gone; a reload from an earlier build restores Chat.
  const mode = stored === 'build' ? 'focus' : stored;
  const [sidebarSection, setSidebarSection] = useReloadState('code-sidebar-section', () => 'files');
  const special = route.view === 'new' || (route.view === 'draft' && !path);
  // Each layout determines navigation. Unstarted forms retain a sidebar choice.
  const section = special ? sidebarSection : mode === 'focus' ? 'sessions' : 'files';
  const chooseSection = (section) => {
    setSidebarSection(section);
    // Terminal keeps Files, so choosing a worktree there offers that worktree's shell.
    if (!special && !(mode === 'terminal' && section === 'files')) setMode(section === 'files' ? 'code' : 'focus');
    recordActivity('sidebar.section', { phase: 'succeeded', target: section === 'sessions' ? 'sessions' : 'files' });
  };
  const session = snapshot?.session;
  const busy = session?.status === 'running' || session?.status === 'waiting';
  const { stop, stopError, stopConfirmation } = useSessionStop(path, session, app);
  // Only a sidebar selection requests Chat; redirects and restored routes retain the user's layout.
  const sidebarApp = { ...app,
    openConversation: (...args) => { setMode('focus'); app.openConversation(...args); },
  };
  const root = state.browserRoot ?? (space !== 'all' && bar ? {
    targetId: space, folder: bar.worktrees?.[0]?.folder ?? bar.folder,
    branch: bar.worktrees?.[0]?.branch ?? '', git: !!bar.worktrees?.length,
  } : null);
  const browser = useCodeBrowser(root);
  // The Terminal layout hides the code pane, so a file opened from the sidebar shows in Code only. Where Terminal
  // is not what shows (an unstarted form, or no worktree; see Workbench), the stored layout stays.
  const barBrowser = mode === 'terminal' && !special && root ? { ...browser, open: (...args) => { setMode('code'); browser.open(...args); } } : browser;
  let main;
  if (path)
    main = html`<${SessionView} key=${path} app=${app} snapshot=${snapshot} barOpen=${true} text=${text} files=${state.files}
      notice=${notice} busy=${busy} stop=${stop} error=${snapshotError} />`;
  else if (route.view === 'draft') main = route.draft ? html`<${DraftView} key=${route.draftId} app=${app} draft=${route.draft} barOpen=${true} />`
    : html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="error" role="status">${snapshotError}</p></div>`;
  else if (route.view === 'new') main = html`<${NewSession} key=${`${space}:${state.newSessionNumber}`} app=${app} targetId=${space === 'all' ? '' : space} workspace=${space === 'all' ? null : bar}
    barError=${barError} barOpen=${true} />`;
  else main = html`<div class="code-empty"><h2>Choose a session</h2><p>Browse files freely, or select a session from the sidebar to discuss the code.</p>
    ${space !== 'all' && html`<button type="button" onClick=${app.newSession}>New session</button>`}</div>`;
  return html`<div class="app ${barOpen ? 'bar-open' : ''}" style=${{ '--bar-width': `${barWidth}px` }}>
    <${Bar} app=${sidebarApp} state=${state} current=${path} browser=${barBrowser} section=${section} onSectionChange=${chooseSection} />
    ${barOpen && html`<${ResizeHandle} label="Sidebar width" value=${barWidth} onChange=${setBarWidth} min=${220} max=${500} />`}
    <div class="scrim" aria-hidden="true" onClick=${app.toggleBar} />
    <main class="main" ...${swipe} inert=${barOpen && narrow.matches}><${Workbench} browser=${browser} session=${snapshot?.session} mode=${mode} onModeChange=${setMode}
      sessionHeader=${session && html`<${SessionHeading} key=${path} session=${session} app=${app} busy=${busy} stop=${stop} stopError=${stopError} />`}
      destinations=${root && space === root.targetId ? (bar?.sessions ?? []).filter((row) => row.worktreeFolder === root.folder) : []}
      opened=${path} snapshotError=${snapshotError} special=${special} app=${app} barOpen=${barOpen}>${main}</${Workbench}></main>
    ${state.folderPickerOpen && html`<${FolderPicker} app=${app} />`}
    ${stopConfirmation}
  </div>`;
}
narrow.addEventListener('change', () => update({ barOpen: !narrow.matches }));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented && narrow.matches && state.barOpen) app.toggleBar();
});
const { body: listed } = await api('/api/workspaces');
state.workspaces = listed.workspaces ?? [];
state.space = state.workspaces[0]?.id ?? 'all';
if (restored) {
  const { space, filter, barOpen, route, text, notice, browserRoot, folderPickerOpen } = restored;
  if (space === 'all' || state.workspaces.some((workspace) => workspace.id === space)) Object.assign(state, { space, filter });
  Object.assign(state, { barOpen, route, text, notice, browserRoot, folderPickerOpen: !!folderPickerOpen });
  if (route.view === 'folders') { state.route = { view: 'home' }; state.folderPickerOpen = true; }
  state.alignedPath = opened() || ''; // Restore browser selection independently of the open conversation.
  if (route.view === 'draft') {
    const { ok, body } = await api(`/api/drafts/${encodeURIComponent(route.draftId)}`);
    if (ok) route.draft = body;
    else state.snapshotError = body.error || 'This request cannot be opened.';
  }
}
// The page's own loads never wait for the stream, so a stream the browser holds back cannot hold up the screen.
const updates = connectUpdates({
  conversation: () => loadSnapshot(),
  // A bar still loading reads after the change anyway; a bar that failed loads again.
  missed: () => { loadSnapshot(); if (state.bar || state.barError) readBar(); },
});
updates.follow(followed());
draw();
Promise.allSettled([loadSnapshot(), loadBar()]).then(updates.firstReadsAnswered);

const settle = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
const params = new URLSearchParams(location.search);
if (window.parent !== window) {
  const previousContext = restored?.relayContext;
  bridge = connectBridge({
    token: params.get('token'), parentOrigin: params.get('parentOrigin'), getContext: context, initialGeneration: previousContext?.generation,
    async present(intent, { signal }) {
      if (intent.viewId === 'home') {
        const targetId = intent.state?.targetId;
        const space = state.workspaces.some((workspace) => workspace.id === targetId) ? targetId : state.space;
        if (space !== state.space) { barFailed = false; Object.assign(state, { space, bar: null, filter: '', browserRoot: null }); }
        go({ view: 'home' });
        loadBar();
      } else if (intent.viewId === 'conversation') {
        const { agent, id } = intent.state ?? {};
        if (!['claude', 'codex', 'antigravity'].includes(agent) || typeof id !== 'string') {
          recordActivity('view.present', { phase: 'failed', target: 'conversation', code: 'invalid-intent' });
          throw new Error('A conversation view needs state.agent and state.id.');
        }
        // A conversation that cannot be read now still opens, with the reason.
        await go({ view: 'conversation', agent, id });
        const targetId = state.snapshot?.session.targetId;
        if (targetId && targetId !== state.space) { barFailed = false; update({ space: targetId, bar: null, filter: '' }); loadBar(); }
      } else {
        const id = intent.state?.draftId;
        if (intent.viewId !== 'draft' || typeof id !== 'string') {
          recordActivity('view.present', { phase: 'failed', code: 'unknown-view' });
          throw new Error('Unknown view. Present the intent returned by sessions.draft.');
        }
        const { ok, body, unanswered } = await api(`/api/drafts/${encodeURIComponent(id)}`);
        if (!ok) {
          recordActivity('view.present', { phase: 'failed', target: 'draft', code: unanswered ? 'network-error' : 'draft-unavailable' });
          throw new Error(body.error || 'This request cannot be opened.');
        }
        signal.throwIfAborted();
        await go({ view: 'draft', draftId: id, draft: body });
      }
      await settle();
      signal.throwIfAborted();
      recordActivity('view.present', { phase: 'succeeded', target: intent.viewId });
      return context();
    },
  });
  if (previousContext && JSON.stringify(previousContext) !== JSON.stringify(bridge.context)) bridge.updateContext();
}

watchVersion(() => {
  const { space, filter, barOpen, route: { draft, ...route }, notice, text } = state;
  return { space, filter, barOpen, route, notice, text, browserRoot: state.browserRoot, folderPickerOpen: state.folderPickerOpen, relayContext: bridge?.context };
});
}
