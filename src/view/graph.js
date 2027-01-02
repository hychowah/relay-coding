// The graph of all running projects: sessions, the lines between them, and you. It draws the server's answer
// (`Graph`, src/session-graph.ts) and holds no rule about a session of its own. It says what each place and line looks like;
// where they stand is graph-layout.js's, and graph-motion.js moves them there, on a computer in graph-map.js and on a phone
// in graph-lanes.js. Loaded when the graph first opens.
import { ago, api, html, oneAtATime, pathOf, since, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { useMemo } from './preact.js';
import { showStatus } from './drafts.js';
import { arrange, crosses, homeOf, laneTracks, lanesOf, mapTracks, YOU } from './graph-layout.js';
import { GraphMap } from './graph-map.js';
import { Ghost } from './graph-carry.js';
import { Bar, waitingFor } from './graph-bar.js';
import { reachable } from './graph-motion.js';
import { GraphLanes } from './graph-lanes.js';
import { StageBar } from './change-progress.js';
import { Overlay } from './session-overlay.js';
import { KIND_LABELS, wasLost } from './messages.js';
import { featureOf } from './shared-feature.js';
import { hiddenWords } from './shown-workspaces.js';
import { FinishedNotes } from './finish.js';
import { HeldNotes, leftOf, useHeld } from './held-press.js';
import { GraphNote, useNews, waitingWords } from './graph-note.js';
import { titleOf } from './takeover-words.js';

const REFRESH = 15_000; // as often as the sidebar asks
const READ_LIMIT = 60_000; // a read that never settles must not hold up the next one
// The light that runs along a line: strokes on one path, each shorter and further on than the one before, so
// it brightens towards its front. Fewer of them cost less to draw.
const LIGHT = [46, 40, 34, 28, 22, 16, 10, 5];
const FADES = 70 * 60_000; // ms in which a settled line dims
const CROSSING_FADES = 30 * 60_000; // ms in which one between projects dims, and then goes
const PANEL = 420; // px of a docked panel; Chat is wider, over the graph (graph.css)

// Where everything stood in the last reading, so that a look at Workspace moves nothing. A reload starts tidy.
let arranged = null, laned = null; // on a computer and on a phone

/** px, the height of the bar. */
const ROW = { phone: 48, computer: 56 };
/** Whether a reading says who rests: with all of the mailbox, and what every agent runs. */
const surely = (graph) => !graph.incomplete && !graph.warning;

/** The line under a session's name. `line` names whom it waits for. */
/** `alone`: its project has no orchestrator, so nobody is asked about it. */
function saying(session, names, failed, alone) {
  const { state, report, lastReply, quiet, stage } = session;
  if (state === 'asking') return 'Waiting for you';
  if (state === 'stopped') return quiet.cutOff ? `Cut off ${since(quiet.since)}` : `Quiet for ${ago(quiet.since)}`;
  if (state === 'closed') return 'Closed';
  if (state === 'merged') return 'Merged';
  if (failed) return 'Message not delivered';
  if (state === 'waiting') return session.waitsFor ? `Waiting for ${names.get(session.waitsFor) ?? session.waitsForName ?? 'another session'}` : quiet ? `Quiet for ${ago(quiet.since)}, orchestrator asked` : 'Told to wait';
  if (alone && state === 'idle' && (stage === 'building' || stage === 'fixing-findings')) return `At rest since ${time(session.since)}`;
  return report?.now || lastReply || (state === 'working' ? 'Working' : 'Idle');
}
function hubSaying({ orchestrator, messagesWaiting, takeover, sessions }, reviews) {
  if (takeover) return takeover.needsUser ? titleOf(takeover) : orchestrator?.state === 'asking' ? 'Asks you' : takeover.from ? 'Handing over' : 'Starting an orchestrator';
  if (!orchestrator) return messagesWaiting ? `No orchestrator, ${waitingFor(messagesWaiting)}` : 'No orchestrator';
  const { state, report } = orchestrator;
  return state === 'asking' ? 'Asks you' : state === 'working' ? report?.now || (reviews ? 'Dealing with a message' : 'Working')
    : state === 'closed' ? 'Closed' : [orchestrator, ...sessions].some(({ state, quiet }) => state === 'stopped' && quiet.asked) ? 'Asleep, has not answered' : 'Asleep';
}

/** `phone`: whether the style sheet's condition for a phone holds; a width measured here would change with the scrollbar
 * each layout brings or takes. `panel`: what the user picked, `open`: the open session's conversation while the panel shows it, with its `snapshot`
 * and `chat(cards)`, which draws it. `finished` holds the bars about what the user finished here, and `leaving` the paths of sessions that
 * go before a reading says so. `startIn` and `write` are the overlay's, and `spaces` the bar's. `onRead` hears each reading, for the settings in the header. `children` is a panel of main.js's own over the graph. All are main.js's. */
export function Graph({ app, phone, panel, open, finished, leaving, snapshot, chat, write, startIn, spaces, onRead, children }) {
  const [read, setGraph] = useState(null), { held } = useHeld(), graph = useMemo(() => read && without(read, leaving, held), [read, leaving, held]), [error, setError] = useState(''), [stamp, setStamp] = useState(0);
  const load = useRef(null), latest = useRef(null);
  load.current ??= oneAtATime(async () => {
    const { ok, body } = await api('/api/graph', undefined, AbortSignal.timeout(READ_LIMIT));
    if (ok) {
      // A stop seen while a card shows the session's draft keeps it, also when this reading takes the card away.
      if (!body.warning) for (const { orchestrator, sessions } of body.projects) for (const session of [orchestrator, ...sessions]) if (session) showStatus(pathOf(session), session.status);
      latest.current = body; setGraph(body); onRead(body); setError(''); setStamp((count) => count + 1);
    } else setError(body.error || 'The graph could not be read.');
  });
  useEffect(() => {
    load.current();
    const release = app.onGraphChange(load.current);
    const timer = setInterval(() => { if (!document.hidden) load.current(); }, REFRESH);
    return () => { release(); clearInterval(timer); };
  }, []);
  // Puts a project on the graph (`up`) or in the bar (`down`), by a drag or its panel's button. `dropped`: by key, where a drag let go of
  // one that no reading has there yet.
  // `moved`: what the last move came to, where that is not what the user asked for, or that a workspace shows again. It stays until the next one or Close.
  const dropped = useRef(new Map()), [moved, setMoved] = useState();
  const moveProject = useRef(async (key, place, drop) => {
    setMoved();
    const workspace = latest.current.workspaces.find((one) => one.key === key);
    if (!workspace) return; // gone since a move that failed
    const { name, project } = workspace;
    if (drop) dropped.current.set(key, drop); else dropped.current.delete(key);
    const { ok, body } = await api('/api/graph/place', { project, place });
    if (ok) await load.current();
    const stays = place === 'down' && latest.current.projects.find((one) => one.key === key)?.stays;
    if (ok && !stays) return;
    if (dropped.current.get(key) === drop) dropped.current.delete(key);
    setMoved(ok ? { says: `${name} goes to the bar later: ${stays}.` } : { says: `${name}: ${body.error || 'It could not be moved.'}`, failed: true, action: { label: 'Try again', run: () => moveProject(key, place, drop) } });
  }).current;
  // Goes to the workspace the user chose in the bar or its search, wherever it is now. Only that choice shows a hidden one
  // again: with `shown` it just did, and a reading that failed still has it as hidden.
  const [target, setTarget] = useState(), shownPanel = useRef(null);
  const go = useRef((key, shown = false) => {
    const { projects, quiet, workspaces } = latest.current, rests = quiet.find((project) => project.key === key), workspace = workspaces.find((one) => one.key === key);
    if (projects.some((project) => project.key === key)) setTarget({ key });
    else if (rests) { if (rests.orchestrator) app.pick({ kind: 'session', tab: 'summary' }, rests.orchestrator.conversation); else app.pick({ kind: 'project', key, name: rests.name }); }
    else if (workspace?.hidden && !shown) hide(workspace, false);
  }).current;
  const hide = useRef(async ({ key, name, project }, hidden) => {
    setMoved();
    const { ok, body } = await api('/api/graph/hidden', { project, hidden });
    if (!ok) return setMoved({ says: `${name}: ${body.error || 'The setting could not be saved.'}`, failed: true, action: { label: 'Try again', run: () => hide({ key, name, project }, hidden) } });
    if (hidden && shownPanel.current === key) app.pick(null);
    await load.current();
    if (hidden) return;
    setMoved({ says: `${name} shows again.`, action: { label: 'Undo', run: () => hide({ key, name, project }, true) } });
    go(key, true);
  }).current;
  const news = useNews(read, panel), [opened, setOpened] = useState();
  // A decision that Relay opened is called gone only by a reading that came after it.
  const asked = useRef({});
  if (asked.current.decision !== panel?.decision) asked.current = { decision: panel?.decision, stamp };
  useEffect(() => { if (panel?.decision && stamp) load.current(); }, [panel?.decision]);
  const space = useRef(null), [size, setSize] = useState(null), [hidden, setHidden] = useState(document.hidden);
  useLayoutEffect(() => {
    const measure = () => { const { clientWidth: width, clientHeight: height } = space.current; if (width) setSize((now) => now?.width === width && now?.height === height ? now : { width, height }); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(space.current);
    const visibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', visibility); };
  }, []);

  const { names, sessions } = useMemo(() => {
    const names = new Map(), sessions = new Map();
    for (const project of graph?.projects ?? []) {
      names.set(project.key, `${project.name} orchestrator`);
      if (project.orchestrator) sessions.set(project.key, { session: project.orchestrator, project: project.name, name: `${project.name} orchestrator`, orchestrates: true });
      for (const session of project.sessions) {
        const name = session.title || 'Untitled session';
        names.set(session.key, name);
        sessions.set(session.key, { session, project: project.name, name });
      }
    }
    return { names, sessions };
  }, [graph]);
  // A picked session is its conversation, so it stays picked when its key changes, as after a handover.
  // The orchestrator of a quiet project opens from the bar, and stays open when its project comes up or goes to rest.
  const led = () => (graph?.quiet ?? []).flatMap(({ name, orchestrator, restedAt }) => orchestrator ? [{ session: orchestrator, project: name, name: `${name} orchestrator`, orchestrates: true, restedAt }] : []);
  const ofOpen = (entry) => panel?.kind === 'session' && entry?.session.conversation.id === open?.id, seen = useRef(null);
  // A reading without the mailbox knows no orchestrator, so an open one stays as last read, with what is typed there.
  const found = [...sessions.values(), ...led()].find(ofOpen) ?? (graph?.incomplete && ofOpen(seen.current) ? seen.current : undefined);
  seen.current = found;
  // Closing the panel gives the keyboard back to what it was opened from.
  const picked = panel?.kind === 'you' ? YOU : panel?.kind === 'project' ? panel.key : panel?.kind === 'feature' ? panel.from : panel?.kind === 'pair' ? `${panel.a}|${panel.b}` : found?.session.key;
  shownPanel.current = panel ? picked : null;
  const last = useRef(null);
  useLayoutEffect(() => {
    if (panel) { last.current = picked; return; }
    // What is neither on the graph nor in the bar was opened from You.
    const place = (key) => reachable(Array.from(space.current.parentElement.querySelectorAll('[data-place]')).find((place) => place.dataset.place === key && !place.closest('.leaving')));
    if (last.current) (place(last.current) ?? place(YOU))?.focus({ preventScroll: true });
    last.current = null;
  }, [panel, picked]);

  const foot = graph?.workspaces.length ? ROW[phone ? 'phone' : 'computer'] : 0, empty = graph && !graph.projects.length && !graph.quiet.length, ready = graph && size && !empty;
  // Beside every panel but Chat the graph on a computer stays in use.
  const covered = !!children || !!panel && (phone || (panel.kind === 'session' && panel.tab === 'chat'));
  const drawing = { graph, size, names, sessions, picked, panel, app, foot, target, opened: panel?.kind === 'you' && opened, dropped, moveProject };
  const bar = { graph, spaces, phone, height: foot, onGo: (key) => go(key), picked: panel ? picked : undefined, faded: !!panel && !graph?.quiet.some(({ key }) => key === picked) };
  return html`<div class="graph ${phone ? 'phone' : ''} ${hidden ? 'still' : ''}" style=${{ '--foot': `${foot}px` }}>
    ${(error || graph?.notice || graph?.warning) && html`<div class="graph-notes">
      ${error && html`<p class="error" role="status">${error} <button type="button" onClick=${load.current}>Try again</button></p>`}
      ${graph?.notice && html`<p class="quiet" role="status">${graph.notice} Sessions show without lines.</p>`}
      ${graph?.warning && html`<p class="quiet" role="status">${graph.warning}</p>`}</div>`}
    <div class="graph-space" ref=${space} inert=${covered}>
      ${!graph && !error && html`<p class="graph-empty quiet" role="status">Loading the graph…</p>`}
      ${empty && html`<${Empty} workspaces=${graph.workspaces} phone=${phone} />${foot > 0 && html`<${Bar} ...${bar} />`}`}
      ${ready && (phone ? html`<${Lanes} ...${drawing} bar=${bar} />` : html`<${Desk} ...${drawing} bar=${bar} />`)}
    </div>
    ${phone && graph && size && html`<${You} graph=${graph} app=${app} phone inert=${!!panel || !!children} />`}
    ${panel && graph && html`<${Overlay} panel=${panel} read=${stamp > asked.current.stamp} answered=${!!panel.decision && !!read?.forYou.decisions.some(({ ref }) => ref === panel.decision.ref)} opens=${setOpened} open=${open} graph=${graph} names=${names} sessions=${sessions} found=${found} startIn=${startIn} moveProject=${moveProject} stamp=${stamp} snapshot=${snapshot} chat=${chat} write=${write} app=${app}
      style=${phone ? undefined : { width: `${PANEL}px` }} />`}
    ${children}
    <div class="graph-dock">${moved && html`<div class="finished-notes"><div class="finished-note" role=${moved.failed ? 'alert' : 'status'}><span>${moved.says}</span>
        ${moved.action && html`<button type="button" class="ghost" onClick=${moved.action.run}>${moved.action.label}</button>`}<button type="button" class="ghost" onClick=${() => setMoved()}>Close</button></div></div>`}
      <${FinishedNotes} notes=${finished.filter(({ reason }) => !panel || reason)} app=${app} />
      ${!panel && html`<${HeldNotes} />`}
      ${!panel && !children && graph && html`<${GraphNote} graph=${graph} news=${news} sessions=${sessions} app=${app} stamp=${stamp} />`}</div>
  </div>`;
}

/** The graph without these sessions and with the presses the user just made, as the next reading will most likely be. */
function without(graph, paths, held) {
  const keys = new Set(graph.projects.flatMap(({ sessions }) => sessions.filter((session) => paths.has(pathOf(session))).map(({ key }) => key)));
  return { ...graph, projects: keys.size ? graph.projects.map((project) => ({ ...project, sessions: project.sessions.filter(({ key }) => !keys.has(key)) })) : graph.projects, forYou: leftOf(graph.forYou, held, keys) };
}

// Why there is nothing at all: with one workspace that shows there is the map, or the bar.
const Empty = ({ workspaces, phone }) => html`<p class="graph-empty quiet">${workspaces.length ? `All workspaces are hidden. To show one, find it below or ${phone ? 'open the graph’s settings above' : `choose “${hiddenWords(workspaces).hidden}” above`}.`
  : 'There is no workspace yet. Add a folder in Workspace first.'}</p>`;

/** The keys of what waits for the user, as each session's state says, and with `asking` the projects whose handover
 * does; the number is For you's. */
const waitingKeys = (graph, sessions, ...states) => [...new Set([...[...sessions].filter(([, { session }]) => states.includes(session.state)).map(([key]) => key),
  ...states.includes('asking') ? graph.projects.filter(({ takeover }) => takeover?.needsUser).map(({ key }) => key) : []])];

/** The sessions that stand under you, longest wait first, with when each asked. While the mailbox cannot be read nobody
 * knows of an answer or of an orchestrator's role, so those that stood there stay and `before.led` says who has a role. */
function queueOf(graph, sessions, before) {
  const asked = new Map(), led = graph.incomplete && before ? before.led : new Set([...graph.projects, ...graph.quiet ?? []].flatMap(({ orchestrator }) => orchestrator ? [orchestrator.conversation.id] : []));
  for (const { kind, session, at, answering } of graph.forYou.decisions) if (kind !== 'stopped' && !answering && !asked.has(session)) asked.set(session, at);
  const waits = waitingKeys(graph, sessions, 'asking').sort((a, b) => (asked.get(a) ?? Infinity) - (asked.get(b) ?? Infinity));
  const keys = new Set([...graph.incomplete && before ? before.queue : [], ...waits]);
  return { queue: [...keys].filter((key) => sessions.has(key) && !sessions.get(key).orchestrates && !led.has(sessions.get(key).session.conversation.id)), asked, led };
}

/** The graph on a computer: a map, where a session with a question comes to you. */
function Desk(props) {
  const { graph, size, sessions, panel, picked, app, foot, target, bar, dropped, moveProject } = props, [carried, setCarried] = useState(null);
  const { at, queue, asked, drops } = useMemo(() => {
    // What the user let go of counts in the first reading that has it where they put it.
    const drops = new Map([...dropped.current].filter(([key, { up }]) => (up ? graph.projects : graph.quiet).some((project) => project.key === key)));
    for (const key of drops.keys()) dropped.current.delete(key);
    const { queue, asked, led } = queueOf(graph, sessions, arranged);
    arranged = { ...arrange(graph.projects, queue, arranged, drops), queue, led };
    return { at: arranged.at, queue, asked, drops };
  }, [graph]);
  const { lines, ends, beside, asks } = useDrawing(props, at, queue, mapTracks);
  const asking = asks.map((key) => ({ key, name: sessions.get(key)?.name ?? graph.projects.find((project) => project.key === key)?.name }));
  const clear = !panel ? [] : panel.kind === 'you' ? [YOU, ...ends] : panel.kind === 'project' ? [panel.key] : panel.kind === 'pair' ? ends : [picked, ...ends].filter(Boolean);
  const carry = { graph, foot, set: setCarried, drop: (drop) => moveProject(drop.key, drop.up ? 'up' : 'down', drop),
    /** Where a project from the bar would stand: its ring and as many sessions as it brings. */
    preview({ key, brings = 0 }, side, above) {
      const sessions = Array.from({ length: brings }, (_, index) => ({ key: `${key}|${index}` })), { at } = arrange([...graph.projects, { key, sessions }], queue, arranged, new Map([[key, { side, above }]]));
      return { ring: at.get(key), sessions: sessions.map((session) => at.get(session.key)) };
    } };
  return html`<${GraphMap} carry=${carry} drops=${drops} at=${at} lines=${lines} size=${size} asking=${asking} aside=${panel ? PANEL : 0} clear=${clear}
      foot=${foot} target=${target} sure=${surely(graph)} onBackground=${() => { if (panel) app.pick(null); }}>
    <${Places} ...${props} at=${at} queue=${queue} asked=${asked} ends=${ends} beside=${beside} />
    <svg>${lines.map((line) => html`<${Line} ...${line} key=${line.key} id=${line.key} />`)}</svg>
  </${GraphMap}>
  <${Ghost} carried=${carried} />
  <${Bar} ...${bar} carried=${carried} />`;
}

/** The graph on a phone, upright in lanes. */
function Lanes(props) {
  const { graph, size, foot, target, bar } = props;
  const { at, width, height } = useMemo(() => {
    const layout = lanesOf(graph.projects, { ...size, height: size.height - foot }, laned);
    // While nobody can say who has a role, a project can be missing or here by mistake, which changes no order.
    if (!graph.incomplete) laned = layout;
    return layout;
  }, [graph, size, foot]);
  const { lines, ends, beside, asks } = useDrawing(props, at, [], laneTracks);
  return html`<${GraphLanes} at=${at} width=${width} height=${height} lines=${lines} target=${target} sure=${surely(graph)}>
    <${Places} ...${props} at=${at} queue=${[]} ends=${ends} beside=${beside} upright />
    ${!graph.projects.length && html`<p class="graph-empty quiet">No session to show.</p>`}
    <svg width=${width} height=${height}>${lines.map((line) => html`<${Line} ...${line} key=${line.key} id=${line.key} />`)}</svg></${GraphLanes}>
  <${Bar} ...${bar} passed=${asks.length > 0} />`;
}

/** Whether something picked leaves this place dim: it and what it touches stay bright. */
const dims = (panel, ends, beside, key) => !!panel && !ends.includes(key) && (panel.kind !== 'session' || !beside.has(key));

/** The lines of messages that show now, each with whether it is `crossing` two projects, whether its newest message `failed`, and how much is
 * `left` of its strength from 1. One between projects goes when nothing is due and nothing failed for a while, until the next message. */
function messageLines(graph, at) {
  const now = Date.now();
  return graph.lines.filter(({ a, b }) => at.has(a) && at.has(b)).map((line) => {
    const crossing = crosses({ at }, line.a, line.b), failed = wasLost(line.newest), left = Math.min(1, 1 - (now - line.newest.at) / (crossing ? CROSSING_FADES : FADES));
    return { ...line, crossing, failed, left: line.due || failed ? 1 : crossing ? left : Math.max(.3, left) };
  }).filter(({ left }) => left > 0);
}

/** Every line, from the thinnest: a session's to its project, the messages, and yours. `ends`: what was picked, or what the decision that is open in You is about, and `beside` what a line joins to it.
 * `tracksOf`: the layout's own, for which way a line between projects goes. */
function useDrawing({ graph, names, sessions, picked, panel, app, opened }, at, queue, tracksOf) {
  const ends = panel?.kind === 'pair' ? [panel.a, panel.b] : panel?.kind === 'feature' ? featureOf(graph.features, panel.key)?.halves.map(({ key }) => key) ?? [] : panel?.kind === 'you' ? opened ? [opened.session, ...opened.about] : waitingKeys(graph, sessions, 'asking', 'stopped') : picked ? [picked] : [];
  const touches = (a, b) => ['pair', 'feature'].includes(panel?.kind) ? ends.includes(a) && ends.includes(b) : ends.includes(a) || ends.includes(b);
  const lines = graph.projects.flatMap((project) => project.sessions.map(({ key }) => ({ key: `thread|${key}`, from: key, to: project.key, thread: true })));
  for (const key of queue) if (at.has(homeOf(key))) lines.push({ key: `thread|${homeOf(key)}`, from: homeOf(key), to: at.get(key).project, thread: true });
  const messages = messageLines(graph, at), beside = new Set(messages.flatMap(({ a, b }) => [...ends.includes(a) ? [b] : [], ...ends.includes(b) ? [a] : []]));
  for (const { a, b, newest, due, crossing, failed, left } of messages) {
    const { from, to } = due ?? newest;
    lines.push({ key: `${a}|${b}`, from, to, colour: failed ? 'failed' : crossing ? 'crossing' : due ? 'due' : 'settled',
      // One between projects moves for as long as it shows, and its light dims with it.
      light: due || crossing && !failed ? left : 0,
      strength: failed ? [.9, .35, .1] : crossing ? [.3 * left, .45 * left, .9 * left] : due ? [.04, .3, .8] : [.04, .3 * left, .85 * left], dim: panel && !touches(a, b),
      label: `${KIND_LABELS[newest.kind]} from ${names.get(newest.from)} to ${names.get(newest.to)}, ${since(newest.at)}${due ? ', waiting for a reply' : ''}`, pick: () => app.pick({ kind: 'pair', a, b }) });
  }
  const asks = [...new Set([...queue, ...waitingKeys(graph, sessions, 'asking')])];
  for (const key of asks) lines.push({ key: `${key}|${YOU}`, from: key, to: YOU, colour: 'asking', light: 1, strength: [.04, .35, .95],
    dim: panel && !ends.includes(key) });
  // Each reading makes the places and lines anew, mostly the same as before, so they count by what they hold.
  const same = [...at, ...lines.map(({ from, to }) => [from, to])].map((one) => JSON.stringify(one)).sort().join();
  const tracks = useMemo(() => tracksOf(at, lines), [same]);
  return { lines: lines.map((line) => ({ ...line, tracks: tracks.get(line.key) })), ends, beside, asks };
}

/** Counts how often this number rose while it showed, as a key that plays an animation once more. */
function useRises(value) {
  const seen = useRef({ value, rises: 0 });
  if (value > seen.current.value) seen.current.rises++;
  seen.current.value = value;
  return seen.current.rises;
}

let drawn = 0; // a number of its own for each line and place, so that a new one leaves the motion of the others alone
function Line({ id, thread, tracks, colour, light, strength, dim, label, pick }) {
  const [number] = useState(() => ++drawn);
  if (thread) return html`<g data-line=${id}><path class="thread" /></g>`;
  const delay = { animationDelay: `${-.7 * (number % 12)}s` };
  return html`<g data-line=${id} class="link ${colour} ${tracks ? 'beside' : ''} ${dim ? 'dim' : ''}">
    <defs><linearGradient id=${`graph-line-${number}`} gradientUnits="userSpaceOnUse">
      ${strength.map((opacity, stop) => html`<stop offset=${[0, .55, 1][stop]} stop-opacity=${opacity} />`)}</linearGradient></defs>
    <path class="stroke" stroke=${`url(#graph-line-${number})`} />
    ${light > 0 && html`<g class="light" style=${delay}>${LIGHT.map((length, layer) => html`<path pathLength="100" stroke-dasharray=${`${length} 400`}
      style=${{ '--from': length, '--to': length - 170, ...delay }} stroke-opacity=${(layer === LIGHT.length - 1 ? .55 : .17) * light} />`)}</g>`}
    ${pick && html`<path class="touch" role="button" tabindex="0" aria-label=${label} data-place=${id} onClick=${pick}
      onKeyDown=${(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); } }}><title>${label}</title></path>`}
  </g>`;
}

/** You, the queue, then project by project from the top: also the keyboard's order. */
function Places({ graph, at, names, queue, asked, ends, beside, panel, app, upright }) {
  const undelivered = new Set(graph.lines.filter(({ newest }) => wasLost(newest)).map(({ newest }) => newest.from));
  const reviews = new Set(graph.lines.flatMap(({ due }) => due ? [due.to] : [])), order = (list) => upright ? list : [...list].sort((a, b) => at.get(a.key).y - at.get(b.key).y);
  const open = (session) => app.pick({ kind: 'session', tab: 'summary' }, session.conversation), all = new Map(), owners = new Map(), alone = new Set(graph.projects.flatMap(({ orchestrator, takeover, sessions }) => orchestrator || takeover ? [] : sessions.map(({ key }) => key)));
  for (const project of graph.projects) for (const session of project.sessions) { all.set(session.key, session); owners.set(session.key, project.name); }
  const lane = (key) => upright ? { '--label': `${at.get(key).label}px` } : undefined;
  const node = (session, asking) => {
    const { key } = session, other = session.state === 'waiting' && session.waitsFor && at.has(session.waitsFor) && crosses({ at }, key, session.waitsFor);
    return html`<${Session} key=${key} session=${session} style=${lane(key)} other=${other} undelivered=${undelivered.has(key)} dim=${dims(panel, ends, beside, key)} pick=${() => open(session)}
      text=${asking && asked.has(key) ? `${owners.get(key)}, asked ${since(asked.get(key))}` : saying(session, names, undelivered.has(key), alone.has(key))} upright=${upright} />`;
  };
  // One list, so that a session on its way to the queue stays the same element.
  return [!upright && html`<${You} key=${YOU} graph=${graph} app=${app} />`, ...queue.map((key) => node(all.get(key), true)),
    ...order(graph.projects).flatMap((project) => [
      html`<${Ring} key=${project.key} project=${project} style=${lane(project.key)} labelTop=${at.get(project.key).labelTop} text=${hubSaying(project, reviews.has(project.key))} dim=${dims(panel, ends, beside, project.key)}
        pick=${() => project.orchestrator ? open(project.orchestrator) : app.pick({ kind: 'project', key: project.key, name: project.name })} upright=${upright} />`,
      ...order(project.sessions).map(({ key }) => queue.includes(key) ? html`<span key=${homeOf(key)} class="home" data-place=${homeOf(key)} aria-hidden="true"></span>` : node(all.get(key))),
    ])];
}

/** Where in its turn the ring of a place starts if it runs, so that they do not all turn as one. */
function useTurn() {
  const [number] = useState(() => ++drawn);
  return { '--turn': `${-(number * 1.37 % 4).toFixed(2)}s` };
}

function Session({ session, text, other, undelivered, dim, style, pick, upright }) {
  const { key, state, stage, onDevice } = session, title = session.title || 'Untitled session';
  return html`<button type="button" class="node ${state} ${other ? 'other' : ''} ${undelivered ? 'undelivered' : ''} ${dim ? 'dim' : ''}" style=${{ ...style, ...useTurn() }} data-place=${key} onClick=${pick}>
    <span class="node-dot"></span><span class="node-label"><strong title=${title}>${title}</strong><small title=${text}>${text}${onDevice ? ' · other device' : ''}</small>
      ${!upright && stage && html`<${StageBar} stage=${stage} state=${state} bare />`}</span></button>`;
}

function Ring({ project, text, dim, style, labelTop, pick, upright }) {
  const { key, name, orchestrator, takeover } = project, state = takeover?.needsUser ? 'asking' : orchestrator?.state ?? 'none';
  const took = useRises(project.sessions.filter(({ state }) => state === 'merged').length); // a merge arrives at its project
  return html`<button type="button" class="hub ${state} ${dim ? 'dim' : ''}" style=${{ ...style, ...useTurn() }} data-place=${key} onClick=${pick}>
    <span class="hub-dot ${took && !upright ? 'took' : ''}" key=${took}></span><span class="hub-label" style=${upright ? { top: `${labelTop}px` } : undefined}><strong title=${name}>${name}</strong><small title=${text}>${text}</small></span></button>`;
}

// The user's own place: how many decisions are for them. On a phone it stands under the canvas.
function You({ graph, app, phone, inert }) {
  const { count = 0 } = graph.forYou;
  // With the mailbox unread, what is here is not all, so no number and no all clear.
  const unknown = graph.forYou.count === undefined, elsewhere = !!hiddenWords(graph.workspaces).waiting; // in a hidden workspace, so no all clear either
  const label = unknown ? 'You, not known just now' : `You, ${count ? `${count} for you` : 'nothing for you'}`;
  const props = { type: 'button', 'aria-label': label, 'data-place': YOU, onClick: () => app.pick({ kind: 'you' }) };
  const more = useRises(count);
  if (!phone) return html`<button ...${props} class="you ${count ? 'asks' : ''}"><span class="you-disc ${more ? 'more' : ''}" key=${more}><strong>You</strong>
    <span>${unknown ? 'not known' : count ? `${count} for you` : elsewhere ? 'none here' : 'all clear'}</span></span></button>`;
  const { title, first } = waitingWords(graph);
  return html`<button ...${props} class="you-bar ${count ? 'asks' : ''}" inert=${inert}><span class="you-dot">You</span>
    <span class="you-text"><strong>${title}</strong><small>${first}</small></span></button>`;
}
