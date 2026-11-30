import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, claudeAgents, claudeLines, gitTarget, parent, setup, standInDaemon, transcript } from '../fixture.ts';

test('Resume runs a stopped Claude conversation again and keeps the draft for Send', { timeout: 20_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '33333333-3333-4333-8333-333333333333', short = id.slice(0, 8);
  const root = join(dir, 'repo'), config = join(dir, 'claude');
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, '[]');
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });
  claudeAgents.ran();

  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const local = `http://127.0.0.1:${address.port}`, origin = 'https://coding.example.test';
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  t.after(async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); });
  page.setDefaultTimeout(5_000);
  const sends: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/messages')) sends.push(request.url()); });
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.route(`${parent}/resume-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <iframe style="width:100%;height:870px" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      src="${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/resume-test`);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: /Open workspace/ }).click();
  await frame.getByRole('button', { name: 'Repo', exact: true }).click();
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();

  // Stopped: Resume takes Send's place, and Enter sends nothing.
  const message = frame.getByRole('textbox', { name: 'Message', exact: true });
  const resume = frame.getByRole('button', { name: 'Resume', exact: true });
  const send = frame.getByRole('button', { name: 'Send', exact: true });
  await message.fill('Carry on with the tests.');
  await resume.waitFor();
  assert.equal(await send.count(), 0);
  await message.press('Enter');

  const [resumed] = await Promise.all([page.waitForResponse(`${origin}/api/conversations/claude/${id}/resume`), resume.click()]);
  assert.equal(resumed.status(), 200);
  await send.waitFor();
  assert.equal(await message.inputValue(), 'Carry on with the tests.');
  assert.deepEqual(claudeAgents.ran(), [{ cwd: root, args: ['--bg', '--resume', id] }]);
  assert.deepEqual([sends, daemon.requests], [[], []]);

  const [sent] = await Promise.all([page.waitForResponse(`${origin}/api/conversations/claude/${id}/messages`), send.click()]);
  assert.equal(sent.status(), 200);
  assert.deepEqual(daemon.requests.map((line) => [line.short, line.text]), [[short, 'Carry on with the tests.']]);
});
