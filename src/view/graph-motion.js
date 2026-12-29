// How everything the graph draws moves to where it belongs: the springs, the one frame loop, and what leaves. What is drawn
// comes from graph.js and where it belongs from graph-layout.js; the view that shows it is graph-map.js's.
import { clamp, spring } from './graph-camera.js';

const calm = matchMedia('(prefers-reduced-motion: reduce)');
/** Whether everything goes to its end at once. */
export const still = () => calm.matches;

/** What the keyboard is on in the canvas, if it is a place or a line. Ask before a change is drawn, which takes it away. */
export function focusedIn(root) {
  const place = document.activeElement?.closest?.('[data-place]');
  return place && root.contains(place) ? place : null;
}

/**
 * Moves the places and lines of the canvas `root`. `show({at, lines, now}, focused, aim)` says where everything belongs from
 * now on: every `[data-place]` child goes to its place in `at`, every `[data-line]` runs between its two ends, and what is
 * gone leaves through the `.leaving` elements. `now`: at once. `aim()` runs when that is known and before anything is drawn.
 * It alone writes translate, scale and opacity on those elements, and runs no frame once everything has arrived.
 * `view` turns the layout's units into px of the canvas:
 *   `onScreen(point)`; `radius(spot)`, of a place's dot; `curve(from, to, line)`, the path between two places as they stand;
 *   `step(dt)` moves the view itself and says whether it still moves; `drawn()` hears of each frame.
 * `places`: by key, each place's `spot` in the arrangement, `tx` and `ty` where it goes, and its `element`.
 */
