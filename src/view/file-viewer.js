// One file over the whole screen: one a session showed, or one its reply links to. What comes back is never a page of this
// app: a picture or a PDF is drawn, text is text, code is read only with its lines numbered, and a page shows in the
// isolated still frame that Design uses, until the user presses Run page (running-page.js).
import { Markdown, html, render, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { preparePreview } from './design-document.js';
import { useHoldReload } from './refresh.js';
import { Pages } from './pages.js';
import { RunningPage } from './running-page.js';

const SOURCE_BYTES = 8 * 1024 * 1024; // a page larger than this opens as the page, also from a link to one of its lines

/**
 * Opens the file that `url` answers (`GET /api/files/:id` in docs/api.md) until the user closes it. `title` heads it, with
 * `about` and the session it is `from` under that. `name` tells the language of code. With `line`, any text shows as its
 * source, at that line. It has a root of its own, so a change of the conversation below never closes it.
 */
export function openFile(file, from) {
  const root = document.createElement('div');
  document.body.append(root);
  render(html`<${FileViewer} file=${file} from=${from} close=${() => { render(null, root); root.remove(); }} />`, root);
}

async function read(file, signal, onProgress) {
  const answer = await fetch(file.url, { signal });
  if (!answer.ok) throw new Error((await answer.json().catch(() => ({}))).error || 'The file could not be read.');
  // The type agrees with the bytes. A proxy may drop the length, and then nothing says how much is still to come.
  const type = answer.headers.get('X-File-Type'), size = Number(answer.headers.get('Content-Length')) || undefined, parts = [];
  let received = 0;
  for (const reader = answer.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    onProgress({ type, size, received: received += value.length });
  }
  if (size && received !== size) throw new Error('The file did not arrive whole.');
  return { type, blob: new Blob(parts) };
}

// What to draw: {sheets}, {text}, {markdown}, {page, source} or {code}, with `release` for what it holds.
async function prepare({ type, blob }, line, signal) {
  if (type === 'code' || (line && ['text', 'markdown', 'html'].includes(type) && blob.size <= SOURCE_BYTES)) {
    const { CodeView } = await import('./code-view.js');
    return { code: await blob.text(), CodeView, jump: line && { line } };
  }
  if (type === 'pdf') {
    const { openPdf } = await import('./pdf-pages.js');
    const { sheets, close } = await openPdf(new Uint8Array(await blob.arrayBuffer()), signal);
    return { sheets, release: close };
  }
  if (type === 'text') return { text: await blob.text() };
  if (type === 'markdown') return { markdown: await blob.text() };
  if (type === 'html') {
    const source = await blob.text(), preview = preparePreview(source, false);
    if (!preview) throw new Error('This page sends the reader on to another one, so it cannot open here.');
    return { page: preview.ordinary, source };
  }
  const src = URL.createObjectURL(new Blob([blob], { type: `image/${type}` })), picture = new Image(), release = () => URL.revokeObjectURL(src);
  picture.src = src;
  try { await picture.decode(); } catch { release(); throw new Error('This picture could not be read.'); }
  return { sheets: [{ src, width: picture.naturalWidth, height: picture.naturalHeight }], release };
}

function FileViewer({ file, from, close }) {
  const dialog = useRef(null), [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(null), [error, setError] = useState(''), [arrived, setArrived] = useState({ received: 0 }), [running, setRunning] = useState(false);
  useHoldReload(true);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const request = new AbortController();
    let ready = null, target;
    setError('');
    setArrived({ received: 0 });
    recordActivity('file.open', { phase: 'started' });
    read(file, request.signal, (now) => { target = now.type; setArrived(now); }).then((found) => prepare(found, file.line, request.signal)).then((result) => {
      ready = result;
      if (request.signal.aborted) return ready.release?.();
      setShown(ready);
      recordActivity('file.open', { phase: 'succeeded', target });
    }).catch((failure) => {
      if (request.signal.aborted) return;
      setError(failure instanceof TypeError ? 'The coding app did not answer.' : failure.message);
      recordActivity('file.open', { phase: 'failed', target, code: 'load-failed' });
    });
    return () => { request.abort(); ready?.release?.(); };
  }, [attempt]);
  const { received, size } = arrived;
  return html`<dialog class="file-viewer" ref=${dialog} aria-label=${file.title} onClose=${close}>
    <header><div><strong>${file.title}</strong><span class="quiet">From ${from} · ${file.about}</span></div>
      ${shown?.page && html`<button type="button" title=${running ? 'Show the page without its scripts' : 'Run the page’s own scripts, apart from this app and without the network'}
        onClick=${() => setRunning(!running)}>${running ? 'Stop page' : 'Run page'}</button>`}
      <button type="button" onClick=${() => dialog.current.close()}>Close</button></header>
    ${error ? html`<div class="file-state"><p class="error" role="status">${error}</p><button type="button" onClick=${() => setAttempt(attempt + 1)}>Try again</button></div>`
      : !shown ? html`<p class="file-state quiet" role="status">Opening… ${size > 1024 * 1024 ? `${Math.min(99, Math.floor(received / size * 100))}%` : ''}</p>`
      : shown.sheets ? html`<${Pages} sheets=${shown.sheets} name=${file.title} />`
      : shown.CodeView ? html`<${shown.CodeView} identity=${file.url} file=${file.name} text=${shown.code} jump=${shown.jump} onJump=${() => {}} remember=${() => {}} />`
      : shown.page && running ? html`<${RunningPage} title=${file.title} source=${shown.source} />`
      : shown.page ? html`<iframe title=${file.title} referrerpolicy="no-referrer" ...${shown.page}></iframe>`
      : html`<div class="file-text" tabindex="0" role="region" aria-label=${file.title}>${shown.markdown === undefined
        ? html`<pre>${shown.text}</pre>` : html`<${Markdown} text=${shown.markdown} />`}</div>`}
  </dialog>`;
}
