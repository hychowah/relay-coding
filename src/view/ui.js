// Shared drawing: htm bound to Preact, Markdown without HTML, the one diff renderer, and small formats.
// All session text is untrusted: it is rendered as text, or as Markdown with raw HTML escaped.
export { html, render, useState, useEffect, useLayoutEffect, useRef } from './preact.js';
import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from './preact.js';
import { holdReload } from './refresh.js';
import markdownit from './markdown-it.js';

/**
 * A component whose module loads the first time it is drawn, so the page starts without it. Until then it shows
 * `waiting`. A module that cannot load, because the browser is offline or the file belongs to a build this server no
 * longer has, shows a reload message.
 */
export function lazy(load, name, waiting = '') {
  let loading = null, component = null, failed = false;
  return function Lazy(props) {
    const [, redraw] = useState(0);
    useEffect(() => {
      if (component || failed) return;
      let shown = true;
      loading ??= load().then((module) => { component = module[name]; }, () => { failed = true; });
      loading.then(() => { if (shown) redraw((count) => count + 1); });
      return () => { shown = false; };
    }, []);
    if (component) return html`<${component} ...${props} />`;
    return failed ? html`<p class="error line" role="status">This part of the screen could not be loaded. Reload the screen to try again.</p>` : waiting;
  };
}

const markdown = markdownit({ html: false, linkify: true });
const openLink = markdown.renderer.rules.link_open ?? ((tokens, index, options, env, self) => self.renderToken(tokens, index, options));
markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
  // Repository documents cannot navigate relative to the app or load embedded resources.
  if (env.document) {
    env.externalLink = /^(https?:\/\/|mailto:)/i.test(tokens[index].attrGet('href') || '');
    if (!env.externalLink) return '';
  }
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return openLink(tokens, index, options, env, self);
};
markdown.renderer.rules.link_close = (tokens, index, options, env, self) =>
  env.document && !env.externalLink ? '' : self.renderToken(tokens, index, options);
const renderImage = markdown.renderer.rules.image;
// Design frames inherit the screen’s permission to load data: images. Chat still shows their alt text.
markdown.renderer.rules.image = (tokens, index, options, env, self) => {
  const image = tokens[index];
  if (env.document || /^data:/i.test(image.attrGet('src'))) return markdown.utils.escapeHtml(image.content);
  return renderImage(tokens, index, options, env, self);
};

export function Markdown({ text, document = false }) {
  const contents = useMemo(() => ({ __html: markdown.render(text, { document }) }), [text, document]);
  return html`<div class="markdown" dangerouslySetInnerHTML=${contents} />`;
}

const icons = {
  folder: 'M2 5h5l2 2h8v8H2z',
  branch: 'M5 4v12M5 12c5 0 8-2 8-7M11 6l2-2 2 2',
  settings: 'M3 6h3m4 0h7M3 14h7m4 0h3M6 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0m4 8a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  finish: 'M4 10l4 4 8-9',
  restore: 'M7 3L3 7l4 4M3 7h9a5 5 0 0 1 0 10H7',
  usage: 'M2 15h15M4 12V8m5 4V3m5 9V6',
  search: 'M3.5 9a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0M13 13l4 4',
};
/** One of the left bar's icons, by name. */
export const BarIcon = ({ name }) => html`<svg class="bar-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 20 20"
  fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d=${icons[name]} /></svg>`;

// Keep the outgoing contents just long enough for the grid row to collapse. Closed diffs and
// nested steps can be large. Release them immediately when there is no transition.
export function Fold({ open, children }) {
  const box = useRef(null), last = useRef(null);
  const [, redraw] = useState(0);
  if (open) last.current = children;
  useLayoutEffect(() => {
    if (open || !last.current) return;
    let closing = true;
    const release = () => {
      if (closing) { last.current = null; redraw((count) => count + 1); }
    };
    const transition = box.current.getAnimations().find((item) => item.transitionProperty === 'grid-template-rows');
    if (transition) transition.finished.then(release, release);
    else release();
    return () => { closing = false; };
  }, [open]);
  return html`<div class="fold" ref=${box} data-open=${open} inert=${!open}><div class="fold-clip">${last.current}</div></div>`;
}

/** One file's diff: {file, added, removed, hunks:[{lines:[{kind, text, oldLine?, newLine?}]}]}. */
export const DiffView = ({ diff }) => html`<div class="diff">
  ${diff.hunks.map((hunk) => html`<div class="hunk">${hunk.lines.map((line) => html`<div class="line ${line.kind}">
    <span class="number">${line.kind === 'add' ? line.newLine ?? '' : line.oldLine ?? ''}</span>
    <span class="sign">${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
    <span class="code">${line.text}</span></div>`)}</div>`)}
</div>`;

export const Counts = ({ added, removed }) => html`<span class="counts">${added ? html`<span class="added">+${added}</span>` : ''}${removed ? html`<span class="removed">-${removed}</span>` : ''}</span>`;

export function ago(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 60 / 24)}d`;
}

/** The same as a phrase: "just now" or "5m ago". */
export const since = (at) => ago(at) === 'just now' ? 'just now' : `${ago(at)} ago`;

/** When something rested was last active, within a sentence: today as `since` says it, then by the days of the calendar. */
export function lastActive(at, now = Date.now()) {
  const midnight = (time) => new Date(time).setHours(0, 0, 0, 0), days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  return days < 1 ? since(at) : days === 1 ? 'yesterday' : days < 14 ? `${days} days ago` : `${Math.floor(days / 7)} weeks ago`;
}

/** A message's date and time, with the year only when it is not this year's. */
export function time(at, now = Date.now()) {
  const when = new Date(at);
  const year = when.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric';
  return when.toLocaleString([], { year, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function duration(ms) {
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round(ms % 60_000 / 1000)}s`;
}

