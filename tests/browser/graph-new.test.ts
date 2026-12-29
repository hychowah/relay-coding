import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FrameLocator, Page } from 'playwright';
import { claudeAgents, parent, said, transcript } from '../fixture.ts';
import { closed, graphScene, overlay, PHONE } from './graph-scene.ts';

const button = (page: Page | FrameLocator) => page.getByRole('button', { name: 'New session', exact: true });
const request = (page: Page | FrameLocator) => page.getByRole('dialog').getByRole('textbox', { name: 'Request' });
const menu = (page: Page, name: string) => overlay(page).getByRole('button', { name: new RegExp(`^${name}: `) });
const option = (page: Page, name: string) => page.getByRole('option', { name, exact: true });
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
const starts = () => claudeAgents.ran().filter(({ args }: any) => args[0] === '--bg');

test('New session starts once with the choices it shows and opens beside its place with its chat', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, before = starts().length;
  await s.openGraph();
  await s.node('Show totals per month').click();
  await button(page).click();
  await overlay(page).getByText('Runs in Repo on main').waitFor();
  assert.equal(await overlay(page).count(), 1, 'in place of the panel');
  assert.equal(await overlay(page).locator('select').count(), 0);
  assert.equal(await overlay(page).getByRole('button', { name: 'Start' }).isDisabled(), true);
  await menu(page, 'Model').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const model = await menu(page, 'Model').getAttribute('aria-label');
  assert.notEqual(model, 'Model: Default');
  await overlay(page).getByRole('button', { name: 'Change worktree and name' }).click();
  await menu(page, 'Worktree').click();
  await option(page, 'fix-x').click();
  await overlay(page).getByText('Runs in Repo on fix-x').waitFor();
  await overlay(page).getByRole('textbox', { name: 'Name' }).fill('totals');
  await page.keyboard.press('Escape');
  await closed(page);
  await button(page).click();
  await overlay(page).getByRole('textbox', { name: 'Name' }).fill(''); // stays to type another
  await overlay(page).getByRole('textbox', { name: 'Name' }).fill('totals-b');
  await request(page).fill('Add a total per year.');
  const answered = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await overlay(page).getByRole('button', { name: 'Start' }).dblclick();
  const response = await answered, { id } = await response.json(), sent = response.request().postDataJSON();
  assert.deepEqual([sent.targetId, sent.agent, sent.worktree, sent.name, sent.text, sent.permissionMode, `Model: ${sent.model}`.toLowerCase()],
    ['repo', 'claude', join(s.dir, 'repo-fix-x'), 'totals-b', 'Add a total per year.', 'auto', model!.toLowerCase()]);
  await overlay(page).getByRole('button', { name: 'Chat', pressed: true }).waitFor();
  assert.equal(starts().length, before + 1);
  // It has its place once it writes.
  const own = { cwd: join(s.dir, 'repo-fix-x'), timestamp: new Date().toISOString() };
  transcript(s.dir, 'claude', id, [said('u1', 1, 'user', 'Add a total per year.', own), said('a1', 2, 'assistant', [{ type: 'text', text: 'Reading the totals.' }], own)], Date.now());
  await page.keyboard.press('Escape');
  await closed(page);
  await s.show('Workspace');
  await s.show('Graph'); // reads it at once
  await s.node('totals-b').click();
  await overlay(page).getByRole('heading', { name: 'totals-b' }).waitFor();
  await button(page).click();
  assert.equal(await request(page).inputValue(), '');
  assert.deepEqual(s.failures, []);
});

