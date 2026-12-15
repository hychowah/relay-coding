import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright';
import { serve } from '@hono/node-server';
import { base, chooseWorkspace, claudeLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';

// Serves the screen and gives its address. `before` sees each request first, and may hold it.
async function serveScreen(t: { after: (fn: () => unknown) => void }, app: Awaited<ReturnType<typeof setup>>['app'],
  before: (path: string, request: Request) => unknown) {
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
    const url = new URL(request.url);
    await before(url.pathname, request);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`;
}
// Hidden and shown again, as when the user switches to another browser tab and back.
const setHidden = (page: Page, hidden: boolean) => page.evaluate((hidden) => {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

// A browser keeps six connections to one host for all its tabs, and a stream holds one for as long as it is open.
test('a shown screen holds one update stream and a hidden one none, so a fifth screen still loads at once', { timeout: 60_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '44444444-4444-4444-8444-444444444444';
  const file = transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  // The update streams the browser holds open on this server.
  let streams = 0;
  const screen = await serveScreen(t, app, (path, request) => {
    if (path === '/api/events') { streams++; request.signal.addEventListener('abort', () => { streams--; }); }
  });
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
    await page.goto(screen);
    await chooseWorkspace(page, 'Repo');
    await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
    // The conversation answers at once, never held up behind the other screens' streams.
    await page.locator('.user').getByText('Fix the login check.', { exact: true }).waitFor({ timeout: 2_000 });
    assert.deepEqual((await followed).postDataJSON(), { agent: 'claude', id });
    return page;
  };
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

test('a screen reads what it shows again when its update stream comes after its first reads, or when it is shown again', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  // A Claude Code conversation no worker runs.
  const id = '55555555-5555-4555-8555-555555555555';
  transcript(dir, 'claude', id, [{ type: 'ai-title', aiTitle: 'Stopped session', sessionId: 'x' }, ...claudeLines.slice(1)]
    .map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  // What the server holds back for half a second, as a browser holds back a request beyond its connections.
  let held: RegExp | undefined;
  const screen = await serveScreen(t, app, (path) => held?.test(path) ? new Promise((done) => setTimeout(done, 500)) : undefined);
  const list = /^\/api\/(?:sessions|workspaces\/[^/]+)$/;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const start = async (hold: RegExp) => {
    held = hold;
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    page.setDefaultTimeout(5_000);
    const reads = { lists: 0, snapshots: 0 };
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (list.test(path)) reads.lists++;
      if (path === `/api/conversations/claude/${id}`) reads.snapshots++;
    });
    await page.goto(screen);
    await page.waitForTimeout(1_000);
    held = undefined;
    return { page, reads };
  };
  // An update stream that comes while the first list is read needs no second read.
  const first = await start(list);
  assert.equal(first.reads.lists, 1);
  await first.page.close();
  // One that the browser held back until the list was answered reads it again.
  const { page, reads } = await start(/^\/api\/events$/);
  assert.equal(reads.lists, 2);
  const streamOpened = () => page.waitForResponse((response) => new URL(response.url()).pathname === '/api/events');

  // A screen shown again reads the stopped session it shows.
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Stopped session' }).click();
  await page.locator('.workbench-header').getByText('Stopped session').first().waitFor();
  await page.waitForTimeout(300);
  const before = reads.snapshots;
  await setHidden(page, true);
  const reopened = streamOpened();
  await setHidden(page, false);
  await reopened;
  for (let tries = 0; tries < 100 && reads.snapshots === before; tries++) await page.waitForTimeout(20);
  // The stream's `ready` reads it again; following it again may read it once more, when the follow starts.
  assert.ok(reads.snapshots > before);
});

test('a reload checkpoint saved on a hapi session opens the home view', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  transcript(dir, 'claude', '55555555-5555-4555-8555-555555555555', claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  const screen = await serveScreen(t, app, () => undefined);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto(screen);
  await page.getByRole('button', { name: /Open workspace/ }).waitFor();
  // What watchVersion saved before a deployment reload, in a build that opened hapi sessions.
  await page.evaluate(() => history.replaceState({ 'coding-sessions:reload': { space: 'repo', filter: '', barOpen: true,
    route: { view: 'session', sessionId: 'hapi-session' }, notice: '', text: '', browserRoot: null, folderPickerOpen: false, fields: {} } }, ''));
  await page.reload();
  await page.getByRole('heading', { name: 'Choose a session', exact: true }).waitFor();
  assert.equal(await page.locator('.workspace-picker strong').innerText(), 'Repo');
  assert.equal(await page.locator('.session-heading').count(), 0);
  assert.equal(await page.evaluate(() => history.state), null);
  assert.deepEqual(failures, []);
});

test('switching sessions bypasses a stalled read and an interrupted response can be retried in the same tab', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const first = '66666666-6666-4666-8666-666666666666', second = '77777777-7777-4777-8777-777777777777';
  for (const [id, title] of [[first, 'First session'], [second, 'Second session']]) {
    transcript(dir, 'claude', id, [{ type: 'ai-title', aiTitle: title, sessionId: id }, ...claudeLines.slice(1)]
      .map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  }
  const screen = await serveScreen(t, app, () => {});
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(4_000);
  await page.clock.install();
  // Keep the stream from triggering additional refreshes during the test.
  await page.route('**/api/events', (route) => route.abort());
  await page.route('**/api/conversations/claude/' + first, () => {});
  await page.route('**/api/conversations/claude/' + second, (route) =>
    route.fulfill({ contentType: 'application/json', body: '{"session":' }), { times: 1 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(screen);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  const rows = page.locator('.session-row .session');
  const pending = page.waitForRequest('**/api/conversations/claude/' + first);
  await rows.filter({ hasText: 'First session' }).click();
  await pending;
  await rows.filter({ hasText: 'Second session' }).click();
  const retry = page.getByRole('button', { name: 'Retry loading session' });
  await page.getByText('The session could not be read.', { exact: true }).waitFor();
  await retry.click();
  await page.locator('.user').getByText('Fix the login check.', { exact: true }).waitFor();
  // Staying on the stalled session also gives the user a way out.
  const stalled = page.waitForRequest('**/api/conversations/claude/' + first);
  await rows.filter({ hasText: 'First session' }).click();
  await stalled;
  await page.clock.fastForward(15_001);
  await retry.waitFor();
  // Retry must replace the pending read immediately. Its own late answer is still useful.
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const replacement = page.waitForRequest('**/api/conversations/claude/' + first);
  await page.route('**/api/conversations/claude/' + first, async (route) => {
    await slow;
    await route.continue();
  }, { times: 1 });
  await retry.click();
  await page.getByText('Loading the session…', { exact: true }).waitFor();
  await replacement;
  await page.clock.fastForward(15_001);
  await retry.waitFor();
  release();
  await page.locator('.user').getByText('Fix the login check.', { exact: true }).waitFor();
  assert.equal(await retry.count(), 0);
  assert.deepEqual(errors, []);
});
