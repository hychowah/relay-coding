// The screen: the bar on the left, one session or conversation (or the new-session composer, or a draft) on the
// right. The server owns the session model; this page draws its snapshots and fetches one again when an event
// stream says it changed. Context: home reports its workspace's target id (none while the
// graph shows with no session open in its panel), a conversation its agent and id, a draft
// its id; never paths, titles or messages.
import { AGENT_NAMES, api, html, lazy, oneAtATime, pathOf, render, useRef, useState } from './ui.js';
import { useErrorBoundary } from './preact.js';
import { useCodeBrowser } from './code-browser.js';
import { ResizeHandle, Workbench } from './workbench.js';
import { useReloadState } from './refresh.js';
import { Bar, useBarSwipe } from './bar.js';
import { observe } from './workspace-activity.js';
import { restoreGroupMessages, unstoredGroupMessages } from './group-message.js';
import { noteStatus, restoreDrafts, unstoredDrafts } from './drafts.js';
import { GraphNew, placeOf, placeToStart } from './graph-new.js';
import { DraftView, NewSession, SessionBox, SessionView, ShowBar } from './session.js';
import { SessionHeading, useSessionStop } from './session-controls.js';
import { FolderPicker } from './folders.js';
import { agentTarget, connectBridge, recordActivity } from './bridge.js';
import { connectUpdates } from './updates.js';
import { keepForReload, restored, takeReloadValue, watchVersion } from './refresh.js';
import { UsageMenu, useUsage } from './usage.js';
import { HeldNotes } from './held-press.js';
import { ViewSwitch, rememberView, rememberedView } from './view-switch.js';
import { HideAfter } from './hide-after.js';
import { ShownWorkspaces } from './shown-workspaces.js';

const embedded = window.parent !== window;
if (embedded && new URLSearchParams(location.search).has('reportForm')) {
  const { mountReportForm } = await import('./report-form.js');
  mountReportForm();
} else {
const Graph = lazy(() => import('./graph.js'), 'Graph', html`<p class="graph-empty quiet" role="status">Loading the graph…</p>`);
const narrow = matchMedia('(max-width: 760px)');
const state = {
  workspaces: [], // [{id, name, agents, added?}]: visible targets and added folders in menu order
  space: 'all', // a target id, or 'all' for recent sessions in all projects
  bar: null, barError: '',
  filter: '', // the sessions shown in a workspace: '' for all worktrees, or one worktree's name
  newSessionNumber: 0, // Each explicit + remounts the form, clearing its error and trust prompt; its unstarted request returns.
  route: { view: 'home' }, // or {view: 'conversation', agent, id}, {view: 'draft', draftId, draft}
  // Workspace, or the graph of all projects. Both share the one open session, `route`. `panel` is what the user picked
  // in the graph: {kind: 'you'}, with `away` for the recap of their absence, {kind: 'pair', a, b}, {kind: 'feature', key, name, from} for one that sessions share, opened from the session `from`, {kind: 'project', key, name} for one without an orchestrator, or the open session as {kind: 'session', tab}.
  view: 'workspace', panel: null,
  // The bars about what the user finished in the graph (finish.js): the last one, {session, name, questions, saved}, for its
  // Undo, and {name, reason} for each that failed. And the paths of the sessions that leave the graph with a finish it has not read yet.
  finished: [], leaving: new Set(),
  graphWaiting: undefined, // the graph's For you; null when it could not be read
  snapshot: null, snapshotError: '', notice: '', text: '',
  barOpen: !narrow.matches, browserRoot: null, alignedPath: '', folderPickerOpen: false,
};
let bridge;
restoreDrafts(takeReloadValue('drafts', () => []));
keepForReload('drafts', unstoredDrafts);
restoreGroupMessages(takeReloadValue('group-messages', () => []));
keepForReload('group-messages', unstoredGroupMessages);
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
/** Puts `next` in the place of a bar about a finish, or takes it away. A failure shows also when its bar is gone. */
const changeNote = (note, next) => update({ finished: state.finished.includes(note)
  ? state.finished.flatMap((other) => other !== note ? [other] : next ? [next] : []) : [...state.finished, ...(next?.reason ? [next] : [])] });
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

// The conversation the user can see now, or none: the graph shows the open session only in its panel. It decides what
// is read, followed and reported.
function onScreen() {
  const { conversation } = showing();
  return state.view === 'workspace' || state.panel?.kind === 'session' ? conversation : undefined;
}
const shownPath = () => { const conversation = onScreen(); return conversation && pathOf({ conversation }); };

function context() {
  const { route, space } = state;
  if (state.view === 'graph' && state.panel?.decision) return { viewId: 'decision', state: { decisionId: state.panel.decision.ref } };
  if (state.view === 'graph' && !onScreen()) return { viewId: 'home' };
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
  if (!document.hidden && onScreen() && WORKING.includes(state.snapshot?.session?.status)) recheck = setTimeout(loadSnapshot, 5_000);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && WORKING.includes(state.snapshot?.session?.status)) loadSnapshot();
  refreshRows();
});