test('the project menu is searched with typos and used by keyboard, and what was typed goes along', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, search = page.getByRole('combobox', { name: 'Search projects' }), at = () => page.locator('.menu-list .at .menu-name').innerText();
  // Every workspace can be read here.
  await page.route(/\/api\/workspaces\/(?!repo)[^/?]+$/, async (route) => route.fulfill({ json: { ...await (await s.request('/api/workspaces/repo')).json(), name: 'Elsewhere', worktrees: [] } }));
  await s.openGraph();
  await button(page).click();
  await request(page).fill('Read the file twice.');
  const project = menu(page, 'Project');
  await project.focus();
  await page.keyboard.press('ArrowDown');
  await search.waitFor();
  assert.equal(await focused(page), 'Search projects');
  const names = await page.getByRole('option').locator('.menu-name').allInnerTexts();
  assert.equal(names[0], 'Repo', 'those with sessions on the graph come first');
  assert.match(await page.getByRole('option').first().innerText(), /5 sessions/);
  await page.keyboard.press('ArrowUp');
  assert.equal(await at(), names.at(-1), 'the arrows wrap');
  assert.equal(await search.getAttribute('aria-activedescendant'), await page.locator('.menu-list .at').getAttribute('id'));
  await search.fill('palnner');
  await page.getByText('No exact match. Closest names:').waitFor();
  assert.equal(await at(), 'Planner');
  await search.fill('plan');
  assert.equal(await page.getByText('No exact match').count(), 0);
  await search.fill('zzzz');
  await page.getByText('No project matches “zzzz”.').waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await search.count(), 1, 'nothing to choose');
  await page.getByText('No project matches “zzzz”.').click(); // the keyboard stays in the menu
  // Escape closes the menu first and the form second.
  await page.keyboard.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.match((await focused(page))!, /^Project: Repo/);
  await page.keyboard.press('Enter');
  await search.fill('planner');
  await page.keyboard.press('Enter');
  await overlay(page).getByText('Runs in Elsewhere on').waitFor();
  assert.match((await focused(page))!, /^Project: Planner/);
  assert.equal(await request(page).inputValue(), 'Read the file twice.');
  // Tab leaves the menu for what follows it.
  await page.keyboard.press('Enter');
  await search.waitFor();
  await page.keyboard.press('Tab');
  await search.waitFor({ state: 'detached' });
  assert.equal(await focused(page), 'Claude Code');
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await focused(page), 'New session');
  await page.keyboard.press('Enter');
  await overlay(page).getByText('Runs in Elsewhere on').waitFor();
  assert.equal(await request(page).inputValue(), 'Read the file twice.', 'it opens where it was left');
  assert.deepEqual(s.failures, []);
});

