import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { addWorkspaces, closed, graphScene, message, overlay, PHONE, tab } from './graph-scene.ts';

const DAY = 24 * 60;

/** The scene with workspaces of each kind beside its own: those that never had a session are Notes site, Planner, ferry-times and old-photos. `tea-shop` is hidden. */
async function barScene(t: TestContext, options?: BrowserContextOptions, more: Parameters<typeof addWorkspaces>[1][] = []) {
  const s = await graphScene(t, options), { page } = s;
  const folders = await addWorkspaces(s, ['garden-planner', 'led', 2 * DAY], ['recipe-box', 'led', 3 * DAY], ['tide-tables', 'free', 4 * DAY], ['bike-routes', 'led', 5 * DAY], ['field-notes', 'folder', 6 * DAY],
    ['star-charts', 'free', 12 * DAY], ['ferry-times', 'free'], ['old-photos', 'folder'], ['tea-shop', 'led', 60 * DAY], ...more);
  assert.equal((await s.post('/api/graph/hidden', { project: folders.get('tea-shop'), hidden: true })).status, 200);
  const bar = page.locator('.graph-rest'), field = page.getByRole('combobox', { name: 'Find a workspace' }), entries = page.getByRole('option');
  return { ...s, folders, bar, field, entries, more: bar.locator('.more'),
    chips: () => bar.locator('.chips button:not([inert]) strong').allInnerTexts(),
    names: () => entries.locator('.words > strong').allInnerTexts(),
    entry: (name: string) => entries.filter({ hasText: name }),
    hub: (name: string) => page.locator('.graph .hub:not(.leaving *)', { hasText: name }),
    map: () => page.locator('.graph .hub:not(.leaving *) strong').allInnerTexts(),
    title: (name: string) => overlay(page).getByRole('heading', { name, exact: true }).waitFor(),
    settled: () => page.evaluate(() => new Promise<void>((done) => {
      const where = () => Array.from(document.querySelectorAll<HTMLElement>('.graph-space [data-place]'), ({ style }) => `${style.translate}${style.scale}`).join() + document.querySelectorAll('.leaving > *').length;
      let last = where(), same = 0;
      const look = () => { const now = where(); same = now === last ? same + 1 : 0; last = now; if (same > 12) done(); else setTimeout(look, 20); };
      look();
    })) };
}
const centre = async (part: { boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> }) => { const { x, y, width, height } = (await part.boundingBox())!; return { x: x + width / 2, y: y + height / 2 }; };
const ALL = ['garden-planner', 'recipe-box', 'tide-tables', 'bike-routes', 'field-notes', 'star-charts', 'Notes site', 'Planner', 'ferry-times', 'old-photos'];

