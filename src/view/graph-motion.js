// How everything the graph draws moves to where it belongs: the springs, the one frame loop, what leaves, and the way of a
// project between the row of them in the bar and its place. What is drawn comes from graph.js and where it belongs from
// graph-layout.js; the view that shows it is graph-map.js's or, on a phone, graph-lanes.js's.
import { clamp, spring } from './graph-camera.js';

const calm = matchMedia('(prefers-reduced-motion: reduce)');
/** Whether everything goes to its end at once. */
export const still = () => calm.matches;

/** Shows once which project the view went to, because without a keyboard the focus does not show. */
export function point(element) {
  if (!still()) element.querySelector('.hub-dot').animate([{ borderRadius: '50%', boxShadow: '0 0 0 0 var(--accent)' }, { borderRadius: '50%', boxShadow: '0 0 0 18px transparent' }], { duration: 900, easing: 'ease-out', iterations: 2 });
}

const RESTS = 16; // px, a ring in the row (graph.css); one on the map is 1.5 times its radius wide
const NEAR = 22; // px before its place a project that comes up gets its name, and its sessions come out of it

const rowOf = (root) => root.parentElement.querySelector(':scope > .graph-rest');
const itemsIn = (root) => new Map(Array.from(rowOf(root)?.querySelectorAll('[data-place]') ?? [], (element) => [element.dataset.place, element]));
/** What the keyboard can be on for an item of the bar: itself, or the button for those that do not fit. */
export const reachable = (item) => item?.inert ? item.closest('.graph-rest').querySelector('.more') : item;
/** Where the ring of an item in the row stands on the screen. One that does not fit stands at the row's end, beside the button for those. */
function ringOf(item) {
  const ring = item.querySelector('[data-ring]').getBoundingClientRect(), row = item.parentElement.getBoundingClientRect();
  return { x: clamp(row.left, ring.left + ring.width / 2, row.right), y: ring.top + ring.height / 2 };
}

/** How things stand before a change is drawn, which takes them away: what the keyboard is on, if it is a place or a line of
 * the canvas or a project in the row, and where each project in the row is. For the next `show`. */
export function standing(root) {
  const place = document.activeElement?.closest?.('[data-place]');
  return { focused: place && root.parentElement.contains(place) ? place : null, row: new Map([...itemsIn(root)].map(([key, item]) => [key, { left: item.getBoundingClientRect().left, ring: ringOf(item) }])) };
}

/**
 * Moves the places and lines of the canvas `root`, and the projects in the bar's row beside it. `show({at, lines, sure, now, drops}, before, aim)`
 * says where everything belongs from now on: every `[data-place]` child goes to its place in `at`, every `[data-line]` runs
 * between its two ends, and what is gone leaves through the `.leaving` elements. A project that was in the row comes out of
 * its ring there, with its sessions after it, and one that is in the row now goes back into it; `sure` is false while nobody
 * can say who rests, and then none does. `drops`: by key, where on the screen, `{x, y}`, the user let go of
 * a project, which starts from there. `now`: at once. `before` is what `standing` said. `aim()` runs when the places are
 * known and before anything is drawn.
 * It alone writes translate, scale and opacity on those elements, and runs no frame once everything has arrived.
 * `view` turns the layout's units into px of the canvas:
 *   `onScreen(point)` and back `under(x, y)`; `radius(spot)`, of a place; `curve(from, to, line)`, the path between two places
 *   as they stand; `step(dt)` moves the view itself and says whether it still moves; `drawn()` hears of each frame.
 * `places`: by key, each place's `spot` in the arrangement, where it is (`x`, `y`) and goes (`tx`, `ty`), and its `element`.
 * `lines`: by key, each line's two ends.
 */
