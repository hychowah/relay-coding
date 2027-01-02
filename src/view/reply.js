// An agent's reply as Markdown, where a link to a file of the session's folder, or its path, opens that file in the viewer. The reply is
// untrusted: drawing it asks the server for nothing, and only the user's press asks for a file. The server decides the
// folder and checks the path itself (`/file` in docs/api.md); what is decided here is only what looks like a file.
import { Markdown, html, pathOf, useMemo, useRef, useState } from './ui.js';

// Files that are never text and that the viewer has no kind for, so a press could only be refused. One that is missing here
// costs the reader that press.
const NEVER_SHOWN = new Set(('zip tar gz tgz bz2 xz 7z rar zst jar war whl apk dmg iso deb rpm doc docx xls xlsx ppt pptx odt ods odp epub '
  + 'mp3 wav ogg m4a flac aac mp4 mov avi mkv webm ttf otf woff woff2 exe dll so dylib bin o a class pyc wasm '
  + 'sqlite sqlite3 db parquet pkl npy npz bmp tif tiff ico heic avif psd').split(' '));

// A path that Windows shows for a file here, `\\wsl.localhost\\<distribution>\\home\\…` or `\\wsl$\\…`, also with slashes or in a
// `file:` address. Markdown takes one of the first two backslashes of a link's address. The distribution's name is not
// known here: what follows it is under the session's folder, or it is no file of this session.
const WINDOWS_PATH = /^(?:file:)?[\\/]{1,5}wsl(?:\.localhost|\$)[\\/][^\\/]+(?=[\\/])/i;
const fromWindows = (path) => WINDOWS_PATH.test(path) ? path.replace(WINDOWS_PATH, '').replaceAll('\\', '/') : path;

// The file that `name` is in `folder`, the session's: `{path, line?}` with the path relative and normalized, or nothing.
// A line comes as `:42`, `:42:7` or `:42-50`, or else is `line`.
function fileIn(folder, name, line) {
  // Only after a name with a dot or a slash: `localhost:3000` is no file.
  const place = /:(\d+)(?:[:-]\d+){0,3}$/.exec(name), counts = place && /[./]/.test(name.slice(0, place.index));
  const before = counts ? name.slice(0, place.index) : name;
  if (counts) line = place[1];
  if (!before || /^[a-z][a-z0-9+.-]*:/i.test(before) || /[\\\x00-\x1f]/.test(before) || before.startsWith('~/') || before.endsWith('/')) return;
  const parts = [];
  for (const part of (before.startsWith('/') ? before : `${folder}/${before}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const whole = `/${parts.join('/')}`, root = folder.replace(/\/+$/, '');
  if (!whole.startsWith(`${root}/`)) return;
  const path = whole.slice(root.length + 1), last = path.split('/').at(-1);
  if (!path || path.split('/').some((part) => part.toLowerCase() === '.git')) return;
  if (last.includes('.') && NEVER_SHOWN.has(last.split('.').at(-1).toLowerCase())) return;
  return Number(line) ? { path, line: Number(line) } : { path };
}

/**
 * The file a link's address `href` names in `folder`, as `fileIn` answers it. It takes what agents write: relative or
 * absolute, also as `file://` or as Windows shows it, percent-encoded, with a line also as `#L42`.
 */
export function linkedFile(folder, href) {
  const [, address, fragment] = /^([^#]*)#?(.*)$/s.exec(href);
  let named;
  try { named = decodeURIComponent(address); } catch { return; }
  const local = fromWindows(named);
  if (href.includes('?') || (local === named && href.startsWith('//'))) return;
  return fileIn(folder, local.replace(/^file:\/\/(?=\/)/i, ''), /^L(\d+)/i.exec(fragment)?.[1]);
}

/**
 * The file in `folder` that `text`, which is no link, plainly names, as `fileIn` answers it. Most code is no path, so this
 * is stricter than a link: the name ends as a file's does, and the path is absolute, or has a slash and no blank. None
 * holds a pattern, an option or a second command. Whether the file is there shows only when the user presses it.
 */
export function writtenFile(folder, text) {
  if (text.length > 4096 || !/\.[a-z]\w{0,9}(?::\d[\d:-]{0,30})?$/i.test(text)) return;
  const path = fromWindows(text);
  if (/[*?<>|{}$"`;&]|\s(?:\/|--?\w)/.test(path)) return;
  if (path.startsWith('/') || (path.includes('/') && !/[\s'=,()]/.test(path))) return fileIn(folder, path);
}

/** A reply of `session`, as its snapshot has it. Files on another device do not open here, so their links are only labels. */
export function ReplyText({ text, session }) {
  const [failed, setFailed] = useState(false), title = useRef(''), opening = useRef(false);
  title.current = session.title;
  const conversation = pathOf(session), folder = session.device ? undefined : session.worktree;
  const files = useMemo(() => folder && {
    linked: (href) => linkedFile(folder, href),
    written: (text) => writtenFile(folder, text),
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
