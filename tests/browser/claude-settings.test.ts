import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, claudeLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';

test('the header shows a Claude Code session\'s model and thinking effort, the last used model, or Unavailable', {
  timeout: 20_000,
}, async (t) => {
  const { app, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  const conversation = (id: string, title: string, extra: object[] = []) => transcript(dir, 'claude', id,
    [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, ...claudeLines.slice(1), ...extra].map((line) => ({ ...line, cwd: root })));
  const reply = said('modeled', 6, 'assistant', [], { message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Done.' }] } });
  conversation('88888888-8888-4888-8888-888888888881', 'Replied', [reply]);
  conversation('88888888-8888-4888-8888-888888888882', 'Nothing known');
  const savedId = '88888888-8888-4888-8888-888888888883';
  conversation(savedId, 'Saved job');
  // A background job saved with no model or effort flag runs on Default (format read on Linux).
  const job = join(dir, 'claude', 'jobs', savedId.slice(0, 8));
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: savedId, template: 'bg', respawnFlags: [] }));
  const managed = { id: 'managed-claude', active: false, model: 'opus', effort: 'high', metadata: { name: 'Managed Claude', path: root, flavor: 'claude' } };
  hapi.behaviour.sessions = [managed]; hapi.behaviour.session[managed.id] = managed;

  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const local = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Repo', exact: true }).click();
  await page.getByRole('button', { name: 'Sessions 4', exact: true }).click();
  const settings = page.locator('.session-heading .session-model');
  const shown = async (title: string, expected: string) => {
    await page.locator('.session-row .session').filter({ hasText: title }).click();
    await page.locator('.session-heading h1').getByText(title, { exact: true }).waitFor();
    const words = expected.split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    await settings.filter({ hasText: new RegExp(words.join('\\s+')) }).waitFor();
    assert.equal((await settings.innerText()).replace(/\s+/g, ' ').trim(), expected);
  };
  await shown('Managed Claude', 'Model: opus · Thinking effort: high');
  await shown('Replied', 'Last used model: claude-sonnet-4-6 · Thinking effort: Unavailable');
  await shown('Nothing known', 'Model: Unavailable · Thinking effort: Unavailable');
  if (process.platform === 'linux') await shown('Saved job', 'Model: Default · Thinking effort: Default');
});