test('every workspace is on the map, in the bar or hidden: as many names as fit whole, all of them in the list, by mouse and keyboard', { timeout: 60_000 }, async (t) => {
  const s = await barScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  const fits = await s.chips();
  assert.deepEqual(fits, ALL.slice(0, fits.length), 'the last active first');
  assert.ok(fits.length >= 3);
  assert.equal(await s.more.innerText(), `${ALL.length - fits.length} more`);
  await s.more.click();
  assert.deepEqual(await s.names(), ALL);
  const { workspaces } = await (await s.request('/api/graph')).json();
  assert.deepEqual([...ALL, ...await s.map(), 'tea-shop'].sort(), workspaces.map(({ name }: any) => name).sort(), 'each in one place');
  const says = (name: string) => s.entry(name).locator('small').textContent();
  assert.deepEqual([await says('recipe-box'), await says('tide-tables'), await says('field-notes'), await says('ferry-times')], ['3 days ago', '4 days ago · No orchestrator', '6 days ago · Folder', 'No session · No orchestrator']);
  // The keyboard is in the field: the arrows go through the list, Escape closes it and gives the keyboard back.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await s.title('recipe-box lead');
  assert.equal(await s.entries.count(), 0);
  await page.keyboard.press('Escape');
  await closed(page);
  await s.more.click();
  await page.keyboard.press('Escape');
  assert.deepEqual([await s.entries.count(), await s.more.evaluate((button) => button === document.activeElement)], [0, true]);
  // By a tap or a key on the button the list has the keyboard, and a reading that moves the rows keeps the one chosen.
  await s.more.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const at = () => page.locator('.bar-list .at .words > strong').innerText();
  assert.equal(await at(), 'tide-tables');
  await page.route('**/api/graph', async (route) => {
    const answer = await (await s.request('/api/graph')).json();
    await route.fulfill({ json: { ...answer, quiet: answer.quiet.slice(1) } });
  });
  await s.entry('garden-planner').waitFor({ state: 'detached', timeout: 20_000 }); // with the next reading
  assert.equal(await at(), 'tide-tables');
  await page.unroute('**/api/graph');
  await s.entry('garden-planner').waitFor({ timeout: 20_000 });
  await page.keyboard.press('Escape');
  // A press anywhere else closes it too, and one on an entry opens it: a folder with what it can get.
  await s.more.click();
  await s.settled(); // painted, as for a user's hand
  await page.mouse.click(700, 120);
  await s.entries.first().waitFor({ state: 'detached' });
  await s.more.click();
  await s.entry('field-notes').click();
  await s.title('field-notes');
  await overlay(page).getByRole('button', { name: 'Initialize Git' }).waitFor();
  await overlay(page).getByRole('button', { name: 'New session', exact: true }).waitFor();
  assert.match(await overlay(page).locator('.overlay-about').innerText(), /^6 days ago · Folder/);
  // Beside a panel there is less room, and every name still shows whole or in the list.
  await s.settled();
  const beside = await s.chips();
  assert.ok(beside.length < fits.length);
  assert.equal(await s.more.innerText(), `${ALL.length - beside.length} more`);
  // Closing gives the keyboard back to the one it opened from, also where that did not fit beside the panel.
  await page.keyboard.press('Escape');
  await closed(page);
  await s.bar.locator('.chips button:not([inert])').last().click();
  await overlay(page).waitFor();
  await s.settled();
  await page.keyboard.press('Escape');
  await closed(page);
  const on = () => page.evaluate(() => document.activeElement?.querySelector('strong')?.textContent ?? document.activeElement?.className);
  assert.equal(await on(), fits.at(-1));
  // One that had the keyboard and no longer fits leaves it to the button for those.
  await page.setViewportSize({ width: 1000, height: 900 });
  await s.settled();
  assert.equal(await on(), 'more');
  const line = (await s.bar.locator('.chips').boundingBox())!, last = (await s.bar.locator('.chips button:not([inert])').last().boundingBox())!;
  assert.ok(last.x + last.width <= line.x + line.width + .5);
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const) test(`on ${size} the search finds a workspace of each kind and goes there`, { timeout: 60_000 }, async (t) => {
  const s = await barScene(t, options), { page } = s;
  // Another workspace of Repo's repository, which the graph knows as Repo.
  assert.equal((await s.post('/api/workspaces', { folder: join(s.dir, 'repo-fix-x') })).status, 200);
  await s.openGraph();
  await s.settled();
  /** By keyboard on a computer, by touch on a phone. */
  const find = async (text: string, name: string) => {
    if (options) await page.getByRole('button', { name: 'Find a workspace' }).tap(); else await page.keyboard.press('/');
    assert.equal(await s.field.evaluate((field) => field === document.activeElement), true);
    await page.keyboard.type(text);
    await s.entry(name).waitFor();
    const says = (await s.entry(name).innerText()).replace(/\s*\n\s*/g, ' | ');
    if (options) await s.entry(name).tap(); else { assert.equal((await s.names())[0], name); await page.keyboard.press('Enter'); }
    assert.equal(await s.entries.count(), 0);
    return says;
  };
  const leave = async () => { await overlay(page).getByRole('button', { name: 'Close', exact: true }).click(); await closed(page); await s.settled(); };
  await find('bike', 'bike-routes');
  await s.title('bike-routes lead');
  await leave();
  await find('ferry', 'ferry-times');
  await s.title('ferry-times');
  await overlay(page).getByRole('button', { name: 'Start orchestrator' }).waitFor();
  await leave();
  await find('photos', 'old-photos');
  await s.title('old-photos');
  await leave();
  // One on the graph: the view goes to its ring, which has the keyboard, and nothing opens yet.
  assert.equal(await find('repo-fix', 'repo-fix-x'), 'repo-fix-x | On the graph | Go to it');
  await s.settled();
  assert.deepEqual([await overlay(page).count(), await page.evaluate(() => document.activeElement?.querySelector('strong')?.textContent)], [0, 'Repo']);
  const ring = await centre(s.hub('Repo').locator('.hub-dot')), { width, height } = page.viewportSize()!;
  assert.ok(ring.x > 0 && ring.x < width && ring.y > 60 && ring.y < height - 100, JSON.stringify(ring));
  await page.keyboard.press('Enter');
  await s.title('Repo orchestrator');
  await leave();
  if (!options) {
    // Another canvas, for another width, does not go there again, which would point at the ring.
    await page.evaluate(() => { const w = window as any, animate = Element.prototype.animate; w.pointed = 0; Element.prototype.animate = function (...how) { if (this.matches('.hub-dot')) w.pointed++; return animate.apply(this, how); }; });
    for (const width of [700, 1440]) { await page.setViewportSize({ width, height: 900 }); await s.settled(); }
    assert.equal(await page.evaluate(() => (window as any).pointed), 0);
  }
  // A hidden one shows again and opens, and Undo hides it.
  assert.equal(await find('tea', 'tea-shop'), 'tea-shop | Hidden | Show again');
  await s.title('tea-shop lead');
  const hidden = async () => (await (await s.request('/api/graph')).json()).workspaces.filter((one: any) => one.hidden).map(({ name }: any) => name);
  assert.deepEqual(await hidden(), []);
  const note = page.locator('.graph-dock .finished-note');
  assert.equal(await note.locator('span').innerText(), 'tea-shop shows again.');
  await note.getByRole('button', { name: 'Undo' }).click();
  await closed(page);
  assert.deepEqual([await hidden(), await note.count()], [['tea-shop'], 0]);
  // Without a next reading it is asked once, and not for ever.
  let asked = 0;
  page.on('request', (request) => { if (request.url().endsWith('/api/graph/hidden')) asked++; });
  await page.route('**/api/graph', (route) => route.fulfill({ status: 502, json: { error: 'The graph could not be read.' } }));
  await find('tea', 'tea-shop');
  await note.getByText('tea-shop shows again.').waitFor();
  await page.waitForTimeout(300);
  assert.equal(asked, 1);
  await page.unroute('**/api/graph');
  await note.getByRole('button', { name: 'Undo' }).click();
  await note.waitFor({ state: 'detached' });
  // When that cannot be saved nothing opens, and Try again does it.
  await page.route('**/api/graph/hidden', (route) => route.fulfill({ status: 500, json: { error: 'The setting could not be saved.' } }), { times: 1 });
  await find('tea', 'tea-shop');
  await page.getByRole('alert').getByText('tea-shop: The setting could not be saved.').waitFor();
  assert.deepEqual([await overlay(page).count(), await hidden()], [0, ['tea-shop']]);
  await note.getByRole('button', { name: 'Try again' }).click();
  await s.title('tea-shop lead');
  assert.deepEqual(await hidden(), []);
  assert.deepEqual(s.failures, []);
});

test('the search says when nothing matches, and its key is a letter wherever the user types', { timeout: 60_000 }, async (t) => {
  const s = await barScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  await page.keyboard.press('/');
  await page.keyboard.type('zzqq');
  await page.getByText('No workspace matches “zzqq”.').waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await overlay(page).count(), 0);
  await page.keyboard.press('Escape');
  assert.deepEqual([await s.field.inputValue(), (await s.names()).length], ['', ALL.length], 'first the words go, then the list');
  await page.keyboard.press('Escape');
  assert.equal(await s.entries.count(), 0);
  await page.keyboard.press('Control+/');
  assert.equal(await s.entries.count(), 0);
  await s.node('Show totals per month').click();
  await tab(page, 'Chat').click();
  await message(page).fill('');
  await message(page).focus();
  await page.keyboard.type('a/b');
  assert.deepEqual([await message(page).inputValue(), await s.entries.count()], ['a/b', 0]);
  // From the panel itself it is the search's again. Escape there leaves the panel open.
  await tab(page, 'Summary').click();
  await page.keyboard.press('/');
  await s.entries.first().waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual([await s.entries.count(), await overlay(page).count()], [0, 1]);
  assert.deepEqual(s.failures, []);
});

