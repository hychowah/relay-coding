// A file a session showed, over the whole screen. It is asked for by its id, and what comes back is never a page of this
// app: a picture or a PDF is drawn, text is text, and a page shows in the isolated still frame that Design uses.
import { Markdown, html, render, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { preparePreview } from './design-document.js';
import { useHoldReload } from './refresh.js';
import { Pages } from './pages.js';
import { aboutFile } from './shown-files.js';

/** Opens `file` until the user closes it. It has a root of its own, so a change of the conversation below never closes it. */
export function openFile(file, from) {
  const root = document.createElement('div');
  document.body.append(root);
  render(html`<${FileViewer} file=${file} from=${from} close=${() => { render(null, root); root.remove(); }} />`, root);
}

async function read(file, signal, onProgress) {
  const answer = await fetch(`/api/files/${file.id}`, { signal });
  if (!answer.ok) throw new Error((await answer.json().catch(() => ({}))).error || 'The file could not be read.');
  const parts = [];
  let received = 0;
  for (const reader = answer.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    onProgress(received += value.length);
  }
  if (received !== file.size) throw new Error('The file did not arrive whole.');
  return new Blob(parts);
}

// What to draw: {sheets}, {text}, {markdown} or {page}, with `release` for what it holds.
async function prepare(file, blob, signal) {
  if (file.type === 'pdf') {
    const { openPdf } = await import('./pdf-pages.js');
    const { sheets, close } = await openPdf(new Uint8Array(await blob.arrayBuffer()), signal);
    return { sheets, release: close };
  }
  if (file.type === 'text') return { text: await blob.text() };
  if (file.type === 'markdown') return { markdown: await blob.text() };
  if (file.type === 'html') {
    const preview = preparePreview(await blob.text(), false);
    if (!preview) throw new Error('This page sends the reader on to another one, so it cannot open here.');
    return { page: preview.ordinary };
  }
  const src = URL.createObjectURL(new Blob([blob], { type: `image/${file.type}` })), picture = new Image(), release = () => URL.revokeObjectURL(src);
  picture.src = src;
  try { await picture.decode(); } catch { release(); throw new Error('This picture could not be read.'); }
  return { sheets: [{ src, width: picture.naturalWidth, height: picture.naturalHeight }], release };
}

function FileViewer({ file, from, close }) {
  const dialog = useRef(null), [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(null), [error, setError] = useState(''), [received, setReceived] = useState(0);
  useHoldReload(true);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const request = new AbortController();
    let ready = null;
    setError('');
    setReceived(0);
    recordActivity('file.open', { phase: 'started', target: file.type });
    read(file, request.signal, setReceived).then((blob) => prepare(file, blob, request.signal)).then((result) => {
      ready = result;
      if (request.signal.aborted) return ready.release?.();
      setShown(ready);
      recordActivity('file.open', { phase: 'succeeded', target: file.type });
    }).catch((failure) => {
      if (request.signal.aborted) return;
      setError(failure instanceof TypeError ? 'The coding app did not answer.' : failure.message);
      recordActivity('file.open', { phase: 'failed', target: file.type, code: 'load-failed' });
    });
    return () => { request.abort(); ready?.release?.(); };
  }, [attempt]);
  const share = Math.min(99, Math.floor(received / file.size * 100));
  return html`<dialog class="file-viewer" ref=${dialog} aria-label=${file.title} onClose=${close}>
    <header><div><strong>${file.title}</strong><span class="quiet">From ${from} · ${aboutFile(file)}</span></div>
      <button type="button" onClick=${() => dialog.current.close()}>Close</button></header>
    ${error ? html`<div class="file-state"><p class="error" role="status">${error}</p><button type="button" onClick=${() => setAttempt(attempt + 1)}>Try again</button></div>`
      : !shown ? html`<p class="file-state quiet" role="status">Opening… ${received > 0 && file.size > 1024 * 1024 ? `${share}%` : ''}</p>`
      : shown.sheets ? html`<${Pages} sheets=${shown.sheets} name=${file.title} />`
      : shown.page ? html`<iframe title=${file.title} referrerpolicy="no-referrer" ...${shown.page}></iframe>`
      : html`<div class="file-text" tabindex="0" role="region" aria-label=${file.title}>${shown.markdown === undefined
        ? html`<pre>${shown.text}</pre>` : html`<${Markdown} text=${shown.markdown} document />`}</div>`}
  </dialog>`;
}
