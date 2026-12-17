// Drawing and notes on one chosen picture before it is sent. Everything stays in this tab: the picture is decoded from
// the user's own file, marked up on a canvas, and Done hands the form a new PNG in its place. The marks are kept with
// that PNG for as long as the tab holds it, so opening it again shows them over the original, still undoable.
import { html, useEffect, useLayoutEffect, useRef, useState } from './ui.js';

const COLORS = [['Red', '#e5484d'], ['Yellow', '#ffd60a'], ['Blue', '#3b82f6'], ['White', '#ffffff'], ['Black', '#111111']];
// Text on a light mark is dark, on a dark one light.
const INK = { '#ffd60a': '#111111', '#ffffff': '#111111' };
// A canvas past these sizes fails in some browsers (Safari's limit is about 16.7 million pixels).
const LONGEST = 4096, PIXELS = 16_000_000;

// The marked-up PNG -> the picture it was drawn on and its marks, in canvas pixels.
const drawn = new WeakMap();

const nameOf = (name) => `${name.replace(/\.[^./]*$/, '').replace(/-annotated$/, '') || 'picture'}-annotated.png`;

// Greedy word wrap, breaking a word longer than the line.
function wrap(context, text, width) {
  const lines = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/(\s+)/)) {
      const next = line + word;
      if (!line || context.measureText(next).width <= width) { line = next; continue; }
      lines.push(line.trimEnd());
      line = word.trimStart();
      while (context.measureText(line).width > width && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && context.measureText(line.slice(0, cut)).width > width) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

function paint(context, picture, marks) {
  const { width, height } = context.canvas;
  context.clearRect(0, 0, width, height);
  context.drawImage(picture, 0, 0, width, height);
  for (const mark of marks) {
    if (mark.kind === 'stroke') {
      context.strokeStyle = context.fillStyle = mark.color;
      context.lineWidth = mark.width;
      context.lineCap = context.lineJoin = 'round';
      context.beginPath();
      const [first, ...rest] = mark.points;
      context.moveTo(first.x, first.y);
      if (!rest.length) context.lineTo(first.x + 0.01, first.y);
      for (const point of rest) context.lineTo(point.x, point.y);
      context.stroke();
      continue;
    }
    const pad = Math.round(mark.size * 0.35), lineHeight = Math.round(mark.size * 1.25);
    context.font = `600 ${mark.size}px system-ui, sans-serif`;
    context.textBaseline = 'top';
    const lines = wrap(context, mark.text, Math.max(mark.size * 6, width - mark.x - pad * 2));
    const boxWidth = Math.max(...lines.map((line) => context.measureText(line).width)) + pad * 2;
    context.fillStyle = mark.color;
    context.beginPath();
    context.roundRect(mark.x, mark.y, boxWidth, lines.length * lineHeight + pad * 2, pad);
    context.fill();
    context.fillStyle = INK[mark.color] ?? '#ffffff';
    lines.forEach((line, index) => context.fillText(line, mark.x + pad, mark.y + pad + index * lineHeight + (lineHeight - mark.size) / 2));
  }
}

/**
 * The full-screen editor for `file`, an image. `save(next)` puts the marked-up PNG in the form's place for `file` and
 * returns why it could not, or nothing; `close()` leaves the form's files as they were.
 */
export function Annotator({ file, save, close }) {
  const dialog = useRef(null), stage = useRef(null), canvas = useRef(null), stroke = useRef(null), pending = useRef(null);
  const earlier = drawn.get(file);
  const [picture, setPicture] = useState(null), [failed, setFailed] = useState(false);
  // The marks live in a ref too, so a note settled by a blur is in them for the click that caused the blur.
  const [marks, setMarksState] = useState(() => earlier?.marks ?? []), current = useRef(marks);
  const setMarks = (next) => { current.current = next; setMarksState(next); };
  const [touched, setTouched] = useState(false);
  const [tool, setTool] = useState('pen'), [color, setColor] = useState(COLORS[0][1]);
  const [note, setNoteState] = useState(null), [shown, setShown] = useState(null);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const setNote = (next) => { pending.current = next; setNoteState(next); };

  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let live = true, bitmap = null;
    createImageBitmap(earlier?.source ?? file).then((decoded) => {
      bitmap = decoded;
      if (!live) return decoded.close();
      const scale = Math.min(1, LONGEST / Math.max(decoded.width, decoded.height), Math.sqrt(PIXELS / (decoded.width * decoded.height)));
      canvas.current.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.current.height = Math.max(1, Math.round(decoded.height * scale));
      setPicture(decoded);
    }, () => { if (live) setFailed(true); });
    return () => { live = false; bitmap?.close(); };
  }, [file]);
  // The picture fits the space below the toolbar; marks are kept in the canvas's own pixels.
  useLayoutEffect(() => {
    if (!picture) return;
    const fit = () => {
      const { width, height } = canvas.current, box = stage.current.getBoundingClientRect();
      const scale = Math.min((box.width - 24) / width, (box.height - 24) / height);
      setShown({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, [picture]);
  useEffect(() => { if (picture) paint(canvas.current.getContext('2d'), picture, marks); }, [picture, marks]);

  const add = (mark) => { setMarks([...current.current, mark]); setTouched(true); };
  const size = () => Math.max(canvas.current.width, canvas.current.height);
  const at = (event) => {
    const box = canvas.current.getBoundingClientRect();
    return { x: (event.clientX - box.left) * canvas.current.width / box.width, y: (event.clientY - box.top) * canvas.current.height / box.height };
  };
  // A note becomes a mark once it has text; the same note is never added twice (Enter, then the blur that follows).
  const settle = () => {
    const open = pending.current;
    setNote(null);
    if (open?.text.trim()) add({ kind: 'note', color: open.color, x: open.x, y: open.y, size: open.size, text: open.text.trim() });
  };

  const down = (event) => {
    if (!picture || saving || event.button > 0) return;
    if (tool === 'text') {
      event.preventDefault();
      settle();
      const point = at(event);
      return setNote({ ...point, color, text: '', size: Math.max(16, Math.round(size() / 45)) });
    }
    canvas.current.setPointerCapture(event.pointerId);
    stroke.current = { id: event.pointerId, mark: { kind: 'stroke', color, width: Math.max(3, Math.round(size() / 300)), points: [at(event)] } };
    paint(canvas.current.getContext('2d'), picture, [...current.current, stroke.current.mark]);
  };
  const move = (event) => {
    const held = stroke.current;
    if (held?.id !== event.pointerId) return;
    const points = held.mark.points, last = points[points.length - 1], point = at(event);
    points.push(point);
    const context = canvas.current.getContext('2d');
    context.strokeStyle = held.mark.color;
    context.lineWidth = held.mark.width;
    context.lineCap = context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(last.x, last.y);
    context.lineTo(point.x, point.y);
    context.stroke();
  };
  const up = (event) => {
    const held = stroke.current;
    if (held?.id !== event.pointerId) return;
    stroke.current = null;
    add(held.mark);
  };

  const done = async () => {
    if (!picture || saving) return;
    settle();
    const final = current.current;
    setSaving(true);
    setError('');
    paint(canvas.current.getContext('2d'), picture, final);
    const blob = await new Promise((resolve) => canvas.current.toBlob(resolve, 'image/png'));
    if (!blob) { setSaving(false); return setError('The picture could not be saved. Cancel keeps the original.'); }
    const next = new File([blob], nameOf(file.name), { type: 'image/png', lastModified: Date.now() });
    drawn.set(next, { source: earlier?.source ?? file, marks: final });
    const refused = save(next);
    setSaving(false);
    if (refused) setError(refused);
  };
  const undo = () => { settle(); setMarks(current.current.slice(0, -1)); setTouched(true); };

  return html`<dialog class="annotate" ref=${dialog} aria-label=${'Annotate ' + file.name}
    onCancel=${(event) => {
      event.preventDefault();
      // Escape drops a note being typed; with no new marks it closes. Cancel is the button for discarding marks.
      if (pending.current) return setNote(null);
      if (!touched) close();
    }}>
    <header class="annotate-toolbar">
      <div class="annotate-tools" role="group" aria-label="Tool">
        <button type="button" aria-pressed=${tool === 'pen'} onClick=${() => { settle(); setTool('pen'); }}>Draw</button>
        <button type="button" aria-pressed=${tool === 'text'} onClick=${() => setTool('text')}>Text</button>
      </div>
      <div class="annotate-colors" role="group" aria-label="Colour">
        ${COLORS.map(([name, value]) => html`<button type="button" class="swatch" aria-label=${name} title=${name}
          aria-pressed=${color === value} style=${{ '--swatch': value }} onClick=${() => {
            setColor(value);
            if (pending.current) setNote({ ...pending.current, color: value });
          }}></button>`)}
      </div>
      <button type="button" class="ghost" disabled=${!marks.length || saving} onClick=${undo}>Undo</button>
      <span class="spacer"></span>
      <button type="button" class="ghost" onClick=${close}>Cancel</button>
      <button type="button" class="primary" disabled=${!picture || saving} onClick=${done}>Done</button>
    </header>
    ${error && html`<p class="error annotate-error" role="alert">${error}</p>`}
    <div class="annotate-stage" ref=${stage}>
      ${failed && html`<p class="error" role="status">This picture cannot be opened for drawing.</p>`}
      <div class="annotate-sheet" hidden=${!picture || failed} style=${shown ? { width: shown.width + 'px', height: shown.height + 'px' } : {}}>
        <canvas ref=${canvas} class=${'annotate-canvas ' + tool} aria-label=${tool === 'pen' ? 'Drawing area' : 'Click to place a note'}
          onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up}></canvas>
        ${note && shown && html`<textarea class="annotate-note" aria-label="Note" rows="1" placeholder="Type a note, then Enter"
          ref=${(node) => node && document.activeElement !== node && node.focus()}
          style=${{ left: note.x * shown.scale + 'px', top: note.y * shown.scale + 'px',
            maxWidth: Math.max(note.size * 6, canvas.current.width - note.x) * shown.scale + 'px',
            fontSize: Math.max(12, note.size * shown.scale) + 'px', '--swatch': note.color, color: INK[note.color] ?? '#ffffff' }}
          value=${note.text} onInput=${(event) => setNote({ ...pending.current, text: event.target.value })}
          onKeyDown=${(event) => {
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); settle(); }
          }}
          onBlur=${() => settle()}></textarea>`}
      </div>
    </div>
  </dialog>`;
}
