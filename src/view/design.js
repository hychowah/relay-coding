// Worktree files and standalone versions share the same preview isolation. Chat stays in the conversation.
import { preparePreview } from './design-document.js';
import { DesignCanvas, CanvasIcon } from './design-canvas.js';
import { useMemo } from './preact.js';
import { ago, api, html, onDevice, useEffect, useLayoutEffect, useRef, useState } from './ui.js';

export const isDesign = (file) => /\.html?$/i.test(file);
export const isWorkingDesign = (file) => isDesign(file) && !file.split('/').includes('.versions');
// HTML open in a tab or changed in the worktree, outside .design/: previewed in the code pane, not discovered.
const otherHtml = (browser) => [...new Set([...browser.tabs, ...browser.changed.filter((change) => change.status !== 'deleted')
  .map((change) => change.file)].filter((file) => isDesign(file) && !file.startsWith('.design/')))];
const brief = 'Create a responsive UI mockup in a new standalone HTML file under .design/ in this worktree. Use inline CSS and inline SVG, without JavaScript or external resources. Design the following screen: ';

export function DesignList({ browser, canAsk, onAsk, openVersions, children }) {
  const files = otherHtml(browser);
  const [choice, setChoice] = useState('');
  const designs = browser.discovery?.files ?? [];
  const active = designs.includes(choice) ? choice : designs[0];
  // A newly discovered name before this one must not replace an open canvas.
  useLayoutEffect(() => { if (active && active !== choice) setChoice(active); }, [active]);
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
export function useDesignText(browser, file) {
  const [doc, setDoc] = useState(null);
  const url = file ? browser.url('text', { path: file, preview: '1' }) : null;
  const pending = useRef(null), loaded = useRef(null);
  useEffect(() => {
    setDoc(null);
    loaded.current = null;
    return () => { pending.current?.abort(); pending.current = null; };
  }, [url]);
  useEffect(() => {
    if (!url || !browser.discovery || pending.current) return;
    const revision = browser.discovery.revisions?.[file] ?? browser.discovery;
    if (loaded.current === revision) return;
    const controller = pending.current = new AbortController();
    api(url, undefined, controller.signal).then(({ ok, body }) => {
      if (controller.signal.aborted) return;
      pending.current = null;
      loaded.current = ok ? revision : null;
      setDoc({ url, body: ok ? body : { unavailable: body.error } });
    });
  }, [url, browser.discovery]);
  return doc?.url === url ? doc.body : null;
}

function DiscoveredPreview({ browser, file, choose, canAsk, onAsk, openVersions }) {
  const doc = useDesignText(browser, file);
  return html`<section class="discovered-design">
    <div class="version-bar">
      <select aria-label="Design file" value=${file} onChange=${(event) => choose(event.target.value)}>
        ${browser.discovery.files.map((name) => html`<option value=${name}>${name}</option>`)}
      </select>
      ${!onDevice(browser.root.folder) && html`<button type="button" disabled=${typeof doc?.text !== 'string' || doc.previewOnly}
        onClick=${() => openVersions(file, doc.text)}>Versions</button>`}
      <button type="button" onClick=${() => browser.open(file, null, 'code')}>Source</button>
    </div>
    <${DesignPreview} workingFile=${true} local=${!onDevice(browser.root.folder)} file=${file} text=${doc?.text} unavailable=${doc?.unavailable} canAsk=${canAsk} onAsk=${onAsk} />
  </section>`;
}

// Relay's default frame permits new tabs but blocks downloads. In a tab of its own, offer a save
// link for the checked bytes. Only app text and the file name appear in that document.
function DownloadHTML({ file, text }) {
  const [blocked, setBlocked] = useState(false);
  const download = () => {
    const tab = window === window.top ? window : window.open('about:blank', '_blank');
    setBlocked(!tab);
    if (!tab) return;
    const doc = tab.document;
    const link = doc.createElement('a');
    link.download = file.split('/').pop();
    link.href = tab.URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
    if (tab === window) {
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      return;
    }
    tab.opener = null;
    doc.title = 'Download HTML';
    doc.documentElement.lang = 'en';
    const viewport = doc.createElement('meta');
    viewport.name = 'viewport';
    viewport.content = 'width=device-width, initial-scale=1';
    doc.head.append(viewport);
    doc.documentElement.style.colorScheme = 'light dark';
    doc.body.style.cssText = 'font: 1rem/1.5 system-ui; max-width: 34rem; margin: 12vh auto; padding: 1.5rem; overflow-wrap: anywhere';
    const heading = doc.createElement('h1'), notice = doc.createElement('p');
    heading.textContent = link.download;
    notice.textContent = 'Only open this file if you trust it. Its scripts can run in your browser.';
    link.textContent = 'Save HTML file';
    doc.body.append(heading, notice, link);
  };
  return html`<button type="button" title="Open the downloaded file only if you trust its scripts" onClick=${download}>Download HTML</button>
    ${blocked && html`<span role="status">Allow pop-ups to download HTML.</span>`}`;
}

const sizes = [['Fit', 0], ['Phone', 390], ['Tablet', 768], ['Desktop', 1440]];

export function DesignPreview(props) {
  const [canvas, setCanvas] = useState(false);
  const preview = useMemo(() => props.text === undefined ? null : preparePreview(props.text, props.workingFile),
    [props.text, props.file, props.workingFile]);
  const status = props.text === undefined ? props.unavailable || 'Loading design…' : 'This file redirects. Preview is off.';
  const download = preview && props.local && props.workingFile && html`<${DownloadHTML} file=${props.file} text=${props.text} />`;
  return html`<div class="design-preview">
    ${canvas && html`<${DesignCanvas} file=${props.file} preview=${preview} status=${status}
      initialTool=${canvas} download=${download} close=${() => setCanvas(false)} />`}
    ${!preview ? html`<div class="code-status" role="status">${status}</div>`
      : html`<${DesignFrame} ...${props} preview=${preview} download=${download} setCanvas=${setCanvas} />`}
  </div>`;
}

function DesignFrame({ file, preview, download, canAsk, onAsk, setCanvas }) {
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
  return html`<div class="design-tools">
      <div role="group" aria-label="Preview width">${sizes.map(([label, value]) => html`<button type="button"
        aria-pressed=${preset === value} onClick=${() => setPreset(value)}>${label}</button>`)}</div>
      <button type="button" class="canvas-open" onClick=${() => setCanvas('pointer')}>Desktop + phone</button>
      ${preview.selectable && html`<button type="button" class="canvas-open comment-open" onClick=${() => setCanvas('comment')}>
        <${CanvasIcon} name="comment" />Comment</button>`}
      ${download}
      <span class="quiet">${width}px${scale < 1 ? ` · ${Math.round(scale * 100)}%` : ''}</span>
      ${canAsk && html`<button type="button" title="Add this file and preview width to the message draft"
        onClick=${() => onAsk(`Update the design in ${JSON.stringify(file)}. At ${width}px wide, `)}>Request changes</button>`}
    </div>
    <div class="design-stage" ref=${stage}>
      <iframe title="Design preview" referrerpolicy="no-referrer" ...${preview.ordinary}
        style=${{ width: width + 'px', height: (100 / scale) + '%', transform: `scale(${scale})` }}></iframe>
    </div>
    <div class="code-status">HTML and inline CSS only · Scripts and external assets blocked</div>`;
}

// A working design's revision is `size:modified:changed`; the most recently modified opens first.
const modified = (discovery, file) => Number(discovery.revisions?.[file]?.split(':')[1]) || 0;
const recentDesigns = (discovery) => [...(discovery?.files ?? [])]
  .sort((a, b) => modified(discovery, b) - modified(discovery, a));

// The Design button's full-screen mode: the most recent working design on both boards, with the
// pane's other tools in its file menu. Choosing another file or HTML preview spends an unsent note,
// so the menu waits until the comment is added or cancelled.
export function DesignMode({ browser, canAsk, onAsk, openVersions, close, leave }) {
  const files = recentDesigns(browser.discovery);
  const [choice, setChoice] = useState(files[0]);
  const file = files.includes(choice) ? choice : files[0];
  useLayoutEffect(() => { if (!file) leave(); }, [file]);
  if (!file) return null;
  return html`<${DesignModeFile} key=${file} ...${{ browser, file, files, choose: setChoice, canAsk, onAsk, openVersions, close, leave }} />`;
}

function DesignModeFile({ browser, file, files, choose, canAsk, onAsk, openVersions, close, leave }) {
  const doc = useDesignText(browser, file);
  const text = typeof doc?.text === 'string' ? doc.text : undefined;
  const preview = useMemo(() => text === undefined ? null : preparePreview(text, true), [text]);
  const status = !doc ? 'Loading design…' : text === undefined ? doc.unavailable : 'This file redirects. Preview is off.';
  const others = otherHtml(browser);
  const local = !onDevice(browser.root.folder);
  const menu = (busy) => html`<details class="canvas-files">
      <summary title=${file} aria-label=${`Design file: ${file}`}><strong>${file.split('/').pop()}</strong><span aria-hidden="true">▾</span></summary>
      <div class="canvas-files-menu">
        ${busy && html`<p class="quiet">Add or cancel your comment to change files.</p>`}
        <ul aria-label="Designs">${files.map((name) => html`<li key=${name}><button type="button" disabled=${busy}
          aria-current=${name === file ? 'true' : undefined} onClick=${(event) => { event.currentTarget.closest('details').open = false; choose(name); }}>
          <span>${name.replace(/^\.design\//, '')}</span>${modified(browser.discovery, name) ? html`<small>${ago(modified(browser.discovery, name))}</small>` : ''}</button></li>`)}</ul>
        ${others.length > 0 && html`<h3>Open and changed HTML</h3><ul>${others.map((name) => html`<li key=${name}><button type="button" disabled=${busy}
          onClick=${() => leave(() => browser.open(name, undefined, 'preview'))}><code>${name}</code></button></li>`)}</ul>`}
        ${canAsk && html`<button type="button" disabled=${busy} onClick=${() => leave(() => onAsk(brief))}>Add design brief to draft</button>`}
      </div>
    </details>
    ${local && html`<button type="button" disabled=${busy || text === undefined || doc.previewOnly} onClick=${() => leave(() => openVersions(file, text))}>Versions</button>`}
    <button type="button" disabled=${busy} onClick=${() => leave(() => browser.open(file, null, 'code'))}>Source</button>`;
  return html`<${DesignCanvas} file=${file} preview=${preview} status=${status} initialTool="pointer" close=${close} tools=${menu}
    download=${local && preview && html`<${DownloadHTML} file=${file} text=${text} />`} />`;
}
