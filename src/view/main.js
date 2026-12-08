// The screen: the bar on the left, one session or conversation (or the new-session composer, or a draft) on the
// right. The server owns the session model; this page draws its snapshots and fetches one again when an event
// stream says it changed. Context: home reports its workspace's target id, a session its hapi id, a conversation
// started outside hapi its agent and id, a draft its id; never paths, titles or messages.
import { api, html, oneAtATime, pathOf, render } from './ui.js';
import { useCodeBrowser } from './code-browser.js';
import { ResizeHandle, Workbench } from './workbench.js';
import { useReloadState } from './refresh.js';
import { Bar } from './bar.js';
import { observe } from './workspace-activity.js';
import { DraftView, NewSession, SessionView, ShowBar } from './session.js';
import { SessionHeading, useSessionStop } from './session-controls.js';
import { FolderPicker } from './folders.js';
import { connectBridge } from './bridge.js';
import { connectUpdates } from './updates.js';
import { restored, watchVersion } from './refresh.js';

const narrow = matchMedia('(max-width: 760px)');
const state = {
  workspaces: [], // [{id, name, agents, added?}]: configured targets, then the folders the user added
  space: 'all', // a target id, or 'all' for recent sessions in all projects
  bar: null, barError: '',
  filter: '', // the sessions shown in a workspace: '' for all worktrees, or one worktree's name
  newSessionNumber: 0, // Each explicit + remounts the form, clearing its error and trust prompt; its unstarted request returns.
  route: { view: 'home' }, // or {view: 'session', sessionId}, {view: 'conversation', agent, id}, {view: 'draft', draftId, draft}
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
  const path = pathOf({ sessionId: session.id, conversation: session.conversation });
  if (!(session.replyRevision > readPosition(path))) return;
  readPositions.set(path, session.replyRevision);
  try { localStorage.setItem(readPrefix + path, String(session.replyRevision)); } catch { /* memory only */ }
  queueMicrotask(draw);
}
window.addEventListener('storage', (event) => { if (event.key?.startsWith(readPrefix)) draw(); });
const update = (patch) => { Object.assign(state, patch); draw(); };
// The session or conversation the right side shows. A started draft shows its hapi session or its Claude Code
// conversation.
function showing() {
  const { route } = state;
  return route.view === 'conversation' ? { conversation: route } : route.view === 'session' ? route : route.draft ?? {};
}
// The API path of what the right side shows, which its bar row shares.
function opened() {
  const open = showing();
  return (open.sessionId || open.conversation) && pathOf(open);
}

function context() {
  const { route, space } = state;
  if (route.view === 'session') return { viewId: 'session', state: { sessionId: route.sessionId } };
  if (route.view === 'conversation') return { viewId: 'conversation', state: { agent: route.agent, id: route.id } };
  if (route.view === 'draft') return { viewId: 'draft', state: { draftId: route.draftId } };
  return space === 'all' ? { viewId: 'home' } : { viewId: 'home', state: { targetId: space } };
}

// A snapshot is read again when its transcript or hapi says it changed, and after an agent's last write nothing
// may say so. So while it works and the page is visible, it is read every 5 s, as often as the server asks
// Claude Code which conversations run, until it is idle or stopped or another view opens.
const WORKING = ['running', 'waiting', 'blocked'];
let recheck;
const loadSnapshot = oneAtATime(async () => {
  clearTimeout(recheck);
  await readSnapshot();
  if (!document.hidden && WORKING.includes(state.snapshot?.session?.status)) recheck = setTimeout(loadSnapshot, 5_000);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && WORKING.includes(state.snapshot?.session?.status)) loadSnapshot();
  refreshRows();
});

