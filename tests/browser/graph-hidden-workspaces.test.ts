import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator, Page } from 'playwright';
import { graphScene, overlay, PHONE, settings } from './graph-scene.ts';

const list = (page: Page) => page.getByRole('group', { name: 'Workspaces in the graph' });
const box = (page: Page, name: string) => list(page).getByRole('checkbox', { name: new RegExp(`^${name}`) });
const hub = (page: Page, name: string) => page.locator('.hub', { hasText: name });
const focused = (target: Locator) => target.evaluate((element) => element === document.activeElement);

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} workspaces hide and come back in the graph's header, several in a row`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, saves: any[] = [];
    const press = (target: Locator) => options ? target.tap() : target.click();
    page.on('request', (request) => { if (request.url().endsWith('/graph/hidden')) saves.push(request.postDataJSON()); });
    await s.openGraph();
    const label = settings(page), top = async () => (await page.locator('.graph').boundingBox())!.y, before = await top();
    assert.match(await label.innerText(), /^All workspaces/);
    const [across, button] = await Promise.all([page.locator('.graph-view .view-switch').boundingBox(), label.boundingBox()]);
    assert.ok(button!.x >= across!.x + across!.width && button!.y < across!.y + across!.height, 'on the right of the switch, in its row');

    await press(label);
    assert.deepEqual(await list(page).locator('.shown-name').allInnerTexts(), ['Notes site', 'Planner', 'Repo', 'atlas', 'ledger']);
    assert.equal(await list(page).getByRole('checkbox', { checked: true }).count(), 5);
    const area = (await list(page).boundingBox())!;
    assert.ok(area.x >= 0 && area.x + area.width <= page.viewportSize()!.width);
    if (options) for (const row of await list(page).locator('label').all()) assert.ok((await row.boundingBox())!.height >= 44);
    await press(box(page, 'Repo'));
    await hub(page, 'Repo').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: /^You/ }).getByText(options ? 'Not counting the hidden workspaces' : 'none here').waitFor();
    await press(box(page, 'atlas'));
    await hub(page, 'atlas').waitFor({ state: 'detached' });
    assert.equal(await list(page).isVisible(), true, 'the list stays open');
    await label.getByText('2 waiting').waitFor();
    assert.equal(await top(), before, 'and moves nothing');
    assert.match(await label.innerText(), options ? /^2 hidden\s+2 waiting$/ : /^2 hidden, 2 waiting$/);
    assert.match(await list(page).locator('label', { hasText: 'Repo' }).innerText(), /2 waiting/);
    assert.equal(await s.node('Read the new export format').count(), 0);
    assert.equal(await page.locator('.link.crossing').count(), 0);
    assert.deepEqual(await (await s.request('/api/graph/waiting')).json(), { count: 0 });

    await page.keyboard.press('Escape');
    await list(page).waitFor({ state: 'detached' });
    assert.equal(await focused(label), true);
    await page.reload();
    await label.getByText('2 waiting').waitFor();
    // Not under the quiet projects either, and back at once.
    await page.route('**/api/orchestrators', (route) => route.fulfill({ json: { projects: ['atlas', 'tides'].map((name) => ({ key: `orchestrator:/srv/example/${name}`, name })) } }));
    await page.getByRole('button', { name: /^You/ }).click();
    await overlay(page).getByRole('button', { name: 'tides' }).waitFor();
    assert.equal(await overlay(page).getByRole('button', { name: 'atlas' }).count(), 0);
    await overlay(page).getByText('Nothing is waiting in the workspaces that show').waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    await press(label);
    await press(box(page, 'Repo'));
    await s.node('Read the new export format').waitFor();
    await page.getByRole('button', { name: /^1 hidden/ }).waitFor();

    // A failed save puts the box back and says why.
    await page.route('**/api/graph/hidden', (route) => route.fulfill({ status: 500, json: { error: 'The setting could not be saved.' } }), { times: 1 });
    await press(box(page, 'ledger'));
    await list(page).getByRole('alert').getByText('The setting could not be saved.').waitFor();
    assert.equal(await box(page, 'ledger').isChecked(), true);
    await hub(page, 'ledger').waitFor();

    // Everything hidden says so and names the control.
    for (const name of ['Notes site', 'Planner', 'Repo', 'ledger']) await press(box(page, name));
    await page.getByText('All workspaces are hidden. To show one, choose “5 hidden” above.').waitFor();
    // A press outside closes the list.
    await page.mouse.click(200, 700);
    await list(page).waitFor({ state: 'detached' });
    assert.deepEqual(saves.map(({ project, hidden }) => [project.split('/').at(-1), hidden]),
      [['repo', true], ['atlas', true], ['repo', false], ['ledger', true], ['notes', true], ['planner', true], ['repo', true], ['ledger', true]]);
    assert.deepEqual(s.failures, []);
  });

