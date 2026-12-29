// The graph on a computer as a map: how everything on it moves to its place, and the hand on it. What is drawn comes from
// graph.js, where it belongs from graph-layout.js and what part shows from graph-camera.js; every frame is made here.
import { html, useLayoutEffect, useRef } from './ui.js';
import { clamp, createCamera, spring } from './graph-camera.js';
import { curveBetween, RING, YOU } from './graph-layout.js';
import { onZoomGestures } from './zoom-gestures.js';

const STEP = 1.25;
const DRAG = 5; // px before a press on a session becomes a drag
const EDGES = ['left', 'right', 'top', 'bottom'];
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// The view when the map last showed, so that a look at Workspace does not lose it. A reload starts anew.
let kept = null;

/**
 * The map. It keeps every `[data-place]` element of `children` whose key is in `at` (as `arrange` gives it) at its place,
 * and every `[data-line]` group's paths and gradient between the two ends `lines` gives, and moves them there when these
 * change: `lines` is `[{key, from, to, lane}]`. `children` say what is drawn and never where. The map writes position,
 * scale and opacity on those outer elements, so a state such as dimming belongs on what is inside them; it says with
 * `data-words` on which side a name stands and with `data-queued` that a session stands under you.
 * Until the user moves the view it shows everything by itself; after that only the user, or Show all, moves it.
 * `asking`: `[{key, name}]` in order; those outside the view get a label at the edge that goes there.
 * `aside`: px a panel covers at the right; `clear`: the places to keep in sight beside it, the first above all. The view
 * makes room when the panel opens and goes back when it closes, unless the user moved it meanwhile.
 * `onBackground`: a press, not a drag, on nothing.
 */
