// Run page (src/view/running-page.js): the empty document in which an HTML file's own scripts run, and the files such a
// page makes, kept for a moment so that the user can save them. The screen sends the file's text into the document, so
// no address of this app ever answers with a page that someone else wrote.
import { randomUUID } from "node:crypto";
import { html } from "hono/html";

const OWN = "data: blob:"; // what the file itself holds or makes

/**
 * The policy of RUN_PAGE, for the origins that may frame the screen. `sandbox` without `allow-same-origin` gives the
 * page an origin of its own, so it reaches nothing of this app; the rest lets it load only what it holds. Where the page
 * may take its frame is not decided here but by the screen's `frame-src`. CSP does not stop WebRTC or a
 * preconnect or dns-prefetch hint.
 */
export const runPagePolicy = (parentOrigins: string[]) => `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${OWN}; `
  + `worker-src ${OWN}; connect-src ${OWN}; style-src 'unsafe-inline' ${OWN}; img-src ${OWN}; font-src ${OWN}; media-src ${OWN}; `
  + `base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${parentOrigins.join(" ")}`;

/**
 * Says `ready` to the frame around it and becomes the page in the `{page}` it gets back, again after the page reloads
 * itself. Then it stands in for what the sandbox refuses. Relay's own sandbox around the screen allows neither downloads
 * nor forms, and a frame in it gets no more than that, whatever its own attribute says.
 * - A file the page offers to save goes to the screen as `{name, file}`.
 * - A form gets its `submit` event, by a button, Enter or `requestSubmit`. Nothing is sent.
 * - A link that holds a script runs it. Any other that leaves the page does nothing, as it asks for a tab nobody gets; its
 *   press would replace the page with an error.
 * - `localStorage` and `sessionStorage` last as long as the page.
 * A press is heard before the page's own handlers, which may stop it, and settled after them, unless they prevented it.
 * All that is a convenience for the reader. The page's own scripts can undo it, and the policy is what holds them.
 */
export const RUN_PAGE = `<!doctype html><meta charset="utf-8"><title>Page</title><script>
addEventListener('message', ({ source, data }) => {
  if (source !== parent || typeof data?.page !== 'string') return;
  document.open();

  class Kept {
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; }
    setItem(key, value) { this[key] = String(value); }
    removeItem(key) { delete this[key]; }
    clear() { for (const key of Object.keys(this)) delete this[key]; }
    key(index) { return Object.keys(this)[index] ?? null; }
    get length() { return Object.keys(this).length; }
  }
  for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(window, name, { value: new Kept() });

  const isSubmit = (node) => /^(submit|image)$/.test(node.type);
  // A browser that gives the event in spite of the sandbox needs no help with it.
  let given;
  addEventListener('submit', (event) => { if (event.isTrusted) given = event.target; }, true);
  const submit = (form, submitter = null) => {
    if (given === form) return;
    if (!form.noValidate && !submitter?.formNoValidate && !form.reportValidity()) return;
    const goesOn = form.dispatchEvent(new SubmitEvent('submit', { submitter, bubbles: true, cancelable: true }));
    const method = submitter?.getAttribute('formmethod') ?? form.getAttribute('method');
    if (goesOn && /^dialog$/i.test(method)) form.closest('dialog')?.close(submitter?.getAttribute('value') ?? undefined);
  };
  HTMLFormElement.prototype.requestSubmit = function (submitter) { given = undefined; submit(this, submitter ?? undefined); };
  // Enter presses a form's submit button by itself. Without one it submits a form with a single field to type in.
  const typed = 'input:not([type=hidden], [type=checkbox], [type=radio], [type=range], [type=color], [type=file], [type=button], [type=reset])';
  addEventListener('keypress', (event) => {
    const [field] = event.composedPath(), form = field.form;
    if (event.key !== 'Enter' || !form || !field.matches(typed)) return;
    const fields = [...form.elements];
    if (fields.some(isSubmit) || form.querySelector('[type=image]') || fields.filter((one) => one.matches(typed)).length > 1) return;
    given = undefined;
    setTimeout(() => { if (!event.defaultPrevented) submit(form); });
  }, true);

  const addressOf = (link) => link.getAttribute('href') ?? link.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '';
  const scriptOf = (link) => /^\\s*javascript:(.*)/is.exec(addressOf(link))?.[1];
  const save = (link) => fetch(link.href).then((answer) => answer.blob()).then((file) => parent.postMessage({ name: link.download, file }, '*'), () => {});
  const presses = new WeakMap(); // each click heard, with its link and button until it is settled
  const hear = (event) => {
    if (presses.has(event)) return;
    const path = event.composedPath(), link = path.find((node) => node.matches?.('a, area')), button = path.find((node) => node.matches?.('button, input'));
    given = undefined;
    presses.set(event, { link, button });
    if (link && (link.hasAttribute('download') || !/^(#|$)/.test(addressOf(link)))) link.setAttribute('target', '_blank');
    setTimeout(settle, 0, event);
  };
  const settle = (event) => {
    const { link, button } = presses.get(event) ?? {};
    presses.set(event, null);
    if (event.defaultPrevented) return;
    if (button?.form && isSubmit(button) && !button.disabled) return submit(button.form, button);
    if (!link || !addressOf(link)) return;
    const script = scriptOf(link);
    // As a browser reads it: only what is an escape is one.
    if (script !== undefined) (0, eval)(script.replace(/(?:%[0-9a-f]{2})+/gi, (escaped) => { try { return decodeURIComponent(escaped); } catch { return escaped; } }));
    else if (link.hasAttribute('download')) save(link);
  };
  addEventListener('click', hear, true);
  // A press by a script is settled as soon as it returns, because pages then give up the file's address. The element hears
  // it itself: it may not be in the document, as in the libraries that save files.
  const { click } = HTMLElement.prototype, { dispatchEvent } = EventTarget.prototype;
  const press = (target, act) => {
    let event;
    const first = (heard) => { event = heard; hear(heard); };
    target.addEventListener('click', first, { capture: true, once: true });
    const answer = act();
    target.removeEventListener('click', first, true);
    if (event) settle(event);
    return answer;
  };
  HTMLElement.prototype.click = function () { press(this, () => click.call(this)); };
  EventTarget.prototype.dispatchEvent = function (event) {
    const act = () => dispatchEvent.call(this, event);
    return event?.type === 'click' && this instanceof Element ? press(this, act) : act();
  };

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
