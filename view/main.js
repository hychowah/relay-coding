// The screen: the bar on the left, one session (or the new-session composer, or a draft) on the right.
// The server owns the session model; this page draws its snapshots and fetches one again when the event
// stream says the session changed. Context: home reports its workspace's target id, a session its hapi id,
// a draft its id; never paths, titles or messages.
import { api, html, oneAtATime, render } from './ui.js';
import { Bar } from './bar.js';
import { DraftView, NewSession, SessionView } from './session.js';

const narrow = matchMedia('(max-width: 760px)');
const state = {
  workspaces: [], // [{id, name, agents}]
  space: 'all', // a target id, or 'all' for recent sessions in all projects
  bar: null, barError: '',
  filter: '', // the sessions shown in a workspace: '' for all worktrees, or one worktree's name
  route: { view: 'home' }, // or {view: 'session', sessionId}, or {view: 'draft', draft}
  snapshot: null, snapshotError: '', notice: '', text: '', requestId: '',
  barOpen: !narrow.matches,
};
let bridge;

const draw = () => render(html`<${App} />`, document.getElementById('root'));
const update = (patch) => { Object.assign(state, patch); draw(); };
const openSessionId = () => state.route.view === 'session' ? state.route.sessionId
  : state.route.view === 'draft' ? state.route.draft.sessionId : undefined;

function context() {
  const { route, space } = state;
  if (route.view === 'session') return { viewId: 'session', state: { sessionId: route.sessionId } };
  if (route.view === 'draft') return { viewId: 'draft', state: { draftId: route.draft.draftId } };
  return space === 'all' ? { viewId: 'home' } : { viewId: 'home', state: { targetId: space } };
}

const loadSnapshot = oneAtATime(async () => {
  const id = openSessionId();
  if (!id) return;
  const { ok, body } = await api(`/api/sessions/${encodeURIComponent(id)}`);
  if (id !== openSessionId()) return;
  if (!ok) return update({ snapshotError: body.error || 'The session could not be read.' }); // the last snapshot stays
  // The open session's title and running state also show in the bar, without reloading it.
  const listed = barSessions().find((session) => session.sessionId === id);
  if (listed) {
    listed.title = body.session.title;
    listed.active = body.session.status !== 'stopped';
    running.set(id, listed.active);
  }
  update({ snapshot: body, snapshotError: '' });
});

const barSessions = (bar = state.bar) => !bar ? [] : bar.groups ? bar.groups.flatMap((group) => group.sessions) : bar.sessions;
let barLoading = false;
const loadBar = oneAtATime(async () => {
  const space = state.space;
  barLoading = true;
  const { ok, body } = await api(space === 'all' ? '/api/sessions' : `/api/workspaces/${encodeURIComponent(space)}`);
  barLoading = false;
  if (space !== state.space) return;
  if (!ok) return update({ barError: body.error || 'The sessions could not be listed.' });
  for (const session of barSessions(body)) if (session.sessionId) running.set(session.sessionId, session.active);
  update({ bar: body, barError: '' });
});
// Whether each session last ran, as the bar or an event said. hapi repeats session-updated for every running
// session every few seconds; only a change in this, an added or removed session, a change in the conversations
// outside hapi, or the user's own action reloads the bar, which costs more than a snapshot. A change during a
// load may be missing from its answer, so it loads once more.
const running = new Map();
function onEvent({ type, sessionId, active }) {
  if (type === 'outside-changed') return loadBar();
  if (sessionId === openSessionId()) loadSnapshot();
  const before = running.get(sessionId);
  if (active !== undefined) running.set(sessionId, active);
  const changed = active !== undefined && before !== active && (before !== undefined || barLoading);
  if (type === 'session-added' || type === 'session-removed' || changed) loadBar();
}

function go(route, patch = {}) {
  const before = openSessionId();
  // A notice and a composer text (with its live requestId) belong to the view they were opened with.
  Object.assign(state, { route, notice: '', text: '', requestId: '', ...patch });
  if (openSessionId() !== before) Object.assign(state, { snapshot: null, snapshotError: '' });
  if (narrow.matches) state.barOpen = false;
  draw();
  return loadSnapshot();
}
// The user's own view changes are published; present() must not publish.
const byUser = (route, patch) => { go(route, patch); bridge?.updateContext(context()); };

