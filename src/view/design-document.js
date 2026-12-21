// The only source of srcdoc and sandbox attributes for designs. A null result
// refuses the whole design before any frame mounts, including the comparison view.
import { uuid } from './drafts.js';

const { source: picker, hash: pickerHash } = import.meta.designPicker;
const head = `<!doctype html><meta name="referrer" content="no-referrer">`;
const policy = (scripts) => `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src '${scripts}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`;

export function preparePreview(text, workingFile) {
  // The file's byte order mark is no longer at the beginning once the preview policy goes first.
  text = text.replace(/^\uFEFF/, '');
  const blocked = policy('none');
  const ordinary = { sandbox: '', srcdoc: head + blocked + text };
  if (/<meta/i.test(text)) {
    const doc = new DOMParser().parseFromString(ordinary.srcdoc, 'text/html');
    if (Array.from(doc.querySelectorAll('meta[http-equiv]')).some((meta) =>
      meta.getAttribute('http-equiv').trim().toLowerCase() === 'refresh')) return null;
  }
  // With scripting enabled noscript parses differently from the detached document.
  // Use the exact ordinary document for those files and for saved or edited snapshots.
  const selectable = workingFile && !/<noscript/i.test(text);
  return {
    ordinary, revision: uuid(), selectable,
    canvasFrame(key) {
      if (!selectable) return ordinary;
      // The hash covers only the bundled picker. Reinstate the all-scripts
      // block before parsing any file bytes. Neither mode grants same-origin access.
      const boot = policy(pickerHash) + `<script data-key="${key}">${picker}</script>`;
      return { sandbox: 'allow-scripts', srcdoc: head + boot + blocked + text };
    },
  };
}
