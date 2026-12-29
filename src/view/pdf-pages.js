// A PDF as sheets to draw. Only canvases come out of it: no text layer, links, forms or scripts of the file. pdf.js reads
// the file in its worker, whose policy (server.ts) lets it load only this app's own scripts.
import { GlobalWorkerOptions, PDFWorker, getDocument } from './pdfjs.js';

const folder = new URL(import.meta.pdfFolder, location.href).href;
GlobalWorkerOptions.workerSrc = `${folder}worker.js`;
const PER_POINT = 96 / 72; // a PDF measures in points
const MOST_PAGES = 2_000; // a few bytes can claim millions
const STOPS = 1_000; // ms for the worker to end by itself; one busy with a heavy page never answers

/**
 * {sheets, close}, or throws an error whose message is for the user. `bytes` cannot be used afterwards. `signal` ends the
 * reading. Drawing stays in the page: a second worker would need a script of its own. Fonts that are not in the file come
 * from the device, because the screen's policy loads none.
 */
export async function openPdf(bytes, signal) {
  signal.throwIfAborted(); // closed while this module loaded: its listener below would never hear of it
  const worker = new PDFWorker();
  const loading = getDocument({ data: bytes, worker, enableXfa: false, useWasm: false, wasmUrl: folder, cMapUrl: folder, cMapPacked: true,
    useWorkerFetch: false, disableWorkerRendering: true });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    Promise.race([loading.destroy().catch(() => {}), new Promise((done) => { setTimeout(done, STOPS); })]).then(() => worker.destroy());
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    const document = await loading.promise;
    if (document.numPages > MOST_PAGES) throw new Error(`This PDF has more than ${MOST_PAGES.toLocaleString()} pages, so it cannot open here.`, { cause: 'pages' });
    const pages = (await Promise.allSettled(Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)))).map(({ value }) => value && sheetOf(value));
    const whole = pages.find(Boolean);
    if (!whole) throw new Error('No page could be read.');
    // A broken page keeps its place, and says there that it could not be drawn.
    return { close, sheets: pages.map((page) => page ?? { width: whole.width, height: whole.height, free() {},
      draw: () => ({ done: Promise.reject(new Error('A broken page.')), cancel() {} }) }) };
  } catch (error) {
    close();
    throw new Error(error?.cause === 'pages' ? error.message : error?.name === 'PasswordException' ? 'This PDF needs a password, so it cannot open here.' : 'This PDF could not be read.');
  }
}

function sheetOf(page) {
  const { width, height } = page.getViewport({ scale: PER_POINT });
  if (!(width > 0 && height > 0 && Number.isFinite(width * height))) return undefined;
  return { width, height,
    draw(canvas, scale) {
      const task = page.render({ canvas, viewport: page.getViewport({ scale: PER_POINT * scale }) });
      return { done: task.promise, cancel: () => task.cancel() };
    },
    // The page's decoded pictures, which weigh more than its canvas.
    free() { page.cleanup(); } };
}
