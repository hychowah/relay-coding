// Sheets to read and zoom: a PDF's pages or one picture. The scroll is the browser's own; two fingers, a trackpad's
// pinch, Ctrl with the wheel and the buttons zoom. Relay's frame offers no zoom of its own on a phone.
import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from './preact.js';
import { onZoomGestures } from './zoom-gestures.js';

const MIN_ZOOM = .5, MAX_ZOOM = 8, STEP = 1.25, MARGIN = 12; // zoom 1 shows the whole width, and never enlarges
const PIXELS = 16_000_000, LONGEST = 16_384; // a larger canvas, or one longer on a side, fails in some browsers
const SETTLED = 150; // ms without a zoom before the sheets are drawn sharp again

/**
 * `sheets`: {width, height} in CSS pixels at full size, with `src` for a picture, or `draw(canvas, scale)`, which answers
 * {done, cancel}, and `free()`, called once it is far from the view. Only the sheets near the visible ones hold a canvas, so a long PDF does not fill a phone's memory.
 */
export function Pages({ sheets, name }) {
  const area = useRef(null), anchor = useRef(null);
  const [fit, setFit] = useState(0), [zoom, setZoom] = useState(1), [at, setAt] = useState(0);
  const widest = useMemo(() => Math.max(...sheets.map((sheet) => sheet.width)), [sheets]);
  const scale = fit * zoom, now = useRef({});
  now.current = { scale, zoom, fit };
  const boxes = () => Array.from(area.current.querySelectorAll('.sheet'), (sheet) => sheet.getBoundingClientRect());

  // The point of a sheet under the fingers stays there: remembered before the zoom, scrolled back to after it.
  const under = (x, y) => {
    const all = boxes(), index = Math.max(0, all.findLastIndex((box) => box.top <= y));
    return { index, left: (x - all[index].left) / now.current.scale, top: (y - all[index].top) / now.current.scale };
  };
  const place = (next, point, x, y) => {
    anchor.current = { point, x, y };
    const value = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (value === now.current.zoom) settle();
    else setZoom(value);
  };
  const settle = () => {
    if (!anchor.current) return;
    const { point, x, y } = anchor.current, box = boxes()[point.index];
    anchor.current = null;
    area.current.scrollBy(box.left + point.left * now.current.scale - x, box.top + point.top * now.current.scale - y);
  };
  useLayoutEffect(settle, [scale]);
  const zoomAt = (next, x, y) => place(next, under(x, y), x, y);
  const step = (next) => {
    const box = area.current.getBoundingClientRect();
    zoomAt(next, box.left + box.width / 2, box.top + box.height / 2);
  };

  useLayoutEffect(() => {
    const el = area.current;
    const measure = () => {
      const next = Math.min(1, (el.clientWidth - 2 * MARGIN) / widest);
      if (!el.clientWidth || next === now.current.fit) return;
      // Turning a phone keeps the page being read: its point at the top of the view stays there.
      if (now.current.fit) {
        const box = el.getBoundingClientRect();
        anchor.current ??= { point: under(box.left, box.top), x: box.left, y: box.top };
      }
      setFit(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [widest]);
  useLayoutEffect(() => {
    const el = area.current;
    // Touches, not pointers as on the canvas and the graph: one finger keeps the browser's own scroll, which ends a pointer.
    let pinch = null;
    const spread = ([a, b]) => ({ distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
    const touch = (event) => {
      if (event.touches.length !== 2) { pinch = null; return; }
      if (event.cancelable) event.preventDefault();
      const { distance, x, y } = spread(event.touches);
      pinch ??= { distance, zoom: now.current.zoom, point: under(x, y) };
      place(pinch.zoom * distance / pinch.distance, pinch.point, x, y);
    };
    const kinds = ['touchstart', 'touchmove', 'touchend', 'touchcancel'];
    for (const kind of kinds) el.addEventListener(kind, touch, { passive: false });
    const release = onZoomGestures(el, { zoomBy: (factor, x, y) => { if (!pinch) zoomAt(now.current.zoom * factor, x, y); } });
    return () => { release(); for (const kind of kinds) el.removeEventListener(kind, touch); };
  }, []);
  const onScroll = () => {
    const box = area.current.getBoundingClientRect(), middle = box.top + box.height / 2;
    setAt(Math.max(0, boxes().findLastIndex((sheet) => sheet.top <= middle)));
  };

  return html`<div class="pages">
    <div class="pages-area" ref=${area} tabindex="0" role="region" aria-label=${name} onScroll=${onScroll}>
      ${fit > 0 && sheets.map((sheet, index) => html`<${Sheet} key=${index} sheet=${sheet} scale=${scale} area=${area}
        name=${sheets.length > 1 ? `Page ${index + 1}` : name} />`)}
    </div>
    <div class="pages-tools">
      ${sheets.length > 1 && html`<span class="quiet">Page ${at + 1} of ${sheets.length}</span>`}
      <button type="button" aria-label="Zoom out" disabled=${zoom <= MIN_ZOOM} onClick=${() => step(zoom / STEP)}>−</button>
      <button type="button" disabled=${zoom === 1} onClick=${() => step(1)}>Fit</button>
      <button type="button" aria-label="Zoom in" disabled=${zoom >= MAX_ZOOM} onClick=${() => step(zoom * STEP)}>+</button>
    </div>
  </div>`;
}

// A canvas without a size gives its memory back at once. One only taken off the page keeps it until the browser collects it.
const release = (canvas) => { if (canvas) canvas.width = canvas.height = 0; };

function Sheet({ sheet, scale, area, name }) {
  const place = useRef(null), [near, setNear] = useState(false), [failed, setFailed] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1).isIntersecting), { root: area.current, rootMargin: '60% 0px' });
    observer.observe(place.current);
    return () => observer.disconnect();
  }, []);
  // A zoom stretches what is drawn, and the sharp drawing takes its place once it is whole.
  useEffect(() => {
    if (!sheet.draw || !near) return;
    let drawing = null, drawn = null, live = true;
    const timer = setTimeout(() => {
      const canvas = drawn = document.createElement('canvas');
      const sharp = Math.min(scale * devicePixelRatio, Math.sqrt(PIXELS / (sheet.width * sheet.height)), LONGEST / Math.max(sheet.width, sheet.height));
      canvas.width = Math.max(1, Math.floor(sheet.width * sharp));
      canvas.height = Math.max(1, Math.floor(sheet.height * sharp));
      drawing = sheet.draw(canvas, sharp);
      drawing.done.then(() => { if (live) { release(place.current.firstChild); place.current.replaceChildren(canvas); drawn = null; setFailed(false); } }, () => { if (live) setFailed(true); });
    }, place.current.firstChild ? SETTLED : 0);
    return () => { live = false; clearTimeout(timer); drawing?.cancel(); release(drawn); };
  }, [near, scale, sheet]);
  useEffect(() => { if (sheet.draw && !near) { release(place.current.firstChild); place.current.replaceChildren(); sheet.free(); } }, [near]);
  return html`<div class="sheet" style=${{ width: `${sheet.width * scale}px`, height: `${sheet.height * scale}px` }}>
    ${sheet.src ? html`<img ref=${place} src=${sheet.src} alt=${name} />` : html`<div ref=${place} class="sheet-drawing" role="img" aria-label=${name}></div>`}
    ${failed && html`<p class="error" role="status">${name} could not be drawn.</p>`}</div>`;
}
