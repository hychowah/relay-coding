// The view of the graph's map: what part of it shows, how large, and whose choice that is. No DOM; graph-map.js turns
// what the user does into these calls and draws through the view.
const MIN_ZOOM = .25, MAX_ZOOM = 2.4;
export const clamp = (low, value, high) => Math.max(low, Math.min(high, value));

/** One step of a spring: `strength` is how fast it goes, and with `damp` under 1 it runs a little past its end. */
export const spring = (value, speed, to, dt, strength, damp) => { const next = speed + (strength * strength * (to - value) - 2 * damp * strength * speed) * dt; return [value + next * dt, next]; };

/**
 * A view with one motion at a time: a new one ends the one before. Points without a unit are the map's own, `px` are
 * the screen's, from the map's top left corner. What the user does (`grab` to `showAll`, and `keepInSight` for them)
 * makes the view theirs: until `showAll`, `fit` then does nothing, and a panel that closes gives no old view back.
 * `last` is what `state()` said before; `still()` says that everything goes to its end at once.
 */
export function createCamera(last, still) {
  const cam = { x: 0, y: 0, zoom: 1, ...last?.aim, vx: 0, vy: 0, vzoom: 0 }, aim = { x: 0, y: 0, zoom: 1, ...last?.aim };
  // null, or a `kind`: 'go' to `aim`, 'around' a point that stays where it is, in the 'hand', or a 'glide' after it.
  let motion = null;
  let follow = last?.follow ?? true, before = null, touched = false; // the view when a panel opened, and whether the user moved it since
  let W = 0, H = 0, aside = 0, foot = 0;

  const taken = () => { follow = false; touched = true; };
  const stopHere = () => { Object.assign(aim, { x: cam.x, y: cam.y, zoom: cam.zoom }); cam.vx = cam.vy = cam.vzoom = 0; motion = null; };
  const arrive = () => { Object.assign(cam, aim, { vx: 0, vy: 0, vzoom: 0 }); motion = null; };
  const go = (view, now) => { Object.assign(aim, view); motion = { kind: 'go' }; if (now) arrive(); };
  const project = (view, { x, y }) => ({ x: (x - view.x) * view.zoom + W / 2, y: (y - view.y) * view.zoom + H / 2 });
  const under = (x, y) => ({ x: cam.x + (x - W / 2) / cam.zoom, y: cam.y + (y - H / 2) / cam.zoom });
  /** Puts the point `on` of the map at these px. */
  const hold = ({ x, y, on }) => { aim.x = cam.x = on.x - (x - W / 2) / cam.zoom; aim.y = cam.y = on.y - (y - H / 2) / cam.zoom; cam.vx = cam.vy = cam.vzoom = 0; };
  const room = () => W - aside >= 480 ? W - aside : W; // a panel that leaves less lies over the map

  const camera = {
    get zoom() { return cam.zoom; },
    /** Whether the view is the user's. */
    get theirs() { return !follow; },
    get smallest() { return aim.zoom <= MIN_ZOOM; },
    get largest() { return aim.zoom >= MAX_ZOOM; },
    /** px beside the panel. */
    get room() { return room(); },
    /** Where a point shows now, in px, and where it will. */
    onScreen: (point) => project(cam, point),
    heading: (point) => project(aim, point),
    under,

    // ---- What the user does
    /** A press: stops what glides. */
    grab() { if (motion?.kind === 'glide') stopHere(); },
    /** The map goes along with the hand, by px. */
    dragBy(dx, dy) { taken(); cam.x -= dx / cam.zoom; cam.y -= dy / cam.zoom; stopHere(); motion = { kind: 'hand' }; },
    /** Two fingers: `on`, the point that was `under` them at first, stays there. */
    pinch(zoom, x, y, on) { taken(); cam.zoom = aim.zoom = clamp(MIN_ZOOM, zoom, MAX_ZOOM); hold({ x, y, on }); motion = { kind: 'hand' }; },
    /** The hand lets go, with a speed in px a second when it was still moving. */
    letGo(vx = 0, vy = 0) { if (motion?.kind === 'hand') motion = (vx || vy) && !still() ? { kind: 'glide', vx: vx / cam.zoom, vy: vy / cam.zoom } : null; },
    /** Zooms while the point under these px, else the middle, stays there. */
    zoomTo(zoom, x = room() / 2, y = H / 2) { taken(); aim.zoom = clamp(MIN_ZOOM, zoom, MAX_ZOOM); motion = { kind: 'around', x, y, on: under(x, y) }; },
    zoomBy(factor, x, y) { camera.zoomTo(aim.zoom * factor, x, y); },
    shift(dx, dy) { taken(); go({ x: aim.x + dx / aim.zoom, y: aim.y + dy / aim.zoom }); },
    /** To a point, in the middle of the room there is, near enough to read. */
    goTo({ x, y }) { taken(); const zoom = clamp(.8, aim.zoom, 1.1); go({ x: x + (W - room()) / 2 / zoom, y: y + foot / 2 / zoom, zoom }); },
    /** Gives the view back, so that `fit` moves it again. */
    showAll() { touched = follow = true; before = null; },

    // ---- What happens by itself
    /** `covered`: px at the bottom that belong to something else, though the map goes on under it. */
    resize(width, height, covered = 0) { W = width; H = height; foot = covered; },
    /** Everything in view, unless the view is the user's. `side` is the px a name needs beside it. `ifNeeded`: only when
     * something would be outside, or everything much too small, and no panel is open. */
    fit({ left, right, top, bottom }, side, { now, ifNeeded } = {}) {
      if (!follow || (ifNeeded && aside)) return;
      const zoom = clamp(MIN_ZOOM, Math.min((room() - 2 * side) / (right - left), (H - foot - 135) / (bottom - top + 24)), 1.1);
      if (ifNeeded) {
        const start = project(aim, { x: left, y: top }), end = project(aim, { x: right, y: bottom });
        if (zoom < aim.zoom * 1.3 && start.x >= side - 12 && end.x <= W - side + 12 && start.y >= 34 && end.y <= H - foot - 74) return;
      }
      go({ x: (left + right) / 2 + (W - room()) / 2 / zoom, y: (top + bottom) / 2 + (16 + foot / 2) / zoom, zoom }, now);
    },
    /** Moves the view as little as it takes to show these places, the first above all: `[{x, y, left, right}]`, with the
     * px each needs on both sides. `forUser`: they asked for it, so a view that had to move is theirs. */
    keepInSight(spots, { now, forUser } = {}) {
      let { x, y } = aim;
      for (const spot of [...spots].reverse()) {
        const at = project({ x, y, zoom: aim.zoom }, spot), low = spot.left, high = room() - spot.right;
        x += (at.x - (low > high ? room() / 2 : clamp(low, at.x, high))) / aim.zoom;
        y += (at.y - clamp(70, at.y, Math.max(70, H - foot - 90))) / aim.zoom;
      }
      if (Math.hypot(x - aim.x, y - aim.y) * aim.zoom < .5) return;
      if (forUser) taken();
      go({ x, y }, now);
    },
    /** A panel covers `next` px at the right, 0 for none. The view makes room for `spots` when it opens or `again` says
     * that they changed, and goes back when it closes. */
    panel(next, spots, { again, now }) {
      const opens = next && !aside, closes = aside && !next;
      if (opens) { before = { x: aim.x, y: aim.y, zoom: aim.zoom }; touched = false; }
      aside = next;
      if (opens || (next && again)) camera.keepInSight(spots, { now });
      if (closes) { if (before && !touched) go(before); before = null; }
    },

    /** One step of `dt` seconds; whether the view still moves. */
    step(dt) {
      if (!motion || motion.kind === 'hand') return false;
      if (motion.kind === 'glide') {
        const slow = Math.exp(-dt * 5.5);
        cam.x -= motion.vx * dt; cam.y -= motion.vy * dt; motion.vx *= slow; motion.vy *= slow;
        Object.assign(aim, { x: cam.x, y: cam.y });
        if (still() || Math.hypot(motion.vx, motion.vy) * cam.zoom < 8) motion = null;
      } else if (motion.kind === 'around') {
        cam.zoom += (aim.zoom - cam.zoom) * (1 - Math.exp(-dt * 16));
        if (still() || Math.abs(cam.zoom - aim.zoom) < .0008) cam.zoom = aim.zoom;
        hold(motion);
        if (cam.zoom === aim.zoom) motion = null;
      } else {
        for (const [axis, speed] of [['x', 'vx'], ['y', 'vy'], ['zoom', 'vzoom']]) [cam[axis], cam[speed]] = spring(cam[axis], cam[speed], aim[axis], dt, 7.5, 1);
        if (still() || (Math.hypot(cam.x - aim.x, cam.y - aim.y) * cam.zoom < .2 && Math.abs(cam.zoom - aim.zoom) < .0008)) arrive();
      }
      return !!motion;
    },
    /** What to start from the next time the map shows. */
    state: () => ({ aim: before && !touched ? before : { x: aim.x, y: aim.y, zoom: aim.zoom }, follow }),
  };
  return camera;
}
