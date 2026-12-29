// The graph of all running projects: sessions, the lines between them, and you. It draws the server's answer
// (`Graph`, src/session-graph.ts) where graph-layout.js puts it, and holds no rule about a session of its own. Loaded
// when the graph first opens.
import { api, html, oneAtATime, pathOf, since, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { useMemo } from './preact.js';
import { showStatus } from './drafts.js';
import { crosses, curveOf, layoutOf, YOU } from './graph-layout.js';
import { Overlay } from './session-overlay.js';
import { KIND_LABELS } from './messages.js';
import { featureOf } from './shared-feature.js';
import { hiddenWords } from './shown-workspaces.js';

const REFRESH = 15_000; // as often as the sidebar asks
const READ_LIMIT = 60_000; // a read that never settles must not hold up the next one
// The light on a line that waits for a reply: strokes on one path, each shorter and further on than the one before, so
// it brightens towards its front. Fewer of them cost less to draw.
const LIGHT = [46, 40, 34, 28, 22, 16, 10, 5];
const FADES = 70 * 60_000; // ms in which a settled line dims

/** The line under a session's name. `line` names whom it waits for. */
function saying(session, names, failed) {
  const { state, report, lastReply } = session;
  if (state === 'asking') return 'Waiting for you';
  if (state === 'halted') return `Stopped ${since(session.since)}`;
  if (state === 'later') return 'Stopped, back tomorrow';
  if (state === 'closed') return 'Closed';
  if (state === 'merged') return 'Merged';
  if (failed) return 'Message not delivered';
  if (state === 'waiting') return session.waitsFor ? `Waiting for ${names.get(session.waitsFor) ?? session.waitsForName ?? 'another session'}` : 'Told to wait';
  return report?.now || lastReply || (state === 'working' ? 'Working' : 'Idle');
}
function hubSaying({ orchestrator, messagesWaiting, takeover }, reviews) {
  if (takeover) return takeover.needsUser ? (takeover.from ? 'Handover needs you' : 'New orchestrator needs you') : orchestrator?.state === 'asking' ? 'Asks you' : takeover.from ? 'Handing over' : 'Starting an orchestrator';
  if (!orchestrator) return messagesWaiting ? `No orchestrator, ${messagesWaiting} message${messagesWaiting === 1 ? '' : 's'} waiting` : 'No orchestrator';
  const { state, since: at, report } = orchestrator;
  return state === 'asking' ? 'Asks you' : state === 'halted' ? `Stopped ${since(at)}, owes a reply` : state === 'working' ? report?.now || (reviews ? 'Dealing with a message' : 'Working')
    : state === 'later' ? 'Stopped, back tomorrow' : state === 'closed' ? 'Closed' : 'Asleep';
}

/** `phone`: whether the style sheet's condition for a phone holds; a width measured here would change with the scrollbar
 * each layout brings or takes. `panel`: what the user picked, `open`: the open session's conversation while the panel shows it, with its `snapshot`
 * and `chat(cards)`, which draws it. `onRead` hears each reading, for the settings in the header. All are main.js's. */
export function Graph({ app, phone, panel, open, snapshot, chat, onRead }) {
  const [graph, setGraph] = useState(null), [error, setError] = useState(''), [stamp, setStamp] = useState(0);
  const load = useRef(null);
  load.current ??= oneAtATime(async () => {
    const { ok, body } = await api('/api/graph', undefined, AbortSignal.timeout(READ_LIMIT));
    if (ok) {
      // A stop seen while a card shows the session's draft keeps it, also when this reading takes the card away.
      if (!body.warning) for (const { orchestrator, sessions } of body.projects) for (const session of [orchestrator, ...sessions]) if (session) showStatus(pathOf(session), session.status);
      setGraph(body); onRead(body); setError(''); setStamp((count) => count + 1);
    } else setError(body.error || 'The graph could not be read.');
  });
  useEffect(() => {
    load.current();
    const release = app.onGraphChange(load.current);
    const timer = setInterval(() => { if (!document.hidden) load.current(); }, REFRESH);
    return () => { release(); clearInterval(timer); };
  }, []);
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
  // The orchestrator of a quiet project opens from You, and stays open when its project leaves the graph.
  const led = () => (graph?.quiet ?? []).flatMap(({ name, orchestrator }) => orchestrator ? [{ session: orchestrator, project: name, name: `${name} orchestrator`, orchestrates: true }] : []);
  const ofOpen = (entry) => panel?.kind === 'session' && entry?.session.conversation.id === open?.id, seen = useRef(null);
  // A reading without the mailbox knows no quiet projects, so an open one stays as last read, with what is typed there.
  const found = [...sessions.values(), ...led()].find(ofOpen) ?? (graph?.incomplete && ofOpen(seen.current) ? seen.current : undefined);
  seen.current = found;
  // Closing the panel gives the keyboard back to what it was opened from.
  const picked = panel?.kind === 'you' ? YOU : panel?.kind === 'project' ? panel.key : panel?.kind === 'feature' ? panel.from : panel?.kind === 'pair' ? `${panel.a}|${panel.b}` : found?.session.key;
  const last = useRef(null);
  useLayoutEffect(() => {
    if (panel) { last.current = picked; return; }
    if (last.current) Array.from(space.current.parentElement.querySelectorAll('[data-place]')).find((place) => place.dataset.place === last.current)?.focus({ preventScroll: true });
    last.current = null;
  }, [panel, picked]);

  const layout = useMemo(() => graph && size && layoutOf(graph.projects, { ...size, phone }), [graph, size, phone]);
  const empty = graph && !graph.projects.length;
  return html`<div class="graph ${layout?.phone ? 'phone' : ''} ${hidden ? 'still' : ''}">
    ${(error || graph?.notice || graph?.warning) && html`<div class="graph-notes">
      ${error && html`<p class="error" role="status">${error} <button type="button" onClick=${load.current}>Try again</button></p>`}
      ${graph?.notice && html`<p class="quiet" role="status">${graph.notice} Sessions show without lines.</p>`}
      ${graph?.warning && html`<p class="quiet" role="status">${graph.warning}</p>`}</div>`}
    <div class="graph-space" ref=${space} inert=${!!panel}>
      ${!graph && !error && html`<p class="graph-empty quiet" role="status">Loading the graph…</p>`}
      ${empty && html`<${Empty} ...${graph} phone=${phone} quiet=${() => app.pick({ kind: 'you' })} />`}
      ${layout && !empty && html`<${Canvas} graph=${graph} layout=${layout} names=${names} sessions=${sessions} picked=${picked} panel=${panel} app=${app} />`}
    </div>
    ${layout?.phone && html`<${You} graph=${graph} sessions=${sessions} app=${app} phone inert=${!!panel} />`}
    ${panel && graph && html`<${Overlay} panel=${panel} open=${open} graph=${graph} names=${names} sessions=${sessions} found=${found} stamp=${stamp} snapshot=${snapshot} chat=${chat} app=${app}
      style=${beside(layout, layout?.at.get(found?.session.key ?? panel.key), space.current, size)} />`}
  </div>`;
}

// Why the graph is empty, and which setting in the header changes that.
function Empty({ workspaces, hideAfterHours: hours, phone, quiet }) {
  const count = workspaces.filter(({ hidden }) => hidden).length, { hidden: label, waiting } = hiddenWords(workspaces);
  if (count && count === workspaces.length) return html`<p class="graph-empty quiet">All workspaces are hidden. To show one, choose “${label}” above.</p>`;
  return html`<p class="graph-empty quiet">No session to show. ${count > 0 && `${count === 1 ? 'One workspace is' : `${count} workspaces are`} hidden. To show ${count === 1 ? 'it' : 'them'}, choose “${label}” above. `}${count ? 'Sessions' : 'Those'} at rest for more than ${hours === 1 ? 'an hour' : `${hours} hours`} are hidden${count ? ' too' : ''}. To see older ones, change “Hide after ${hours} h” ${phone && waiting ? `under “${label}”` : 'above'}. <button type="button" class="link" data-place=${YOU} onClick=${quiet}>See the quiet projects</button></p>`;
}

// The panel opens beside the session that was picked, so that session stays in sight; anything else takes the middle.
const PANEL = 620;
function beside(layout, spot, element, size) {
  if (!spot || !size || layout.phone || size.width < 1000) return undefined;
  const x = spot.x - element.scrollLeft;
  const left = spot.side === 'left' ? Math.min(size.width - PANEL - 24, x + 46) : Math.max(24, x - 46 - PANEL);
  return { left: `${Math.round(left)}px`, width: `${PANEL}px`, right: 'auto' };
}

/** The keys of what waits for the user, as each session's state says, and with `asking` the projects whose handover
 * does; the numbers are the graph's `counts`. */
const waitingKeys = (graph, sessions, ...states) => [...new Set([...[...sessions].filter(([, { session }]) => states.includes(session.state)).map(([key]) => key),
  ...states.includes('asking') ? graph.projects.filter(({ takeover }) => takeover?.needsUser).map(({ key }) => key) : []])];

function Canvas({ graph, layout, names, sessions, picked, panel, app }) {
  const { at, width, height } = layout, now = Date.now();
  const place = (key, x, y) => ({ '--x': `${x}px`, '--y': `${y}px`, '--label': `${at.get(key).label}px` });
  const open = (key) => app.pick({ kind: 'session', tab: 'summary' }, sessions.get(key).session.conversation);
  // Once something is picked, it and what it touches stay bright.
  const ends = panel?.kind === 'pair' ? [panel.a, panel.b] : panel?.kind === 'feature' ? featureOf(graph.features, panel.key)?.halves.map(({ key }) => key) ?? [] : panel?.kind === 'you' ? waitingKeys(graph, sessions, 'asking', 'halted') : picked ? [picked] : [];
  const touches = (a, b) => ['pair', 'feature'].includes(panel?.kind) ? ends.includes(a) && ends.includes(b) : ends.includes(a) || ends.includes(b);
  const near = new Set([...ends, ...graph.lines.filter(({ a, b }) => panel?.kind === 'session' && touches(a, b)).flatMap(({ a, b }) => [a, b])]);
  const dim = (key) => panel && !near.has(key) ? 'dim' : '';
  let lane = 0;
  const lines = graph.lines.filter(({ a, b }) => at.has(a) && at.has(b)).map(({ a, b, newest, due }) => {
    const { from, to } = due ?? newest, crossing = crosses(layout, a, b), failed = newest.delivery === 'failed';
    const age = Math.max(.3, 1 - (now - newest.at) / FADES);
    return { key: `${a}|${b}`, curve: curveOf(layout, from, to, crossing ? lane++ : 0), colour: failed ? 'failed' : crossing ? 'crossing' : due ? 'due' : 'settled', moves: !!due,
      strength: failed ? [.9, .35, .1] : crossing ? [.3, .45, .9] : due ? [.04, .3, .8] : [.04, .3 * age, .85 * age], dim: panel && !touches(a, b),
      label: `${KIND_LABELS[newest.kind]} from ${names.get(newest.from)} to ${names.get(newest.to)}, ${since(newest.at)}${due ? ', waiting for a reply' : ''}`, pick: () => app.pick({ kind: 'pair', a, b }) };
  });
  for (const key of waitingKeys(graph, sessions, 'asking')) lines.push({ key: `${key}|${YOU}`, curve: curveOf(layout, key, YOU), colour: 'asking', moves: true, strength: [.04, .35, .95],
    dim: panel && !ends.includes(key) });
  const undelivered = new Set(graph.lines.filter(({ newest }) => newest.delivery === 'failed').map(({ newest }) => newest.from));
  const reviews = new Set(graph.lines.flatMap(({ due }) => due ? [due.to] : []));
  return html`<div class="graph-canvas" style=${{ width: `${width}px`, height: `${height}px` }}>
    <svg width=${width} height=${height}>
      ${graph.projects.flatMap(({ key, sessions }) => sessions.map((session) => html`<path key=${session.key} class="thread" d=${curveOf(layout, session.key, key).d} />`))}
      ${lines.map(({ key, curve, colour, moves, strength, dim, label, pick }, index) => html`<g key=${key} class="link ${colour} ${dim ? 'dim' : ''}">
        <defs><linearGradient id=${`graph-line-${index}`} gradientUnits="userSpaceOnUse" x1=${curve.x1} y1=${curve.y1} x2=${curve.x2} y2=${curve.y2}>
          ${strength.map((opacity, stop) => html`<stop offset=${[0, .55, 1][stop]} stop-opacity=${opacity} />`)}</linearGradient></defs>
        <path class="stroke" d=${curve.d} stroke=${`url(#graph-line-${index})`} />
        ${moves && html`<g class="light" style=${{ animationDelay: `${-.7 * index}s` }}>${LIGHT.map((length, layer) => html`<path d=${curve.d} pathLength="100" stroke-dasharray=${`${length} 400`}
          style=${{ '--from': length, '--to': length - 170, animationDelay: `${-.7 * index}s` }} stroke-opacity=${layer === LIGHT.length - 1 ? .55 : .17} />`)}</g>`}
        ${pick && html`<path class="touch" d=${curve.d} role="button" tabindex="0" aria-label=${label} data-place=${key} onClick=${pick}
          onKeyDown=${(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); } }}><title>${label}</title></path>`}
      </g>`)}
    </svg>
    ${graph.projects.map((project) => {
      const { x, y, side, labelTop } = at.get(project.key), { orchestrator } = project, state = project.takeover?.needsUser ? 'asking' : orchestrator?.state ?? 'none', text = hubSaying(project, reviews.has(project.key));
      const inside = html`<span class="hub-dot"></span><span class="hub-label" style=${{ top: `${labelTop}px` }}><strong title=${project.name}>${project.name}</strong><small title=${text}>${text}</small></span>`;
      const props = { class: `hub ${side} ${state} ${dim(project.key)}`, style: place(project.key, x, y) };
      return html`<button type="button" key=${project.key} ...${props} data-place=${project.key}
        onClick=${() => orchestrator ? open(project.key) : app.pick({ kind: 'project', key: project.key, name: project.name })}>${inside}</button>`;
    })}
    ${graph.projects.flatMap(({ sessions }) => sessions.map((session) => {
      const { x, y, side } = at.get(session.key), text = saying(session, names, undelivered.has(session.key)), title = session.title || 'Untitled session';
      const other = session.state === 'waiting' && session.waitsFor && at.has(session.waitsFor) && crosses(layout, session.key, session.waitsFor);
      return html`<button type="button" key=${session.key} class="node ${side} ${session.state} ${other ? 'other' : ''} ${undelivered.has(session.key) ? 'undelivered' : ''} ${dim(session.key)}"
        style=${place(session.key, x, y)} data-place=${session.key} onClick=${() => open(session.key)}>
        <span class="node-dot"></span><span class="node-label"><strong title=${title}>${title}</strong><small title=${text}>${text}${session.onDevice ? ' · other device' : ''}</small></span></button>`;
    }))}
    ${!layout.phone && html`<${You} graph=${graph} app=${app} at=${at.get(YOU)} />`}
  </div>`;
}

// The user's own place: how much waits, and how many sessions stopped. On a phone it stands under the canvas.
function You({ graph, sessions, app, at, phone, inert }) {
  const { asking: asks, halted: stopped } = graph.counts ?? { asking: 0, halted: 0 };
  // With the mailbox unread, what is here is not all, so no number and no all clear.
  const unknown = !graph.counts, elsewhere = !!hiddenWords(graph.workspaces).waiting; // in a hidden workspace, so no all clear either
  const label = unknown ? 'You, not known just now' : `You, ${asks || 'nothing'} waiting, ${stopped || 'nothing'} stopped`;
  const props = { type: 'button', 'aria-label': label, 'data-place': YOU, onClick: () => app.pick({ kind: 'you' }) };
  if (!phone) return html`<button ...${props} class="you ${asks ? 'asks' : ''}" style=${{ '--x': `${at.x}px`, '--y': `${at.y}px` }}><strong>You</strong>
    <span>${unknown ? 'not known' : asks ? `${asks} waiting` : stopped ? '' : elsewhere ? 'none here' : 'all clear'}</span>${stopped > 0 && html`<small>${stopped} stopped</small>`}</button>`;
  const who = waitingKeys(graph, sessions, 'asking', 'halted').map((key) => sessions.get(key)?.name ?? graph.projects.find((project) => project.key === key).name).join(', ');
  return html`<button ...${props} class="you-bar ${asks ? 'asks' : ''}" inert=${inert}><span class="you-dot">You</span>
    <span class="you-text"><strong>${unknown ? 'What waits is not known' : [asks && `${asks} waiting for you`, stopped && `${stopped} stopped`].filter(Boolean).join(', ') || 'Nothing is waiting'}</strong><small>${who || (unknown ? 'The mailbox could not be read' : elsewhere ? 'Not counting the hidden workspaces' : 'You are all caught up')}</small></span></button>`;
}
