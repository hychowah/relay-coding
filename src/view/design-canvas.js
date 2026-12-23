// Only the screen owns pointer positions, notes and destinations. A frame resolves
// a point to a text reference. Only the user's Send passes it, with their note, to the chosen session.
import { createContext, useContext, useMemo } from './preact.js';
import { AgentMark, ago, html, pathOf, useLayoutEffect, useRef, useState } from './ui.js';
import { useHoldReload } from './refresh.js';
import { sendError, uuid } from './drafts.js';

export const DesignSessions = createContext(null);
const devices = [
  { name: 'Desktop', width: 1440, height: 900 },
  { name: 'Phone', width: 390, height: 844 },
];

// Characters that do not show, so the card would hide them from the user. Nothing sent from a design may carry one.
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const visible = (text) => JSON.stringify(text).replace(unsafe, (char) => `\\u{${char.codePointAt(0).toString(16)}}`);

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
function Viewport({ device, scale, preview, tool, selected, choose, pending, locked, onStill }) {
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
  const fromFrame = (event) => event.source === frame.current?.contentWindow && event.origin === 'null' && event.data?.key === key;
  // In place before the frame runs, because a file can start too much motion as it loads.
  useLayoutEffect(() => {
    const receive = (event) => { if (fromFrame(event) && event.data.still === true) onStill(); };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  useLayoutEffect(() => {
    sync();
    if (!picking || !preview.selectable) return;
    const receive = (event) => {
      const click = pending.current;
      if (!fromFrame(event) || click?.key !== key || event.data.request !== click.request) return;
      pending.current = null;
      // The user has started on the note, or sent it, since that click: the element they saw stays.
      if (locked) return post({ picking, selected: false });
      const { selector, label } = event.data;
      if (typeof selector !== 'string' || !selector.trim() || selector.length > 600 || selector.search(unsafe) >= 0
        || typeof label !== 'string' || label.length > 100) {
        post({ picking, selected: false });
        return choose({ unavailable: true });
      }
      choose({ device, selector, label: label.replace(unsafe, ' ').trim(), ...click });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [picking, selected, locked]);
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

const SEND_LABELS = { send: 'Send', queue: 'Queue', resume: 'Resume and send' };
const titleOf = (row) => row.title || 'Untitled session';

// Anchor to the screen's own pin. Keep the editor reachable even if the pin
// scrolls out of view. On small screens CSS docks the editor below the boards.
function CommentCard({ selection, file, area, note, edit, delivery, deliver, clearPick, cancel, close }) {
  const { destinations, opened, open, ready, kind, error, send, append } = useContext(DesignSessions);
  // The conversation already open in this worktree is the usual destination, so it starts chosen.
  // Sending still waits for the user's press.
  const [target, setTarget] = useState(() => destinations.some((row) => pathOf(row) === opened) ? opened : '');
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
  const chosen = destinations.find((row) => pathOf(row) === target), usable = chosen && ready && target === opened;
  const activate = (path) => {
    const row = destinations.find((row) => pathOf(row) === path);
    setTarget(path);
    if (row && path !== opened) open(row.conversation);
  };
  // The heading shows exactly what the message says before the note, open until the user folds it.
  const reference = `Design element in ${visible(file)} · ${device.name} (${device.width} × ${device.height}px)\n`
    + `Selector: ${JSON.stringify(selector)}` + (label ? `\nLabel: ${JSON.stringify(label)}` : '') + '\nRequested change:';
  const message = reference + ' ' + note;
  const submit = async () => {
    if (await deliver({ send, path: target, text: message, title: titleOf(chosen) })) clearPick();
  };
  // A failure belongs to the session it was sent to, not to one chosen since.
  const failure = delivery.path === target ? delivery.error : '';
  // A send under way makes the card inert, which drops the keyboard; a failed one hands it back.
  useLayoutEffect(() => { if (delivery.error) field.current.focus({ preventScroll: true }); }, [delivery.error]);
  return html`<section ref=${card} class="canvas-comment" aria-label="Element comment" inert=${delivery.sending}>
    <header><${CanvasIcon} name="comment" /><details class="canvas-element" open>
      <summary title="Sent with your comment"><strong>${device.name}${label && ' · ' + label}</strong></summary>
      <code>${reference}</code></details>
      <button type="button" aria-label="Cancel comment" title="Cancel comment" onClick=${cancel}><${CanvasIcon} name="close" /></button>
    </header>
    <textarea ref=${field} aria-label="Comment" placeholder="What should change here?" rows="3"
      value=${note} onInput=${(event) => edit(event.target.value)} />
    ${destinations.length ? html`<${Destination} destinations=${destinations} target=${chosen ? target : ''} activate=${activate} />
      ${failure && html`<p class="error" role="alert">${failure}</p>`}
      <div class="canvas-actions">
      ${failure && html`<button type="button" title="Put this comment in the session’s message box and open Chat" disabled=${!usable}
        onClick=${() => { if (append(target, message)) close(); }}>Add to draft</button>`}
      <button type="button" class="primary" aria-busy=${delivery.sending} disabled=${!note.trim() || !usable || delivery.sending} onClick=${submit}>${
        delivery.sending ? 'Sending…' : SEND_LABELS[usable ? kind : 'send']}</button>
      </div>
      ${chosen && !usable && html`<small role="status">${error || 'Waiting for the selected session to load.'}</small>`}`
      : html`<span class="quiet">Open a session in this worktree to request changes.</span>`}
  </section>`;
}

// A worktree can hold dozens of conversations. Show the few used most recently,
// and let typing narrow the rest by agent, title or id.
const SHOWN = 5;
const recency = (a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
function Destination({ destinations, target, activate }) {
  const [changing, setChanging] = useState(false);
  const [query, setQuery] = useState('');
  const search = useRef(null);
  // Change was the user's press, so the search takes the keyboard. The card's first draw leaves the comment focused.
  useLayoutEffect(() => { if (changing) search.current?.focus({ preventScroll: true }); }, [changing]);
  const chosen = destinations.find((row) => pathOf(row) === target);
  if (chosen && !changing) return html`<div class="canvas-destination" role="group" aria-label="Destination session">
    <span class="quiet">To</span><${AgentMark} agent=${chosen.conversation.agent} />
    <strong title=${`${chosen.agentName} · ${titleOf(chosen)} · ${chosen.conversation.id.slice(0, 8)}`}>${titleOf(chosen)}</strong>
    <button type="button" aria-label="Change session" onClick=${() => setChanging(true)}>Change</button>
  </div>`;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = destinations.filter((row) => {
    const text = `${row.agentName} ${titleOf(row)} ${row.conversation.id}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }).sort(recency);
  const choose = (row) => { setChanging(false); setQuery(''); activate(pathOf(row)); };
  return html`<div class="canvas-destination-list" role="group" aria-label="Destination session">
    <div class="canvas-destination-head"><span>Send to</span>
      ${chosen && html`<button type="button" onClick=${() => { setChanging(false); setQuery(''); }}>Cancel</button>`}</div>
    ${destinations.length > SHOWN && html`<input ref=${search} type="search" aria-label="Find a session" placeholder=${`Find among ${destinations.length} sessions`}
      value=${query} onInput=${(event) => setQuery(event.target.value)}
      onKeyDown=${(event) => { if (event.key === 'Enter' && matches.length) { event.preventDefault(); choose(matches[0]); } }} />`}
    <ul>${matches.slice(0, SHOWN).map((row) => html`<li key=${pathOf(row)}>
      <button type="button" aria-current=${pathOf(row) === target ? 'true' : undefined} onClick=${() => choose(row)}
        title=${`${row.agentName} · ${titleOf(row)} · ${row.conversation.id.slice(0, 8)}`}>
        <${AgentMark} agent=${row.conversation.agent} /><span class="title">${titleOf(row)}</span>
        ${pathOf(row) === target ? html`<small class="canvas-open-tag">Open</small>` : row.lastUsedAt && html`<small>${ago(row.lastUsedAt)}</small>`}
      </button></li>`)}</ul>
    ${!matches.length ? html`<small>No session matches.</small>`
      : matches.length > SHOWN && html`<small>${matches.length - SHOWN} more. Type to narrow.</small>`}
  </div>`;
}

const MIN_ZOOM = .12, MAX_ZOOM = 1.5;

// The wheel and a pinch zoom around the point under them: a mouse wheel, a trackpad pinch (a wheel with
// Ctrl, or Safari's gesture events) and two fingers on a touchscreen. The point stays where it was by
// scrolling the area once the new scale is drawn. A board in Interact mode keeps its own wheel.
function useCanvasGestures(area, scale, setZoom) {
  const current = useRef(scale), anchor = useRef(null);
  const touches = useMemo(() => new Map(), []), pinching = useRef(null);
  current.current = scale;
  // Anchor to the board nearest the point: its gaps and headers keep their size at every scale.
  const boards = () => [...area.current.querySelectorAll('.canvas-screen')].map((board) => board.getBoundingClientRect());
  function place(next, content, clientX, clientY) {
    const value = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    anchor.current = { ...content, clientX, clientY };
    if (value === current.current) settle();
    else setZoom(value);
  }
  function settle() {
    const point = anchor.current;
    anchor.current = null;
    const box = point && boards()[point.board];
    if (box) area.current.scrollBy(box.left + point.x * current.current - point.clientX, box.top + point.y * current.current - point.clientY);
  }
  const under = (clientX, clientY) => {
    const distance = (box) => Math.hypot(Math.max(box.left - clientX, 0, clientX - box.right), Math.max(box.top - clientY, 0, clientY - box.bottom));
    const all = boards(), board = all.reduce((best, box, index) => distance(box) < distance(all[best]) ? index : best, 0);
    return { board, x: (clientX - all[board].left) / current.current, y: (clientY - all[board].top) / current.current };
  };
  const zoomAt = (next, clientX, clientY) => place(next, under(clientX, clientY), clientX, clientY);
  useLayoutEffect(settle, [scale]);
  useLayoutEffect(() => {
    const el = area.current;
    const wheel = (event) => {
      event.preventDefault();
      if (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)) return el.scrollBy(event.deltaX, 0);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
      zoomAt(current.current * Math.exp(-event.deltaY * unit * (event.ctrlKey ? .01 : .002)), event.clientX, event.clientY);
    };
    let base = 1;
    const gestureStart = (event) => { event.preventDefault(); base = current.current; };
    const gestureChange = (event) => { event.preventDefault(); zoomAt(base * event.scale, event.clientX, event.clientY); };
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('gesturestart', gestureStart);
    el.addEventListener('gesturechange', gestureChange);
    return () => {
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('gesturestart', gestureStart);
      el.removeEventListener('gesturechange', gestureChange);
    };
  }, []);
  const spread = () => {
    const [a, b] = [...touches.values()];
    return { distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  };
  return {
    touches,
    release(id) { touches.delete(id); if (touches.size < 2) pinching.current = null; },
    pinch() {
      const { distance, x, y } = spread();
      for (const id of touches.keys()) if (!area.current.hasPointerCapture(id)) area.current.setPointerCapture(id);
      pinching.current = { distance, scale: current.current, content: under(x, y) };
    },
    pinchMove() {
      const start = pinching.current, { distance, x, y } = spread();
      if (start) place(start.scale * distance / start.distance, start.content, x, y);
    },
  };
}

// The keyed body drops both frames and their selection on refresh. Keep only
// the user's own words so a new revision must be picked and addressed again.
export function DesignCanvas({ file, preview, status, initialTool, close, tools, download }) {
  const dialog = useRef(null);
  const [note, setNote] = useState('');
  useHoldReload(!!note);
  // The send lives beside the note, because the session may change the design, which redraws the body, before it
  // settles: {sending}, then {error, path} with the note kept, or {sent} with it cleared.
  const [delivery, setDelivery] = useState({});
  const attempt = useRef(null);
  const edit = (value) => { setNote(value); setDelivery({}); };
  const deliver = async ({ send, path, text, title }) => {
    // A retry of the same message to the same session keeps its request ID, as the composer's does. Claude Code and agy
    // sends recognise it and answer for the first one; Codex keeps every copy, so the user is asked to check first.
    if (attempt.current?.path !== path || attempt.current.text !== text) attempt.current = { path, text, requestId: uuid() };
    setDelivery({ sending: true });
    const outcome = await send(text, attempt.current.requestId);
    if (!outcome.ok) {
      // Only the composer offers to clear a stale record (composer.js).
      setDelivery({ error: sendError(outcome) + (outcome.body.staleClaim ? ' Choose Add to draft, then finish it in Chat.' : ''), path });
      return false;
    }
    attempt.current = null;
    setNote('');
    setDelivery({ sent: `${outcome.body.status === 'queued' ? 'Queued for' : 'Sent to'} ${title}` });
    return true;
  };
  // Closing drops the note, so it waits for a send under way to settle.
  const leave = (event) => { event.preventDefault(); if (!delivery.sending) close(); };
  // The browser lets the page refuse only the first of several Escapes, then closes the dialog itself.
  // The ref is empty once this canvas is gone, whose own close needs no answer.
  const closed = () => {
    if (!dialog.current) return;
    if (delivery.sending) dialog.current.showModal();
    else close();
  };
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  return html`<dialog class="design-canvas" aria-label="Design canvas" ref=${dialog} onCancel=${!preview ? leave : undefined} onClose=${closed}>
    <header class="canvas-toolbar">
      <${CanvasIcon} name="palette" />${tools ? tools(!!note) : html`<strong title=${file}>${file?.split('/').pop() || 'Saved version'}</strong>`}
      <span class="spacer"></span>
      ${download}
      <button type="button" class="canvas-close" disabled=${delivery.sending} onClick=${leave}><${CanvasIcon} name="shrink" />Close canvas</button>
    </header>
    ${!preview ? html`<div class="canvas-unavailable">${status}
      ${note && html`<p>${delivery.sending ? 'Sending your comment…' : 'Your comment is here while the preview is unavailable.'}</p>
        ${delivery.error && html`<p class="error" role="alert">${delivery.error}</p>`}<textarea aria-label="Comment" readOnly value=${note} />`}</div>`
      : html`<${CanvasBody} key=${preview.revision} ...${{ file, preview, initialTool, close, dialog, note, edit, delivery, deliver }} />`}
  </dialog>`;
}

function CanvasBody({ file, preview, initialTool, close, dialog, note, edit, delivery, deliver }) {
  const area = useRef(null), pending = useRef(null), drag = useRef(null);
  const [fit, setFit] = useState(0.5), [zoom, setZoom] = useState(null);
  const [tool, setTool] = useState(preview.selectable ? (note ? 'comment' : initialTool) : 'pointer'), [selection, choose] = useState(null);
  const [still, setStill] = useState(false);
  const picking = preview.selectable && tool === 'comment';
  const editing = !!selection?.device;
  const locked = delivery.sending || (editing && !!note);
  const clearPick = () => { pending.current = null; choose(null); };
  const cancel = () => { clearPick(); edit(''); };
  const mode = (next) => { clearPick(); setTool(next); };
  useLayoutEffect(() => {
    const node = dialog.current;
    const escape = (event) => {
      event.preventDefault();
      if (delivery.sending) return;
      if (selection || note) cancel();
      else if (tool !== 'pointer') mode('pointer');
      else close();
    };
    node.addEventListener('cancel', escape);
    return () => node.removeEventListener('cancel', escape);
  }, [selection, note, tool, delivery]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      setFit(Math.max(MIN_ZOOM, Math.min(1, (width - 48) / (width > 1100 ? 2150 : 1930), (height - 70) / 900)));
    });
    observer.observe(area.current);
    return () => observer.disconnect();
  }, []);
  const scale = zoom ?? fit;
  const zoomed = useCanvasGestures(area, scale, setZoom);
  // Drag pans from the canvas background, with the middle button, or anywhere with Pan. A drag over a board
  // takes the pointer only after it moves, so a click there still interacts or picks.
  const pan = (event) => {
    const el = area.current, touch = event.pointerType === 'touch';
    if (touch) zoomed.touches.set(event.pointerId, event);
    if (zoomed.touches.size === 2) { drag.current = null; return zoomed.pinch(); }
    const board = event.target.closest?.('.canvas-screen');
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1)) return;
    if (event.button === 1) event.preventDefault();
    drag.current = { id: event.pointerId, x: event.clientX + el.scrollLeft, y: event.clientY + el.scrollTop, startX: event.clientX, startY: event.clientY,
      held: tool === 'hand' || event.button === 1 || !board };
    if (drag.current.held) el.setPointerCapture(event.pointerId);
  };
  const move = (event) => {
    const el = area.current;
    if (zoomed.touches.has(event.pointerId)) zoomed.touches.set(event.pointerId, event);
    if (zoomed.touches.size === 2) return zoomed.pinchMove();
    const held = drag.current;
    if (!held || held.id !== event.pointerId) return;
    if (!held.held) {
      if (Math.hypot(event.clientX - held.startX, event.clientY - held.startY) < 5) return;
      held.held = true;
      el.setPointerCapture(event.pointerId);
    }
    el.classList.add('dragging');
    el.scrollTo(held.x - event.clientX, held.y - event.clientY);
  };
  const end = (event) => {
    zoomed.release(event.pointerId);
    if (drag.current?.id === event.pointerId) drag.current = null;
    area.current.classList.remove('dragging');
  };
  const tools = [['pointer', 'Interact'], ['hand', 'Pan']];
  if (preview.selectable) tools.push(['comment', 'Comment']);
  return html`<div class="canvas-area" ref=${area} data-tool=${tool} onPointerDown=${pan} onPointerMove=${move}
    onPointerUp=${end} onPointerCancel=${end} onLostPointerCapture=${end} onMouseDown=${(event) => { if (event.button === 1) event.preventDefault(); }}>
    <div class="canvas-pair">
      ${devices.map((device) => html`<${Viewport} key=${device.name} ...${{ device, scale, preview, tool, choose, pending, locked, onStill: () => setStill(true) }}
        selected=${selection?.device === device ? selection : null} />`)}
    </div>
  </div>
  <div class="canvas-controls">
    <span role="status" class=${delivery.sent && !editing ? 'canvas-sent' : ''}>${delivery.sending ? 'Sending your comment…' : selection?.unavailable ? 'No unique selector for this element. Try a nearby element.' :
      !preview.selectable ? 'Compare only, without motion · Open a working file without noscript to comment.' :
      note && !editing && delivery.error ? delivery.error + ' Use Comment to pick again and keep your note.' :
      note && !editing ? 'Design changed. Use Comment to pick again and keep your note.' :
      delivery.sent && !editing ? delivery.sent + (picking ? ' · Click an element to comment again' : '') :
      picking && !editing ? 'Click an element to comment' : tool === 'hand' ? 'Drag to move around the canvas'
      : still ? 'Motion is off: this design runs too many animations at once'
      : 'Scroll or pinch to zoom · drag the background to move'}</span>
    <div class="canvas-dock" role="group" aria-label="Canvas tools">
      ${tools.map(([id, name]) => html`<button type="button" title=${name} aria-label=${name}
        aria-pressed=${tool === id} disabled=${locked && tool !== id} onClick=${() => { if (tool !== id) mode(id); }}>
        <${CanvasIcon} name=${id} />${id === 'comment' && name}</button>`)}
      <div role="group" aria-label="Canvas zoom">
        <button type="button" aria-label="Zoom out" disabled=${scale <= MIN_ZOOM} onClick=${() => setZoom(Math.max(MIN_ZOOM, scale - .1))}>−</button>
        <button type="button" title="Fit both screens" aria-label="Fit both screens" onClick=${() => setZoom(null)}>${Math.round(scale * 100)}%</button>
        <button type="button" aria-label="Zoom in" disabled=${scale >= MAX_ZOOM} onClick=${() => setZoom(Math.min(MAX_ZOOM, scale + .1))}>+</button>
      </div>
    </div>
  </div>
  ${editing && html`<${CommentCard} key=${selection.request} ...${{ selection, file, area, note, edit, delivery, deliver, clearPick, cancel, close }} />`}`;
}