/** What the views may do. */
const app = {
  // `notice` is a reason to show on the opened session, such as a request that did not reach it, and `text`
  // what its composer starts with, so the user can send that request again; `requestId` the one a live send
  // of that text already used, so hapi types it at most once.
  openSession: (sessionId, { notice = '', text = '', requestId = '' } = {}) => byUser({ view: 'session', sessionId }, { notice, text, requestId }),
  async openOutside(session) {
    update({ barError: 'Opening…' });
    const { ok, body } = await api('/api/sessions/open', session.outside);
    update({ barError: ok ? '' : body.error || 'This conversation could not be opened.' });
    if (ok) app.openSession(body.sessionId);
  },
  chooseSpace(space) {
    byUser({ view: 'home' }, { space, bar: null, barError: '', filter: '' });
    loadBar();
  },
  newSession: () => byUser({ view: 'home' }),
  showDraft: (draft) => go({ view: 'draft', draft }),
  refresh: loadSnapshot,
  // After the user's own start, send or stop.
  reloadBar: loadBar,
  toggleBar: () => update({ barOpen: !state.barOpen }),
  filterSessions: (filter) => update({ filter }),
};

function App() {
  const { route, snapshot, snapshotError, notice, text, requestId, barOpen, space, bar, barError } = state;
  let main;
  if (route.view === 'session' || (route.view === 'draft' && route.draft.sessionId))
    // A session whose request was not sent shows the reason, so the user can paste the request. Its Changes
    // count comes from the bar until the tab is opened.
    main = html`<${SessionView} key=${openSessionId()} app=${app} snapshot=${snapshot} barOpen=${barOpen} text=${text} requestId=${requestId}
      tree=${bar?.worktrees?.find((tree) => tree.folder === snapshot?.session.worktree)}
      error=${snapshotError || notice || (route.view === 'draft' && route.draft.status === 'failed' ? route.draft.reason : '')} />`;
  else if (route.view === 'draft') main = html`<${DraftView} key=${route.draft.draftId} app=${app} draft=${route.draft} barOpen=${barOpen} />`;
  else main = html`<${NewSession} key=${space} app=${app} targetId=${space === 'all' ? '' : space} workspace=${space === 'all' ? null : bar}
    barError=${barError} barOpen=${barOpen} />`;
  return html`<div class="app ${barOpen ? 'bar-open' : ''}">
    ${barOpen ? html`<${Bar} app=${app} state=${state} current=${openSessionId()} /><div class="scrim" onClick=${app.toggleBar} />` : ''}
    <main class="main">${main}</main>
  </div>`;
}

const { body: listed } = await api('/api/workspaces');
state.workspaces = listed.workspaces ?? [];
state.space = state.workspaces[0]?.id ?? 'all';
draw();

const events = new EventSource('/api/events');
// The bar loads here the first time, and again after a reconnect, since events may have been missed.
events.onopen = () => { loadSnapshot(); loadBar(); };
events.onmessage = (event) => onEvent(JSON.parse(event.data));

const settle = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
const params = new URLSearchParams(location.search);
if (window.parent !== window && typeof RelayApp !== 'undefined') {
  bridge = RelayApp.connect({
    token: params.get('token'), parentOrigin: params.get('parentOrigin'), getContext: context,
    async present(intent, { signal }) {
      if (intent.viewId === 'home') {
        const targetId = intent.state?.targetId;
        const space = state.workspaces.some((workspace) => workspace.id === targetId) ? targetId : state.space;
        if (space !== state.space) Object.assign(state, { space, bar: null, filter: '' });
        go({ view: 'home' });
        loadBar();
      } else if (intent.viewId === 'session') {
        const id = intent.state?.sessionId;
        if (typeof id !== 'string' || !id) throw new Error('A session view needs state.sessionId.');
        // A session that cannot be read now still opens, with the reason, so a restored tab works when hapi is down.
        await go({ view: 'session', sessionId: id });
        const targetId = state.snapshot?.session.targetId;
        if (targetId && targetId !== state.space) { update({ space: targetId, bar: null, filter: '' }); loadBar(); }
      } else {
        const id = intent.state?.draftId;
        if (intent.viewId !== 'draft' || typeof id !== 'string') throw new Error('Unknown view. Present the intent returned by sessions.draft.');
        const { ok, body } = await api(`/api/drafts/${encodeURIComponent(id)}`);
        if (!ok) throw new Error(body.error || 'This request cannot be opened.');
        signal.throwIfAborted();
        await go({ view: 'draft', draft: body });
      }
      await settle();
      signal.throwIfAborted();
      return context();
    },
  });
}
