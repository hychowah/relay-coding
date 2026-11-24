// The Terminal tab: a shell hapi runs in the session's folder, drawn by xterm. It opens the first time the tab
// is chosen, stays (hidden behind other tabs) while the session is shown, and closes when the session view
// closes: the server closes it when its output stream closes. Hidden, it keeps its size; shown, it fits again.
// Keys go one request at a time, so they arrive in order; xterm draws the output as terminal text.
import { Terminal } from './xterm.js';
import { FitAddon } from './addon-fit.js';
import { api, html, oneAtATime, useEffect, useRef, useState } from './ui.js';
import { holdReload, useHoldReload } from './refresh.js';

// Relay's theme, through the page's own variables.
function look() {
  const style = getComputedStyle(document.documentElement), value = (name) => style.getPropertyValue(name).trim();
  return { fontFamily: value('--mono'), theme: { background: value('--bg'), foreground: value('--text'), cursor: value('--accent'),
    cursorAccent: value('--bg'), selectionBackground: value('--raised') } };
}

export function TerminalTab({ session, hidden }) {
  const box = useRef(null), [opening, setOpening] = useState(true), [message, setMessage] = useState('');
  const [ended, setEnded] = useState(false);
  useHoldReload(!ended);
  useEffect(() => {
    const term = new Terminal({ ...look(), fontSize: 13, cursorBlink: true, scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    fit.fit();
    // Relay sends its theme again when it changes.
    const themed = new MutationObserver(() => Object.assign(term.options, look()));
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    const resized = new ResizeObserver(() => fit.fit());
    resized.observe(box.current);

    // `closed`: the view went away. `ended`: the terminal's stream ended, and its reason stays on screen.
    let terminalId = '', events = null, typed = '', closed = false, ended = false;
    const post = (what, body) => api(`/api/terminals/${encodeURIComponent(terminalId)}/${what}`, body);
    const send = oneAtATime(async () => {
      const data = typed;
      typed = '';
      if (!data || closed || ended) return;
      const { ok, body } = await post('input', { data });
      if (!ok && !closed && !ended) setMessage(body.error || 'The keys were not sent.');
    });
    const resize = oneAtATime(async () => { if (!closed && !ended) await post('resize', { cols: term.cols, rows: term.rows }); });
    term.onData((data) => { typed += data; if (terminalId) send(); });
    term.onResize(() => { if (terminalId) resize(); });

    (async () => {
      const release = holdReload();
      const { ok, body } = await api(`/api/sessions/${encodeURIComponent(session.id)}/terminal`, { cols: term.cols, rows: term.rows });
      if (!ok) {
        release();
        if (!closed) { setOpening(false); setEnded(true); setMessage(body.error || 'The terminal could not be opened.'); }
        return;
      }
      terminalId = body.terminalId;
      events = new EventSource(`/api/terminals/${encodeURIComponent(terminalId)}/output`);
      // Closed while it opened: open its stream only to close it, which closes the terminal.
      if (closed) { events.onopen = events.onerror = () => { events.close(); release(); }; return; }
      release();
      setOpening(false);
      events.onmessage = (event) => term.write(JSON.parse(event.data));
      events.addEventListener('close', (event) => { ended = true; events.close(); setEnded(true); setMessage(JSON.parse(event.data)); });
      // The server closes the terminal when its stream drops, so a reconnect would find nothing.
      events.onerror = () => { ended = true; events.close(); setEnded(true); setMessage('The terminal closed.'); };
      term.focus();
      send();
      resize();
    })();

    return () => {
      closed = true;
      events?.close();
      themed.disconnect();
      resized.disconnect();
      term.dispose();
    };
  }, [session.id]);
  return html`<div class="terminal-tab" hidden=${hidden}>
    ${opening ? html`<p class="quiet line" role="status">Opening the terminal…</p>` : message ? html`<p class="error line" role="status">${message}</p>` : ''}
    <div class="terminal-box" ref=${box}></div>
  </div>`;
}