// Moves the sidebar and the code pane to the open session's workspace and worktree, once per opening. Only Workspace
// shows them, so a session opened in the graph moves them on the way back: until then its worktree's terminal stays.
function align(path, session) {
  if (state.alignedPath === path) return;
  state.alignedPath = path;
  state.browserRoot = session.targetId && session.worktree
    ? { targetId: session.targetId, folder: session.worktree, branch: session.branch, git: session.hasGit !== false } : null;
  if (session.targetId && state.space !== session.targetId) {
    Object.assign(state, { space: session.targetId, bar: null, filter: '' }); loadBar();
  }
}

let snapshotFailed = false, sessionGone = false; // `sessionGone`: the last read found no such conversation
async function readSnapshot() {
  const path = shownPath();
  if (!path) return;
  const request = snapshotRequest = new AbortController();
  // A slow read can still succeed. Only navigation and an explicit retry supersede it.
  const warning = setTimeout(() => {
    if (request === snapshotRequest) update({ snapshotError: 'The session is taking longer than usual to load.' });
  }, 15_000);
  const { ok, body, status, unanswered } = await api(path, undefined, request.signal);
  clearTimeout(warning);
  if (request !== snapshotRequest || path !== shownPath()) return;
  snapshotRequest = null;
  sessionGone = status === 404;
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
  if (state.view === 'workspace') align(path, body.session);
  update({ snapshot: body, snapshotError: '' });
}

// While a conversation is shown, the update stream follows it: its transcript watch starting, the file
// changing or, for a Claude Code background job, its saved model or effort changing refreshes it.
function followed() {
  const conversation = onScreen();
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
  if (state.graphWaiting === undefined) readWaiting();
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
  // A session opened before Git setup keeps its code pane and terminal in the same folder.
  const root = state.browserRoot;
  if (root?.targetId === space && !root.git) {
    const tree = body.worktrees?.find((tree) => tree.folder === root.folder);
    if (tree) state.browserRoot = { ...root, git: true, branch: tree.branch };
  }
  update({ bar: rowsOnly ? { ...state.bar, sessions: body.sessions, finished: body.finished, cleanupDays: body.cleanupDays, warning: body.warning, unreadable: body.unreadable } : body, barError: '' });
});
const loadBar = () => {
  if (barRequest && barRequest.space !== state.space) {
    barRequest.controller.abort();
    barRequest = null;
  }
  fullBarRequested = true;
  return readBar();
};
// How much waits in the projects the graph shows, for the switch above the sidebar, or nothing while that is not known. It is asked for
// apart and after the sidebar's first answer, so a slow or failing graph holds up nothing here.
const readWaiting = oneAtATime(async () => {
  const { ok, body } = await api('/api/graph/waiting', undefined, AbortSignal.timeout(60_000));
  update({ graphWaiting: ok ? body : null });
});
// Conversations can change without an event, even while a different one is open.
const refreshRows = () => {
  if (state.view !== 'workspace' || !state.barOpen || document.hidden) return;
  if (!barRequest) readBar();
  if (state.graphWaiting !== undefined) readWaiting();
};
setInterval(refreshRows, 15_000);