test('files go along to another project, and a project with a request of its own keeps it', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await page.route(/\/api\/workspaces\/(?!repo)[^/?]+$/, async (route) => route.fulfill({ json: { ...await (await s.request('/api/workspaces/repo')).json(), worktrees: [] } }));
  await s.openGraph();
  await button(page).click();
  const attached = overlay(page).locator('.attached-name'), to = async (name: string) => { await menu(page, 'Project').click(); await option(page, name).click(); await menu(page, 'Project').and(page.getByRole('button', { name: `Project: ${name}` })).waitFor(); await request(page).waitFor(); };
  // The option's name holds its count, so it is found by its words.
  const repo = async () => { await menu(page, 'Project').click(); await page.getByRole('option', { name: /^Repo/ }).click(); await request(page).waitFor(); };
  await request(page).fill('Read this file.');
  await overlay(page).getByRole('button', { name: 'Attach' }).waitFor();
  await overlay(page).locator('input[type=file]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('one') });
  await attached.getByText('notes.txt').waitFor();
  // Escape in the picture editor is the editor's.
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await overlay(page).locator('input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: pixel });
  await overlay(page).getByRole('button', { name: 'Annotate dot.png' }).click();
  await page.locator('dialog[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await request(page).inputValue(), 'Read this file.');
  if (await page.locator('dialog[open]').count()) await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  await overlay(page).getByRole('button', { name: 'Remove dot.png' }).click();
  await to('Planner');
  await attached.getByText('notes.txt').waitFor();
  await repo();
  await attached.getByText('notes.txt').waitFor();
  await to('Planner');
  await page.keyboard.press('Escape');
  await closed(page);
  // Workspace's own + form shows the same request, and one typed there stays there.
  await s.show('Workspace');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const own = page.getByRole('textbox', { name: 'Request', exact: true });
  assert.equal(await own.inputValue(), '');
  await own.fill('Only for Repo.');
  await s.show('Graph');
  await button(page).click();
  assert.equal(await request(page).inputValue(), 'Read this file.');
  await repo();
  assert.deepEqual([await request(page).inputValue(), await attached.count()], ['Only for Repo.', 0]);
  await to('Planner');
  assert.deepEqual([await request(page).inputValue(), await attached.count()], ['Read this file.', 1]);
  assert.deepEqual(s.failures, []);
});

test('in Relay’s sandboxed frame a folder is trusted by the user’s press, and a failed start keeps the request with its reason', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s, repo = join(s.dir, 'repo');
  await page.route(`${parent}/new-session`, (route) => route.fulfill({ contentType: 'text/html', body: `<iframe style="width:1200px;height:700px" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
    src="${s.local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.context().grantPermissions(['local-network-access'], { origin: parent }); // the frame is on this computer
  await page.goto(`${parent}/new-session`);
  const frame = page.frameLocator('iframe'), dialog = frame.getByRole('dialog');
  await frame.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await frame.locator('.graph .node').first().waitFor();
  await button(frame).click();
  await request(frame).fill('Check the cache.');
  writeFileSync(join(repo, 'untrusted'), repo);
  await dialog.getByRole('button', { name: 'Start' }).click();
  const trust = dialog.getByRole('group', { name: 'Workspace trust' });
  await trust.getByText(repo).waitFor();
  assert.equal(await request(frame).inputValue(), 'Check the cache.');
  await page.route('**/api/sessions', (route) => route.request().method() === 'POST' ? route.fulfill({ status: 502, json: { error: 'The start could not be confirmed.' } }) : route.fallback(), { times: 1 });
  await trust.getByRole('button', { name: 'Trust folder and start' }).click();
  await dialog.getByRole('alert').getByText('The start could not be confirmed.').waitFor();
  assert.equal(await request(frame).inputValue(), 'Check the cache.');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await trust.getByRole('button', { name: 'Trust folder and start' }).click();
  await dialog.getByRole('button', { name: 'Chat', pressed: true }).waitFor();
  assert.deepEqual(s.failures, []);
});

test('a start goes on when the form closes: no second one meanwhile, and the session does not open by itself', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, sent: string[] = [];
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push(route.request().postDataJSON().text);
    await held;
    await route.fulfill({ json: { agent: 'claude', id: '5b547d31-e392-4182-878a-9833c77955e2' } });
  });
  await s.openGraph();
  await button(page).click();
  await request(page).fill('Sort the list.');
  await overlay(page).getByRole('button', { name: 'Start' }).click();
  await overlay(page).getByRole('button', { name: 'Starting…' }).waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  await button(page).click();
  assert.equal(await overlay(page).getByRole('button', { name: 'Starting…' }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await closed(page);
  await s.node('Show totals per month').click();
  answer();
  await page.waitForTimeout(300);
  await overlay(page).getByRole('heading', { name: 'Show totals per month' }).waitFor();
  await button(page).click();
  assert.equal(await request(page).inputValue(), '');
  assert.deepEqual([sent, s.failures], [['Sort the list.'], []]);
});

test('on a phone it is a sheet from the bottom whose search waits for a tap; a mode that skips approvals and Codex’s title request are named', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  await page.route('**/api/workspaces/repo', async (route) => route.fulfill({ json: { ...await (await s.request('/api/workspaces/repo')).json(), agents: ['claude', 'codex'] } }));
  await s.openGraph();
  const header = (await page.locator('.graph-view > header').boundingBox())!;
  assert.ok(header.height < 80, 'on one line');
  await button(page).tap();
  await overlay(page).getByText('Runs in Repo on main').waitFor();
  await page.waitForTimeout(400);
  const sheet = (await overlay(page).boundingBox())!, { width, height } = page.viewportSize()!;
  assert.deepEqual([sheet.x, sheet.width, Math.round(sheet.y + sheet.height)], [0, width, height]);
  await menu(page, 'Project').tap();
  await page.getByRole('combobox', { name: 'Search projects' }).waitFor();
  assert.equal(await focused(page), 'Projects');
  await menu(page, 'Project').tap();
  await page.getByRole('combobox', { name: 'Search projects' }).waitFor({ state: 'detached' });
  await menu(page, 'Permission').tap();
  await option(page, 'Yolo').tap();
  await overlay(page).getByText('Yolo skips approvals: the session acts without asking you.').waitFor();
  await overlay(page).getByRole('button', { name: 'Start in Yolo' }).waitFor();
  const agents = overlay(page).getByRole('group', { name: 'Agent' });
  await agents.getByRole('button', { name: 'Codex' }).tap();
  await overlay(page).getByText('One extra Codex request').waitFor();
  assert.equal(await menu(page, 'Permission').getAttribute('aria-label'), 'Permission: Workspace (Default)');
  assert.equal(await overlay(page).getByText('skips approvals').count(), 0);
  await overlay(page).getByRole('button', { name: 'Change worktree', exact: true }).waitFor(); // no name for Codex
  assert.deepEqual(s.failures, []);
});

test('a request typed in the build before a deployment is still there after it', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  const reload = async (fields: object) => {
    await page.evaluate((fields) => history.replaceState({ 'coding-sessions:reload': { view: 'graph', panel: { kind: 'new', targetId: 'repo' }, space: 'repo', filter: '', barOpen: true, route: { view: 'home' }, notice: '', text: '', browserRoot: null, fields } }, ''), fields);
    await page.reload();
    await request(page).waitFor();
    return [await request(page).inputValue(), await overlay(page).getByRole('textbox', { name: 'Name' }).inputValue()];
  };
  assert.deepEqual(await reload({ 'new:repo:text': 'Older words.', 'new:repo:name': 'older' }), ['Older words.', 'older']);
  assert.deepEqual(await reload({ 'new-sessions': { repo: { text: 'Newer words.', name: 'newer', error: '' } } }), ['Newer words.', 'newer']);
  assert.deepEqual(s.failures, []);
});
