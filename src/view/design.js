// Worktree files and standalone versions share the same preview isolation. Chat stays in the conversation.
import { useMemo } from './preact.js';
import { api, html, onDevice, useEffect, useLayoutEffect, useRef, useState } from './ui.js';

export const isDesign = (file) => /\.html?$/i.test(file);
const brief = 'Create a responsive UI mockup in a new standalone HTML file under .design/ in this worktree. Use inline CSS and inline SVG, without JavaScript or external resources. Design the following screen: ';

export function DesignList({ browser, canAsk, onAsk, openVersions, children }) {
  const changed = browser.changed.filter((change) => change.status !== 'deleted').map((change) => change.file);
  const files = [...new Set([...browser.tabs, ...changed].filter((file) => isDesign(file) && !file.startsWith('.design/')))];
  const [choice, setChoice] = useState('');
  const designs = browser.discovery?.files ?? [];
  const active = designs.includes(choice) ? choice : designs[0];
  return html`<section class="design-list">
    ${active && html`<${DiscoveredPreview} key=${active} browser=${browser} file=${active} choose=${setChoice}
      canAsk=${canAsk} onAsk=${onAsk} openVersions=${openVersions} />`}
    <div class="design-library"><h2>UI designs</h2>
      <p class="quiet">Put standalone HTML in <code>.design/</code> to preview it here automatically.</p>
      ${browser.discovery?.error && html`<p class="error">${browser.discovery.error}</p>`}
      ${browser.discovery?.truncated && html`<p class="quiet">Only some designs could be listed.</p>`}
      ${canAsk && html`<button class="primary" type="button" onClick=${() => onAsk(brief)}>Add design brief to draft</button>`}
      ${children}
      <h3>Open and changed HTML files</h3>
      ${browser.error && html`<p class="error">${browser.error}</p>`}
      ${!files.length && html`<p class="quiet">No other HTML files open or changed.</p>`}
      ${files.map((file) => html`<button class="design-file" key=${file} type="button"
        onClick=${() => browser.open(file, undefined, 'preview')}><code>${file}</code><span>Preview →</span></button>`)}
    </div>
  </section>`;
}

// Read the selected design only when its revision changes. For hosts without timestamps,
// fall back to the discovery tick. Keep the previous document mounted while loading.
function DiscoveredPreview({ browser, file, choose, canAsk, onAsk, openVersions }) {
  const [doc, setDoc] = useState(null);
  const revision = browser.discovery.revisions?.[file] ?? browser.discovery;
  const pending = useRef(null), loaded = useRef(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (pending.current || loaded.current === revision) return;
    const controller = pending.current = new AbortController();
    api(browser.url('text', { path: file }), undefined, controller.signal).then(({ ok, body }) => {
      pending.current = null;
      if (controller.signal.aborted) return;
      if (ok) loaded.current = revision;
      setDoc(ok ? body : { unavailable: body.error });
    });
  }, [browser.discovery]);
  return html`<section class="discovered-design">
    <div class="version-bar">
      <select aria-label="Design file" value=${file} onChange=${(event) => choose(event.target.value)}>
        ${browser.discovery.files.map((name) => html`<option value=${name}>${name}</option>`)}
      </select>
      ${!onDevice(browser.root.folder) && html`<button type="button" disabled=${typeof doc?.text !== 'string'}
        onClick=${() => openVersions(file, doc.text)}>Versions</button>`}
      <button type="button" onClick=${() => browser.open(file, null, 'code')}>Source</button>
    </div>
    ${doc?.text !== undefined ? html`<${DesignPreview} file=${file} text=${doc.text} canAsk=${canAsk} onAsk=${onAsk} />`
      : html`<p class="quiet explorer-note" role="status">${doc?.unavailable || 'Loading design…'}</p>`}
  </section>`;
}

// An empty sandbox gives the document an opaque origin and no script, form or popup privileges.
// Tighten the screen's inherited policy before any file bytes, including for same-host assets.
const prefix = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">`;
const sizes = [['Fit', 0], ['Phone', 390], ['Tablet', 768], ['Desktop', 1440]];

// Parse the same bytes in a detached document so quoting, attribute order and character
// references follow HTML rules. Never mount a frame for a redirect, even on file refresh.
export function DesignPreview(props) {
  const redirects = useMemo(() => {
    if (!/<meta/i.test(props.text)) return false;
    const doc = new DOMParser().parseFromString(prefix + props.text, 'text/html');
    return Array.from(doc.querySelectorAll('meta[http-equiv]')).some((meta) =>
      meta.getAttribute('http-equiv').trim().toLowerCase() === 'refresh');
  }, [props.text]);
  return redirects ? html`<div class="code-status" role="status">This file redirects. Preview is off.</div>`
    : html`<${DesignFrame} ...${props} />`;
}

function DesignFrame({ file, text, canAsk, onAsk }) {
  const stage = useRef(null);
  const [preset, setPreset] = useState(0), [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)));
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  // Size the actual viewport for media queries, then shrink wide designs to fit the pane.
  const width = preset || available;
  const scale = available && width ? Math.min(1, available / width) : 1;
  return html`<div class="design-preview">
    <div class="design-tools">
      <div role="group" aria-label="Preview width">${sizes.map(([label, value]) => html`<button type="button"
        aria-pressed=${preset === value} onClick=${() => setPreset(value)}>${label}</button>`)}</div>
      <span class="quiet">${width}px${scale < 1 ? ` · ${Math.round(scale * 100)}%` : ''}</span>
      ${canAsk && html`<button type="button" title="Add this file and preview width to the message draft"
        onClick=${() => onAsk(`Update the design in ${JSON.stringify(file)}. At ${width}px wide, `)}>Request changes</button>`}
    </div>
    <div class="design-stage" ref=${stage}>
      <iframe title="Design preview" sandbox="" referrerpolicy="no-referrer" srcdoc=${prefix + text}
        style=${{ width: width + 'px', height: (100 / scale) + '%', transform: `scale(${scale})` }}></iframe>
    </div>
    <div class="code-status">HTML and inline CSS only · Scripts and external assets blocked</div>
  </div>`;
}