/**
 * The one way to another view, open session or panel, all in one step: the screen is never drawn, read or lined up for
 * a state in between, which could close a terminal. The argument holds what changes: `view`, `route`, `panel` and, with a
 * route, other state that goes with it. Answers once the open session is read.
 */
function show({ view = state.view, route, panel, ...patch }) {
  const seen = shownPath(), before = opened(), enters = view === 'workspace' && state.view !== 'workspace';
  if (route) {
    // A notice and a composer text belong to the view they were opened with.
    Object.assign(state, { route, notice: '', text: '', files: [], ...patch });
  }
  // Opening a view keeps the code pane's worktree, and so its terminal. Choosing a workspace or worktree, or a
  // presented home view of another workspace, changes it; an opened session or conversation aligns it once its
  // snapshot arrives.
  const opens = opened() !== before;
  if (opens) Object.assign(state, { snapshot: null, snapshotError: '', alignedPath: patch.alignedPath ?? '' });
  // A session's panel shows the open session, so it closes when another opens under it, as when a start answers late.
  if (panel === undefined) panel = view === 'workspace' || (opens && state.panel?.kind === 'session') ? null : state.panel;
  Object.assign(state, { view, panel });
  if (opens || (seen && seen !== shownPath())) {
    // A stalled read must release the queue immediately, even if the user switches back before it settles.
    snapshotRequest?.abort();
    snapshotRequest = null;
    snapshotFailed = false;
  }
  // On a phone the sidebar would cover what opens.
  if (narrow.matches && (route || (enters && seen))) state.barOpen = false;
  if (view === 'workspace' && opened() && state.snapshot) align(opened(), state.snapshot.session);
  if (enters) { if (!barRequest) readBar(); readWaiting(); }
  updates.follow(followed(), view === 'graph');
  draw();
  return route || (shownPath() && shownPath() !== seen) ? loadSnapshot() : undefined;
}
const go = (route, patch) => show({ route, ...patch });
// The user's own view changes are published; present() must not publish.
const byUser = (route, patch) => { go(route, patch); bridge?.updateContext(context()); };

// The graph reads itself (graph.js) while it shows; what it missed or caused reaches it here.
let readGraph = () => {};

