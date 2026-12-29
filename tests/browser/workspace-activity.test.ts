import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContextOptions, Route } from 'playwright';
import { at, chooseWorkspace, claudeAgents, claudeLines, codexLines, gitTarget, openWorkspaceMenu, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// A Codex conversation in `folder` whose rollout was just written: working on a turn until it finishes or asks.
function working(dir: string, folder: string) {
  const id = randomUUID(), lines = codexLines(id);
  lines[0] = { ...lines[0], payload: { ...lines[0].payload, cwd: folder } };
  const file = transcript(dir, 'codex', id, lines);
  const add = (record: object) => appendFileSync(file, JSON.stringify(record) + '\n');
  return {
    finish: () => add({ timestamp: at(9), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
    ask: () => add({ timestamp: at(9), type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'ask-1', arguments: '{}' } }),
  };
}
const asking = (dir: string, folder: string) => working(dir, folder).ask();

// The screen in Relay's frame, with Repo and the added folders `names`.
async function openScreen(t: Parameters<typeof setup>[0], names: string[], options: BrowserContextOptions = {}) {
  const { app, dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const added: Record<string, { id: string; name: string; folder: string }> = {};
  for (const name of names) {
    const folder = join(dir, name);
    mkdirSync(folder);
    added[name] = { ...(await (await post('/api/workspaces', { folder })).json()).workspace, folder };
  }
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 }, ...options });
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
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `<meta name="viewport" content="width=device-width">
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  const picker = frame.getByRole('button', { name: /Open workspace/ });
  const choose = (name: string) => chooseWorkspace(frame, name);
  // Hiding and showing the sidebar refreshes its rows, as the 15 s refresh would.
  const refresh = async () => {
    const listed = page.waitForResponse((response) => response.url().includes('sessions=only'));
    await frame.locator('.hide-bar').click();
    await frame.locator('.show-bar').click();
    await listed;
  };
  return { page, frame, dir, added, failures, picker, choose, refresh, setRewrite: (change: (body: any) => any) => { rewrite = change; } };
}

test('the picker follows session writes without changing selection and removes configured workspaces', async (t) => {
  const { frame, page, dir, added: { other }, choose, refresh, failures } = await openScreen(t, ['other']);
  const write = (folder: string, at: number) =>
    transcript(dir, 'claude', randomUUID(), claudeLines.map((line) => ({ ...line, cwd: folder })), at);
  const now = Date.now();
  write(join(dir, 'repo'), now - 3000);
  write(other.folder, now - 2000);
  await choose('Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).waitFor();
  await openWorkspaceMenu(frame);
  const names = frame.locator('.menu .space-name');
  assert.deepEqual(await names.allTextContents(), ['other', 'Repo', 'Notes site', 'Planner']);
  await frame.getByRole('button', { name: /Open workspace/ }).click();
  write(join(dir, 'repo-fix-x'), now);
  await refresh();
  await openWorkspaceMenu(frame);
  assert.deepEqual(await names.allTextContents(), ['Repo', 'other', 'Notes site', 'Planner']);
  assert.equal(await frame.locator('.menu [aria-current]').getAttribute('aria-label'), 'Repo');
  const remove = frame.locator('.menu li').filter({ hasText: 'Repo' }).locator('.remove');
  await remove.click();
  await frame.getByRole('button', { name: 'Confirm', exact: true }).click();
  await remove.waitFor({ state: 'detached' });
  assert.equal(await frame.locator('.menu [aria-current]').getAttribute('aria-label'), 'other');
  await page.reload();
  await openWorkspaceMenu(frame);
  assert.ok(!(await names.allTextContents()).includes('Repo'));
  assert.deepEqual(failures, []);
});

test('the workspace menu shows which workspaces have an agent working or waiting, and the others\' folders', { timeout: 30_000 }, async (t) => {
  const long = 'a-folder-name-too-long-for-the-sidebar';
  const { frame, dir, added: { added, [long]: wide }, failures, picker, choose } = await openScreen(t, ['added', long]);
  working(dir, join(dir, 'repo'));
  working(dir, join(dir, 'repo-fix-x'));
  asking(dir, added.folder);
  working(dir, wide.folder);
  asking(dir, wide.folder);
  const repo = frame.getByRole('button', { name: 'Repo', exact: true });

  // The counts come with the bar's own listing. Shown in Repo, the picker counts only the other workspaces.
  await choose('Repo');
  await frame.getByRole('img', { name: 'In other workspaces: 1 working, 2 waiting for you' }).waitFor();
  await openWorkspaceMenu(frame);
  assert.equal(await repo.getAttribute('aria-describedby'), 'activity-repo');
  assert.equal(await frame.locator('#activity-repo').getAttribute('aria-label'), 'Repo: 2 working');
  assert.equal(await frame.locator(`[id="activity-${added.id}"]`).getAttribute('aria-label'), `${added.name}: 1 waiting for you`);
  assert.equal(await frame.getByRole('button', { name: 'Notes site', exact: true }).getAttribute('aria-describedby'), null);
  // A row's second line says what its agents are doing in words, or else names its folder.
  assert.deepEqual([await frame.locator('#activity-repo').innerText(), await frame.locator(`[id="activity-${added.id}"]`).innerText()],
    ['2 working', '1 waiting']);
  assert.equal(await frame.getByRole('button', { name: 'Notes site', exact: true }).locator('.space-folder').innerText(), '/srv/example/notes');
  assert.equal(await repo.locator('.space-folder').count(), 0);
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
  working(dir, join(dir, 'repo'));
  await frame.getByRole('button', { name: 'Recent sessions in all projects' }).click();
  await frame.getByRole('img', { name: 'In all workspaces: 4 working, 2 waiting for you' }).waitFor();
  // The picker's counts stay clear of its chevron.
  const right = (selector: string) => frame.locator(selector).evaluate((element) => element.getBoundingClientRect().right);
  assert.ok(await right('.picker-label .workspace-activity') <= await right('.workspace-name'));
  assert.deepEqual(failures, []);
});

test('a workspace where an agent finished is flagged until it is chosen, across a reload', { timeout: 30_000 }, async (t) => {
  const { page, frame, dir, added: { here, other }, failures, picker, choose, refresh, setRewrite } = await openScreen(t, ['here', 'other']);
  const main = working(dir, join(dir, 'repo')), mine = working(dir, here.folder), asks = working(dir, other.folder);
  working(dir, join(dir, 'repo-fix-x'));
  const label = (name: string) => frame.getByRole('img', { name });
  await choose(here.name);
  await label('In other workspaces: 3 working').waitFor();

  // A listing that could not tell which sessions run raises no flag, though Repo's main session is missing from it.
  setRewrite((body) => ({ ...body, activity: [], warning: 'Claude Code could not say which of its conversations are running.' }));
  await refresh();
  await frame.locator('.picker-label .workspace-activity').waitFor({ state: 'detached' }); // its empty activity is drawn
  assert.equal(await frame.locator('.badge.finished').count(), 0);

  // Repo's main session finishes, the other folder's session asks instead, and a session in the shown folder finishes.
  main.finish();
  asks.ask();
  mine.finish();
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
  await frame.locator('#activity-repo').waitFor({ state: 'detached' }); // with the next listing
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
  await frame.locator('.activity', { hasText: 'Waiting for your reply' }).waitFor({ state: 'detached' }); // with the next listing
  assert.deepEqual(failures, []);
});

test('The waiting label of a sidebar row turns into Mark as not waiting, and quiets a session never opened', { timeout: 30_000 }, async (t) => {
  const { page, frame, dir, failures, picker, choose } = await openScreen(t, []);
  const id = randomUUID();
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid, status: 'idle', state: 'blocked' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  await new Promise((done) => setTimeout(done, 5_100)); // past the roster cache window
  await choose('Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  const row = frame.locator('.session-row'), badge = row.locator('.session .badge');
  const notWaiting = row.getByRole('button', { name: 'Mark as not waiting Login fix' }), finish = row.getByRole('button', { name: 'Mark as finished Login fix' });
  const action = notWaiting.getByText('Mark as not waiting');
  assert.equal(await badge.innerText(), 'Waiting for your reply');
  assert.equal(await finish.count(), 0);
  // Resting on the label shows the action in its exact place, so nothing moves under the pointer; leaving shows the label again.
  assert.equal(await action.isVisible(), false);
  await notWaiting.hover();
  await action.waitFor();
  assert.deepEqual(await action.boundingBox(), await badge.boundingBox());
  await row.locator('.title').hover();
  await action.waitFor({ state: 'hidden' });

  // A choice that could not be saved says so and keeps the badge.
  await page.route('**/not-waiting', (route) => route.fulfill({ status: 500, json: { error: 'The choice could not be saved.' } }));
  await notWaiting.click();
  await frame.locator('.bar-note', { hasText: 'The choice could not be saved.' }).waitFor();
  assert.equal(await badge.innerText(), 'Waiting for your reply');
  await page.unroute('**/not-waiting');

  // By keyboard: the focus shows the action too, and the row goes idle, not to Unread reply, without opening the session, and keeps the focus.
  await row.locator('.title').hover();
  await row.locator('.session').focus();
  await page.keyboard.press('Tab');
  await action.waitFor();
  await page.keyboard.press('Enter');
  await notWaiting.waitFor({ state: 'detached' });
  assert.equal(await badge.innerText(), 'Idle');
  assert.equal(await frame.locator('.session-heading').count(), 0);
  await frame.locator('.session-row .session:focus').waitFor();
  await picker.click();
  await frame.getByRole('button', { name: 'Repo', exact: true }).waitFor();
  assert.equal(await frame.locator('#activity-repo').count(), 0);

  await finish.waitFor(); // offered only now that nothing is asked
  assert.deepEqual(failures, []);
});

// `isMobile` matters: only then does Chromium send the mouseleave that follows each tap on a phone.
const phone = { viewport: { width: 412, height: 800 }, hasTouch: true, isMobile: true };

test('On a phone ✕ then Confirm removes a workspace from the menu, and a tap elsewhere cancels', { timeout: 30_000 }, async (t) => {
  const { page, frame, failures } = await openScreen(t, ['extra', 'other'], phone);
  await frame.locator('.show-bar').tap();
  await openWorkspaceMenu(frame);
  const remove = (name: string) => frame.locator('.menu li').filter({ hasText: name }).locator('.remove');
  await remove('extra').tap();
  await page.waitForTimeout(300); // past the events that follow the finger lifting
  assert.equal(await remove('extra').innerText(), 'Confirm');
  // A tap on another ✕ asks about that one only.
  await remove('other').tap();
  await page.waitForTimeout(300);
  assert.deepEqual([await remove('extra').innerText(), await remove('other').innerText()], ['✕', 'Confirm']);
  await remove('other').tap();
  await remove('other').waitFor({ state: 'detached' });
  assert.equal(await remove('extra').count(), 1);
  assert.deepEqual(failures, []);
});

test('On a phone a tap turns the waiting label into Mark as not waiting, and only the next tap acts', { timeout: 30_000 }, async (t) => {
  const { page, frame, dir, failures, choose } = await openScreen(t, [], phone);
  asking(dir, join(dir, 'repo'));
  const posts: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/not-waiting')) posts.push(request.url()); });
  await frame.locator('.show-bar').tap();
  await choose('Repo'); // which folds the sidebar on a phone
  await frame.locator('.show-bar').tap();
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).tap();
  const notWaiting = frame.getByRole('button', { name: /^Mark as not waiting/ }), action = notWaiting.getByText('Mark as not waiting');
  await notWaiting.tap();
  await page.waitForTimeout(300); // past the events that follow the finger lifting
  assert.equal(await action.isVisible(), true);
  assert.deepEqual(posts, []);
  // A tap elsewhere puts the label back.
  await frame.locator('.sidebar-tabs').tap();
  await action.waitFor({ state: 'hidden' });
  await notWaiting.tap();
  await action.waitFor();
  await notWaiting.tap();
  await notWaiting.waitFor({ state: 'detached' });
  assert.equal(posts.length, 1);
  assert.equal(await frame.locator('.session-row .badge').innerText(), 'Idle');
  assert.equal(await frame.locator('.session-heading').count(), 0);
  assert.deepEqual(failures, []);
});

test('a press outside the open workspace menu closes it, and the press still acts', { timeout: 30_000 }, async (t) => {
  const { frame, failures, picker } = await openScreen(t, []);
  const menu = frame.locator('.menu');
  await openWorkspaceMenu(frame);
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
