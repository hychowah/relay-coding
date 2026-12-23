// The only source of srcdoc and sandbox attributes for designs. A null result
// refuses the whole design before any frame mounts, including the comparison view.
import { uuid } from './drafts.js';

const { source: frameScript, hash: frameScriptHash } = import.meta.designFrame;
const head = `<!doctype html><meta name="referrer" content="no-referrer">`;
const policy = (scripts) => `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src '${scripts}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`;
// The browser gives each element whose opacity, transform or filter animates a graphics layer, from its first frame
// until its animation ends. A design that animates every letter makes thousands at once, which likely ran a phone out
// of memory. With no duration an animation is over before it needs one, and rests where it would have ended (one
// without an end, at its element's own style). Pausing would keep every layer, and so does a scroll timeline. First
// in the document and in a layer, these rules win over the file's own !important ones in a style sheet; only an
// inline !important escapes them.
const still = '@layer{*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;'
  + 'animation-timeline:auto!important;transition:none!important}}';

/**
 * CSS motion plays only in a frame that can count it. The canvas frame plays it, and stops it for good above a limit
 * (design-frame.js). An ordinary frame runs no script, so the sheet above always applies there.
 */
export function preparePreview(text, workingFile) {
  // The file's byte order mark is no longer at the beginning once the preview policy goes first.
  text = text.replace(/^\uFEFF/, '');
  const blocked = policy('none');
  const ordinary = { sandbox: '', srcdoc: head + blocked + `<style>${still}</style>` + text };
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
      // The hash covers only the bundled frame script, which switches on the sheet just before it. Reinstate the all-scripts
      // block before parsing any file bytes. Neither mode grants same-origin access.
      const boot = policy(frameScriptHash) + `<style media="not all">${still}</style><script data-key="${key}">${frameScript}</script>`;
      return { sandbox: 'allow-scripts', srcdoc: head + boot + blocked + text };
    },
  };
}
