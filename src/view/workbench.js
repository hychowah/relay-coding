// Layout owns pane sizes and visibility. Session content remains mounted when chat is collapsed;
// terminal activation is local to the code pane's worktree and is never restored after a reload.
import { html, lazy, onDevice, pathOf, useEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { CanvasSavedDesigns, VersionDialog } from './design-versions.js';
import { CanvasIcon, DesignSessions } from './design-canvas.js';
import { DesignMode } from './design.js';
import { CodePane } from './code-browser.js';
import { cannotFor, followUpKind, postMessage, waitsFor } from './composer-send.js';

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
// In the Terminal layout (`full`) it fills the workbench. Pressing that layout's button opens the shell (`start`); a
// layout restored by a reload, or a worktree chosen while it shows, offers the open instead of opening by itself, and
// so does a shell that ended there.
function TerminalDock({ root, full, start }) {
  const [opened, setOpened] = useState(false), [visible, setVisible] = useState(false);
  const [run, setRun] = useState(0), [ended, setEnded] = useState(false); // `run` counts the shells opened here
  const [height, setHeight] = useReloadState('code-terminal-height', () => 240);
  useEffect(() => { if (start) setOpened(true); }, [start]);
  const live = opened || start, shown = visible || full;
  const name = root.branch || root.folder.split('/').at(-1);
  const again = () => { setEnded(false); setRun(run + 1); };
  return html`<section class="terminal-dock" style=${{ height: full ? undefined : visible ? `${height}px` : '39px' }}>
    ${visible && !full && html`<${ResizeHandle} label="Terminal height" value=${height} onChange=${setHeight} min=${120} max=${600} vertical reverse />`}
    <div class="terminal-dock-bar"><button type="button" role="tab" aria-selected=${shown}
      onClick=${() => { if (!full) setVisible(!visible); setOpened(true); }}>Terminal</button><code class="quiet">${name}</code>
      <span class="spacer"></span>${full && live && ended ? html`<button type="button" onClick=${again}>Open a new shell</button>` : html`<span class="quiet">Your shell</span>`}</div>
    ${live ? html`<${TerminalTab} key=${run} root=${root} hidden=${!shown} onEnded=${() => setEnded(true)} />`
      : full && html`<div class="terminal-start"><button type="button" onClick=${() => setOpened(true)}>Open the terminal in <code>${name}</code></button></div>`}
  </section>`;
}

// Layout is controlled by App so explicit sidebar navigation can reveal the conversation.
export function Workbench({ browser, session, children, special, app, barOpen, mode, onModeChange, sessionHeader, destinations, opened, snapshotError }) {
  const root = browser.root;
  // A later workspace presentation or file refresh must not replace the editor or redirect a save.
  const [design, setDesign] = useState(null);
  const openVersions = (file, snapshot) => setDesign({ root, file, snapshot });
  // The Design button's full-screen canvas, for this worktree only. Leaving it for one of the pane's tools
  // shows Code only, where those tools draw.
  const [canvas, setCanvas] = useState(null);
  useEffect(() => setCanvas(null), [browser.id]);
  const leave = (after) => { setCanvas(null); if (after) { onModeChange('code'); after(); } };
  // The user's terminal is a shell on this computer, so a worktree on another device has none.
  const shell = root && !onDevice(root.folder);
  // `focus` is the Chat layout's id, kept so a reload from an earlier build restores it. Terminal with no worktree to
  // open a shell in, as after choosing All projects, shows Code only.
  const shown = special ? 'focus' : mode === 'terminal' && !root ? 'code' : mode;
  // The worktree the Terminal button was just pressed for. Pressing it opens that worktree's shell; any change of
  // worktree spends it, so coming back to one never opens a shell by itself.
  const [shellFor, setShellFor] = useState(null);
  useEffect(() => setShellFor(null), [browser.id]);
  const matchingComposer = !!session && !!root && !session.cannotSend && app.canAskCode() && root.folder === session.worktree;
  const canAsk = matchingComposer && root.targetId === session.targetId;
  const onAsk = (reference) => {
    if (!canAsk) return;
    onModeChange('focus'); app.askCode(reference);
    recordActivity('code.ask', { phase: 'succeeded' });
  };
  // A reply that asks takes any message as its answer. A prompt, an approval or a question of its own form does not.
  const mustAnswer = !!session && (session.status === 'blocked' || (session.asking && session.status === 'waiting'));
  // A destination choice opens a conversation. Sending requires a separate press after that exact
  // conversation's snapshot and matching composer have arrived. A comment goes as a message of its own and
  // leaves the composer's draft alone; `append` puts one that could not be sent into that draft.
  const designSessions = {
    destinations, opened, open: (conversation) => app.openConversation(conversation, true),
    ready: matchingComposer && !session.instead && !snapshotError && !mustAnswer && !waitsFor(session) && pathOf(session) === opened,
    kind: session && followUpKind(session),
    error: snapshotError || session?.cannotSend
      || (session?.instead ? cannotFor(session.instead) : '')
      || (mustAnswer ? 'This session is waiting for your answer. Answer it in Chat first.' : '') || (session ? waitsFor(session) : ''),
    async send(text, requestId) {
      const outcome = await postMessage(session, { text, requestId });
      app.refresh();
      app.reloadBar();
      return outcome;
    },
    append(path, text) {
      if (!designSessions.ready || opened !== path || !destinations.some((row) => pathOf(row) === path)) return false;
      onModeChange('focus'); app.askCode(text);
      return true;
    },
  };
  const designs = browser.discovery?.files.length ?? 0;
  // An explicit request from Ask agent also reveals the conversation on narrow layouts.
  const differentRoot = session && root && (root.targetId !== session.targetId || root.folder !== session.worktree);
  return html`<div class="workbench mode-${shown}">
    <header class="workbench-header">
      ${!barOpen && html`<button type="button" class="icon show-bar" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`}
      ${sessionHeader || html`<span class="branch-label">⑂ <code>${root?.branch || (root ? 'Files' : 'No worktree selected')}</code></span>`}
      <div class="workbench-controls">
      <div class="view-modes" role="group" aria-label="Layout">${[
        ['focus', 'Chat', 'Conversation'], ['code', 'Code only', 'Files + terminal'],
        ['terminal', 'Terminal', 'Your shell in this worktree'],
      ].map(([name, label, description]) => html`<button type="button" aria-label=${label} aria-pressed=${shown === name} aria-describedby=${`layout-${name}`}
        title=${description} disabled=${special || (name === 'terminal' && !shell)}
        onClick=${() => { if (name === 'terminal') setShellFor(browser.id); onModeChange(name); recordActivity('layout.select', { phase: 'succeeded', target: name }); }}>
        <span class=${`layout-icon layout-${name}`} aria-hidden="true">${name === 'terminal' ? '>_' : html`<i></i><i></i>`}</span>
        <span class="layout-label"><strong>${label}</strong><small id=${`layout-${name}`}>${description}</small></span></button>`)}</div>
      ${root && !special && html`<button type="button" class=${`design-button ${designs ? 'has-designs' : ''}`} aria-label="Design"
        title=${designs ? 'Open the design canvas: desktop and phone' : 'Designs in this worktree’s .design folder'}
        aria-pressed=${!!canvas || (shown === 'code' && browser.pane === 'design')}
        onClick=${() => { if (designs) setCanvas(browser.id); else { browser.update({ pane: 'design' }); onModeChange('code'); }
          recordActivity('design.open', { phase: 'succeeded' }); }}><${CanvasIcon} name="palette" /><strong>Design</strong>${designs ? html`<span class="count">${designs}</span>` : browser.discovery?.latest ? ' •' : '' }</button>`}
      ${root?.git && html`<button type="button" class="review-changes" onClick=${() => { browser.update({ pane: 'changes' }); onModeChange('code'); recordActivity('changes.review', { phase: 'succeeded' }); }}>Review changes <span class="count">${browser.changed.length}</span></button>`}
      </div>
      ${differentRoot && html`<div class="code-context branch-label"><span>Code:</span><code>${root.branch || 'Files'}</code>
        <span class="code-folder">${root.folder}</span><small>Review changes applies here</small></div>`}
    </header>
    <div class="workbench-body">
      <div class="code-column" hidden=${shown === 'focus'}><${DesignSessions.Provider} value=${designSessions}><${CodePane} browser=${browser} canAsk=${canAsk} onAsk=${onAsk}
        openVersions=${openVersions} editingDesign=${!!design} /></${DesignSessions.Provider}>
        ${shell && html`<${TerminalDock} key=${browser.id} root=${root} full=${shown === 'terminal'} start=${shown === 'terminal' && shellFor === browser.id} />`}</div>
      <section class="chat-panel" hidden=${shown === 'code' || shown === 'terminal'} aria-label="Agent conversation">
        ${children}
      </section>
    </div>
    ${canvas === browser.id && html`<${DesignSessions.Provider} value=${designSessions}><${DesignMode} browser=${browser} canAsk=${canAsk}
      onAsk=${onAsk} openVersions=${openVersions} close=${() => leave()} leave=${leave}
      savedDesigns=${(busy, brief) => html`<${CanvasSavedDesigns} root=${root} files=${browser.discovery?.files} busy=${busy}
        openVersions=${(file) => leave(() => openVersions(file))}>${brief}</${CanvasSavedDesigns}>`} /></${DesignSessions.Provider}>`}
    ${design && html`<${VersionDialog} ...${design} close=${() => setDesign(null)} />`}
  </div>`;
}
