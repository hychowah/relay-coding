// The workbench's Terminal tab: the user's shell in the code pane's worktree, drawn by xterm.
// It opens only when chosen and stays mounted when the panel or code pane is collapsed.
// The opening request streams the shell's output; leaving the worktree aborts it, which closes the shell.
// Keys go one request at a time, so they arrive in order; xterm draws the output as terminal text.
import { Terminal } from './xterm.js';
import { FitAddon } from './addon-fit.js';
import { api, html, oneAtATime, useEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { holdReload, useHoldReload } from './refresh.js';

// Relay's theme, through the page's own variables.
function look() {
  const style = getComputedStyle(document.documentElement), value = (name) => style.getPropertyValue(name).trim();
  return { fontFamily: value('--mono'), theme: { background: value('--bg'), foreground: value('--text'), cursor: value('--accent'),
    cursorAccent: value('--bg'), selectionBackground: value('--raised') } };
}

const UNDRAWN_LIMIT = 1_000_000; // characters given to xterm but not yet taken

export function TerminalTab({ root, hidden, onEnded }) {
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

    // `closed`: the view went away. `ended`: the shell's stream ended, and its reason stays on screen.
    let terminalId = '', typed = '', closed = false, ended = false;
    const opened = new AbortController();
    const end = (reason) => {
      if (closed || ended) return;
      ended = true;
      setOpening(false); setEnded(true); setMessage(reason);
      onEnded();
    };
    const post = (what, body) => api(`/api/terminals/${encodeURIComponent(terminalId)}/${what}`, body);
    const send = oneAtATime(async () => {
      const data = typed;
      typed = '';
      if (!data || closed || ended) return;
      const { ok, body, unanswered } = await post('input', { data });
      // A refusal stays shown until keys go through again.
      if (!closed && !ended) {
        if (!ok) recordActivity('terminal.input', { phase: 'failed', code: unanswered ? 'network-error' : 'input-failed' });
        setMessage(ok ? '' : body.error || 'The keys were not sent.');
      }
    });
    const resize = oneAtATime(async () => { if (!closed && !ended) await post('resize', { cols: term.cols, rows: term.rows }); });
    term.onData((data) => { typed += data; if (terminalId) send(); });
    term.onResize(() => { if (terminalId) resize(); });

    (async () => {
      // The answer is JSON lines: the terminal's id, then its output, then why it closed.
      let reason = 'The terminal closed.', held = holdReload(), openReported = false;
      const release = () => { held?.(); held = null; };
      recordActivity('terminal.open', { phase: 'started' });
      try {
        const response = await fetch(`/api/workspaces/${encodeURIComponent(root.targetId)}/terminal`, { method: 'POST', signal: opened.signal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worktree: root.folder, cols: term.cols, rows: term.rows }) });
        release();
        if (!response.ok) {
          if (!closed) { openReported = true; recordActivity('terminal.open', { phase: 'failed', code: 'open-failed' }); }
          return end((await response.json().catch(() => ({}))).error || 'The terminal could not be opened.');
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        // Reading waits while xterm has much output left to take, so a slow or hidden page pauses the shell
        // rather than losing output.
        let buffer = '', undrawn = 0, drawn = Promise.resolve();
        for (let read = await reader.read(); !read.done; read = await reader.read()) {
          buffer += read.value;
          for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
            const line = JSON.parse(buffer.slice(0, at));
            buffer = buffer.slice(at + 1);
            if (line.terminalId) {
              terminalId = line.terminalId;
              if (!openReported) { openReported = true; recordActivity('terminal.open', { phase: 'succeeded' }); }
              setOpening(false); term.focus(); send(); resize();
            }
            else if (typeof line.output === 'string') {
              const { length } = line.output;
              undrawn += length;
              drawn = new Promise((done) => term.write(line.output, () => { undrawn -= length; done(); }));
            }
            else if (typeof line.closed === 'string') reason = line.closed;
          }
          if (undrawn > UNDRAWN_LIMIT) await drawn;
        }
      } catch {
        // Closing the stream closes the shell, so there is nothing to reconnect to.
        release();
        if (!terminalId) reason = 'The terminal could not be opened.';
      }
      if (!openReported && !closed) { openReported = true; recordActivity('terminal.open', { phase: 'failed', code: 'open-failed' }); }
      opened.abort();
      end(reason);
    })();

    return () => {
      closed = true;
      opened.abort();
      themed.disconnect();
      resized.disconnect();
      term.dispose();
    };
  }, [root.targetId, root.folder]);
  return html`<div class="terminal-tab" hidden=${hidden}>
    ${opening ? html`<p class="quiet line" role="status">Opening the terminal…</p>` : message ? html`<p class="error line" role="status">${message}</p>` : ''}
    <div class="terminal-box" ref=${box}></div>
  </div>`;
}
