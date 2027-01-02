// A project in the hand on a computer: from the bar or its list to the map, or from the map to the bar. It knows the
// gesture, what it is over and where it would stand, and no rule about a project: what stays says the server's `stays`.
// What a drop does is graph.js's. The map's own hand (graph-map.js) leaves a press on a project to this one.
import { html } from './ui.js';

export const DRAG = 5; // px before a press becomes a drag
const CHIP = 19; // px from the chip's corner to its ring, which the pointer holds

/**
 * Listens on the canvas `root` and the bar beside it. While nobody can say who holds a role (`incomplete`) it takes nothing. `carry.current` is what graph.js says now: `{graph, foot, set(carried),
 * preview(project, side, above), drop({key, name, up, side, above, x, y})}`. `set` hears what is in the hand, for `Ghost` and the bar, or null:
 * `{key, name, up, why, over, ghost}`; `up`: it came from the bar; `why`: it stays where it is; `over`: a drop here moves it.
 * `view`: the camera's `heading(point)`, `room()`, px beside an open panel, and `scale()`, of a ring.
 * `takes(event)`: whether a press is on a project, so that the map does not move with it. `cancel()` puts back what is in
 * the hand and says which pointer it was and where, `{id, x, y}`, and `update()` follows a new reading.
 */
export function carrying(root, carry, { heading, room, scale }) {
  const space = root.parentElement;
  let held = null, dragged = false;
  const itemOf = (event) => event.button || !event.isPrimary || carry.current.graph.incomplete ? null : event.target.closest('.graph-rest :is(button[data-place], [data-pull]), .graph-map > .hub[data-place]');
  const projectOf = ({ key, up }) => !carry.current.graph.incomplete && (up ? carry.current.graph.quiet : carry.current.graph.projects).find((project) => project.key === key);

  function press(event) {
    dragged = false;
    const item = itemOf(event);
    if (held || !item) return;
    const own = { key: item.dataset.place ?? item.dataset.pull, up: !!item.closest('.graph-rest') };
    // A finger that goes up or down in a list that scrolls scrolls it.
    if (projectOf(own)) held = { ...own, sideways: event.pointerType === 'touch' && !!item.closest('.scrolls'), id: event.pointerId, x: event.clientX, y: event.clientY };
  }
  function lift() {
    dragged = held.moved = true;
    space.setPointerCapture(held.id);
    space.classList.add('carrying');
    held.chip = document.createElement('div');
    held.chip.className = 'carry-chip';
    document.body.append(held.chip);
  }
  function move(event) {
    if (!held || event.pointerId !== held.id) return;
    if (!event.buttons) return cancel(); // it ended where nobody told the page
    const { clientX: x, clientY: y } = event;
    if (!held.moved) {
      const dx = Math.abs(x - held.x), dy = Math.abs(y - held.y);
      if (Math.hypot(dx, dy) < DRAG) return;
      if (held.sideways && dy >= dx) { held = null; return; }
      lift();
    }
    held.at = { x, y };
    look();
  }
  /** What is under the pointer now, told to graph.js when it changed. */
  function look() {
    const { key, up, chip, at: { x, y } } = held, project = projectOf(held), why = up ? undefined : project.stays, box = space.getBoundingClientRect();
    chip.style.translate = `${x - CHIP}px ${y - CHIP}px`;
    const inside = x > box.left && x < box.left + room() && y > box.top && y < box.bottom, low = inside && y >= box.bottom - carry.current.foot;
    const you = heading({ x: 0, y: 0 }), side = x - box.left < you.x ? -1 : 1, above = y - box.top < you.y, over = up ? inside && !low : low && !why;
    const now = [carry.current.graph, project.name, why, over, side, above, you.x, you.y, scale()];
    if (now.every((one, index) => one === held.now?.[index])) return;
    Object.assign(held, { now, over, side, above });
    chip.replaceChildren(document.createElement('i'), project.name);
    if (why) { const words = document.createElement('small'); words.textContent = `stays here: ${why}`; chip.append(words); }
    let ghost;
    if (up && over) {
      const { ring, sessions } = carry.current.preview(project, side, above);
      ghost = { ring: heading(ring), words: ring.words, above: ring.y <= 0, sessions: sessions.map(heading), scale: scale() };
    }
    carry.current.set({ key, name: project.name, up, why, over, ghost });
    // Where it came from stands back, with its sessions.
    const own = new Set([key, ...up ? [] : project.sessions.map((session) => session.key)]);
    for (const place of space.querySelectorAll('[data-place]')) place.toggleAttribute('data-carried', own.has(place.dataset.place));
  }
  /** Lets go of it: what moved and where, or nothing when it goes back. */
  function letGo(back) {
    const was = held;
    held = null;
    if (!was?.moved) return;
    space.classList.remove('carrying');
    for (const place of space.querySelectorAll('[data-carried]')) place.removeAttribute('data-carried');
    if (space.hasPointerCapture(was.id)) space.releasePointerCapture(was.id);
    carry.current.set(null);
    if (!back && was.over) { was.chip.remove(); return was; }
    was.chip.classList.add('back');
    was.chip.style.translate = `${was.x - CHIP}px ${was.y - CHIP}px`;
    setTimeout(() => was.chip.remove(), 200);
  }
  const cancel = () => { const was = held; letGo(true); return was && { id: was.id, ...was.at }; };
  const on = {
    pointermove: move,
    pointerup(event) {
      if (event.pointerId !== held?.id) return;
      const moved = letGo();
      if (moved) { const { key, up, side, above, at } = moved; carry.current.drop({ key, up, side, above, ...at }); }
    },
    pointercancel(event) { if (event.pointerId === held?.id) cancel(); },
  };
  // The press that a drag began with opens nothing.
  const click = (event) => { if (dragged && event.detail) { dragged = false; event.stopPropagation(); event.preventDefault(); } };
  const key = (event) => { if (event.key === 'Escape' && held?.moved) { event.stopPropagation(); event.preventDefault(); cancel(); } };
  const lost = (event) => { if (event.target === space && event.pointerId === held?.id) cancel(); };
  space.addEventListener('pointerdown', press);
  space.addEventListener('lostpointercapture', lost);
  space.addEventListener('click', click, true);
  document.addEventListener('keydown', key, true);
  window.addEventListener('blur', cancel);
  for (const [name, listener] of Object.entries(on)) window.addEventListener(name, listener);
  return { takes: (event) => !!itemOf(event), cancel,
    update() { if (held && !projectOf(held)) cancel(); else if (held?.moved) look(); },
    end() {
      cancel();
      space.removeEventListener('pointerdown', press);
      space.removeEventListener('lostpointercapture', lost);
      space.removeEventListener('click', click, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', cancel);
      for (const [name, listener] of Object.entries(on)) window.removeEventListener(name, listener);
    } };
}

/** Where a project from the bar will stand, with its sessions. */
export function Ghost({ carried }) {
  if (!carried?.ghost) return '';
  const { ring, words, above, sessions, scale } = carried.ghost;
  const spot = ({ x, y }, size, small) => html`<span class="spot ${small}" style=${{ left: `${x}px`, top: `${y}px`, width: `${size * scale}px`, height: `${size * scale}px` }}></span>`;
  return html`<div class="carry-ghost" aria-hidden="true">${spot(ring, 24, '')}${sessions.map((session) => spot(session, 14, 'small'))}
    <span class="says" style=${{ left: `${ring.x - words * 12}px`, top: `${ring.y + (above ? -46 : 22)}px`, transform: words < 0 ? 'translateX(-100%)' : undefined }}>${carried.name} will stand here</span></div>`;
}
