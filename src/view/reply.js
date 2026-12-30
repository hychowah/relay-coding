// An agent's reply as Markdown, where a link to a file of the session's folder opens that file in the viewer. The reply is
// untrusted: drawing it asks the server for nothing, and only the user's press asks for a file. The server decides the
// folder and checks the path itself (`/file` in docs/api.md); what is decided here is only what looks like a file.
import { Markdown, html, pathOf, useMemo, useRef, useState } from './ui.js';

// Files that are never text and that the viewer has no kind for, so a press could only be refused. One that is missing here
// costs the reader that press.
const NEVER_SHOWN = new Set(('zip tar gz tgz bz2 xz 7z rar zst jar war whl apk dmg iso deb rpm doc docx xls xlsx ppt pptx odt ods odp epub '
  + 'mp3 wav ogg m4a flac aac mp4 mov avi mkv webm ttf otf woff woff2 exe dll so dylib bin o a class pyc wasm '
  + 'sqlite sqlite3 db parquet pkl npy npz bmp tif tiff ico heic avif psd').split(' '));

/**
 * The file a link's address `href` names in `folder`, the session's: `{path, line?}` with the path relative and
 * normalized, or nothing for any other address. It takes what agents write: relative or absolute, also as `file://`,
 * percent-encoded, with a line as `:42`, `:42:7`, `:42-50` or `#L42`.
 */
export function pathIn(folder, href) {
  if (href.includes('?') || href.startsWith('//')) return;
  const [, address, fragment] = /^([^#]*)#?(.*)$/s.exec(href);
  let named;
  try { named = decodeURIComponent(address.replace(/^file:\/\/(?=\/)/i, '')); } catch { return; }
  // Only after a name with a dot or a slash: `localhost:3000` is no file.
  const place = /:(\d+)(?:[:-]\d+){0,3}$/.exec(named), counts = place && /[./]/.test(named.slice(0, place.index));
  const before = counts ? named.slice(0, place.index) : named;
  const line = Number(counts ? place[1] : /^L(\d+)/i.exec(fragment)?.[1]) || undefined;
  if (!before || /^[a-z][a-z0-9+.-]*:/i.test(before) || /[\\\x00-\x1f]/.test(before) || before.startsWith('~/') || before.endsWith('/')) return;
  const parts = [];
  for (const part of (before.startsWith('/') ? before : `${folder}/${before}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const whole = `/${parts.join('/')}`, root = folder.replace(/\/+$/, '');
  if (!whole.startsWith(`${root}/`)) return;
  const path = whole.slice(root.length + 1), name = path.split('/').at(-1);
  if (!path || path.split('/').some((part) => part.toLowerCase() === '.git')) return;
  if (name.includes('.') && NEVER_SHOWN.has(name.split('.').at(-1).toLowerCase())) return;
  return line ? { path, line } : { path };
}

/** A reply of `session`, as its snapshot has it. Files on another device do not open here, so their links are only labels. */
export function ReplyText({ text, session }) {
  const [failed, setFailed] = useState(false), title = useRef(''), opening = useRef(false);
  title.current = session.title;
  const conversation = pathOf(session), folder = session.device ? undefined : session.worktree;
  const files = useMemo(() => folder && {
    at: (href) => pathIn(folder, href),
    async open({ path, line }) {
      if (opening.current) return;
      opening.current = true;
      try {
        const { openFile } = await import('./file-viewer.js');
        setFailed(false);
        openFile({ url: `${conversation}/file?${new URLSearchParams({ path })}`, name: path.split('/').at(-1), title: path.split('/').at(-1), about: path, line }, title.current);
      } catch { setFailed(true); }
      opening.current = false;
    },
  }, [conversation, folder]);
  return html`<${Markdown} text=${text} files=${files} />${failed && html`<p class="error" role="status">The viewer could not be loaded. Reload the screen to try again.</p>`}`;
}
