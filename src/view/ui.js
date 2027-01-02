// Shared drawing: htm bound to Preact, Markdown without HTML, the one diff renderer, and small formats.
// All session text is untrusted: it is rendered as text, or as Markdown with raw HTML escaped.
export { html, render, useState, useEffect, useLayoutEffect, useMemo, useRef } from './preact.js';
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
// `file:` is refused by default. Here it never becomes an address: it is a file of the session (`files`), or only its label.
const usual = markdown.validateLink;
markdown.validateLink = (href) => usual(href) || /^file:\/\/(?:\/|wsl(?:\.localhost|\$)\/)/i.test(href);

// The names this app answers to, one of which the page itself has. A link to one would lead back into the app.
const ownHosts = () => [globalThis.location?.host, ...(globalThis.document?.querySelector('meta[name="app-hosts"]')?.content.split(' ') ?? [])];
// Without the slashes `http:api/x` is relative to this app, so they are required.
function leadsOut(href) {
  if (/^mailto:/i.test(href)) return true;
  if (!/^https?:\/\//i.test(href)) return false;
  try { return !ownHosts().includes(new URL(href).host); } catch { return false; }
}
const escape = markdown.utils.escapeHtml;
// Not a <button>, whose label does not wrap with the sentence around it.
const openFile = (file) => `<span role="button" tabindex="0" class="file-link" title="${escape(file.path)}" data-path="${escape(file.path)}" data-line="${file.line ?? ''}">`;
const openLink = markdown.renderer.rules.link_open ?? ((tokens, index, options, env, self) => self.renderToken(tokens, index, options));
markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
  const href = tokens[index].attrGet('href') || '';
  // What closes each link that is open. An address in a link's label is a link too, and is then only text.
  const closes = env.closes ??= [], inside = closes.some(Boolean);
  closes.push('');
  if (inside) return '';
  if (leadsOut(href)) {
    closes[closes.length - 1] = '</a>';
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
    return openLink(tokens, index, options, env, self);
  }
  const file = env.files?.linked(href);
  if (!file) return '';
  closes[closes.length - 1] = '</span>';
  return openFile(file);
};
markdown.renderer.rules.link_close = (tokens, index, options, env) => env.closes.pop();
// Agents also write a file's address with its spaces as they are, which Markdown takes for plain text. It counts only
// when it ends as a file's name does, so that words in brackets after a label stay words.
markdown.inline.ruler.after('link', 'spaced_file', (state, silent) => {
  if (!state.env.files || state.src[state.pos] !== '[') return false;
  const labelEnd = state.md.helpers.parseLinkLabel(state, state.pos, true);
  const [whole, address] = (labelEnd >= 0 && /^\]\(((?:[^()<>\n"]|\([^()<>\n"]*\)){1,2000})\)/.exec(state.src.slice(labelEnd, labelEnd + 2004))) || [];
  if (!address?.includes(' ') || !/\.\w{1,10}(?:[:#][\w:-]+)?$/.test(address)) return false;
  // Only a last `#` with no dot after it starts a fragment; any other is part of a name, as in `drawing #1.pdf`.
  const end = address.search(/#[\w:-]*$/), name = end < 0 ? address : address.slice(0, end);
  const href = state.md.normalizeLink(name.replaceAll('#', '%23') + address.slice(name.length));
  if (!state.env.files.linked(href)) return false;
  if (!silent) {
    const { pos, posMax } = state;
    state.push('link_open', 'a', 1).attrs = [['href', href]];
    state.pos = pos + 1;
    state.posMax = labelEnd;
    state.linkLevel++;
    state.md.inline.tokenize(state);
    state.linkLevel--;
    state.push('link_close', 'a', -1);
    state.posMax = posMax;
  }
  state.pos = labelEnd + whole.length;
  return true;
});
// A file's path that is no link is its control too, as code or, when it is absolute, in a sentence. Inside a link it is
// part of that link's label.
const written = (text, env) => env.closes?.length ? undefined : env.files?.written(text);
for (const kind of ['code_inline', 'fence', 'code_block']) {
  const draw = markdown.renderer.rules[kind];
  markdown.renderer.rules[kind] = (tokens, index, options, env, self) => {
    const code = draw(tokens, index, options, env, self), file = written(tokens[index].content.trim(), env);
    return file ? `${openFile(file)}${code}</span>` : code;
  };
}
markdown.renderer.rules.text = (tokens, index, options, env) => tokens[index].content.split(/(\s+)/).map((word) => {
  const start = word.startsWith('(') ? 1 : 0;
  if (!/^(?:\/|\\\\)/.test(word.slice(start, start + 2))) return escape(word);
  let end = word.length;
  while (end > start && '.,;:!?)"\''.includes(word[end - 1])) end--;
  const path = word.slice(start, end), file = written(path, env);
  return file ? `${escape(word.slice(0, start))}${openFile(file)}${escape(path)}</span>${escape(word.slice(end))}` : escape(word);
}).join('');
// Markdown would take some backslashes of a path that Windows shows.
markdown.inline.ruler.before('escape', 'windows_path', (state, silent) => {
  // After a backslash, the path is written with its backslashes escaped, and Markdown reads it right.
  if (!state.src.startsWith('\\\\wsl', state.pos) || state.src[state.pos - 1] === '\\') return false;
  const [path] = /^\\\\wsl(?:\.localhost|\$)\\[^\s<>"`|*?()[\]]*/i.exec(state.src.slice(state.pos, state.pos + 4096)) ?? [];
  if (!path) return false;
  // Not `text`, in which a name such as `NOTES.md` would become a web address.
  if (!silent) Object.assign(state.push('text_special', '', 0), { content: path, markup: path });
  state.pos += path.length;
  return true;
});
// An image would load as the text is drawn, and only from this app: the page's policy refuses every other source.
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);

/**
 * Untrusted Markdown. Its web and mail links open outside, and nothing in it leads to this app or loads anything. An
 * address that is neither shows as its label, unless `files` makes it a file's control: `files.linked(href)`, and
 * `files.written(text)` for text that is no link, answer `{path, line?}` or nothing, and `files.open` gets that when the user presses it. Keep `files` the same object while it means the same.
 */
export function Markdown({ text, files }) {
  const contents = useMemo(() => ({ __html: markdown.render(text, { files }) }), [text, files]);
  const press = (event) => {
    const link = event.target.closest?.('.file-link');
    if (!link || (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    files.open({ path: link.dataset.path, line: Number(link.dataset.line) || undefined });
  };
  return html`<div class="markdown" onClick=${files && press} onKeyDown=${files && press} dangerouslySetInnerHTML=${contents} />`;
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
    return { ok: response.ok && (body !== undefined || parsed != null), status: response.status, body: parsed ?? {} };
  } catch {
    return { ok: false, unanswered: true, body: { error: 'The coding app did not answer.' } };
  } finally {
    // Let the caller apply the outcome to the screen before a reload can save it.
    if (release) setTimeout(release, 0);
  }
}

/** What the page and Relay say of a linked decision that is not there. `unread`: the mailbox could not be read, so it may be. */
export const goneWords = (unread) => unread ? 'This decision could not be read just now.' : 'This decision is no longer open.';

const MARKS = { claude: '✱', codex: '>_', antigravity: '▲', opencode: '◧' };
// A folder on another device is `<device>:<path>` (devices.ts, docs/api.md); one on this computer is an absolute path.
export const onDevice = (folder) => !!folder && !folder.startsWith('/');

/** Each agent's name, as the screen shows it where the server gives none. */
export const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };
// A session's permission mode as its agent's choices name it, else as recorded.
export const permissionLabel = (session) => session.choices?.permissionModes?.find((option) => option.id === session.permissionMode)?.label
  ?? session.permissionMode;
/** Whether a reply by `used`, a full model id, can be one of the chosen `model`: an alias such as opus[1m], or that id, which the reply may give with its date. */
const isOfModel = (model, used) => {
  const name = model.replace(/\[.*\]$/, '');
  return name.includes('-') ? used.startsWith(name) && /^(-\d{8})?$/.test(used.slice(name.length)) : used.split('-').includes(name);
};
/**
 * The words for a session's model and thinking effort: `rows` for its details and `line` for its panel on the graph.
 * The message box's button (composer.js) shows the values as they are, without words for what is not known.
 * A Claude Code session has in `claudeSettings` its job's saved choice and in `lastUsed` what its latest reply ran with.
 * An explicit choice counts, because the next message uses it. For Default, or a choice that is not known, the line has
 * what the reply used, and the details say that it is that. `known`: the line names something. Another agent's details
 * leave out what its page does not name.
 */
export function modelAndEffort(session) {
  const claude = session.agent === 'claude', { model, effort, lastUsed } = (claude ? session.claudeSettings : session) ?? {};
  const read = (choice, last) => choice && choice !== 'default' ? { value: choice, detail: choice }
    : { value: last, isDefault: !!choice, isLast: !choice && !!last, detail: !choice ? last : last ? `Default, last used ${last}` : 'Default' };
  const runs = read(model, lastUsed?.model), thinks = read(effort, lastUsed?.effort);
  // A model's default effort is its own: what another model ran with says nothing of it.
  if (thinks.value !== effort && lastUsed && runs.value !== lastUsed.model && !isOfModel(runs.value, lastUsed.model)) thinks.value = undefined;
  const words = [runs.value ?? (runs.isDefault ? 'default model' : 'model unavailable'),
    thinks.value ? `${thinks.value} effort` : thinks.isDefault ? 'default effort' : ['antigravity', 'opencode'].includes(session.agent) && model ? '' : 'effort unavailable']; // their models can have no efforts
  const known = [runs, thinks].some(({ value, isDefault }) => value || isDefault);
  return { known, line: known ? words.filter(Boolean).join(' · ') : 'model and effort unavailable',
    rows: [[runs.isLast ? 'Last used model' : 'Model', runs.detail], [thinks.isLast ? 'Last used thinking effort' : 'Thinking effort', thinks.detail]]
      .filter(([, detail]) => claude || detail).map(([label, detail]) => [label, detail ?? 'Unavailable']) };
}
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
  blocked: 'Paused at a prompt', held: 'Messages wait for you', idle: 'Idle', unread: 'Unread reply', stopped: 'Stopped' };

export const WorkingMark = () => html`<span class="working-mark" aria-hidden="true"><i></i><i></i><i></i></span>`;

export function StatusBadge({ session, unread }) {
  const status = session.asking || session.prompt?.group || session.prompt?.question ? 'reply' : session.held && session.status === 'idle' ? 'held' : session.status === 'idle' && unread ? 'unread' : session.status;
  return html`<span class="badge ${status}">${status === 'running' && html`<${WorkingMark} />`}${statusLabels[status]}</span>`;
}