export function createMotion(root, view) {
  const $ = (selector) => root.querySelector(selector), gone = $('div.leaving'), goneLines = $('svg.leaving');
  // What moves. A place: its `spot` in the arrangement, where it is (x, y), its speed, how far it has come (s), and how
  // long it still waits. One that is `flying` is a project between the row and its place, and `lands` its item there when it
  // goes down; a session `behind` a project comes out of it once that has arrived. A line: its two ends, how far it has come (s), its `tracks` as they are and as they will be (`toTracks`), and what to write to.
  const places = new Map(), lines = new Map();
  let row = new Map(); // the projects at rest: each item, and how far it still is from its place (dx)
  let running = 0, last = 0, wasSure = false;
  // A place out of sight says so, also where a phone scrolls without a frame here: its ring then does not turn (graph.css).
  const sight = new IntersectionObserver((seen) => { for (const { target, isIntersecting } of seen) target.toggleAttribute('data-away', !isIntersecting); });

  /** The point of the layout under one of the screen. */
  function pointAt({ x, y }) { const box = root.getBoundingClientRect(); return view.under(x - box.left, y - box.top); }
  const restSize = (spot) => RESTS / (1.5 * view.radius(spot));

  function show(next, before, aim = () => {}) {
    const flies = next.sure && wasSure && !next.now && !still(), items = itemsIn(root);
    wasSure = next.sure;
    for (const [key, drop] of next.drops ?? []) {
      const lifted = before.row.get(key), place = places.get(key);
      if (lifted) before.row.set(key, { ...lifted, ring: drop });
      else if (flies && place) Object.assign(place, pointAt(drop), { vx: 0, vy: 0 });
    }
    // Only what is drawn now: a session may come back while its old element still leaves.
    const elements = new Map(Array.from(root.querySelectorAll(':scope > [data-place]'), (element) => [element.dataset.place, element])), at = next.at;
    // What enters, leaves or goes to the queue moves first, and the others make room a moment later.
    for (const [key, spot] of at) setPlace(key, spot, elements.get(key), next.now, flies ? before.row.get(key) : undefined);
    for (const [key, place] of places) if (!at.has(key) && !place.leaving) {
      const into = places.get(place.spot.from), lands = flies && items.get(key);
      place.leaving = true;
      if (into) Object.assign(place, { tx: into.spot.x, ty: into.spot.y });
      if (lands) Object.assign(place, { lands, flying: true, wait: 0 });
      if (place.element && !place.element.isConnected) gone.append(place.element);
    }
    const groups = new Map(Array.from(root.querySelectorAll(':scope > svg:not(.leaving) [data-line]'), (element) => [element.dataset.line, element])), wanted = new Set();
    for (const line of next.lines) {
      const old = lines.get(line.key), element = groups.get(line.key);
      if (!element) continue;
      if (old?.leaving) old.element.remove();
      wanted.add(line.key);
      // One whose ends changed places keeps its way. Only one between projects has any, and it can come into one project.
      const goes = line.tracks && old?.tracks && (old.from === line.from ? old.tracks : [...old.tracks].reverse());
      lines.set(line.key, { ...line, tracks: goes ?? line.tracks, toTracks: line.tracks, element, s: old?.s ?? (next.now ? 1 : 0), paths: element.querySelectorAll('path'), gradient: element.querySelector('linearGradient') });
    }
    for (const [key, line] of lines) if (!wanted.has(key) && !line.leaving) { line.leaving = true; if (!line.element.isConnected) goneLines.append(line.element); }

    aim();
    showRow(items, flies ? before.row : new Map());
    for (const place of places.values()) if (place.lands) aimAtRow(place);
    const { focused } = before;
    if (focused && document.activeElement !== focused && (document.activeElement === document.body || !document.activeElement)) keepFocus(focused);
    const moves = advance(0) || [...places.values(), ...lines.values()].some(({ leaving }) => leaving);
    draw(); // new elements have no place yet
    if (moves) wake();
  }

  /** The row makes room or closes up from where its items stood, and keeps the place of one that is on its way. */
  function showRow(items, before) {
    const landing = new Set([...places.values()].flatMap(({ lands }) => lands ?? []));
    row = new Map([...items].map(([key, element]) => {
      element.style.translate = '';
      element.toggleAttribute('data-landing', landing.has(element));
      return [key, { element, dx: before.has(key) ? before.get(key).left - element.getBoundingClientRect().left : 0, v: row.get(key)?.v ?? 0 }];
    }));
  }

  function setPlace(key, spot, element, now, rested) {
    let place = places.get(key);
    const fresh = !place || place.leaving, from = !now && places.get(spot.from), queues = !fresh && !!place.spot.queued !== !!spot.queued;
    if (place?.leaving && place.element !== element) place.element?.remove();
    if (!place && rested) { place = { ...pointAt(rested.ring), vx: 0, vy: 0, s: restSize(spot), vs: 0, wait: 0, flying: true }; places.set(key, place); }
    if (!place) { place = { x: from?.x ?? spot.x, y: from?.y ?? spot.y, vx: 0, vy: 0, s: now ? 1 : 0, vs: 0, wait: from ? .12 : 0, behind: from?.flying ? from : undefined }; places.set(key, place); }
    const moves = !fresh && Math.hypot(spot.x - place.tx, spot.y - place.ty) > .5;
    if (moves && !queues) place.wait = Math.max(place.wait, .09 + Math.hypot(spot.x, spot.y) / 9000);
    Object.assign(place, { key, spot, element, tx: spot.x, ty: spot.y, leaving: false, lands: undefined });
    if (now || still() || spot.you) Object.assign(place, { x: spot.x, y: spot.y, vx: 0, vy: 0, s: 1, vs: 0, wait: 0, flying: false });
    if (!element || spot.you) return;
    sight.observe(element);
    element.dataset.words = spot.words < 0 ? 'left' : 'right';
    element.toggleAttribute('data-queued', !!spot.queued);
    if (!spot.session) element.dataset.above = !!spot.above;
  }

  /** The keyboard's place, after what had it was moved or left: the same one on the canvas or in the row, else its project's. */
  function keepFocus(focused) {
    const { place: key } = focused.dataset, live = (key) => places.get(key)?.leaving === false ? places.get(key).element : reachable(row.get(key)?.element);
    const next = focused.isConnected && !gone.contains(focused) && !goneLines.contains(focused) ? focused : live(key) ?? live(places.get(key)?.spot.project);
    (next || root).focus({ preventScroll: true });
  }

  function wake() { if (!running) { last = performance.now(); running = requestAnimationFrame(frame); } }
  function frame(now) {
    const span = Math.min(.05, Math.max(0, now - last) / 1000), steps = Math.max(1, Math.ceil(span / .008)), dt = span / steps;
    last = now;
    let moving = false;
    for (const place of places.values()) if (place.lands) aimAtRow(place);
    for (let step = 0; step < steps; step++) moving = advance(dt);
    for (const [key, place] of places) if (place.leaving && (place.lands ? !place.flying : place.s < .03)) { place.element?.remove(); place.lands?.removeAttribute('data-landing'); places.delete(key); }
    for (const [key, line] of lines) if (line.leaving && line.s <= 0) { line.element.remove(); lines.delete(key); }
    running = moving ? requestAnimationFrame(frame) : 0;
    draw();
  }
  /** The row can move, scroll or lose the project while its ring is on the way. */
  function aimAtRow(place) {
    if (place.lands.isConnected) { const { x, y } = pointAt(ringOf(place.lands)); Object.assign(place, { tx: x, ty: y }); }
    else Object.assign(place, { lands: undefined, flying: false });
  }
  /** One step of everything; whether something still moves. */
  function advance(dt) {
    let moving = false;
    const jump = still();
    for (const place of places.values()) {
      const s = place.lands ? restSize(place.spot) : place.leaving ? 0 : 1;
      if (jump) { Object.assign(place, { x: place.tx, y: place.ty, vx: 0, vy: 0, s, vs: 0, wait: 0, flying: false, behind: undefined }); continue; }
      if (place.behind?.flying && !place.behind.leaving && !place.leaving) { Object.assign(place, { x: place.behind.x, y: place.behind.y }); moving = true; continue; }
      place.behind = undefined;
      if (place.wait > 0) { place.wait -= dt; moving = true; continue; }
      if (place.x === place.tx && place.y === place.ty && place.s === s && !place.vs) { place.flying = false; continue; }
      // Between the row and its place a project goes slower and in a bow, upright at the row.
      const { flying, lands } = place, damp = flying ? 1 : .8;
      [place.x, place.vx] = spring(place.x, place.vx, place.tx, dt, flying ? lands ? 7 : 4.6 : 9, damp);
      [place.y, place.vy] = spring(place.y, place.vy, place.ty, dt, flying ? lands ? 5 : 6 : 9, damp);
      [place.s, place.vs] = spring(place.s, place.vs, s, dt, s ? 11 : 14, .85);
      if (Math.abs(place.x - place.tx) + Math.abs(place.y - place.ty) < .1 && Math.abs(place.vx) + Math.abs(place.vy) < 1 && Math.abs(place.s - s) < .005) Object.assign(place, { x: place.tx, y: place.ty, vx: 0, vy: 0, s, vs: 0 });
      else moving = true;
      if (flying) {
        const from = view.onScreen(place), to = view.onScreen({ x: place.tx, y: place.ty });
        if (Math.hypot(from.x - to.x, from.y - to.y) < (lands ? 1.5 : NEAR)) place.flying = false;
      }
    }
    for (const item of row.values()) {
      if (jump) item.dx = item.v = 0;
      if (!item.dx && !item.v) continue;
      [item.dx, item.v] = spring(item.dx, item.v, 0, dt, 8, 1);
      if (Math.abs(item.dx) < .2 && Math.abs(item.v) < 1) item.dx = item.v = 0; else moving = true;
    }
    for (const line of lines.values()) {
      if (!line.leaving && line.tracks !== line.toTracks) {
        const there = jump || line.tracks.every((track, index) => Math.abs(track - line.toTracks[index]) < .01);
        line.tracks = there ? line.toTracks : line.tracks.map((track, index) => track + (line.toTracks[index] - track) * Math.min(1, dt * 9));
        moving ||= !there;
      }
      const s = line.leaving ? 0 : 1;
      if (line.s === s) continue;
      line.s = jump ? s : s ? Math.min(1, line.s + dt * 2.5) : Math.max(0, line.s - dt * 5);
      moving ||= line.s !== s;
    }
    return view.step(dt) || moving;
  }

  function draw() {
    for (const place of places.values()) {
      const { x, y } = view.onScreen(place), { spot, element } = place, seen = place.flying ? 1 : clamp(0, place.s, 1);
      // Whole pixels at rest keep the words sharp.
      place.shown = { ...spot, x: running ? x : Math.round(x), y: running ? y : Math.round(y), r: view.radius(spot) };
      if (!element) continue;
      element.style.translate = `${place.shown.x.toFixed(2)}px ${place.shown.y.toFixed(2)}px`;
      element.style.scale = place.s === 1 ? '' : Math.max(0, place.s).toFixed(3);
      element.style.opacity = seen === 1 ? '' : seen.toFixed(2);
      if (element.hasAttribute('data-flying') !== !!place.flying) element.toggleAttribute('data-flying', !!place.flying);
    }
    for (const { element, dx } of row.values()) element.style.translate = dx ? `${dx.toFixed(2)}px` : '';
    for (const line of lines.values()) {
      const from = places.get(line.from), to = places.get(line.to);
      if (!from || !to) { line.element.style.opacity = 0; continue; }
      const { d, ...ends } = view.curve(from.shown, to.shown, line);
      if (line.d !== d) { line.d = d; for (const path of line.paths) path.setAttribute('d', d); if (line.gradient) for (const [name, value] of Object.entries(ends)) line.gradient.setAttribute(name, value); }
      const seen = Math.min(line.s, clamp(0, from.s, 1), clamp(0, to.s, 1));
      line.element.style.opacity = seen === 1 ? '' : seen.toFixed(2);
    }
    view.drawn();
  }

  return { show, wake, places, lines, end() { cancelAnimationFrame(running); sight.disconnect(); } };
}
