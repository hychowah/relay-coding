// Layout owns pane sizes and visibility. Session content remains mounted when chat is collapsed;
// terminal activation is local to the code pane's worktree and is never restored after a reload.
import { html, lazy, useRef, useState } from './ui.js';
import { useReloadState } from './refresh.js';
import { CodePane } from './code-browser.js';

// xterm loads only when the user first opens a terminal.
const TerminalTab = lazy(() => import('./terminal.js'), 'TerminalTab', html`<p class="quiet line" role="status">Opening the terminal…</p>`);

export function ResizeHandle({ label, value, onChange, min, max, vertical = false, reverse = false }) {
  const drag = useRef(null);
  const axis = (event) => vertical ? event.clientY : event.clientX;
  const adjust = (next) => onChange(Math.max(min, Math.min(max, next)));
  return html`<div class="pane-resizer ${vertical ? 'horizontal' : ''}" role="separator" tabIndex="0" aria-label=${label}
    aria-orientation=${vertical ? 'horizontal' : 'vertical'} aria-valuenow=${Math.round(value)} aria-valuemin=${min} aria-valuemax=${max}
    onKeyDown=${(event) => {
      const delta = (vertical ? { ArrowUp: 20, ArrowDown: -20 } : { ArrowLeft: -20, ArrowRight: 20 })[event.key];
      if (delta) { event.preventDefault(); adjust(value + delta * (reverse ? -1 : 1)); }
    }} onPointerDown=${(event) => { drag.current = { at: axis(event), value }; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
    onPointerMove=${(event) => { if (drag.current) adjust(drag.current.value + (axis(event) - drag.current.at) * (reverse ? -1 : 1)); }}
    onPointerUp=${() => { drag.current = null; }} onLostPointerCapture=${() => { drag.current = null; }}></div>`;
}

// The user's shell in the code pane's worktree, whatever session is shown. Choosing another worktree replaces it.
function TerminalDock({ root }) {
  const [opened, setOpened] = useState(false), [visible, setVisible] = useState(false);
  const [height, setHeight] = useReloadState('code-terminal-height', () => 240);
  return html`<section class="terminal-dock" style=${{ height: visible ? `${height}px` : '39px' }}>
    ${visible && html`<${ResizeHandle} label="Terminal height" value=${height} onChange=${setHeight} min=${120} max=${600} vertical reverse />`}
    <div class="terminal-dock-bar"><button type="button" role="tab" aria-selected=${visible}
      onClick=${() => { setVisible(!visible); setOpened(true); }}>Terminal</button><code class="quiet">${root.branch || root.folder.split('/').at(-1)}</code>
      <span class="spacer"></span><span class="quiet">Your shell</span></div>
    ${opened && html`<${TerminalTab} root=${root} hidden=${!visible} />`}
  </section>`;
}

// Layout is controlled by App so explicit sidebar navigation can reveal the conversation.
export function Workbench({ browser, session, children, special, app, barOpen, mode, onModeChange, sessionHeader }) {
  const [width, setWidth] = useReloadState('code-chat-width', () => 430);
  // `focus` is the Chat layout's id, kept so a reload from an earlier build restores it.
  const shown = special ? 'focus' : mode;
  const canAsk = !!session && !session.cannotSend && browser.root?.targetId === session.targetId && browser.root?.folder === session.worktree;
  const onAsk = (selection) => {
    if (!canAsk) return;
    onModeChange('build'); app.askCode(selection);
  };
  // An explicit request from Ask agent also reveals the conversation on narrow layouts.
  const root = browser.root;
  const differentRoot = session && root && (root.targetId !== session.targetId || root.folder !== session.worktree);
  return html`<div class="workbench mode-${shown}">
    <header class="workbench-header">
      ${!barOpen && html`<button type="button" class="icon show-bar" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`}
      ${sessionHeader || html`<span class="branch-label">⑂ <code>${root?.branch || (root ? 'Files' : 'No worktree selected')}</code></span>`}
      <div class="workbench-controls">
      <div class="view-modes" role="group" aria-label="Layout">${[
        ['focus', 'Chat', 'Conversation'], ['build', 'Build', 'Code + conversation'], ['code', 'Code only', 'Files + terminal'],
      ].map(([name, label, description]) => html`<button type="button" aria-label=${label} aria-pressed=${shown === name} aria-describedby=${`layout-${name}`}
        title=${description} disabled=${special} onClick=${() => onModeChange(name)}>
        <span class=${`layout-icon layout-${name}`} aria-hidden="true"><i></i><i></i></span>
        <span class="layout-label"><strong>${label}</strong><small id=${`layout-${name}`}>${description}</small></span></button>`)}</div>
      ${root?.git && html`<button type="button" class="review-changes" onClick=${() => { browser.update({ review: true }); onModeChange('build'); }}>Review changes <span class="count">${browser.changed.length}</span></button>`}
      </div>
      ${differentRoot && html`<div class="code-context branch-label"><span>Code:</span><code>${root.branch || 'Files'}</code>
        <span class="code-folder">${root.folder}</span><small>Review changes applies here</small></div>`}
    </header>
    <div class="workbench-body" style=${{ '--chat-width': `${width}px` }}>
      <div class="code-column" hidden=${shown === 'focus'}><${CodePane} browser=${browser} canAsk=${canAsk} onAsk=${onAsk} />
        ${root && html`<${TerminalDock} key=${browser.id} root=${root} />`}</div>
      <${ResizeHandle} label="Conversation width" value=${width} onChange=${setWidth} min=${300} max=${900} reverse />
      <section class="chat-panel" hidden=${shown === 'code'} aria-label="Agent conversation">
        ${children}
      </section>
    </div>
  </div>`;
}