test('a folder and a name from the list go up by the mouse, and come down to where their last activity puts them', { timeout: 60_000 }, async (t) => {
  const s = await barScene(t), { page } = s, puts: any[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/api/graph/place')) puts.push(request.postDataJSON()); });
  await s.openGraph();
  await s.settled();
  const space = (await page.locator('.graph-space').boundingBox())!;
  const carry = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 }); await page.mouse.move(to.x, to.y, { steps: 4 });
  };
  await s.more.click();
  await carry(await centre(s.entry('field-notes').locator('[data-ring]')), { x: space.x + 260, y: space.y + 130 });
  assert.deepEqual([await s.entries.count(), await page.locator('.carry-ghost .says').innerText()], [0, 'field-notes will stand here'], 'the list makes room');
  await page.mouse.up();
  await s.hub('field-notes').waitFor();
  await s.settled();
  assert.deepEqual([puts, await overlay(page).count()], [[{ project: s.folders.get('field-notes'), place: 'up' }], 0]);
  const before = await s.chips(), more = parseInt(await s.more.innerText());
  await carry(await centre(s.hub('field-notes').locator('.hub-dot')), { x: space.x + space.width / 2, y: space.y + space.height - 20 });
  const comes = (await s.bar.locator('.comes').boundingBox())!, line = (await s.bar.locator('.chips').boundingBox())!;
  assert.ok(comes.x >= line.x && comes.x + comes.width <= line.x + line.width + .5, 'its place is in sight, though there are newer ones than fit');
  assert.equal(parseInt(await s.more.innerText()) + await s.bar.locator('.chips > :not([inert])').count(), before.length + more + 1);
  await page.mouse.up();
  await s.hub('field-notes').waitFor({ state: 'detached' });
  await s.settled();
  await s.more.click();
  assert.deepEqual(await s.names(), ALL);
  // What the search finds elsewhere is not for the hand.
  await s.field.fill('tea');
  await carry(await centre(s.entry('tea-shop')), { x: space.x + 300, y: space.y + 200 });
  assert.equal(await page.locator('.carry-chip').count(), 0);
  await page.mouse.up();
  assert.deepEqual([puts.length, s.failures], [2, []]);
});