/** What the views may do. */
const app = {
  /** Whether the phone's layout shows. */
  get phone() { return narrow.matches; },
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
  /** Another session's chat, in the view that shows. */
  openChat: (conversation) => state.view === 'graph' ? app.pick({ kind: 'session', tab: 'chat' }, conversation) : app.openConversation(conversation),
  chooseView(view) {
    if (view === state.view) return;
    rememberView(view);
    show({ view });
    bridge?.updateContext(context());
    // The keyboard was on the view that left. It goes on from the switch, or from the button of a closed sidebar.
    document.querySelector(`.${view}-view .view-switch [aria-pressed="true"]`)?.focus({ preventScroll: true });
    if (view === 'workspace' && !state.barOpen) document.querySelector('.show-bar')?.focus({ preventScroll: true });
    recordActivity('view.select', { phase: 'succeeded', target: view });
  },
  // What the user picked in the graph, or null for nothing. A session comes with its `conversation`, which becomes the
  // open session.
  pick(panel, conversation) {
    const opens = !!conversation && pathOf({ conversation }) !== opened();
    if (panel) state.finished = []; // the user went on
    show({ view: 'graph', panel, ...(opens ? { route: { view: 'conversation', agent: conversation.agent, id: conversation.id } } : {}) });
    if (opens) recordActivity('conversation.open', { phase: 'succeeded', target: agentTarget(conversation.agent) });
    bridge?.updateContext(context());
  },
  /** You shows something else than the `decision` that Relay opened there. Called while it is drawn, so the change waits for that. */
  leaveDecision: (decision) => queueMicrotask(() => { if (state.panel?.decision === decision) app.pick({ kind: 'you' }); }),
  newInGraph(targetId) {
    app.pick({ kind: 'new', targetId });
    recordActivity('session.new', { phase: 'succeeded' });
  },
  // A session the graph's own form started opens beside its place, unless the user left that form meanwhile.
  startedInGraph(conversation, shows) {
    if (shows) app.pick({ kind: 'session', tab: 'chat' }, conversation);
    app.reloadBar(); // the graph, or the sidebar if the user went there
  },
  onGraphChange(read) {
    readGraph = read;
    return () => { if (readGraph === read) readGraph = () => {}; };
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
  // The graph's refresh alone leaves the sidebar with its old worktrees until a full listing.
  gitInitialized(id) {
    if (state.space === id) loadBar();
  },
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
      return update({ barError: body.error || 'The workspace was not removed from the menu.' });
    }
    recordActivity('workspace.remove', { phase: 'succeeded' });
    state.workspaces = state.workspaces.filter((entry) => entry.id !== id);
    if (state.space === id) app.chooseSpace(state.workspaces[0]?.id ?? 'all');
    else draw();
  },
  // Finish a session or take that back, with the mailbox `questions` that are set aside with it. Gives why it could not be
  // saved, else ''.
  async finishSession(session, finished, questions = []) {
    const { ok, body } = await api(`${pathOf(session)}/finish`, { finished, lastUsedAt: session.lastUsedAt, ...(questions.length ? { questions } : {}) });
    if (state.view === 'graph') await readGraph(); // also after no answer, which may have counted
    else if (ok) await readBar();
    return ok ? '' : body.error || 'The session list could not be updated.';
  },
  async finishFromRow(session, finished) {
    const space = state.space, barError = await app.finishSession(session, finished);
    if (barError && space === state.space) update({ barError });
  },
  // The same from the graph, which the session leaves at once with its panel. A refusal brings it back with the reason.
  async finishInGraph({ session, name, questions = [] }) {
    const path = pathOf(session), note = { session, name, questions, saved: false };
    state.finished = [...state.finished.filter(({ reason }) => reason), note];
    state.leaving = new Set(state.leaving).add(path);
    if (state.panel?.kind === 'session' && path === opened()) { show({ panel: null }); bridge?.updateContext(context()); }
    else draw();
    const reason = await app.finishSession(session, true, questions);
    state.leaving = new Set([...state.leaving].filter((other) => other !== path));
    changeNote(note, reason ? { name, reason } : { ...note, saved: true });
  },
  async undoFinished(note) {
    const { session, name, questions } = note, waits = { ...note, saved: false };
    changeNote(note, waits);
    const reason = await app.finishSession(session, false, questions);
    changeNote(waits, reason ? { name, reason } : undefined);
    // Undo took the keyboard with it, and the session is back.
    if ([null, document.body].includes(document.activeElement)) document.querySelector(`.graph [data-place="${CSS.escape(session.key)}"]`)?.focus({ preventScroll: true });
  },
  closeFinished: (note) => changeNote(note),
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
    await (state.view === 'graph' ? readGraph() : readBar());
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
  reloadBar() {
    if (state.view === 'graph') return readGraph();
    if (state.graphWaiting !== undefined) readWaiting();
    return loadBar();
  },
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
  // One reader for the sidebar and the graph's header.
  const usage = useUsage(barOpen || state.view === 'graph');
  const swipe = useBarSwipe(narrow.matches && !barOpen, app.toggleBar);
  const [barWidth, setBarWidth] = useReloadState('code-sidebar-width', () => 280);
  const [mode, setMode] = useReloadState('code-layout-mode', () => 'focus');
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
  const browser = useCodeBrowser(root, state.view === 'workspace');
  // The Terminal layout hides the code pane, so a file opened from the sidebar shows in Code only. Where Terminal
  // is not what shows (an unstarted form, or no worktree; see Workbench), the stored layout stays.
  const barBrowser = mode === 'terminal' && !special && root ? { ...browser, open: (...args) => { setMode('code'); browser.open(...args); } } : browser;
  // The one place the open session is drawn: Workspace, or the graph's panel. A draft has one composer at a time (drafts.js).
  const inGraph = state.view === 'graph';
  const chat = (children) => path && html`<${SessionView} key=${path} app=${app} snapshot=${snapshot} barOpen=${true} text=${text} files=${state.files}
    notice=${notice} busy=${busy} stop=${stop} stopError=${inGraph && stopError} error=${snapshotError}>${children}</${SessionView}>`;
  const write = (panel) => path && html`<${SessionBox} key=${path} app=${app} snapshot=${snapshot} error=${snapshotError || stopError} busy=${busy} stop=${stop} panel=${panel} />`;
  let main;
  if (path) main = inGraph ? '' : chat();
  else if (route.view === 'draft') main = route.draft ? html`<${DraftView} key=${route.draftId} app=${app} draft=${route.draft} barOpen=${true} />`
    : html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="error" role="status">${snapshotError}</p></div>`;
  else if (route.view === 'new') main = html`<${NewSession} key=${`${space}:${state.newSessionNumber}`} app=${app} targetId=${space === 'all' ? '' : space} workspace=${space === 'all' ? null : bar}
    barError=${barError} barOpen=${true} />`;
  else main = html`<div class="code-empty"><h2>Choose a session</h2><p>Browse files freely, or select a session from the sidebar to discuss the code.</p>
    ${space !== 'all' && html`<button type="button" onClick=${app.newSession}>New session</button>`}</div>`;
  // Workspace stays as it was under the graph, so its terminal, files and unsent forms last.
  return html`<div class="app ${barOpen ? 'bar-open' : ''}" style=${{ '--bar-width': `${barWidth}px` }}>
    <div class="workspace-view" hidden=${inGraph} inert=${inGraph}>
    <${Bar} app=${sidebarApp} state=${state} current=${path} browser=${barBrowser} section=${section} onSectionChange=${chooseSection} usage=${usage} />
    ${barOpen && html`<${ResizeHandle} label="Sidebar width" value=${barWidth} onChange=${setBarWidth} min=${220} max=${500} />`}
    <div class="scrim" aria-hidden="true" onClick=${app.toggleBar} />
    <main class="main" ...${swipe} inert=${barOpen && narrow.matches}><${Workbench} browser=${browser} session=${snapshot?.session} mode=${mode} onModeChange=${setMode}
      sessionHeader=${session && html`<${SessionHeading} key=${path} session=${session} app=${app} busy=${busy} stop=${stop} stopError=${stopError} />`}
      destinations=${root && space === root.targetId ? (bar?.sessions ?? []).filter((row) => !row.instead && row.worktreeFolder === root.folder) : []}
      opened=${path} snapshotError=${snapshotError} special=${special} app=${app} barOpen=${barOpen}>${main}</${Workbench}></main>
    </div>
    ${!inGraph && html`<${HeldNotes} boxed=${path} floating />`}
    ${inGraph && html`<${GraphView} chat=${chat} write=${write} usage=${usage} />`}
    ${state.folderPickerOpen && html`<${FolderPicker} app=${app} />`}
    ${stopConfirmation}
  </div>`;
}
// The graph under its switch, which works whatever becomes of the graph.
function GraphView({ chat, write, usage }) {
  const [failure, retry] = useErrorBoundary((error) => console.error(error)), [graph, setGraph] = useState();
  const hours = graph?.hideAfterHours, phone = narrow.matches;
  const hideAfter = html`<${HideAfter} hours=${hours} saved=${(hours) => { setGraph((graph) => ({ ...graph, hideAfterHours: hours })); readGraph(); }} />`;
  const saved = (project, hidden) => {
    setGraph((graph) => ({ ...graph, workspaces: graph.workspaces.map((workspace) => workspace.project === project ? { ...workspace, hidden } : workspace) }));
    return readGraph();
  };
  // New session is a panel of its own, so for the map nothing is picked.
  const adding = state.panel?.kind === 'new' ? state.panel : null, button = useRef(null);
  const closeNew = () => { app.pick(null); button.current?.focus({ preventScroll: true }); };
  return html`<section class="graph-view" aria-label="All projects">
    <header inert=${phone && !!graph && !failure && state.panel?.kind === 'session' && state.panel.tab === 'chat'}><${ViewSwitch} view="graph" choose=${app.chooseView} />
      <div class="graph-settings"><${UsageMenu} usage=${usage} /><${ShownWorkspaces} graph=${graph} saved=${saved} brief=${phone && `Hide after ${hours ?? 24} h`}>${phone && hideAfter}</${ShownWorkspaces}>
        ${!phone && hideAfter}
        <button type="button" class="new-button" ref=${button} aria-label=${phone ? 'New session' : undefined} onClick=${() => app.newInGraph(placeToStart(state.workspaces, graph, onScreen(), state.space))}>${phone ? '+' : 'New session'}</button></div></header>
    ${failure ? html`<div class="graph-empty"><p class="error" role="status">The graph could not be shown.</p><button type="button" onClick=${retry}>Try again</button></div>`
      : html`<${Graph} app=${app} phone=${phone} panel=${adding ? null : state.panel} open=${onScreen()} finished=${state.finished} leaving=${state.leaving} snapshot=${state.snapshot} chat=${chat} write=${write} spaces=${state.workspaces} startIn=${(key) => placeOf(state.workspaces, graph, key)} onRead=${setGraph}>
        ${adding && html`<${GraphNew} app=${app} targetId=${adding.targetId} workspaces=${state.workspaces} graph=${graph} choose=${(targetId) => update({ panel: { kind: 'new', targetId } })} close=${closeNew} />`}</${Graph}>`}
  </section>`;
}
narrow.addEventListener('change', () => update({ barOpen: !narrow.matches }));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented && state.view === 'workspace' && narrow.matches && state.barOpen) app.toggleBar();
});
const { body: listed } = await api('/api/workspaces');
state.workspaces = listed.workspaces ?? [];
state.space = state.workspaces[0]?.id ?? 'all';
state.view = restored?.view ?? rememberedView();
if (restored) {
  const { space, filter, barOpen, route, text, notice, browserRoot, folderPickerOpen } = restored;
  if (space === 'all' || state.workspaces.some((workspace) => workspace.id === space)) Object.assign(state, { space, filter });
  Object.assign(state, { panel: restored.panel ?? null, barOpen, route, text, notice, browserRoot, folderPickerOpen: !!folderPickerOpen });
  state.alignedPath = restored.alignedPath ?? (opened() || ''); // Restore browser selection independently of the open conversation.
  if (route.view === 'draft') {
    const { ok, body } = await api(`/api/drafts/${encodeURIComponent(route.draftId)}`);
    if (ok) route.draft = body;
    else state.snapshotError = body.error || 'This request cannot be opened.';
  }
  if (state.panel?.kind === 'session' && !opened()) state.panel = null; // its session is not known without the draft
}
// The recap opens by itself, once and on one page, where it covers nothing: no session, form or draft is open, and no panel.
// Elsewhere it waits in You. It is not the user's choice of a view, so the next page opens in the one they chose.
let recapOpenedAt = 0;
async function openRecap(id) {
  const free = () => state.route.view === 'home' && !state.panel && !state.folderPickerOpen && !document.hidden;
  if (!free()) return;
  const { ok, body } = await api('/api/graph/away', { id });
  if (!ok || !body.open || !free()) return;
  recapOpenedAt = Date.now();
  show({ view: 'graph', panel: { kind: 'you', away: true } });
  readGraph(); // a graph already on screen does not have this recap yet
}
// The page's own loads never wait for the stream, so a stream the browser holds back cannot hold up the screen.
const updates = connectUpdates({
  conversation: () => loadSnapshot(),
  graph: () => readGraph(),
  away: openRecap,
  // A bar still loading reads after the change anyway; a bar that failed loads again.
  missed: () => { loadSnapshot(); readGraph(); if (state.view === 'workspace' && (state.bar || state.barError)) readBar(); },
});
updates.follow(followed(), state.view === 'graph');
draw();
Promise.allSettled([loadSnapshot(), loadBar()]).then(updates.firstReadsAnswered);

const settle = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
if (embedded) {
  const params = new URLSearchParams(location.search);
  const previousContext = restored?.relayContext;
  bridge = connectBridge({
    token: params.get('token'), parentOrigin: params.get('parentOrigin'), getContext: context, initialGeneration: previousContext?.generation,
    // What Relay presents shows in Workspace, but for a decision and a recap that just opened (below), and is not the user's choice of a view.
    async present(intent, { signal }) {
      if (intent.viewId === 'home') {
        const targetId = intent.state?.targetId;
        const space = state.workspaces.some((workspace) => workspace.id === targetId) ? targetId : state.space;
        const moves = space !== state.space;
        if (moves) barFailed = false;
        // Relay may present the workspace it last knew as the frame opens: a recap that opened by itself just before stays over it.
        show({ ...(state.panel?.away && !moves && Date.now() - recapOpenedAt < 5_000 ? {} : { view: 'workspace' }), route: { view: 'home' }, ...(moves ? { space, bar: null, filter: '', browserRoot: null } : {}) });
        loadBar();
      } else if (intent.viewId === 'conversation') {
        const { agent, id } = intent.state ?? {};
        if (!Object.hasOwn(AGENT_NAMES, agent) || typeof id !== 'string') {
          recordActivity('view.present', { phase: 'failed', target: 'conversation', code: 'invalid-intent' });
          throw new Error('A conversation view needs state.agent and state.id.');
        }
        // A conversation that cannot be read now still opens, with the reason. Of one that is gone Relay hears too.
        await show({ view: 'workspace', route: { view: 'conversation', agent, id } });
        signal.throwIfAborted();
        if (sessionGone) {
          recordActivity('view.present', { phase: 'failed', target: 'conversation', code: 'conversation-gone' });
          throw new Error('This session is no longer there.');
        }
        const targetId = state.snapshot?.session.targetId;
        if (targetId && targetId !== state.space) { barFailed = false; update({ space: targetId, bar: null, filter: '' }); loadBar(); }
      } else if (intent.viewId === 'decision') {
        const id = intent.state?.decisionId;
        if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) {
          recordActivity('view.present', { phase: 'failed', target: 'decision', code: 'invalid-intent' });
          throw new Error('A decision view needs state.decisionId.');
        }
        // The open session and what is typed stay as they are. The graph reads whether it is still open, and says so. Relay hears it too.
        // Each arrival is an object of its own, so the same link opens its decision again.
        show({ view: 'graph', panel: { kind: 'you', decision: { ref: id } } });
        const { ok, body } = await api('/api/graph/waiting');
        signal.throwIfAborted();
        if (ok && !body.decisions.some(({ ref }) => ref === id)) {
          recordActivity('view.present', { phase: 'failed', target: 'decision', code: 'decision-gone' });
          throw new Error(body.count === undefined ? 'This decision could not be read just now.' : 'This decision is no longer open.');
        }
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
        await show({ view: 'workspace', route: { view: 'draft', draftId: id, draft: body } });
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
  return { view: state.view, panel: state.panel, space, filter, barOpen, route, notice, text, browserRoot: state.browserRoot, alignedPath: state.alignedPath, folderPickerOpen: state.folderPickerOpen, relayContext: bridge?.context };
});
}
