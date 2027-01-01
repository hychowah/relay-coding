import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { graphScene, PHONE, settings } from './graph-scene.ts';

const hour = 60; // minutes, as the scene's ages
const control = (page: Page) => ({ label: page.getByRole('button', { name: /^Hide after \d+ h$/ }), field: page.getByRole('spinbutton', { name: 'Hours without a message' }),
  save: page.getByRole('button', { name: 'Save', exact: true }), cancel: page.getByRole('button', { name: 'Cancel', exact: true }) });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} the hours change in the header, at once, and one save goes per press`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, { label, field, save, cancel } = control(page), saves: unknown[] = [];
    const press = (target: typeof save) => options ? target.tap() : target.click();
    s.session('Sort the shells', '/srv/example/beach', 20 * hour);
    s.session('Count the crabs', '/srv/example/beach', 21 * hour); // with the two newest the older one has no place by itself
    s.session('Name the tides', '/srv/example/beach', 30 * hour);
    page.on('request', (request) => { if (request.url().endsWith('/hide-after')) saves.push(request.postDataJSON()); });
    await s.openGraph();
    await s.node('Sort the shells').waitFor();
    assert.equal(await s.node('Name the tides').count(), 0);
    // On a phone one button holds both settings of the graph, and says this one too.
    if (options) { await page.getByRole('button', { name: 'All workspaces, Hide after 24 h' }).waitFor(); await settings(page).tap(); }
    assert.equal(await label.innerText(), 'Hide after 24 h');
    const top = async () => (await page.locator('.graph').boundingBox())!.y, closedTop = await top();
    const [across, button] = await Promise.all([page.locator('.graph-view .view-switch').boundingBox(), (options ? settings(page) : label).boundingBox()]);
    assert.ok(button!.x >= across!.x + across!.width && button!.y < across!.y + across!.height, 'on the right of the switch, in its row');

    await press(label);
    assert.equal(await field.inputValue(), '24');
    assert.equal(await field.evaluate((input) => input === document.activeElement), true);
    assert.ok(await fits(page));
    assert.ok(await top() - closedTop <= (options ? 0 : 40), 'the open field pushes the graph little, and on a phone not at all');
    await field.fill('5');
    await press(save);
    await s.node('Sort the shells').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.hub', { hasText: 'beach' }).count(), 0, 'its project goes with it');
    await s.node('Clean up the date helpers').waitFor();
    assert.equal(await label.innerText(), 'Hide after 5 h');
    assert.equal(await label.evaluate((element) => element === document.activeElement), true);
    assert.equal(await top(), closedTop);

    // A failed save keeps the field and says why; Cancel keeps the setting.
    await page.route('**/api/graph/hide-after', (route) => route.fulfill({ status: 500, json: { error: 'The setting could not be saved.' } }), { times: 1 });
    await press(label);
    await field.fill('48');
    await press(save);
    await page.getByRole('alert').getByText('The setting could not be saved.').waitFor();
    assert.equal(await field.inputValue(), '48');
    assert.ok(await fits(page));
    await press(cancel);
    assert.equal(await label.innerText(), 'Hide after 5 h');
    await press(label);
    await field.fill('48');
    await press(save);
    await s.node('Name the tides').waitFor();
    assert.deepEqual([saves, s.failures], [[{ hours: 5 }, { hours: 48 }, { hours: 48 }], []]);
    await page.reload();
    if (options) await settings(page).tap();
    await label.getByText('Hide after 48 h').waitFor();
  });

test('the keyboard opens, saves and leaves the field, and a number out of bounds is not sent', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, { label, field } = control(page), saves: unknown[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/hide-after')) saves.push(request.postDataJSON()); });
  await s.openGraph();
  await page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).focus();
  for (let count = 0; count < 3; count++) await page.keyboard.press('Tab'); // past the usage and the workspaces
  await page.keyboard.press('Enter');
  for (const text of ['0', '721', '1.5', '', '1e']) {
    await field.fill('');
    await field.pressSequentially(text);
    await page.keyboard.press('Enter');
  }
  await page.keyboard.press('Escape');
  await label.waitFor();
  assert.deepEqual(saves, []);
  await page.keyboard.press('Enter');
  await page.keyboard.type('6'); // over the selected number
  await page.keyboard.press('Enter');
  await label.getByText('Hide after 6 h').waitFor();
  assert.deepEqual([saves, s.failures], [[{ hours: 6 }], []]);
});

test('a graph the setting leaves empty says so and names the setting', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, { label, field } = control(page);
  await page.route('**/api/graph', async (route) => {
    // The scene's sessions work or ask, so they would stay: only the setting is the server's here.
    const { hideAfterHours, workspaces } = await (await s.request('/api/graph')).json();
    await route.fulfill({ json: { projects: [], lines: [], forYou: { decisions: [], count: 0 }, hideAfterHours, workspaces } });
  });
  await s.open();
  await s.show('Graph');
  await page.getByText('No session to show. Those at rest for more than 24 hours are hidden. To see older ones, change “Hide after 24 h” above.').waitFor();
  await label.click();
  await field.fill('1');
  await field.press('Enter');
  await page.getByText('Those at rest for more than an hour are hidden. To see older ones, change “Hide after 1 h” above.').waitFor();
  assert.deepEqual(s.failures, []);
});