test('a finger scrolls a long list up and down and pulls a name out of it sideways', { timeout: 60_000 }, async (t) => {
  const s = await barScene(t, { viewport: { width: 1180, height: 620 }, hasTouch: true }, Array.from({ length: 26 }, (_, index): [string, 'folder'] => [`box-${index}`, 'folder'])), { page } = s;
  await s.openGraph();
  await s.settled();
  await s.more.tap();
  const list = page.locator('.bar-list.scrolls'), cdp = await page.context().newCDPSession(page);
  await list.waitFor();
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const from = await centre(s.entry('bike-routes').locator('[data-ring]'));
  await touch('touchStart', from);
  for (let step = 1; step <= 8; step++) await touch('touchMove', { x: from.x, y: from.y - step * 10 });
  await touch('touchEnd');
  await page.waitForFunction(() => document.querySelector('.bar-list')!.scrollTop > 30);
  assert.deepEqual([await page.locator('.carry-chip').count(), await s.entries.count() > 30, await overlay(page).count()], [0, true, 0]);
  await list.evaluate((list) => { list.scrollTop = 0; });
  const again = await centre(s.entry('bike-routes').locator('[data-ring]'));
  await touch('touchStart', again);
  for (let step = 1; step <= 6; step++) await touch('touchMove', { x: again.x + step * 30, y: again.y });
  await page.locator('.carry-chip').waitFor();
  for (let step = 1; step <= 6; step++) await touch('touchMove', { x: again.x + 180, y: again.y - step * 30 });
  await touch('touchEnd');
  await s.hub('bike-routes').waitFor();
  assert.deepEqual(s.failures, []);
});

test('while the mailbox cannot be read the bar keeps its names and its search, and moves nobody', { timeout: 60_000 }, async (t) => {
  const s = await barScene(t), { page } = s;
  await page.route('**/api/graph', async (route) => {
    const answer = await (await s.request('/api/graph')).json();
    await route.fulfill({ json: { ...answer, incomplete: true, quiet: answer.quiet.map(({ kind, orchestrator, ...one }: any) => one), forYou: { decisions: [] } } });
  });
  await s.openGraph();
  await s.settled();
  const fits = await s.chips(), from = await centre(s.bar.locator('.chips button').first());
  assert.deepEqual(fits, ALL.slice(0, fits.length));
  await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(from.x, from.y - 200, { steps: 4 });
  assert.equal(await page.locator('.carry-chip').count(), 0);
  await page.mouse.up();
  await page.keyboard.press('/');
  await page.keyboard.type('garden');
  assert.equal(await s.entry('garden-planner').locator('small').textContent(), '2 days ago', 'and not that it has no orchestrator');
  await page.keyboard.press('Enter');
  await s.title('garden-planner');
  assert.equal(await overlay(page).getByRole('button', { name: 'Move up to the graph' }).count(), 0);
  assert.deepEqual(s.failures, []);
});
