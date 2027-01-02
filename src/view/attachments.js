// Files chosen for one message, the same in a conversation's composer and the + form: Attach, a pasted file, the
// limits a pick must keep (the server checks them again) and the chips, each with its own Remove and, for a picture,
// Annotate (annotate.js), which puts a marked-up copy in the picture's place.
import { html, lazy, useEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';

const Annotator = lazy(() => import('./annotate.js'), 'Annotator');

// Send one JSON request. Encode in multiples of three bytes so only the last piece has base64 padding.
// Blob parts keep the browser from building a single huge string alongside the encoded files.
const MiB = 1024 * 1024;
function base64(part) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Blob([reader.result.slice(reader.result.indexOf(',') + 1)]));
    reader.onerror = reject;
    reader.readAsDataURL(part);
  });
}

export async function withFiles(fields, files) {
  const parts = [JSON.stringify({ ...fields, files: [] }).slice(0, -2)];
  for (const file of files) {
    if (parts.length > 1) parts.push(',');
    const metadata = { filename: file.name, mimeType: file.type || 'application/octet-stream' };
    parts.push(JSON.stringify(metadata).slice(0, -1), ',"content":"');
    try {
      for (let offset = 0; offset < file.size; offset += 3 * MiB)
        parts.push(await base64(file.slice(offset, offset + 3 * MiB)));
    } catch {
      throw new Error(`${file.name} could not be read. Remove it and attach it again.`);
    }
    parts.push('"}');
  }
  return new Blob([...parts, ']}'], { type: 'application/json' });
}

// A whole pick or paste goes in, or none of it does. The server checks the same limits.
function checked(next, { files, fileBytes, documentBytes, mediaBytes, messageBytes }) {
  const total = (list) => list.reduce((sum, file) => sum + file.size, 0);
  const media = next.filter((file) => /^(image|audio|video)\//i.test(file.type));
  if (next.length > files || next.some((file) => !file.size || file.size > documentBytes) || total(next) > messageBytes
    || media.some((file) => file.size > fileBytes) || total(media) > mediaBytes)
    return { error: `Attach up to ${files} nonempty files, ${documentBytes / MiB} MiB per document and ${messageBytes / MiB} MiB in all. `
      + `Images, audio and video can be up to ${fileBytes / MiB} MiB each and ${mediaBytes / MiB} MiB combined.` };
  return { files: next };
}

// Pictures a canvas can draw; an SVG is a document, not a picture to mark up.
const drawable = (file) => file.type.startsWith('image/') && file.type !== 'image/svg+xml';

// One chosen file. An image shows a preview made by this page from the user's own file; its URL lives as long as the chip.
function AttachmentChip({ file, remove, annotate, disabled }) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => { URL.revokeObjectURL(url); setPreview(null); };
  }, [file]);
  return html`<div class="attachment-chip">
    ${preview && html`<img class="attachment-preview" src=${preview} alt="" onError=${() => setPreview(null)} />`}
    <span class="attached-name" title=${file.name}>${file.name}</span>
    ${preview && drawable(file) && html`<button type="button" class="ghost" disabled=${disabled} aria-label=${'Annotate ' + file.name}
      title="Draw or add notes on this picture" onClick=${annotate}>Annotate</button>`}
    <button type="button" class="ghost" disabled=${disabled} aria-label=${'Remove ' + file.name} onClick=${remove}>Remove</button>
  </div>`;
}

/**
 * The form's Attach, paste and tray for `files`, which the form owns. While the form loads `limits`,
 * there is no Attach and pasting is left to the text box. While `disabled` (a send or Start under way) nothing is added.
 */
export function useAttachments({ files, setFiles, limits, disabled, setError }) {
  const picker = useRef(null), [annotating, setAnnotating] = useState(null);
  const select = (added) => {
    if (disabled || !limits || !added.length) return;
    const result = checked([...files, ...added], limits);
    if (result.error) {
      recordActivity('attachment.add', { phase: 'failed', code: 'limit-exceeded' });
      return setError(result.error);
    }
    recordActivity('attachment.add', { phase: 'succeeded' });
    setFiles(result.files);
    setError('');
  };
  // The marked-up copy takes the picture's place in the list, within the same limits, or the editor says why not.
  const replace = (file, next) => {
    if (disabled) return 'Wait for the send to finish, then choose Done again.';
    const result = checked(files.map((chosen) => chosen === file ? next : chosen), limits);
    if (result.error) {
      recordActivity('attachment.annotate', { phase: 'failed', code: 'limit-exceeded' });
      return `The marked-up picture is too large: ${result.error}`;
    }
    recordActivity('attachment.annotate', { phase: 'succeeded' });
    setFiles(result.files);
    setAnnotating(null);
    setError('');
  };
  return {
    onPaste: (event) => {
      if (!limits || !event.clipboardData?.files.length) return;
      event.preventDefault();
      select(event.clipboardData.files);
    },
    tray: files.length ? html`<div class="attachment-tray" aria-label="Attachments">${files.map((file) => html`<${AttachmentChip} file=${file}
      disabled=${disabled} annotate=${() => setAnnotating(file)}
      remove=${() => { setFiles(files.filter((chosen) => chosen !== file)); setError(''); }} />`)}
      ${annotating && files.includes(annotating) && html`<${Annotator} file=${annotating}
        save=${(next) => replace(annotating, next)} close=${() => setAnnotating(null)} />`}</div>` : '',
    // The Attach button, drawn as the form asks (`className`, `content`), with its hidden picker.
    attach: (className, content = 'Attach') => limits ? html`<input ref=${picker} type="file" multiple hidden onChange=${(event) => {
      select(event.target.files);
      event.target.value = '';
    }} /><button type="button" class=${className} disabled=${disabled} title="Attach pictures or files" onClick=${() => picker.current.click()}>${content}</button>` : '',
  };
}
