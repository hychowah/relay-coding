import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright';
import { serve } from '@hono/node-server';
import { base, claudeLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';

// A browser keeps six connections to one host for all its tabs, and a stream holds one for as long as it is open.
test('a shown screen holds one update stream and a hidden one none, so a fifth screen still loads at once', { timeout: 60_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '44444444-4444-4444-8444-444444444444';
  const file = transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  // The update streams the browser holds open on this server.
  let streams = 0;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/events') { streams++; request.signal.addEventListener('abort', () => { streams--; }); }
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const conversationStreams: string[] = [];
  context.on('request', (request) => { if (/\/api\/conversations\/.*\/events/.test(request.url())) conversationStreams.push(request.url()); });
  const streamsAre = async (expected: number) => {
    for (let tries = 0; tries < 100 && streams !== expected; tries++) await new Promise((done) => setTimeout(done, 20));
    assert.equal(streams, expected);
  };
  const snapshot = (page: Page) => page.waitForRequest((request) => new URL(request.url()).pathname === `/api/conversations/claude/${id}`);
  // A screen showing the conversation, which its update stream follows.
  const show = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const followed = page.waitForRequest((request) => /\/api\/events\/[^/]+\/follow$/.test(request.url()));
    await page.goto(`http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    await page.getByRole('button', { name: /Open workspace/ }).click();
    await page.getByRole('button', { name: 'Repo', exact: true }).click();
    await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
    // The conversation answers at once, never held up behind the other screens' streams.
    await page.locator('.user').getByText('Fix the login check.', { exact: true }).waitFor({ timeout: 2_000 });
    assert.deepEqual((await followed).postDataJSON(), { agent: 'claude', id });
    return page;
  };
  // Hidden and shown again, as when the user switches to another browser tab and back.
  const setHidden = (page: Page, hidden: boolean) => page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

  // Four screens showing conversations hold four streams, so a fifth screen still has a connection for its requests.
  const pages: Page[] = [];
  for (let count = 1; count <= 5; count++) {
    pages.push(await show());
    await streamsAre(count);
  }
  assert.deepEqual(conversationStreams, []);
  // Hidden screens hold none. Shown again, a screen opens its stream and reads what it shows again.
  for (const page of pages.slice(0, 4)) await setHidden(page, true);
  await streamsAre(1);
  const again = snapshot(pages[0]);
  const refollowed = pages[0].waitForRequest((request) => /\/api\/events\/[^/]+\/follow$/.test(request.url()));
  await setHidden(pages[0], false);
  await again;
  assert.deepEqual((await refollowed).postDataJSON(), { agent: 'claude', id });
  await streamsAre(2);
  // Its new stream carries the conversation's changes again.
  appendFileSync(file, JSON.stringify(said('a2', 5, 'assistant', [{ type: 'text', text: 'Shown again.' }])) + '\n');
  await pages[0].getByText('Shown again.', { exact: true }).waitFor();
});
