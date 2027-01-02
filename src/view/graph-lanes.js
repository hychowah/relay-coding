// The graph on a phone: upright lanes that scroll as a page does. Where everything belongs comes from graph-layout.js and
// how it gets there from graph-motion.js; here is only the view of it, which is the layout as it is.
import { html, useLayoutEffect, useRef } from './ui.js';
import { laneCurve } from './graph-layout.js';
import { createMotion, point, standing } from './graph-motion.js';

/** The canvas of the lanes, for what `lanesOf` answers. `lines` and `children` as for the map (graph-map.js), and `sure` as
 * for the movement, and `target` as for the map. While the user has scrolled down, what they look at stays where it is when something above it changes. */
export function GraphLanes({ at, width, height, lines, sure, target, children }) {
  const root = useRef(null), scene = useRef(null);
  const before = scene.current && standing(root.current);
  useLayoutEffect(() => {
    scene.current = sceneIn(root.current);
    return () => { scene.current.end(); scene.current = null; };
  }, []);
  useLayoutEffect(() => { scene.current.show({ at, width, lines, sure, target }, before ?? standing(root.current)); });
  return html`<div class="graph-canvas graph-lanes" ref=${root} style=${{ width: `${width}px`, height: `${height}px` }}>
    ${children}<svg class="leaving" width=${width} height=${height}></svg><div class="leaving" inert></div></div>`;
}

function sceneIn(root) {
  const motion = createMotion(root, { onScreen: ({ x, y }) => ({ x, y }), under: (x, y) => ({ x, y }), radius: ({ session }) => session ? 12 : 16, curve: laneCurve, step: () => false, drawn() {} });
  const { places } = motion, scroller = root.parentElement;
  // Where the user has scrolled to. A canvas that has just become shorter already holds the scroller itself further up.
  let width = 0, top = scroller.scrollTop;
  const scrolled = () => { top = scroller.scrollTop; };
  scroller.addEventListener('scroll', scrolled, { passive: true });
  return { end() { motion.end(); scroller.removeEventListener('scroll', scrolled); }, show(next, before) {
    const now = next.width !== width;
    width = next.width;
    // The highest one they see, and where it goes.
    const seen = now || top <= 0 ? undefined : [...places.values()].filter(({ key, y, spot, leaving }) => !spot.you && !leaving && next.at.has(key) && y >= top).sort((a, b) => a.y - b.y)[0];
    motion.show({ ...next, now }, before, () => {
      if (!seen) return;
      scroller.scrollTop = top + seen.ty - seen.y;
      const moved = scroller.scrollTop - top;
      for (const place of places.values()) if (!place.spot.you) place.y += moved;
      scrolled();
    });
    const to = !next.target?.reached && places.get(next.target?.key);
    if (to && !to.leaving) {
      next.target.reached = true;
      scroller.scrollTop = to.ty - scroller.clientHeight / 2;
      to.element.focus({ preventScroll: true });
      point(to.element);
    }
  } };
}
