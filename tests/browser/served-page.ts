import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chromium, type BrowserContextOptions } from 'playwright';
import { base } from '../fixture.ts';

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