export function GraphMap({ at, lines, size, asking, aside, clear, onBackground, children }) {
  const root = useRef(null), scene = useRef(null), background = useRef(null);
  background.current = onBackground;
  // Preact moves and removes elements after this, and takes the keyboard's place with them.
  const active = scene.current && document.activeElement?.closest?.('[data-place]'), focused = active && root.current.contains(active) ? active : null;
  useLayoutEffect(() => {
    scene.current = sceneIn(root.current, () => background.current?.());
    return () => { scene.current.end(); scene.current = null; };
  }, []);
  useLayoutEffect(() => { scene.current.show({ at, lines, size, asking, aside, clear }, focused); });
  return html`<div class="graph-canvas graph-map" ref=${root} tabindex="0" role="group"
      aria-label="Map of the sessions. Drag to move and scroll to zoom. With the keyboard, arrow keys move it, plus and minus zoom, and 0 shows all. On a session, arrow keys go to the next one.">
    ${children}
    <svg class="leaving"></svg><div class="leaving" inert></div>
    ${EDGES.map((edge) => html`<button type="button" key=${edge} class="edge-label" data-edge=${edge} hidden><svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7h10M8 3l4 4-4 4" /></svg><span></span></button>`)}
    <p class="map-hint" aria-hidden="true">Scroll or pinch to zoom. Drag to move.</p>
    <div class="map-zoom" role="group" aria-label="Zoom">
      <button type="button" data-zoom="out" aria-label="Zoom out">−</button><button type="button" data-zoom="level" title="Back to 100%"></button><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="all">Show all</button></div>
  </div>`;
}

function sceneIn(root, onBackground) {
  const $ = (selector) => root.querySelector(selector), gone = $('div.leaving'), goneLines = $('svg.leaving');
  // What moves. A place: its `spot` in the arrangement, where it is (x, y), its speed, how far it has come (s), and how
  // long it still waits. A line: its two ends, how far it has come (s), and what to write to.
  const places = new Map(), lines = new Map();
  const camera = createCamera(kept, () => calm.matches);
  let W = 0, H = 0, asking = [], clearKeys = null;
  let running = 0, last = 0;

  // ---- What there is to show
  function show(next, focused) {
    const first = !W, resized = next.size.width !== W || next.size.height !== H, sameClear = String(next.clear) === String(clearKeys);
    W = next.size.width; H = next.size.height; asking = next.asking; clearKeys = next.clear;
    // Only what is drawn now: a session may come back while its old element still leaves.
    const elements = new Map(Array.from(root.querySelectorAll(':scope > [data-place]'), (element) => [element.dataset.place, element])), at = next.at;
    // What enters, leaves or goes to the queue moves first, and the others make room a moment later.
    for (const [key, spot] of at) setPlace(key, spot, elements.get(key), first);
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
      lines.set(line.key, { ...line, element, s: old?.s ?? (first ? 1 : 0), paths: element.querySelectorAll('path'), gradient: element.querySelector('linearGradient') });
    }
    for (const [key, line] of lines) if (!wanted.has(key) && !line.leaving) { line.leaving = true; if (!line.element.isConnected) goneLines.append(line.element); }

    camera.resize(W, H);
    if (first || resized) fit({ now: true });
    camera.panel(next.aside, inSight(next.clear), { again: !sameClear || resized, now: first || resized });
    if (!first) fit({ ifNeeded: true });
    if (focused && document.activeElement !== focused && (document.activeElement === document.body || !document.activeElement)) keepFocus(focused);
    const moves = advance(0) || [...places.values(), ...lines.values()].some(({ leaving }) => leaving);
    draw(); // new elements have no place yet
    if (moves) wake();
  }

  function setPlace(key, spot, element, first) {
    let place = places.get(key);
    const fresh = !place || place.leaving, from = !first && places.get(spot.from), queues = !fresh && !!place.spot.queued !== !!spot.queued;
    if (place?.leaving && place.element !== element) place.element?.remove();
    if (!place) { place = { x: from?.x ?? spot.x, y: from?.y ?? spot.y, vx: 0, vy: 0, s: first ? 1 : 0, vs: 0, wait: from ? .12 : 0 }; places.set(key, place); }
    const moves = !fresh && Math.hypot(spot.x - place.tx, spot.y - place.ty) > .5;
    if (moves && !queues) place.wait = Math.max(place.wait, .09 + Math.hypot(spot.x, spot.y) / 9000);
    Object.assign(place, { key, spot, element, tx: spot.x, ty: spot.y, leaving: false });
    if (first || calm.matches) Object.assign(place, { x: spot.x, y: spot.y, vx: 0, vy: 0, s: 1, vs: 0, wait: 0 });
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

  // ---- The view
  const nameWidth = () => clamp(130, W * .175, 250);
  function fit(how) {
    const spots = [...places.values()].filter(({ leaving }) => !leaving), xs = spots.map(({ tx }) => tx), ys = spots.map(({ ty }) => ty);
    camera.fit({ left: Math.min(-RING, ...xs), right: Math.max(RING, ...xs), top: Math.min(-110, ...ys), bottom: Math.max(110, ...ys) }, nameWidth() + 35, how);
  }
  /** These places with the px they need on both sides, for the camera. */
  const inSight = (keys) => keys.map((key) => places.get(key)).filter(Boolean).map(({ tx, ty, spot }) => {
    const need = (side) => spot.you ? 70 : spot.words === side ? nameWidth() + 30 : 40;
    return { x: tx, y: ty, left: need(-1), right: need(1) };
  });
  function showAll() { camera.showAll(); fit(); }

  // ---- Movement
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
    const jump = calm.matches;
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
    return camera.step(dt) || moving;
  }

  function draw() {
    const { zoom } = camera, text = clamp(.93, zoom, 1.18), dot = clamp(.72, zoom * 1.15, 1.5), youSize = clamp(.62, zoom * 1.12, 1.35);
    // Details go before names get too small to read, and come when there is room for more.
    root.dataset.level = zoom < .32 ? 'far' : zoom < .56 ? 'middle' : zoom < 1.4 ? 'near' : 'close';
    for (const [name, value] of Object.entries({ dot: dot.toFixed(3), you: youSize.toFixed(3), 'text-scale': text.toFixed(3), name: `${nameWidth().toFixed(0)}px`,
      'ring-name': `${clamp(110, RING * zoom - 66, 205 * Math.max(1, text)).toFixed(0)}px`, 'queue-name': `${(zoom < .56 ? 215 : Math.max(250, 340 * zoom - 30)).toFixed(0)}px` })) if (written[name] !== value) root.style.setProperty(`--${name}`, written[name] = value);
    for (const place of places.values()) {
      const { x, y } = camera.onScreen(place), { spot, element } = place, seen = clamp(0, place.s, 1);
      // Whole pixels at rest keep the words sharp.
      place.shown = { ...spot, x: running ? x : Math.round(x), y: running ? y : Math.round(y), r: spot.you ? 49 * youSize : (spot.home ? 5 : spot.session ? 12 : 16) * dot };
      if (!element) continue;
      element.style.translate = `${place.shown.x.toFixed(2)}px ${place.shown.y.toFixed(2)}px`;
      element.style.scale = place.s === 1 ? '' : Math.max(0, place.s).toFixed(3);
      element.style.opacity = seen === 1 ? '' : seen.toFixed(2);
    }
    const you = places.get(YOU).shown;
    for (const line of lines.values()) {
      const from = places.get(line.from), to = places.get(line.to);
      if (!from || !to) { line.element.style.opacity = 0; continue; }
      const { d, ...ends } = curveBetween(from.shown, to.shown, { you, zoom, lane: line.lane });
      if (line.d !== d) { line.d = d; for (const path of line.paths) path.setAttribute('d', d); if (line.gradient) for (const [name, value] of Object.entries(ends)) line.gradient.setAttribute(name, value); }
      const seen = Math.min(line.s, clamp(0, from.s, 1), clamp(0, to.s, 1));
      line.element.style.opacity = seen === 1 ? '' : seen.toFixed(2);
    }
    const level = `${Math.round(zoom * 100)}%`;
    if (written.level !== level) { $('[data-zoom=level]').textContent = written.level = level; $('[data-zoom=level]').setAttribute('aria-label', `${level}, back to 100%`); }
    $('[data-zoom=out]').disabled = camera.smallest; $('[data-zoom=in]').disabled = camera.largest;
    $('.map-zoom').style.right = `${W - camera.room + 20}px`;
    if (camera.theirs) $('.map-hint').hidden = true;
    labelEdges();
  }
  const written = {};

  /** What asks the user outside the view says so at the edge where it is, one label for each edge. It goes by where
   * things and the view are heading, so that nothing flickers on the way. */
  function labelEdges() {
    const { room } = camera, away = { left: [], right: [], top: [], bottom: [] };
    for (const { key, name } of asking) {
      const place = places.get(key);
      if (!place) continue;
      const { x, y } = camera.heading({ x: place.tx, y: place.ty }), out = { left: 24 - x, right: x - room + 24, top: 24 - y, bottom: y - H + 24 };
      const edge = EDGES.reduce((most, one) => out[one] > out[most] ? one : most);
      if (out[edge] > 0) away[edge].push({ key, name, x, y });
    }
    for (const edge of EDGES) {
      const label = $(`[data-edge=${edge}]`), all = away[edge];
      label.hidden = !all.length;
      if (!all.length) continue;
      const text = all.length > 1 ? `${all.length} waiting for you` : all[0].name, words = label.lastElementChild;
      if (words.textContent !== text) { words.textContent = text; label.setAttribute('aria-label', `${text}, outside the view. Go there`); }
      const middle = (axis) => all.reduce((sum, one) => sum + one[axis], 0) / all.length, wide = label.offsetWidth, high = label.offsetHeight;
      const x = edge === 'left' ? 16 : edge === 'right' ? room - wide - 16 : clamp(16, middle('x') - wide / 2, room - wide - (edge === 'bottom' ? 290 : 16));
      const y = edge === 'top' ? 16 : edge === 'bottom' ? H - high - 16 : clamp(70, middle('y') - high / 2, H - high - 76);
      label.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
      label.firstElementChild.style.rotate = `${Math.atan2(middle('y') - y - high / 2, middle('x') - x - wide / 2).toFixed(2)}rad`;
      label.goTo = all.map(({ key }) => key);
    }
  }
  function goTo(keys) {
    const spots = keys.map((key) => places.get(key)).filter(Boolean), middle = (axis) => { const all = spots.map((spot) => spot[axis]); return (Math.min(...all) + Math.max(...all)) / 2; };
    if (!spots.length) return;
    camera.goTo({ x: middle('tx'), y: middle('ty') });
    wake();
    spots[0].element?.focus({ preventScroll: true });
  }

  // ---- The hand on it
  let hand = null, dragged = false, tabbed = false; // `hand`: a press, once it moved a drag, or two fingers
  const fingers = new Map(), onControl = (event) => event.target.closest('.map-zoom, .edge-label');
  const pointAt = ({ clientX, clientY }) => { const box = root.getBoundingClientRect(); return { x: clientX - box.left, y: clientY - box.top }; };
  const spread = () => { const [a, b] = [...fingers.values()]; return { far: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const on = {
    pointerdown(event) {
      tabbed = dragged = false;
      if (onControl(event) || event.button > 1) return;
      if (event.button === 1) event.preventDefault();
      const point = pointAt(event);
      fingers.set(event.pointerId, point);
      camera.grab();
      if (fingers.size === 2) {
        const { far, x, y } = spread();
        hand = { pinch: far, zoom: camera.zoom, on: camera.under(x, y) };
        for (const id of fingers.keys()) root.setPointerCapture(id);
        dragged = true;
      } else hand = { start: point, point, time: event.timeStamp, vx: 0, vy: 0, moved: false };
    },
    pointermove(event) {
      if (!hand || !fingers.has(event.pointerId)) return;
      if (!event.buttons) return release(event); // it ended where nobody told the page
      const point = pointAt(event);
      fingers.set(event.pointerId, point);
      if (hand.pinch) {
        const { far, x, y } = spread();
        camera.pinch(hand.zoom * far / hand.pinch, x, y, hand.on);
        return wake();
      }
      // A press that hardly moves still opens what it is on.
      if (!hand.moved) {
        if (Math.hypot(point.x - hand.start.x, point.y - hand.start.y) < DRAG) return;
        hand.moved = dragged = true;
        root.setPointerCapture(event.pointerId);
        root.classList.add('dragging');
      }
      const span = Math.max(1, event.timeStamp - hand.time) / 1000, dx = point.x - hand.point.x, dy = point.y - hand.point.y;
      camera.dragBy(dx, dy);
      Object.assign(hand, { point, time: event.timeStamp, vx: hand.vx * .6 + dx / span * .4, vy: hand.vy * .6 + dy / span * .4 });
      wake();
    },
    click(event) {
      if (dragged && event.detail) { dragged = false; event.stopPropagation(); event.preventDefault(); return; }
      const zoom = event.target.closest('[data-zoom]')?.dataset.zoom, label = event.target.closest('.edge-label');
      if (zoom === 'all') showAll();
      else if (zoom === 'level') camera.zoomTo(1);
      else if (zoom) camera.zoomBy(zoom === 'in' ? STEP : 1 / STEP);
      else if (label) goTo(label.goTo);
      else if (event.target === root || event.target.localName === 'svg') onBackground();
      wake();
    },
    keydown(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key] ?? [];
      if (dx !== undefined) {
        const here = places.get(event.target.closest('[data-place]')?.dataset.place);
        if (!here) camera.shift(dx * 110, dy * 110);
        else {
          const next = nextTo(here, dx, dy);
          if (next) { next.element.focus({ preventScroll: true }); camera.keepInSight(inSight([next.key]), { forUser: true }); }
        }
      } else if (event.key === '+' || event.key === '=') camera.zoomBy(STEP);
      else if (event.key === '-') camera.zoomBy(1 / STEP);
      else if (event.key === '0') showAll();
      else return;
      wake();
      event.preventDefault();
    },
    /** Tab can reach what is outside the view. */
    focusin(event) {
      if (!tabbed) return;
      const key = event.target.closest('[data-place]')?.dataset.place, line = lines.get(event.target.closest('[data-line]')?.dataset.line);
      if (key === undefined) return;
      camera.keepInSight(inSight(line ? [line.from, line.to] : [key]), { forUser: true });
      wake();
    },
  };
  function release(event) {
    if (!fingers.delete(event.pointerId) || !hand) return;
    const runs = hand.moved && event.type === 'pointerup' && event.timeStamp - hand.time < 60;
    camera.letGo(runs ? hand.vx : 0, runs ? hand.vy : 0);
    hand = null;
    root.classList.remove('dragging');
    wake();
  }
  /** The nearest place in a direction. */
  function nextTo(from, dx, dy) {
    let best = null, least = Infinity;
    for (const place of places.values()) {
      if (place === from || place.leaving || place.spot.home || !place.element) continue;
      const x = place.tx - from.tx, y = place.ty - from.ty, ahead = x * dx + y * dy, far = ahead + 2 * (Math.abs(x * dy) + Math.abs(y * dx));
      if (ahead > 4 && far < least) { best = place; least = far; }
    }
    return best;
  }
  const noteTab = (event) => { tabbed = event.key === 'Tab'; };
  document.addEventListener('keydown', noteTab, true);
  const { click, ...plain } = on;
  for (const [name, listener] of Object.entries(plain)) root.addEventListener(name, listener);
  // A press may end outside the map before it is a drag. A touch gives up what it was on when the map takes it over.
  const ends = ['pointerup', 'pointercancel'], lost = (event) => { if (event.target === root) release(event); };
  for (const name of ends) window.addEventListener(name, release);
  root.addEventListener('lostpointercapture', lost);
  root.addEventListener('click', click, true); // before a session opens
  const stopZoom = onZoomGestures(root, {
    zoomBy: (factor, clientX, clientY) => { const { x, y } = pointAt({ clientX, clientY }); camera.zoomBy(factor, x, y); wake(); },
    panBy: (dx) => { camera.dragBy(-dx, 0); camera.letGo(); wake(); },
  });
  if (kept?.used) $('.map-hint').hidden = true;

  return { show, end() {
    kept = { ...camera.state(), used: $('.map-hint').hidden };
    cancelAnimationFrame(running);
    document.removeEventListener('keydown', noteTab, true);
    for (const name of ends) window.removeEventListener(name, release);
    stopZoom();
  } };
}
