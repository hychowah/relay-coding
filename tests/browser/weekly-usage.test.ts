import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { serve } from '@hono/node-server';
import { base, parent, setup } from '../fixture.ts';

test('Weekly usage keeps its last reading on screen and takes the one the server was updating', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  // The server's answers in turn: a reading, the same reading while the server reads again, the new reading, then
  // a failure.
  const reading = (usedPercent: number) => ({ claude: { usedPercent, resetsAt: null }, codex: null });
  const answers = [reading(10), { ...reading(10), updating: true }, reading(25)];
  let asked = 0, release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/usage', async (route) => {
    const index = asked++;
    if (index === 1) await held;
    await route.fulfill(index < answers.length ? { json: answers[index] } : { status: 503, json: { error: 'The server is restarting.' } });
  });
  await page.goto(`http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const panel = page.getByRole('button', { name: /Weekly usage/ });
  const claude = page.locator('.usage-row').filter({ hasText: 'Claude Code' });
  await panel.click();
  await claude.getByText('10% used', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-row').filter({ hasText: 'Codex' }).getByText('Unavailable', { exact: true }).count(), 1);
  // Closed and opened again, the panel shows the last reading while it asks for a new one.
  const again = page.waitForRequest('**/api/usage');
  await panel.click();
  await panel.click();
  await again;
  assert.equal(await claude.getByText('10% used', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Checking limits…').count(), 0);
  // The server said it was updating, so the panel asks again within seconds, not two minutes.
  release();
  await claude.getByText('25% used', { exact: true }).waitFor();
  assert.equal(asked, 3);
  // A server that does not answer leaves the last reading in place.
  const failed = page.waitForResponse('**/api/usage');
  await panel.click();
  await panel.click();
  await failed;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await claude.getByText('25% used', { exact: true }).count(), 1);
  assert.equal(asked, 4);
  assert.deepEqual(failures, []);
});