async function readSnapshot() {
  const path = opened();
  if (!path) return;
  const { ok, body } = await api(path);
  if (path !== opened()) return;
  if (!ok) return update({ snapshotError: body.error || 'The session could not be read.' }); // the last snapshot stays
  // A hapi session attached to a conversation outside hapi shows as that conversation.
  if (body.conversation) {
    go({ view: 'conversation', ...body.conversation }, { notice: state.notice, text: state.text, files: state.files });
    return;
  }
  // The open session's title and running state also show in the bar, without reloading it.
  const listed = barSessions().find((session) => pathOf(session) === path);
  if (listed) {
    listed.title = body.session.title;
    listed.status = body.session.status;
    listed.asking = body.session.asking;
    listed.replyRevision = Math.max(listed.replyRevision || 0, body.session.replyRevision || 0);
    if (listed.sessionId) {
      listed.active = body.session.status !== 'stopped';
      running.set(listed.sessionId, listed.active);
    }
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

// While a conversation outside hapi is shown, the update stream follows it: its transcript watch starting, the file
// changing or, for a Claude Code background job, its saved model or effort changing refreshes it.
function followed() {
  const { conversation } = showing();
  return conversation ? { agent: conversation.agent, id: conversation.id } : null;
}

const barSessions = (bar = state.bar) => !bar ? [] : bar.groups ? bar.groups.flatMap((group) => group.sessions) : bar.sessions;
let barLoading = false, fullBarRequested = false;
const readBar = oneAtATime(async () => {
  const space = state.space;
  barLoading = true;
  const rowsOnly = space !== 'all' && !!state.bar && !fullBarRequested;
  fullBarRequested = false;
  const { ok, body } = await api(space === 'all' ? '/api/sessions' : `/api/workspaces/${encodeURIComponent(space)}${rowsOnly ? '?sessions=only' : ''}`);
  barLoading = false;
  if (space !== state.space || (rowsOnly && !state.bar)) return;
  if (!ok) return update({ barError: body.error || 'The sessions could not be listed.' });
  observe(body, space);
  for (const session of barSessions(body)) if (session.sessionId) running.set(session.sessionId, session.active);
  const current = barSessions(body).find((session) => pathOf(session) === opened());
  const shown = state.snapshot?.session;
  if (shown && current && (current.status !== shown.status || current.asking !== shown.asking || current.replyRevision > (shown.replyRevision || 0))) loadSnapshot();
  update({ bar: rowsOnly ? { ...state.bar, sessions: body.sessions, warning: body.warning } : body, barError: '' });
});
const loadBar = () => { fullBarRequested = true; return readBar(); };
// Sessions outside hapi can change without an event, even while a different session is open.
const refreshRows = () => { if (state.barOpen && !document.hidden && !barLoading) readBar(); };
setInterval(refreshRows, 15_000);

// Whether each hapi session last ran, as the bar or an event said. hapi repeats session-updated for every running
// session every few seconds; only a change in this, an added or removed session, or the user's own action reloads
// the bar, which costs more than a snapshot. A change during a load may be missing from its answer, so it loads
// once more. The hapi session attached to a shown conversation refreshes it too.
const running = new Map();
function onEvent({ type, sessionId, active }) {
  if (pathOf({ sessionId }) === opened() || sessionId === state.snapshot?.session.hapiSessionId) loadSnapshot();
  const before = running.get(sessionId);
  if (active !== undefined) running.set(sessionId, active);
  const changed = active !== undefined && before !== active && (before !== undefined || barLoading);
  if (type === 'session-added' || type === 'session-removed' || changed) loadBar();
}

function go(route, patch = {}) {
  const before = opened();
  // A notice and a composer text belong to the view they were opened with.
  Object.assign(state, { route, notice: '', text: '', files: [], ...patch });
  // Opening a view keeps the code pane's worktree, and so its terminal. Choosing a workspace or worktree, or a
  // presented home view of another workspace, changes it; an opened session or conversation aligns it once its
  // snapshot arrives.
  if (opened() !== before) Object.assign(state, { snapshot: null, snapshotError: '', alignedPath: '' });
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
  openSession: (sessionId, { notice = '', text = '', files = [] } = {}) => byUser({ view: 'session', sessionId }, { notice, text, files, alignedPath: '' }),
  openConversation: ({ agent, id }) => byUser({ view: 'conversation', agent, id }, { alignedPath: '' }),
  chooseSpace(space) {
    const patch = { space, bar: null, barError: '', filter: '', browserRoot: null, alignedPath: opened() || '' };
    if (opened()) update(patch);
    else byUser({ view: 'home' }, patch);
    loadBar();
  },
  newSession: () => byUser({ view: 'new' }, { newSessionNumber: state.newSessionNumber + 1 }),
  chooseWorktree(tree) {
    update({ browserRoot: { targetId: state.space, folder: tree.folder, branch: tree.branch, git: true }, alignedPath: opened() || '' });
  },
  registerCodeDraft(path, insert) {
    codeDrafts.set(path, insert);
    return () => { if (codeDrafts.get(path) === insert) codeDrafts.delete(path); };
  },
  askCode(selection) { codeDrafts.get(opened())?.(selection); },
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
    const { ok, body } = await api(`/api/workspaces/${encodeURIComponent(id)}/remove`, {});
    if (!ok) return update({ barError: body.error || 'The folder was not removed.' });
    state.workspaces = state.workspaces.filter((entry) => entry.id !== id);
    if (state.space === id) app.chooseSpace(state.workspaces[0]?.id ?? 'all');
    else draw();
  },
  async pinSession(session) {
    const space = state.space;
    const { ok, body } = await api(`${pathOf(session)}/pin`, { pinned: !session.pinned });
    if (!ok) {
      if (space === state.space) update({ barError: body.error || 'The pin could not be saved.' });
      return;
    }
    await loadBar();
  },
  showDraft: (draft) => go({ view: 'draft', draftId: draft.draftId, draft }),
  sent: () => update({ notice: '', files: [], text: '' }),
  refresh: loadSnapshot,
  // After the user's own start, send or stop.
  reloadBar: loadBar,
  toggleBar() {
    update({ barOpen: !state.barOpen });
    document.querySelector(state.barOpen ? '.hide-bar' : '.show-bar')?.focus({ preventScroll: true });
    refreshRows();
  },
  filterSessions: (filter) => update({ filter }),
};

function App() {
  const { route, snapshot, snapshotError, notice, text, barOpen, space, bar, barError } = state;
  const path = opened();
  const [barWidth, setBarWidth] = useReloadState('code-sidebar-width', () => 280);
  const [mode, setMode] = useReloadState('code-layout-mode', () => 'build');
  const [sidebarSection, setSidebarSection] = useReloadState('code-sidebar-section', () => 'files');
  const special = route.view === 'new' || (route.view === 'draft' && !path);
  // Single-pane layouts determine navigation. Build and unstarted forms retain a sidebar choice.
  const section = special || mode === 'build' ? sidebarSection : mode === 'focus' ? 'sessions' : 'files';
  const chooseSection = (section) => {
    setSidebarSection(section);
    if (!special && mode !== 'build') setMode(section === 'files' ? 'code' : 'focus');
  };
  const session = snapshot?.session;
  const busy = session?.status === 'running' || session?.status === 'waiting';
  const { stop, stopError, stopConfirmation } = useSessionStop(path, session, app);
  // Only a sidebar selection requests Focus; redirects and restored routes retain the user's layout.
  const sidebarApp = { ...app,
    openSession: (...args) => { setMode('focus'); app.openSession(...args); },
    openConversation: (...args) => { setMode('focus'); app.openConversation(...args); },
  };
  const root = state.browserRoot ?? (space !== 'all' && bar ? {
    targetId: space, folder: bar.worktrees?.[0]?.folder ?? bar.folder,
    branch: bar.worktrees?.[0]?.branch ?? '', git: !!bar.worktrees?.length,
  } : null);
  const browser = useCodeBrowser(root);
  let main;
  if (path)
    // A session whose request was not sent shows the reason and retains the request in its composer.
    main = html`<${SessionView} key=${path} app=${app} snapshot=${snapshot} barOpen=${true} text=${text} files=${state.files}
      notice=${notice} busy=${busy} stop=${stop} error=${snapshotError || (route.draft?.status === 'failed' ? route.draft.reason : '')} />`;
  else if (route.view === 'draft') main = route.draft ? html`<${DraftView} key=${route.draftId} app=${app} draft=${route.draft} barOpen=${true} />`
    : html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="error" role="status">${snapshotError}</p></div>`;
  else if (route.view === 'new') main = html`<${NewSession} key=${`${space}:${state.newSessionNumber}`} app=${app} targetId=${space === 'all' ? '' : space} workspace=${space === 'all' ? null : bar}
    barError=${barError} barOpen=${true} />`;
  else main = html`<div class="code-empty"><h2>Choose a session</h2><p>Browse files freely, or select a session from the sidebar to discuss the code.</p>
    ${space !== 'all' && html`<button type="button" onClick=${app.newSession}>New session</button>`}</div>`;
  return html`<div class="app ${barOpen ? 'bar-open' : ''}" style=${{ '--bar-width': `${barWidth}px` }}>
    <${Bar} app=${sidebarApp} state=${state} current=${path} browser=${browser} section=${section} onSectionChange=${chooseSection} />
    ${barOpen && html`<${ResizeHandle} label="Sidebar width" value=${barWidth} onChange=${setBarWidth} min=${220} max=${500} />`}
    <div class="scrim" aria-hidden="true" onClick=${app.toggleBar} />
    <main class="main" inert=${barOpen && narrow.matches}><${Workbench} browser=${browser} session=${snapshot?.session} mode=${mode} onModeChange=${setMode}
      sessionHeader=${session && html`<${SessionHeading} key=${path} session=${session} app=${app} busy=${busy} stop=${stop} stopError=${stopError} />`}
      special=${special} app=${app} barOpen=${barOpen}>${main}</${Workbench}></main>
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
  session: onEvent,
  conversation: () => loadSnapshot(),
  // A bar still loading reads after the change anyway; a bar that failed, as while hapi was down, loads again.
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
        if (space !== state.space) Object.assign(state, { space, bar: null, filter: '', browserRoot: null });
        go({ view: 'home' });
        loadBar();
      } else if (intent.viewId === 'session' || intent.viewId === 'conversation') {
        const { sessionId, agent, id } = intent.state ?? {};
        if (intent.viewId === 'session' ? typeof sessionId !== 'string' || !sessionId : !['claude', 'codex'].includes(agent) || typeof id !== 'string')
          throw new Error('A session view needs state.sessionId; a conversation view, state.agent and state.id.');
        // A session that cannot be read now still opens, with the reason, so a restored tab works when hapi is down.
        await go(intent.viewId === 'session' ? { view: 'session', sessionId } : { view: 'conversation', agent, id });
        const targetId = state.snapshot?.session.targetId;
        if (targetId && targetId !== state.space) { update({ space: targetId, bar: null, filter: '' }); loadBar(); }
      } else {
        const id = intent.state?.draftId;
        if (intent.viewId !== 'draft' || typeof id !== 'string') throw new Error('Unknown view. Present the intent returned by sessions.draft.');
        const { ok, body } = await api(`/api/drafts/${encodeURIComponent(id)}`);
        if (!ok) throw new Error(body.error || 'This request cannot be opened.');
        signal.throwIfAborted();
        await go({ view: 'draft', draftId: id, draft: body });
      }
      await settle();
      signal.throwIfAborted();
      return context();
    },
  });
  if (previousContext && JSON.stringify(previousContext) !== JSON.stringify(bridge.context)) bridge.updateContext();
}

watchVersion(() => {
  const { space, filter, barOpen, route: { draft, ...route }, notice, text } = state;
  return { space, filter, barOpen, route, notice, text, browserRoot: state.browserRoot, folderPickerOpen: state.folderPickerOpen, relayContext: bridge?.context };
});
