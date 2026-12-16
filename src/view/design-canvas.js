// Only the screen owns pointer positions, notes and destinations. A frame resolves
// a point to a text reference. Only a user's Add to draft passes it to the composer.
import { createContext, useContext, useMemo } from './preact.js';
import { html, pathOf, useLayoutEffect, useRef, useState } from './ui.js';
import { useHoldReload } from './refresh.js';
import { uuid } from './drafts.js';

export const DesignSessions = createContext(null);
const devices = [
  { name: 'Desktop', width: 1440, height: 900 },
  { name: 'Phone', width: 390, height: 844 },
];

const icons = {
  palette: 'M12 3a9 9 0 0 0 0 18c2 0 2.5-1.1 2-2.6-.6-2 .4-3.1 2.4-3.1H18c2 0 3-1.5 3-3.5C21 6.8 17 3 12 3ZM7 12h.5M9 8h.5M13 7h.5M17 10h.5',
  desktop: 'M3 4h18v13H3zM12 17v3m-4 0h8',
  phone: 'M8 2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2V4q0-2 2-2Zm3 17h2',
  shrink: 'M4 10h6V4m0 6-7-7m17 11h-6v6m0-6 7 7',
  pointer: 'M4 3l16 10-7 1-4 7z',
  hand: 'M7 13V6a1.6 1.6 0 0 1 3.2 0v5-7.5a1.6 1.6 0 0 1 3.2 0V11 5a1.6 1.6 0 0 1 3.2 0v7-4a1.6 1.6 0 0 1 3.2 0v6c0 5-3 8-7 8-3 0-5-1-7-4l-3-5c-1-2 1-3 2.5-1.5L7 13Z',
  comment: 'M4 20v-12a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H8l-4 3Z M8 9h8m-8 4h5',
  close: 'M6 6l12 12M18 6 6 18',
};
export const CanvasIcon = ({ name }) => html`<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"
  fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d=${icons[name]} /></svg>`;