/** One fetch at a time; changes that arrive meanwhile become one more fetch. */
export function oneAtATime(load) {
  // Even a synchronous throw must settle after running has been assigned.
  const run = async () => load();
  let running = null, again = false;
  return () => {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await run(); } catch (error) { console.error(error); }
      } while (again);
      running = null;
    })();
    return running;
  };
}

/** The API path of a conversation ({conversation: {agent, id}}), as a bar row, a snapshot's session and a started draft carry it. */
export const pathOf = ({ conversation }) => `/api/conversations/${conversation.agent}/${encodeURIComponent(conversation.id)}`;

/** A call to this app's own API. Answers {ok, body}; a failed call carries the app's reason in body.error, and
 * `unanswered` when no answer came, so a write may or may not have happened. A read can observe
 * each decoded chunk's byte count while the browser consumes its JSON response. */
export async function api(path, body, signal, onChunk) {
  const release = body === undefined ? null : holdReload();
  try {
    const response = await fetch(path, body === undefined ? { signal } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body instanceof Blob ? body : JSON.stringify(body) });
    const data = onChunk && response.body ? new Response(response.body.pipeThrough(new TransformStream({
      transform(chunk, out) { onChunk(chunk.byteLength); out.enqueue(chunk); },
    }))) : response;
    const parsed = await data.json().catch(() => undefined);
    return { ok: response.ok && (body !== undefined || parsed != null), body: parsed ?? {} };
  } catch {
    return { ok: false, unanswered: true, body: { error: 'The coding app did not answer.' } };
  } finally {
    // Let the caller apply the outcome to the screen before a reload can save it.
    if (release) setTimeout(release, 0);
  }
}

const MARKS = { claude: '✱', codex: '>_', antigravity: '▲' };
// A folder on another device is `<device>:<path>` (devices.ts, docs/api.md); one on this computer is an absolute path.
export const onDevice = (folder) => !!folder && !folder.startsWith('/');

/** Each agent's name, as the screen shows it where the server gives none. */
export const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
// A session's permission mode as its agent's choices name it, else as recorded.
export const permissionLabel = (session) => session.choices?.permissionModes?.find((option) => option.id === session.permissionMode)?.label
  ?? session.permissionMode;
export const AgentMark = ({ agent }) => html`<span class="mark ${Object.hasOwn(MARKS, agent) ? agent : 'claude'}" aria-hidden="true">${MARKS[agent] ?? MARKS.claude}</span>`;

/** Calls `close` for a press outside the element of `box` while `active`. The press still does its own job. */
export function usePressOutside(active, box, close) {
  useEffect(() => {
    if (!active) return;
    const outside = (event) => { if (!box.current?.contains(event.target)) close(); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [active]);
}

/** Calls `close` for Escape while the panel shows, unless something in it used the key: a menu, the input method, or a dialog
 * over it such as the picture editor, which keeps what was drawn. */
export function useEscape(close) {
  const now = useRef(close);
  now.current = close;
  useEffect(() => {
    const key = (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !document.querySelector('dialog[open]')) now.current();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
}

/**
 * A button that shows its action once armed and acts on the next press. The caller arms it; it disarms itself when a
 * mouse leaves it or a press lands elsewhere. Spread `disarms` on the button. A phone reports the pointer, and an
 * emulated mouse, leaving as each tap ends, so leaving counts only for a real mouse, or a second tap could never act.
 */
export function useArmed() {
  const [armed, setArmed] = useState(false), button = useRef(null);
  usePressOutside(armed, button, () => setArmed(false));
  return { armed, setArmed, disarms: { ref: button, onPointerLeave: (event) => { if (event.pointerType === 'mouse') setArmed(false); } } };
}

/** A field for a whole number the user saves by button or Enter. `save(number)`, with null for an empty field, answers why
 * it failed, or nothing once it is saved and the field closes. Spread `field` on the input. */
export function useNumberSetting(save) {
  const input = useRef(null), [saving, setSaving] = useState(false), [error, setError] = useState('');
  async function submit() {
    // An incomplete number also reads as empty. Only a valid empty field counts as one.
    if (saving || !input.current.reportValidity()) return;
    const { value, valueAsNumber } = input.current;
    setSaving(true);
    const failure = await save(value === '' ? null : valueAsNumber);
    if (failure) { setError(failure); setSaving(false); }
  }
  return { saving, error, submit, field: { ref: input, type: 'number', step: '1',
    onKeyDown: (event) => { if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); } } } };
}

const statusLabels = { running: 'Working', reply: 'Waiting for your reply', waiting: 'Needs approval',
  blocked: 'Paused at a prompt', idle: 'Idle', unread: 'Unread reply', stopped: 'Stopped' };

export const WorkingMark = () => html`<span class="working-mark" aria-hidden="true"><i></i><i></i><i></i></span>`;

export function StatusBadge({ session, unread }) {
  const status = session.asking || session.prompt?.group || session.prompt?.question ? 'reply' : session.status === 'idle' && unread ? 'unread' : session.status;
  return html`<span class="badge ${status}">${status === 'running' && html`<${WorkingMark} />`}${statusLabels[status]}</span>`;
}
