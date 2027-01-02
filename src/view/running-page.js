// An HTML file's own scripts at work, in the isolated document that the server keeps for this (`/run`, src/run-page.ts).
import { html, useLayoutEffect, useRef, useState } from './ui.js';
import { withFiles } from './attachments.js';

// As the server keeps them (src/run-page.ts).
const KEPT = 4, FILE_BYTES = 32 * 1024 * 1024;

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
  const taken = useRef(0); // files since the user last pressed Save
  // Before the frame can load, so that its first `ready` is heard.
  useLayoutEffect(() => {
    const files = [];
    let keeping = false, answering, answered = -Infinity;
    const receive = async ({ source: from, data }) => {
      if (from !== frame.current?.contentWindow) return;
      // Once a second at most, because each answer copies the whole page. Its origin is opaque, so no other target can be
      // named. The screen's `frame-src` lets nobody else be there.
      if (data === 'ready') {
        answering ??= setTimeout(() => {
          answering = undefined;
          answered = performance.now();
          frame.current?.contentWindow.postMessage({ page: source }, '*');
        }, Math.max(0, answered + 1000 - performance.now()));
        return;
      }
      if (typeof data?.name !== 'string' || !(data.file instanceof Blob)) return;
      if (data.file.size > FILE_BYTES) return setError('It is larger than 32 MiB.');
      // A page can offer files without a press. It must not fill the server, or push out what the user wants to save.
      if (taken.current === KEPT) return setError(`The page made more than ${KEPT} files. Save one of these, or run the page again, to get another.`);
      taken.current++;
      files.push({ name: data.name.slice(0, 255), file: data.file });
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
    return () => { removeEventListener('message', receive); clearTimeout(answering); };
  }, [source]);
  // A file made again under its name takes the place of the one before.
  const latest = made.filter(({ name }, index) => !made.slice(index + 1).some((later) => later.name === name));
  return html`${(made.length > 0 || waiting > 0 || error) && html`<div class="page-made" role="status">
      ${latest.map(({ id, name }) => html`<a key=${id} href=${`/made/${id}${window === window.top ? '/file' : ''}`} target="_blank" rel="noopener noreferrer" onClick=${() => { taken.current = 0; setError(''); }}>Save ${name}</a>`)}
      ${waiting > 0 && html`<span>Getting a file from the page ready…</span>`}
      ${error && html`<span>A file from the page cannot be saved. ${error}</span>`}</div>`}
    <iframe ref=${frame} title=${title} sandbox="allow-scripts" referrerpolicy="no-referrer" src="/run"></iframe>`;
}