test('the keyboard opens the list, changes it and leaves it, and a slow answer never turns a press back', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, label = settings(page);
  await s.openGraph();
  await label.focus();
  await page.keyboard.press('Enter');
  assert.equal(await focused(box(page, 'Notes site')), true);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  // A reading begun before the save answers after it, with the old state.
  const old = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', async (route) => { await new Promise((done) => setTimeout(done, 400)); await route.fulfill({ json: old }); }, { times: 1 });
  s.db.prepare('UPDATE session_statuses SET updated_at = updated_at + 1').run();
  await page.keyboard.press('Space');
  await page.keyboard.press('Space');
  await page.keyboard.press('Space');
  const seen = new Set<boolean>();
  for (let count = 0; count < 20; count++) { seen.add(await box(page, 'Repo').isChecked()); await page.waitForTimeout(50); }
  assert.deepEqual([...seen], [false]);
  await hub(page, 'Repo').waitFor({ state: 'detached' });
  assert.equal(await focused(box(page, 'Repo')), true);
  for (let count = 0; count < 3; count++) await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab'); // past the label, to the switch
  await list(page).waitFor({ state: 'detached' });
  assert.equal(await focused(label), false, 'the keyboard stays where it went');
  assert.deepEqual(s.failures, []);
});

test('a session names the one it waits for in a hidden workspace, and a hidden one no workspace lists can still come back', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.say(s.sides.atlas, s.sides.other, 'request', 'Which schema?');
  const sleeping = s.session('Name the tides', '/srv/example/beach', 5);
  await s.say(sleeping, s.sides.other, 'request', 'Which schema?');
  await s.openGraph();
  await settings(page).click();
  await box(page, 'ledger').click();
  await s.node('Name the tides').getByText('Waiting for ledger orchestrator').waitFor();
  await page.keyboard.press('Escape');
  await page.reload();
  await page.getByRole('button', { name: '1 hidden' }).waitFor();
  await settings(page).click();
  await box(page, 'ledger').click();
  await hub(page, 'ledger').waitFor();
  assert.deepEqual(s.failures, []);
});

test('Escape works after a press between the rows, and a save that fails once the list is closed says so', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, label = settings(page);
  await s.openGraph();
  await label.click();
  await list(page).getByText('The graph shows the checked workspaces.').click();
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route('**/api/graph/hidden', async (route) => { await held; await route.fulfill({ status: 500, json: { error: 'The setting could not be saved.' } }); }, { times: 1 });
  await box(page, 'Repo').click();
  await list(page).getByText('The graph shows the checked workspaces.').click();
  await page.keyboard.press('Escape');
  await list(page).waitFor({ state: 'detached' });
  assert.equal(await focused(label), true);
  await label.click();
  assert.equal(await box(page, 'Repo').isChecked(), false, 'a save under way still shows');
  await page.keyboard.press('Escape');
  answer();
  await page.getByRole('alert').getByText('The setting could not be saved.').waitFor();
  await label.click();
  assert.equal(await box(page, 'Repo').isChecked(), true);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(s.failures, []);
});

test('two workspaces of one name show their folders, and an empty graph says how many are hidden', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  await page.route('**/api/graph', (route) => route.fulfill({ json: { projects: [], lines: [], waiting: [], hideAfterHours: 24, incomplete: true,
    workspaces: [{ project: '/srv/example/one/app', name: 'app', hidden: true, waiting: 1 }, { project: '/srv/example/two/app', name: 'app' }] } }));
  await s.open();
  await page.locator('.show-bar').tap();
  await s.show('Graph');
  await page.getByText('No session to show. One workspace is hidden. To show it, choose “1 hidden” above. Sessions at rest for more than 24 hours are hidden too. To see older ones, change “Hide after 24 h” under “1 hidden”.').waitFor();
  await settings(page).tap();
  assert.deepEqual(await list(page).locator('.shown-name small').allInnerTexts(), ['/srv/example/one/app', '/srv/example/two/app']);
  await list(page).getByText('The mailbox could not be read just now, so more may wait in the hidden ones.').waitFor();
  assert.deepEqual(s.failures, []);
});
