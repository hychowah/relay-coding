// Run page (src/view/running-page.js): the empty document in which an HTML file's own scripts run, and the files such a
// page makes, kept for a moment so that the user can save them. The screen sends the file's text into the document, so
// no address of this app ever answers with a page that someone else wrote.
import { randomUUID } from "node:crypto";
import { html } from "hono/html";

const OWN = "data: blob:"; // what the file itself holds or makes

/**
 * The policy of RUN_PAGE, for the origins that may frame the screen. `sandbox` without `allow-same-origin` gives the
 * page an origin of its own, so it reaches nothing of this app; the rest lets it load only what it holds. Where the page
 * may take its frame is not decided here but by the screen's `frame-src`. CSP does not stop WebRTC or a preconnect.
 */
export const runPagePolicy = (parentOrigins: string[]) => `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${OWN}; `
  + `worker-src ${OWN}; connect-src ${OWN}; style-src 'unsafe-inline' ${OWN}; img-src ${OWN}; font-src ${OWN}; media-src ${OWN}; `
  + `base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${parentOrigins.join(" ")}`;

/**
 * Says `ready` to the frame around it and becomes the page in the one `{page}` it gets back, again after the page
 * reloads itself. Then it stands in for what the sandbox refuses, once the page's own handlers of a press are done:
 * - A file the page offers to save goes to the screen as `{name, file}`, because Relay saves nothing from a frame. Pages
 *   and the libraries they use often press a link that is not in the document, which only the link itself hears.
 * - A form's submit button gives the page its `submit` event, which a sandboxed page does not get. Nothing is sent.
 * - A link that holds a script runs it, which a browser does not do in a sandbox.
 * - Any other link but one within the page does nothing, where its press would only replace the page with an error.
 * All that is a convenience for the reader. The page's own scripts can undo it, and the policy is what holds them.
 */
export const RUN_PAGE = `<!doctype html><meta charset="utf-8"><title>Page</title><script>
addEventListener('message', ({ source, data }) => {
  if (source !== parent || typeof data?.page !== 'string') return;
  document.open();
  const save = (link) => fetch(link.href).then((answer) => answer.blob()).then((file) => parent.postMessage({ name: link.download, file }, '*'), () => {});
  const submit = (form, submitter) => {
    if (!form.noValidate && !submitter.formNoValidate && !form.reportValidity()) return;
    const goesOn = form.dispatchEvent(new SubmitEvent('submit', { submitter, bubbles: true, cancelable: true }));
    if (goesOn && form.method === 'dialog') form.closest('dialog')?.close(submitter.value);
  };
  const pressed = (event) => {
    if (event.defaultPrevented) return;
    const at = (kind) => event.composedPath().find((node) => node.matches?.(kind));
    const link = at('a, area'), button = at('button, input');
    if (button?.form && /^(submit|image)$/.test(button.type)) {
      event.preventDefault();
      submit(button.form, button);
    } else if (link) {
      const address = link.getAttribute('href') ?? link.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '';
      const script = /^\\s*javascript:(.*)/is.exec(address);
      if (address.startsWith('#')) return;
      event.preventDefault();
      if (script) (0, eval)(decodeURIComponent(script[1]));
      else if (link.hasAttribute('download')) save(link);
    }
  };
  addEventListener('click', pressed);
  const { click } = HTMLElement.prototype, { dispatchEvent } = EventTarget.prototype;
  const hear = (link) => { if (!link.isConnected) link.addEventListener('click', pressed, { once: true }); };
  HTMLAnchorElement.prototype.click = function () { hear(this); click.call(this); };
  HTMLAnchorElement.prototype.dispatchEvent = function (event) { if (event.type === 'click') hear(this); return dispatchEvent.call(this, event); };
  document.write(data.page);
  document.close();
});
parent.postMessage('ready', '*');
</script>`;

export const PAGE_FILE_BYTES = 32 * 1024 * 1024;
const KEPT = 4, KEPT_MS = 10 * 60_000;

/** The last few files that running pages made, in memory only, each for ten minutes under an id nobody can guess. */
export function pageFiles() {
  const files = new Map<string, { name: string; bytes: Buffer }>();
  return {
    /** Keeps a file, which drops the oldest of more than four, and answers its id. */
    keep(name: string, bytes: Buffer) {
      const id = randomUUID();
      files.set(id, { name, bytes });
      if (files.size > KEPT) files.delete(files.keys().next().value!);
      setTimeout(() => files.delete(id), KEPT_MS).unref();
      return id;
    },
    get: (id: string) => files.get(id),
  };
}

/**
 * The tab in which a file is saved. A browser refuses a download that a sandboxed frame asks for, and Relay's is one, but
 * not one that this page starts.
 */
export const savePage = (name: string, address: string) => html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="0;url=${address}"><title>Save a file</title>
<style>:root { color-scheme: light dark } body { font: 1rem/1.5 system-ui; max-width: 34rem; margin: 12vh auto; padding: 1.5rem; overflow-wrap: anywhere }</style></head>
<body><h1>${name}</h1><p>The download starts by itself. If it does not, <a href="${address}">save the file</a>.</p>
<p>The page you ran made this file. Only open it if you trust that page.</p></body></html>`;

/** One file name, safe to show and to save under, from what a page wrote. */
export const pageFileName = (given: string) =>
  [...given.slice(-1000).split(/[/\\]/).at(-1)!.replace(/[\p{C}\p{Zl}\p{Zp}<>:"|?*]/gu, "").trim().replace(/^\.+/, "")].slice(-120).join("") || "file";
