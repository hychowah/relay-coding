// A worktree preview may offer a session destination. The screen owns the worktree,
// file, viewport and draft. Frames supply only the selected element's description.
import { createContext, useContext, useMemo } from './preact.js';
import { html, pathOf, useLayoutEffect, useRef, useState } from './ui.js';
import { uuid } from './drafts.js';

export const DesignSessions = createContext(null);
const devices = [
  { name: 'Desktop', width: 1440, height: 900 },
  { name: 'Phone', width: 390, height: 844 },
];

function Viewport({ device, scale, preview, picking, selected, choose }) {
  const frame = useRef(null);
  const key = useMemo(uuid, []);
  const frameProps = useMemo(() => preview.canvasFrame(key), [preview]);
  const sync = () => {
    if (preview.selectable) frame.current?.contentWindow?.postMessage({ type: 'canvas-mode', picking, selected }, '*');
  };
  useLayoutEffect(() => {
    sync();
    if (!picking || !preview.selectable) return;
    const receive = (event) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null' || event.data?.key !== key) return;
      const { selector, label } = event.data;
      const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
      if (typeof selector !== 'string' || !selector.trim() || selector.length > 600 || unsafe.test(selector)
        || typeof label !== 'string' || label.length > 100) return choose({ unavailable: true });
      choose({ device, selector, label: label.replace(unsafe, ' ').trim() });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [picking, selected]);
  const { name, width, height } = device;
  return html`<section class="canvas-board" style=${{ width: width * scale + 'px' }}>
    <header><strong>${name}</strong> <span>${width} × ${height}</span></header>
    <div style=${{ height: height * scale + 'px' }}>
      <iframe ref=${frame} title=${name + ' design'} ...${frameProps} referrerpolicy="no-referrer"
        onLoad=${sync} width=${width} height=${height} style=${{ transform: `scale(${scale})` }}></iframe>
    </div>
  </section>`;
}

function Selection({ selection, file, close }) {
  const { destinations, opened, open, ready, error, append } = useContext(DesignSessions);
  const [target, setTarget] = useState('');
  const { device, selector, label } = selection;
  const available = destinations.some((row) => pathOf(row) === target);
  const activate = (path) => {
    const row = destinations.find((row) => pathOf(row) === path);
    setTarget(path);
    if (row && path !== opened) open(row.conversation);
  };
  const add = () => {
    const reference = `Design element in ${JSON.stringify(file)} · ${device.name} (${device.width} × ${device.height}px)\n`
      + `Selector: ${JSON.stringify(selector)}` + (label ? `\nLabel: ${JSON.stringify(label)}` : '') + '\nRequested change: ';
    if (append(target, reference)) close();
  };
  return html`<div class="canvas-selection">
    <div class="canvas-element"><strong>${device.name}${label && ' · ' + label}</strong><code>${selector}</code></div>
    ${destinations.length ? html`<select aria-label="Destination session" value=${available ? target : ''}
      onChange=${(event) => activate(event.target.value)}>
      <option value="" disabled>Choose a session</option>
      ${destinations.map((row) => html`<option value=${pathOf(row)}>${row.agentName} · ${row.title} · ${row.conversation.id.slice(0, 8)}</option>`)}
    </select>
    <button type="button" class="primary" disabled=${!available || target !== opened || !ready} onClick=${add}>Add to draft</button>
    ${available && (!ready || target !== opened) && html`<small role="status">${error || 'The selected session needs an available composer.'}</small>`}`
      : html`<span class="quiet">Open a session in this worktree to request changes.</span>`}
  </div>`;
}

// The keyed document lifetime discards both frames and any selection on a file update.
export function DesignCanvas({ file, preview, close }) {
  const dialog = useRef(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  return html`<dialog class="design-canvas" aria-label="Design canvas" ref=${dialog}
    onCancel=${(e) => { e.preventDefault(); close(); }}>
    <${CanvasBody} key=${preview.revision} ...${{ file, preview, close }} />
  </dialog>`;
}

function CanvasBody({ file, preview, close }) {
  const area = useRef(null);
  const [fit, setFit] = useState(0.5), [zoom, setZoom] = useState(null);
  const [picking, setPicking] = useState(false), [selection, choose] = useState(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      setFit(Math.max(.12, Math.min(1, (width - 60) / 1830, (height - 72) / 900)));
    });
    observer.observe(area.current);
    return () => observer.disconnect();
  }, []);
  const scale = zoom ?? fit;
  const mode = (pick) => { setPicking(pick); choose(null); };
  return html`<header class="canvas-toolbar">
    <strong title=${file}>${file || 'Saved version'}</strong>
    ${preview.selectable && html`<div role="group" aria-label="Canvas mode">
      <button type="button" aria-pressed=${!picking} onClick=${() => mode(false)}>Interact</button>
      <button type="button" aria-pressed=${picking} onClick=${() => mode(true)}>Select element</button>
    </div>`}
    <div role="group" aria-label="Canvas zoom">
      <button type="button" aria-label="Zoom out" disabled=${scale <= .12} onClick=${() => setZoom(Math.max(.12, scale - .1))}>−</button>
      <button type="button" title="Reset zoom" onClick=${() => setZoom(null)}>Fit · ${Math.round(scale * 100)}%</button>
      <button type="button" aria-label="Zoom in" disabled=${scale >= 1.5} onClick=${() => setZoom(Math.min(1.5, scale + .1))}>+</button>
    </div>
    <button type="button" onClick=${close}>Close canvas</button>
  </header>
  <div class="canvas-area" ref=${area}><div class="canvas-pair">
    ${devices.map((device) => html`<${Viewport} key=${device.name} ...${{ device, scale, preview, picking, choose }}
      selected=${selection?.device === device} />`)}
  </div></div>
  ${selection?.unavailable ? html`<footer role="status">No unique selector for this element. Try a nearby element or add an id.</footer>`
    : selection ? html`<${Selection} ...${{ selection, file, close }} />`
    : html`<footer role="status">${picking ? 'Click an element on either screen to reference it in a session.' :
      'Try native controls and CSS interactions. Workspace scripts and external assets are blocked.'}
      ${!preview.selectable && ' Element selection requires a working file without noscript.'}</footer>`}`;
}
