// The files a session showed the user (the mailbox's show_file), as cards among its messages. A card says what a file is
// before it opens, and one that is gone says why. The viewer (file-viewer.js) loads on the first press.
import { html, useState } from './ui.js';

const KINDS = { pdf: 'PDF', png: 'Picture', jpeg: 'Picture', gif: 'Picture', webp: 'Picture', html: 'Page', markdown: 'Document', text: 'Text' };
const GONE = { expired: 'No longer kept. A file opens for one day.', removed: 'The session took this file back.', replaced: 'Replaced by a newer file.' };

const bytes = (size) => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${Math.round(size / 1024 / 1024 * 10) / 10} MB`;
/** What a file is, in a line: its kind, size and name. */
export const aboutFile = (file) => `${KINDS[file.type]} · ${bytes(file.size)} · ${file.name}`;

/**
 * `blocks` with each file where the session showed it: before the first block written later. While earlier messages are
 * not loaded (`complete` is false), a file from before the first of them waits for its place.
 */
export function placeFiles(blocks, files, complete) {
  if (!files?.length) return blocks;
  const out = [], first = blocks.find((block) => block.at !== undefined)?.at;
  const waiting = files.filter((file) => complete || first === undefined || file.at >= first);
  for (const block of blocks) {
    while (waiting.length && block.at > waiting[0].at) out.push(row(waiting.shift()));
    out.push(block);
  }
  return out.concat(waiting.map(row));
}
const row = (file) => ({ kind: 'file', id: `file-${file.id}`, at: file.at, file });

/** `from` names the session that showed the file. */
export function FileCard({ file, from }) {
  const [state, setState] = useState('');
  if (file.gone) return html`<div class="shown-file gone"><strong>${file.title}</strong><span class="quiet">${GONE[file.gone]}</span></div>`;
  // Not `disabled` meanwhile: that would drop the focus that closing the viewer returns to the card.
  const open = async () => {
    if (state === 'opening') return;
    setState('opening');
    try {
      const { openFile } = await import('./file-viewer.js');
      openFile({ url: `/api/files/${file.id}`, name: file.name, title: file.title, about: aboutFile(file) }, from);
      setState('');
    } catch { setState('failed'); }
  };
  return html`<button type="button" class="shown-file" aria-busy=${state === 'opening'} onClick=${open}>
    <strong>${file.title}</strong><span class="quiet">${aboutFile(file)}</span><span class="shown-file-open">Open</span>
    ${state === 'failed' && html`<span class="error" role="status">The viewer could not be loaded. Reload the screen to try again.</span>`}</button>`;
}