export function createMotion(root, view) {
  const $ = (selector) => root.querySelector(selector), gone = $('div.leaving'), goneLines = $('svg.leaving');
  // What moves. A place: its `spot` in the arrangement, where it is (x, y), its speed, how far it has come (s), and how
  // long it still waits. A line: its two ends, how far it has come (s), and what to write to.
  const places = new Map(), lines = new Map();
  let running = 0, last = 0;

  function show(next, focused, aim = () => {}) {
    // Only what is drawn now: a session may come back while its old element still leaves.
    const elements = new Map(Array.from(root.querySelectorAll(':scope > [data-place]'), (element) => [element.dataset.place, element])), at = next.at;
    // What enters, leaves or goes to the queue moves first, and the others make room a moment later.
    for (const [key, spot] of at) setPlace(key, spot, elements.get(key), next.now);
    for (const [key, place] of places) if (!at.has(key) && !place.leaving) {
      const into = at.has(place.spot.from) && places.get(place.spot.from);
      place.leaving = true;
      if (into) Object.assign(place, { tx: into.tx, ty: into.ty });
      if (place.element && !place.element.isConnected) gone.append(place.element);
    }
    const groups = new Map(Array.from(root.querySelectorAll(':scope > svg:not(.leaving) [data-line]'), (element) => [element.dataset.line, element])), wanted = new Set();
    for (const line of next.lines) {
      const old = lines.get(line.key), element = groups.get(line.key);
      if (!element) continue;
      if (old?.leaving) old.element.remove();
      wanted.add(line.key);
      lines.set(line.key, { ...line, element, s: old?.s ?? (next.now ? 1 : 0), paths: element.querySelectorAll('path'), gradient: element.querySelector('linearGradient') });
    }
    for (const [key, line] of lines) if (!wanted.has(key) && !line.leaving) { line.leaving = true; if (!line.element.isConnected) goneLines.append(line.element); }

    aim();
    if (focused && document.activeElement !== focused && (document.activeElement === document.body || !document.activeElement)) keepFocus(focused);
    const moves = advance(0) || [...places.values(), ...lines.values()].some(({ leaving }) => leaving);
    draw(); // new elements have no place yet
    if (moves) wake();
  }

  function setPlace(key, spot, element, now) {
    let place = places.get(key);
    const fresh = !place || place.leaving, from = !now && places.get(spot.from), queues = !fresh && !!place.spot.queued !== !!spot.queued;
    if (place?.leaving && place.element !== element) place.element?.remove();
    if (!place) { place = { x: from?.x ?? spot.x, y: from?.y ?? spot.y, vx: 0, vy: 0, s: now ? 1 : 0, vs: 0, wait: from ? .12 : 0 }; places.set(key, place); }
    const moves = !fresh && Math.hypot(spot.x - place.tx, spot.y - place.ty) > .5;
    if (moves && !queues) place.wait = Math.max(place.wait, .09 + Math.hypot(spot.x, spot.y) / 9000);
    Object.assign(place, { key, spot, element, tx: spot.x, ty: spot.y, leaving: false });
    if (now || still()) Object.assign(place, { x: spot.x, y: spot.y, vx: 0, vy: 0, s: 1, vs: 0, wait: 0 });
    if (!element || spot.you) return;
    element.dataset.words = spot.words < 0 ? 'left' : 'right';
    element.toggleAttribute('data-queued', !!spot.queued);
    if (!spot.session) element.dataset.above = spot.y <= 0;
  }

  /** The keyboard's place, after what had it was moved or left. */
  function keepFocus(focused) {
    const project = places.get(focused.dataset.place)?.spot.project;
    const next = focused.isConnected && !gone.contains(focused) && !goneLines.contains(focused) ? focused : places.get(project)?.leaving === false && places.get(project).element;
    (next || root).focus({ preventScroll: true });
  }

  function wake() { if (!running) { last = performance.now(); running = requestAnimationFrame(frame); } }
  function frame(now) {
    const span = Math.min(.05, Math.max(0, now - last) / 1000), steps = Math.max(1, Math.ceil(span / .008)), dt = span / steps;
    last = now;
    let moving = false;
    for (let step = 0; step < steps; step++) moving = advance(dt);
    for (const [key, place] of places) if (place.leaving && place.s < .03) { place.element?.remove(); places.delete(key); }
    for (const [key, line] of lines) if (line.leaving && line.s <= 0) { line.element.remove(); lines.delete(key); }
    running = moving ? requestAnimationFrame(frame) : 0;
    draw();
  }
  /** One step of everything; whether something still moves. */
  function advance(dt) {
    let moving = false;
    const jump = still();
    for (const place of places.values()) {
      const s = place.leaving ? 0 : 1;
      if (jump) { Object.assign(place, { x: place.tx, y: place.ty, vx: 0, vy: 0, s, vs: 0, wait: 0 }); continue; }
      if (place.wait > 0) { place.wait -= dt; moving = true; continue; }
      if (place.x === place.tx && place.y === place.ty && place.s === s && !place.vs) continue;
      [place.x, place.vx] = spring(place.x, place.vx, place.tx, dt, 9, .8);
      [place.y, place.vy] = spring(place.y, place.vy, place.ty, dt, 9, .8);
      [place.s, place.vs] = spring(place.s, place.vs, s, dt, s ? 11 : 14, .85);
      if (Math.abs(place.x - place.tx) + Math.abs(place.y - place.ty) < .1 && Math.abs(place.vx) + Math.abs(place.vy) < 1 && Math.abs(place.s - s) < .005) Object.assign(place, { x: place.tx, y: place.ty, vx: 0, vy: 0, s, vs: 0 });
      else moving = true;
    }
    for (const line of lines.values()) {
      const s = line.leaving ? 0 : 1;
      if (line.s === s) continue;
      line.s = jump ? s : s ? Math.min(1, line.s + dt * 2.5) : Math.max(0, line.s - dt * 5);
      moving ||= line.s !== s;
    }
    return view.step(dt) || moving;
  }

  function draw() {
    for (const place of places.values()) {
      const { x, y } = view.onScreen(place), { spot, element } = place, seen = clamp(0, place.s, 1);
      // Whole pixels at rest keep the words sharp.
      place.shown = { ...spot, x: running ? x : Math.round(x), y: running ? y : Math.round(y), r: view.radius(spot) };
      if (!element) continue;
      element.style.translate = `${place.shown.x.toFixed(2)}px ${place.shown.y.toFixed(2)}px`;
      element.style.scale = place.s === 1 ? '' : Math.max(0, place.s).toFixed(3);
      element.style.opacity = seen === 1 ? '' : seen.toFixed(2);
    }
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

  return { show, wake, places, lines, end: () => cancelAnimationFrame(running) };
}