// The overlay handles selection instead of activating a control inside the mockup.
// Keep just the latest pending click across both boards and project it into CSS pixels.
function Viewport({ device, scale, preview, tool, selected, choose, pending, locked }) {
  const { name, width, height } = device;
  const picking = tool === 'comment';
  const frame = useRef(null);
  const key = useMemo(uuid, []);
  const frameProps = useMemo(() => preview.canvasFrame(key), [preview]);
  const post = (data) => frame.current?.contentWindow?.postMessage({ type: 'canvas-mode', ...data }, '*');
  const sync = () => {
    if (preview.selectable) post({ picking, selected: !!selected });
  };
  function point(event, pick) {
    if (locked || (pick && !event.isTrusted)) return;
    const rect = frame.current.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    const request = pick ? uuid() : null;
    if (pick) pending.current = { key, request, x, y };
    post({ x: x * width, y: y * height, request });
  }
  useLayoutEffect(() => {
    sync();
    if (!picking || !preview.selectable) return;
    const receive = (event) => {
      const click = pending.current;
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null' || event.data?.key !== key
        || click?.key !== key || event.data.request !== click.request) return;
      pending.current = null;
      const { selector, label } = event.data;
      const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
      if (typeof selector !== 'string' || !selector.trim() || selector.length > 600 || unsafe.test(selector)
        || typeof label !== 'string' || label.length > 100) {
        post({ picking, selected: false });
        return choose({ unavailable: true });
      }
      choose({ device, selector, label: label.replace(unsafe, ' ').trim(), ...click });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [picking, selected]);
  return html`<section class="canvas-board" style=${{ width: width * scale + 'px' }}>
    <header><${CanvasIcon} name=${name.toLowerCase()} />${name} <span>${width} × ${height}</span></header>
    <div class="canvas-screen" style=${{ height: height * scale + 'px' }}>
      <div class="canvas-content"><iframe ref=${frame} inert=${tool !== 'pointer'} title=${name + ' design'} ...${frameProps} referrerpolicy="no-referrer"
        onLoad=${sync} width=${width} height=${height} style=${{ transform: `scale(${scale})` }}></iframe></div>
      ${picking && html`<div class="canvas-hit" onPointerMove=${(e) => point(e, false)}
        onPointerLeave=${() => post({ leave: true })} onClick=${(e) => point(e, true)} />`}
      ${selected && html`<span class="canvas-pin" style=${{ left: selected.x * 100 + '%', top: selected.y * 100 + '%' }}>
        <${CanvasIcon} name="comment" /></span>`}
    </div>
  </section>`;
}

// Anchor to the screen's own pin. Keep the editor reachable even if the pin
// scrolls out of view. On small screens CSS docks the editor below the boards.
function CommentCard({ selection, file, area, note, setNote, cancel, close }) {
  const { destinations, opened, open, ready, error, append } = useContext(DesignSessions);
  const [target, setTarget] = useState('');
  const card = useRef(null), field = useRef(null);
  const { device, selector, label } = selection;
  useLayoutEffect(() => {
    const stage = area.current, panel = card.current, pin = stage.querySelector('.canvas-pin');
    function position() {
      const point = pin.getBoundingClientRect(), bounds = stage.getBoundingClientRect();
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const x = point.right + w + 24 < bounds.right ? point.right + 12 : point.left - w - 12;
      panel.style.setProperty('--x', Math.max(12, Math.min(x, bounds.right - w - 12)) + 'px');
      panel.style.setProperty('--y', Math.max(bounds.top + 8, Math.min(point.top - 9, bounds.bottom - h - 8)) + 'px');
    }
    const observer = new ResizeObserver(position);
    for (const element of [stage, panel, pin.parentElement]) observer.observe(element);
    stage.addEventListener('scroll', position);
    position();
    field.current.focus({ preventScroll: true });
    return () => { observer.disconnect(); stage.removeEventListener('scroll', position); };
  }, []);
  const available = destinations.some((row) => pathOf(row) === target);
  const activate = (path) => {
    const row = destinations.find((row) => pathOf(row) === path);
    setTarget(path);
    if (row && path !== opened) open(row.conversation);
  };
  const add = () => {
    const reference = `Design element in ${JSON.stringify(file)} · ${device.name} (${device.width} × ${device.height}px)\n`
      + `Selector: ${JSON.stringify(selector)}` + (label ? `\nLabel: ${JSON.stringify(label)}` : '') + '\nRequested change: ' + note;
    if (append(target, reference)) close();
  };
  return html`<section ref=${card} class="canvas-comment" aria-label="Element comment">
    <header><${CanvasIcon} name="comment" /><details class="canvas-element">
      <summary title="Show selector"><strong>${device.name}${label && ' · ' + label}</strong></summary>
      <code>${selector}</code></details>
      <button type="button" aria-label="Cancel comment" title="Cancel comment" onClick=${cancel}><${CanvasIcon} name="close" /></button>
    </header>
    <textarea ref=${field} aria-label="Comment" placeholder="What should change here?" rows="3"
      value=${note} onInput=${(event) => setNote(event.target.value)} />
    ${destinations.length ? html`<div class="canvas-actions">
      <select aria-label="Destination session" value=${available ? target : ''}
        onChange=${(event) => activate(event.target.value)}>
        <option value="" disabled>Choose a session</option>
        ${destinations.map((row) => html`<option value=${pathOf(row)}>${row.agentName} · ${row.title} · ${row.conversation.id.slice(0, 8)}</option>`)}
      </select>
      <button type="button" class="primary" disabled=${!note.trim() || !available || target !== opened || !ready} onClick=${add}>Add to draft</button>
      </div>
      ${available && (!ready || target !== opened) && html`<small role="status">${error || 'Waiting for the selected session’s composer.'}</small>`}`
      : html`<span class="quiet">Open a session in this worktree to request changes.</span>`}
  </section>`;
}

// The keyed body drops both frames and their selection on refresh. Keep only
// the user's own words so a new revision must be picked and addressed again.
export function DesignCanvas({ file, preview, status, initialTool, close }) {
  const dialog = useRef(null);
  const [note, setNote] = useState('');
  useHoldReload(!!note);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  return html`<dialog class="design-canvas" aria-label="Design canvas" ref=${dialog} onCancel=${!preview ? close : undefined}>
    <header class="canvas-toolbar">
      <${CanvasIcon} name="palette" /><strong title=${file}>${file?.split('/').pop() || 'Saved version'}</strong>
      <button type="button" onClick=${close}><${CanvasIcon} name="shrink" />Close canvas</button>
    </header>
    ${!preview ? html`<div class="canvas-unavailable" role="status">${status}
      ${note && html`<p>Your comment is here while the preview is unavailable.</p><textarea aria-label="Comment" readOnly value=${note} />`}</div>`
      : html`<${CanvasBody} key=${preview.revision} ...${{ file, preview, initialTool, close, dialog, note, setNote }} />`}
  </dialog>`;
}

function CanvasBody({ file, preview, initialTool, close, dialog, note, setNote }) {
  const area = useRef(null), pending = useRef(null), drag = useRef(null);
  const [fit, setFit] = useState(0.5), [zoom, setZoom] = useState(null);
  const [tool, setTool] = useState(preview.selectable ? (note ? 'comment' : initialTool) : 'pointer'), [selection, choose] = useState(null);
  const picking = preview.selectable && tool === 'comment';
  const editing = !!selection?.device;
  const locked = editing && !!note;
  const clearPick = () => { pending.current = null; choose(null); };
  const cancel = () => { clearPick(); setNote(''); };
  const mode = (next) => { clearPick(); setTool(next); };
  useLayoutEffect(() => {
    const node = dialog.current;
    const escape = (event) => {
      event.preventDefault();
      if (selection || note) cancel();
      else if (tool !== 'pointer') mode('pointer');
      else close();
    };
    node.addEventListener('cancel', escape);
    return () => node.removeEventListener('cancel', escape);
  }, [selection, note, tool]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      setFit(Math.max(.12, Math.min(1, (width - 48) / (width > 1100 ? 2150 : 1930), (height - 70) / 900)));
    });
    observer.observe(area.current);
    return () => observer.disconnect();
  }, []);
  const scale = zoom ?? fit;
  const pan = (event) => {
    if (tool !== 'hand' || event.button !== 0 || !event.isPrimary) return;
    const el = area.current;
    el.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX + el.scrollLeft, y: event.clientY + el.scrollTop };
  };
  const move = (event) => {
    if (!drag.current || !area.current.hasPointerCapture(event.pointerId)) return;
    area.current.scrollTo(drag.current.x - event.clientX, drag.current.y - event.clientY);
  };
  const tools = [['pointer', 'Interact'], ['hand', 'Pan']];
  if (preview.selectable) tools.push(['comment', 'Comment']);
  return html`<div class="canvas-area" ref=${area} data-tool=${tool} onPointerDown=${pan} onPointerMove=${move}
    onLostPointerCapture=${() => { drag.current = null; }}>
    <div class="canvas-pair">
      ${devices.map((device) => html`<${Viewport} key=${device.name} ...${{ device, scale, preview, tool, choose, pending, locked }}
        selected=${selection?.device === device ? selection : null} />`)}
    </div>
  </div>
  <div class="canvas-controls">
    <span role="status">${selection?.unavailable ? 'No unique selector for this element. Try a nearby element.' :
      !preview.selectable ? 'Compare only · Open a working file without noscript to comment.' :
      note && !editing ? 'Design changed. Use Comment to pick again and keep your note.' :
      picking && !editing ? 'Click an element to comment' : tool === 'hand' ? 'Drag to move around the canvas' : ''}</span>
    <div class="canvas-dock" role="group" aria-label="Canvas tools">
      ${tools.map(([id, name]) => html`<button type="button" title=${name} aria-label=${name}
        aria-pressed=${tool === id} disabled=${locked && tool !== id} onClick=${() => { if (tool !== id) mode(id); }}>
        <${CanvasIcon} name=${id} />${id === 'comment' && name}</button>`)}
      <div role="group" aria-label="Canvas zoom">
        <button type="button" aria-label="Zoom out" disabled=${scale <= .12} onClick=${() => setZoom(Math.max(.12, scale - .1))}>−</button>
        <button type="button" title="Fit both screens" aria-label="Fit both screens" onClick=${() => setZoom(null)}>${Math.round(scale * 100)}%</button>
        <button type="button" aria-label="Zoom in" disabled=${scale >= 1.5} onClick=${() => setZoom(Math.min(1.5, scale + .1))}>+</button>
      </div>
    </div>
  </div>
  ${editing && html`<${CommentCard} key=${selection.request} ...${{ selection, file, area, note, setNote, cancel, close }} />`}`;
}
