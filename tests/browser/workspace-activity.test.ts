import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Route } from 'playwright';
import { serve } from '@hono/node-server';
import { base, claudeAgents, claudeLines, codexLines, gitTarget, parent, setup, transcript } from '../fixture.ts';

const session = (id: string, path: string, fields: object = {}) =>
  ({ id, active: true, lastUserMessageAt: 1_000, metadata: { name: id, flavor: 'codex', path }, ...fields });

// The screen in Relay's frame, against the stand-in hapi, with Repo and the added folders `names`.
async function openScreen(t: Parameters<typeof setup>[0], names: string[]) {
  const { app, hapi, dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const added: Record<string, { id: string; name: string; folder: string }> = {};
  for (const name of names) {
    const folder = join(dir, name);
    mkdirSync(folder);
    added[name] = { ...(await (await post('/api/workspaces', { folder })).json()).workspace, folder };
  }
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
  // `rewrite` changes the next sidebar listing's body before the screen sees it.
  let rewrite: ((body: any) => any) | undefined;
  await page.route(`${screenOrigin}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    const response = await route.fetch({ url: origin + url.pathname + url.search });
    if (!rewrite || url.searchParams.get('sessions') !== 'only') return route.fulfill({ response });
    const change = rewrite;
    rewrite = undefined;
    await route.fulfill({ response, json: change(await response.json()) });
  });
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  const picker = frame.getByRole('button', { name: /Open workspace/ });
  const choose = async (name: string) => { await picker.click(); await frame.getByRole('button', { name, exact: true }).click(); };
  // Hiding and showing the sidebar refreshes its rows, as the 15 s refresh would.
  const refresh = async () => {
    const listed = page.waitForResponse((response) => response.url().includes('sessions=only'));
    await frame.locator('.hide-bar').click();
    await frame.locator('.show-bar').click();
    await listed;
  };
  return { page, frame, hapi, dir, added, failures, picker, choose, refresh, setRewrite: (change: (body: any) => any) => { rewrite = change; } };
}

test('the workspace menu shows which workspaces have an agent working or waiting', { timeout: 30_000 }, async (t) => {
  const long = 'a-folder-name-too-long-for-the-sidebar';
  const { frame, hapi, dir, added: { added, [long]: wide }, failures, picker, choose } = await openScreen(t, ['added', long]);
  hapi.behaviour.sessions = [
    session('main', join(dir, 'repo'), { thinking: true }),
    session('tree', join(dir, 'repo-fix-x'), { thinking: true }),
    session('asking', added.folder, { pendingRequestsCount: 1, pendingRequestKinds: ['input'] }),
    session('wide-working', wide.folder, { thinking: true }),
    session('wide-asking', wide.folder, { pendingRequestsCount: 1, pendingRequestKinds: ['input'] }),
  ];
  const repo = frame.getByRole('button', { name: 'Repo', exact: true });

  // The counts come with the bar's own listing. Shown in Repo, the picker counts only the other workspaces.
  await choose('Repo');
  await frame.getByRole('img', { name: 'In other workspaces: 1 working, 2 waiting for you' }).waitFor();
  await picker.click();
  assert.equal(await repo.getAttribute('aria-describedby'), 'activity-repo');
  assert.equal(await frame.locator('#activity-repo').getAttribute('aria-label'), 'Repo: 2 working');
  assert.equal(await frame.locator(`[id="activity-${added.id}"]`).getAttribute('aria-label'), `${added.name}: 1 waiting for you`);
  assert.equal(await frame.getByRole('button', { name: 'Notes site', exact: true }).getAttribute('aria-describedby'), null);
  // Counts leave a menu row as tall as one without them, and a long name stays on one line, shown whole on hover.
  const rows = frame.locator('.menu li:has(.space)');
  const heights = await rows.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
  assert.deepEqual(new Set(heights).size, 1, `menu rows differ in height: ${heights}`);
  assert.equal(await frame.getByRole('button', { name: wide.name, exact: true }).locator('.space-name').getAttribute('title'), wide.name);
  const inside = await rows.evaluateAll((items) => items.every((item) => [...item.children]
    .every((child) => child.getBoundingClientRect().right <= item.getBoundingClientRect().right + 0.5)));
  assert.ok(inside, 'a row pushes its counts or remove button out of the menu');
  // The shown workspace's row is marked as current, not only coloured.
  assert.equal(await frame.locator('.menu [aria-current="true"]').getAttribute('aria-label'), 'Repo');

  // A later listing replaces the counts: a third session starts working in Repo.
  hapi.behaviour.sessions.push(session('third', join(dir, 'repo'), { thinking: true }));
  await frame.getByRole('button', { name: 'Recent sessions in all projects' }).click();
  await frame.getByRole('img', { name: 'In all workspaces: 4 working, 2 waiting for you' }).waitFor();
  // The picker's counts stay clear of its chevron.
  const right = (selector: string) => frame.locator(selector).evaluate((element) => element.getBoundingClientRect().right);
  assert.ok(await right('.picker-label .workspace-activity') <= await right('.workspace-name'));
  assert.deepEqual(failures, []);
});

test('a workspace where an agent finished is flagged until it is chosen, across a reload', { timeout: 30_000 }, async (t) => {
  const { page, frame, hapi, dir, added: { here, other }, failures, picker, choose, refresh, setRewrite } = await openScreen(t, ['here', 'other']);
  const main = session('main', join(dir, 'repo'), { thinking: true }), tree = session('tree', join(dir, 'repo-fix-x'), { thinking: true });
  const mine = session('mine', here.folder, { thinking: true }), asks = session('asks', other.folder, { thinking: true });
  hapi.behaviour.sessions = [main, tree, mine, asks];
  const label = (name: string) => frame.getByRole('img', { name });
  await choose(here.name);
  await label('In other workspaces: 3 working').waitFor();

  // A listing that could not tell which sessions run raises no flag, though Repo's main session is missing from it.
  setRewrite((body) => ({ ...body, activity: [], warning: 'Claude Code could not say which of its conversations are running.' }));
  await refresh();
  await frame.locator('.picker-label .workspace-activity').waitFor({ state: 'detached' }); // its empty activity is drawn
  assert.equal(await frame.locator('.badge.finished').count(), 0);

  // Repo's main session finishes, the other folder's session asks instead, and a session in the shown folder finishes.
  Object.assign(main, { thinking: false });
  Object.assign(asks, { thinking: false, pendingRequestsCount: 1, pendingRequestKinds: ['input'] });
  Object.assign(mine, { thinking: false });
  await refresh();
  await label('In other workspaces: 1 working, 1 waiting for you, 1 with an agent finished').waitFor();
  await picker.click();
  assert.equal(await frame.locator('#activity-repo').getAttribute('aria-label'), 'Repo: 1 working, an agent finished');
  assert.equal(await frame.locator(`[id="activity-${other.id}"]`).getAttribute('aria-label'), `${other.name}: 1 waiting for you`);
  assert.equal(await frame.locator(`[id="activity-${here.id}"]`).count(), 0);
  await picker.click();

  // The flag stays across a reload, which opens the first workspace.
  await page.reload();
  await label('In other workspaces: 1 with an agent finished').waitFor();

  // Choosing Repo clears it, and it stays clear after leaving Repo.
  await choose('Repo');
  await label(`In other workspaces: 1 waiting for you`).waitFor();
  await choose(here.name);
  await label('In other workspaces: 1 working, 1 waiting for you').waitFor();
  assert.equal(await frame.locator('.badge.finished').count(), 0);
  assert.deepEqual(failures, []);
});

test('Not waiting clears an abandoned Codex question from the header and the workspace counts', { timeout: 30_000 }, async (t) => {
  const { frame, dir, failures, picker, choose } = await openScreen(t, []);
  const id = randomUUID();
  transcript(dir, 'codex', id, [...codexLines(id).map((line: any) => line.type === 'session_meta'
    ? { ...line, payload: { ...line.payload, cwd: join(dir, 'repo') } } : line),
    { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'ask-1', arguments: '{}' } }],
    Date.now() - 60 * 60_000);
  await choose('Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').first().click();
  await picker.click();
  assert.equal(await frame.locator('#activity-repo').getAttribute('aria-label'), 'Repo: 1 waiting for you');
  await picker.click();
  const heading = frame.locator('.session-heading');
  const notWaiting = heading.getByRole('button', { name: 'Not waiting' });
  await notWaiting.click();
  await notWaiting.waitFor({ state: 'hidden' });
  assert.equal(await heading.locator('.badge').getAttribute('class'), 'badge idle');
  await picker.click();
  await frame.getByRole('button', { name: 'Repo', exact: true }).waitFor();
  assert.equal(await frame.locator('#activity-repo').count(), 0);
  assert.deepEqual(failures, []);
});

test('Not waiting clears a Claude Code reply that asks from the header', { timeout: 30_000 }, async (t) => {
  const { frame, dir, failures, choose } = await openScreen(t, []);
  const id = randomUUID();
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid, status: 'idle', state: 'blocked' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  await new Promise((done) => setTimeout(done, 5_100)); // past the roster cache window
  await choose('Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').first().click();
  const heading = frame.locator('.session-heading');
  await heading.locator('.badge', { hasText: 'Waiting for your reply' }).waitFor();
  const notWaiting = heading.getByRole('button', { name: 'Not waiting' });
  await notWaiting.click();
  await notWaiting.waitFor({ state: 'hidden' });
  assert.equal(await heading.locator('.badge').getAttribute('class'), 'badge idle');
  assert.equal(await frame.locator('.activity', { hasText: 'Waiting for your reply' }).count(), 0);
  assert.deepEqual(failures, []);
});

test('a press outside the open workspace menu closes it, and the press still acts', { timeout: 30_000 }, async (t) => {
  const { frame, failures, picker } = await openScreen(t, []);
  const menu = frame.locator('.menu');
  await picker.click();
  await menu.waitFor();
  assert.equal(await picker.getAttribute('aria-expanded'), 'true');

  // A press inside the menu, off its buttons, keeps it open.
  await menu.click({ position: { x: 2, y: 2 } });
  assert.equal(await picker.getAttribute('aria-expanded'), 'true');

  // A press on the Sessions tab closes the menu and still selects the tab.
  const sessions = frame.getByRole('button', { name: /^Sessions/ });
  await sessions.click();
  await menu.waitFor({ state: 'detached' });
  assert.equal(await picker.getAttribute('aria-expanded'), 'false');
  assert.equal(await sessions.getAttribute('aria-pressed'), 'true');

  // The picker still opens and closes the menu itself.
  await picker.click();
  await menu.waitFor();
  await picker.click();
  await menu.waitFor({ state: 'detached' });
  assert.deepEqual(failures, []);
});
