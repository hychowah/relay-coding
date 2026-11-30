import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { serve } from '@hono/node-server';
import { base, gitTarget, parent, setup } from '../fixture.ts';

test('the workspace menu shows which workspaces have an agent working or waiting', { timeout: 30_000 }, async (t) => {
  const { app, hapi, dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'added');
  mkdirSync(folder);
  const added = (await (await post('/api/workspaces', { folder })).json()).workspace;
  const session = (id: string, path: string, fields: object) =>
    ({ id, active: true, lastUserMessageAt: 1_000, metadata: { name: id, flavor: 'codex', path }, ...fields });
  hapi.behaviour.sessions = [
    session('main', join(dir, 'repo'), { thinking: true }),
    session('tree', join(dir, 'repo-fix-x'), { thinking: true }),
    session('asking', folder, { pendingRequestsCount: 1, pendingRequestKinds: ['input'] }),
  ];
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  t.after(async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const screenOrigin = 'https://coding.example.test';
  await page.route(`${screenOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: origin + url.pathname + url.search }) });
  });
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  const picker = frame.getByRole('button', { name: /Open workspace/ });
  const repo = frame.getByRole('button', { name: 'Repo', exact: true });

  // The counts come with the bar's own listing. Shown in Repo, the picker counts only the other workspaces.
  await picker.click();
  await repo.click();
  await frame.getByRole('img', { name: 'In other workspaces: 1 waiting for you' }).waitFor();
  await picker.click();
  assert.equal(await repo.getAttribute('aria-describedby'), 'activity-repo');
  assert.equal(await frame.locator('#activity-repo').getAttribute('aria-label'), 'Repo: 2 working');
  assert.equal(await frame.locator(`[id="activity-${added.id}"]`).getAttribute('aria-label'), `${added.name}: 1 waiting for you`);
  assert.equal(await frame.getByRole('button', { name: 'Notes site', exact: true }).getAttribute('aria-describedby'), null);
  // Counts leave a menu row as tall as one without them.
  const heights = await frame.locator('.menu li').evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
  assert.deepEqual(new Set(heights).size, 1, `menu rows differ in height: ${heights}`);

  // A later listing replaces the counts: a third session starts working in Repo.
  hapi.behaviour.sessions.push(session('third', join(dir, 'repo'), { thinking: true }));
  await frame.getByRole('button', { name: 'Recent sessions in all projects' }).click();
  await frame.getByRole('img', { name: 'In all workspaces: 3 working, 1 waiting for you' }).waitFor();
  // The picker's counts stay clear of its chevron.
  const right = (selector: string) => frame.locator(selector).evaluate((element) => element.getBoundingClientRect().right);
  assert.ok(await right('.picker-label .workspace-activity') <= await right('.workspace-name'));
  assert.deepEqual(failures, []);
});
