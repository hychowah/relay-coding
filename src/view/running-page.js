// An HTML file's own scripts at work, in the isolated document that the server keeps for this (`/run`, src/run-page.ts).
import { html, useLayoutEffect, useRef, useState } from './ui.js';
import { withFiles } from './attachments.js';

const KEPT = 4; // as many files as the server keeps (src/run-page.ts)

async function keep(name, file) {
  try {
    const answer = await fetch('/api/made', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: await withFiles({}, [new File([file], name)]) });
    return await answer.json();
  } catch { return { error: 'The coding app did not answer.' }; }
}

/**
 * The page in `source`, running until this goes. It reaches nothing of this app and loads nothing from the network. A
 * file that it offers to save becomes a link above it: Relay saves no file from a frame, but it does from an address.
 */
export function RunningPage({ title, source }) {
  const frame = useRef(null), [made, setMade] = useState([]), [waiting, setWaiting] = useState(0), [error, setError] = useState('');
  // Before the frame can load, so that its first `ready` is heard.
  useLayoutEffect(() => {
    const files = [];
    let keeping = false;
    const receive = async ({ source: from, data }) => {
      if (from !== frame.current?.contentWindow) return;
      // Its origin is opaque, so no other target can be named. The screen's `frame-src` lets nobody else be there.
      if (data === 'ready') return from.postMessage({ page: source }, '*');
      if (typeof data?.name !== 'string' || !(data.file instanceof Blob)) return;
      // One at a time and few at once, so that a page cannot flood the server.
      if (files.length === KEPT) return setError('It made too many files at once.');
      files.push(data);
      setWaiting(files.length);
      if (keeping) return;
      keeping = true;
      setError('');
      for (; files.length; files.shift(), setWaiting(files.length)) {
        const kept = await keep(files[0].name, files[0].file);
        if (kept.error) setError(kept.error);
        else setMade((before) => [...before, kept].slice(-KEPT));
      }
      keeping = false;
    };
    addEventListener('message', receive);
    return () => removeEventListener('message', receive);
  }, [source]);
  // A file made again under its name takes the place of the one before.
  const latest = made.filter(({ name }, index) => !made.slice(index + 1).some((later) => later.name === name));
  return html`${(made.length > 0 || waiting > 0 || error) && html`<div class="page-made" role="status">
      ${latest.map(({ id, name }) => html`<a key=${id} href=${`/made/${id}${window === window.top ? '/file' : ''}`} target="_blank" rel="noopener noreferrer">Save ${name}</a>`)}
      ${waiting > 0 && html`<span>Getting a file from the page ready…</span>`}
      ${error && html`<span>A file from the page cannot be saved. ${error}</span>`}</div>`}
    <iframe ref=${frame} title=${title} sandbox="allow-scripts" referrerpolicy="no-referrer" src="/run"></iframe>`;
}
