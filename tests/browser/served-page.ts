import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chromium, type BrowserContextOptions, type Route } from 'playwright';
import { base, parent } from '../fixture.ts';

/**
 * A page in a new headless Chromium, and a local listener that serves `app` under the fixture's checked origin, at
 * `local`. A page that passes its requests through route.fetch() may still be waiting on one as the test ends: closing
 * the browser disposes of the request context it waits on, and a closed listener refuses it. So at the end the page's
 * routes go first, ignoring those still in flight, then the browser closes, then the listener. Hooks run in the order
 * they are added, so the browser's is added first.
 */
export async function servedPage(t: { after: (fn: () => unknown) => void }, app: { fetch: (request: Request) => Response | Promise<Response> }, options?: BrowserContextOptions) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage(options);
  t.after(async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { browser, page, local: `http://127.0.0.1:${address.port}` };
}

/**
 * What the listener at `local` answers to the page's request. Node closes a kept connection after 5 s without use, so a
 * request can meet one that is just closing. A GET is then sent again. Playwright would send a POST again too, also one
 * that the server already acted on, so a POST is sent once.
 */
export function answerFrom(local: string, route: Route) {
  const { pathname, search } = new URL(route.request().url());
  return route.fetch({ url: local + pathname + search, maxRetries: route.request().method() === 'GET' ? 2 : 0 });
}

// Relay's sandbox blocks native form submission before a submit event reaches the screen.
export async function servedFrame(t: { after: (fn: () => unknown) => void }, app: { fetch: (request: Request) => Response | Promise<Response> }) {
  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 900 } });
  const origin = 'https://coding.example.test';
  page.setDefaultTimeout(5_000);
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.route(`${parent}/answers-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <iframe style="width:100%;height:870px" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      src="${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/answers-test`);
  const frame = page.frameLocator('iframe');
  return { page, frame, origin };
}
