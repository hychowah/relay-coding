// Files chosen for one message, the same in a conversation's composer and the + form: Attach, a pasted file, the
// limits a pick must keep (the server checks them again) and the chips, each with its own Remove.
import { html, useEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';

// Encode only on Send or Start. Choosing, pasting and removing files stay local to the form.
export function readFiles(files) {
  return Promise.all(files.map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, mimeType: file.type || 'application/octet-stream',
      content: reader.result.slice(reader.result.indexOf(',') + 1) });
    reader.onerror = () => reject(new Error(`${file.name} could not be read. Remove it and attach it again.`));
    reader.readAsDataURL(file);
  })));
}

// A whole pick or paste goes in, or none of it does; the files already chosen stay. The server checks the same limits.
function addFiles(current, added, { files, fileBytes, messageBytes }) {
  const next = [...current, ...added];
  const total = next.reduce((sum, file) => sum + file.size, 0);
  if (next.length > files || next.some((file) => !file.size || file.size > fileBytes) || total > messageBytes)
    return { error: `Attach up to ${files} nonempty files, ${fileBytes / (1024 * 1024)} MiB each and ${messageBytes / (1024 * 1024)} MiB in all.` };
  return { files: next };
}

// One chosen file. An image shows a preview made by this page from the user's own file; its URL lives as long as the chip.
function AttachmentChip({ file, remove, disabled }) {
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
    <button type="button" class="ghost" disabled=${disabled} aria-label=${'Remove ' + file.name} onClick=${remove}>Remove</button>
  </div>`;
}

/**
 * The form's Attach, paste and tray for `files`, which the form owns. Without `limits` the agent takes no files, so
 * there is no Attach and pasting is left to the text box. While `disabled` (a send or Start under way) nothing is added.
 */
export function useAttachments({ files, setFiles, limits, disabled, setError }) {
  const picker = useRef(null);
  const select = (added) => {
    if (disabled || !limits || !added.length) return;
    const result = addFiles(files, [...added], limits);
    if (result.error) {
      recordActivity('attachment.add', { phase: 'failed', code: 'limit-exceeded' });
      return setError(result.error);
    }
    recordActivity('attachment.add', { phase: 'succeeded' });
    setFiles(result.files);
    setError('');
  };
  return {
    onPaste: (event) => {
      if (!limits || !event.clipboardData?.files.length) return;
      event.preventDefault();
      select(event.clipboardData.files);
    },
    tray: files.length ? html`<div class="attachment-tray" aria-label="Attachments">${files.map((file) => html`<${AttachmentChip} file=${file}
      disabled=${disabled} remove=${() => { setFiles(files.filter((chosen) => chosen !== file)); setError(''); }} />`)}</div>` : '',
    // The Attach button, drawn as the form asks (`className`, `content`), with its hidden picker.
    attach: (className, content = 'Attach') => limits ? html`<input ref=${picker} type="file" multiple hidden onChange=${(event) => {
      select(event.target.files);
      event.target.value = '';
    }} /><button type="button" class=${className} disabled=${disabled} title="Attach pictures or files" onClick=${() => picker.current.click()}>${content}</button>` : '',
  };
}
