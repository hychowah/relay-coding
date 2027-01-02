import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { closed, graphScene, ORIGIN, overlay, PHONE } from './graph-scene.ts';
import { answerFrom } from './served-page.ts';

const DAY = 24 * 60;
/** The scene with two projects at rest, each with an orchestrator and old sessions: Blog with three, Dashboard with one; and
 * Letters on the map, whose only session did something an hour ago. */
async function dragScene(t: TestContext, options?: BrowserContextOptions) {
  const s = await graphScene(t, options), { page } = s, folder = (name: string) => `/srv/example/${name}`;
  const lead = (name: string, age: number) => s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(folder(name), s.session(`${name} lead`, folder(name), age));
  lead('blog', 3 * DAY); lead('dashboard', 5 * DAY); lead('letters', 2 * DAY);
  for (const [title, age] of [['Fix the feed', 3], ['Add a search', 4], ['Move the archive', 9]] as const) s.session(title, folder('blog'), age * DAY);
  s.session('Sort the tiles', folder('dashboard'), 6 * DAY);
  s.session('Sort the letters', folder('letters'), 60);
  const hub = (name: string, on = page) => on.locator('.graph .hub:not(.leaving *)', { hasText: name }), item = (name: string, on = page) => on.locator('.graph-rest .chips button', { hasText: name });
  const centre = async (part: ReturnType<typeof hub>) => { const { x, y, width, height } = (await part.boundingBox())!; return { x: x + width / 2, y: y + height / 2 }; };
  // Without the scene's two workspaces that never had a session.
  const row = () => page.locator('.graph-rest .chips button strong').allTextContents().then((all) => all.filter((name) => !['Notes site', 'Planner'].includes(name))), map = () => page.locator('.graph .hub:not(.leaving *) strong').allInnerTexts().then((all) => all.sort());
  const puts: any[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/api/graph/place')) puts.push(request.postDataJSON()); });
  /** The graph on another screen of the user's. */
  const another = async () => {
    const one = await page.context().browser()!.newPage({ viewport: { width: 1440, height: 900 } });
    await one.route(`${ORIGIN}/**`, async (route) => new URL(route.request().url()).pathname.endsWith('/events') ? route.fulfill({ contentType: 'text/event-stream', body: '' }) : route.fulfill({ response: await answerFrom(s.local, route) }));
    await one.goto(page.url());
    await one.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
    return one;
  };
  return { ...s, another, hub, item, row, map, puts, dot: async (name: string) => centre(hub(name).locator('.hub-dot')), ring: async (name: string) => centre(item(name).locator('[data-ring]')),
    /** Until nothing on the map moves. */
    settled: () => settled(page),
    /** Presses at `from` as a hand does and moves to `to`, without letting go. */
    async carry(from: { x: number; y: number }, to: { x: number; y: number }) {
      await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.waitForTimeout(120);
      await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 }); await page.mouse.move(to.x, to.y, { steps: 4 });
    },
    clean: () => page.locator('.carry-chip, .carry-ghost, [data-carried], .carrying, .graph-rest .comes').count() };
}
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => {
  const where = () => Array.from(document.querySelectorAll<HTMLElement>('.graph-space [data-place]'), (place) => `${place.style?.translate}${place.style?.scale}`).join() + document.querySelectorAll('.leaving > *').length;
  let last = where(), same = 0;
  const look = () => { const now = where(); same = now === last ? same + 1 : 0; last = now; if (same > 12) done(); else setTimeout(look, 20); };
  look();
}));
const low = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width / 2, y: box.y + box.height - 20 });

test('a project goes up where it is dropped, with its two newest sessions, down again, and stays so over a reload, a restart and on another screen', { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  assert.deepEqual(await s.row(), ['blog', 'dashboard']);
  const map = await s.map(), space = (await page.locator('.graph-space').boundingBox())!, target = { x: space.x + 260, y: space.y + 130 };
  await s.carry(await s.ring('blog'), target);
  assert.equal(await page.locator('.carry-ghost .spot').count(), 3, 'its ring and the two sessions it brings');
  assert.equal(await page.locator('.carry-ghost .says').innerText(), 'blog will stand here');
  assert.deepEqual(s.puts, [], 'nothing goes before it is let go');
  const ghost = (await page.locator('.carry-ghost .spot').first().boundingBox())!;
  await page.mouse.up();
  await s.hub('blog').waitFor();
  await s.settled();
  assert.deepEqual([await s.map(), await s.row(), s.puts, await s.clean(), await overlay(page).count()], [[...map, 'blog'].sort(), ['dashboard'], [{ project: '/srv/example/blog', place: 'up' }], 0, 0]);
  assert.deepEqual([await s.node('Fix the feed').count(), await s.node('Add a search').count(), await s.node('Move the archive').count()], [1, 1, 0]);
  const you = (await page.locator('.you').boundingBox())!, dot = await s.dot('blog');
  assert.ok(dot.x < you.x, 'on the side where it was dropped');
  assert.ok(Math.hypot(ghost.x + ghost.width / 2 - dot.x, ghost.y + ghost.height / 2 - dot.y) < 120, `near where the ghost stood: ${JSON.stringify([ghost, dot])}`);

  // Another that shows by its age goes down, and the row has its place while it is held.
  await s.carry(await s.dot('letters'), low(space));
  assert.equal(await page.locator('.graph-rest.takes.over .comes').innerText().then((text) => text.replace(/\s+/g, ' ')), 'letters Rests here');
  await page.mouse.up();
  await s.item('letters').waitFor();
  await s.settled();
  assert.deepEqual([await s.row(), await s.hub('letters').count(), await s.clean(), s.puts.at(-1)], [['letters', 'dashboard'], 0, 0, { project: '/srv/example/letters', place: 'down' }]);

  s.restart();
  await s.open(); // the graph shows again by itself
  const other = await s.another();
  for (const on of [page, other]) {
    await on.locator('.graph-rest .chips button').first().waitFor();
    assert.deepEqual([await s.hub('blog', on).count(), await s.item('letters', on).count(), await s.item('blog', on).count(), await s.hub('letters', on).count()], [1, 1, 0, 0]);
  }
  assert.deepEqual(s.failures, []);
});

test('Escape, a drop where it was and a project that has to stay change nothing, and a plain press and the map’s own drag work as before', { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  const before = [await s.map(), await s.row()], space = (await page.locator('.graph-space').boundingBox())!, middle = { x: space.x + space.width / 2 + 60, y: space.y + 200 };
  const same = async (what: string) => { await page.locator('.carry-chip').waitFor({ state: 'detached' }); assert.deepEqual([await s.map(), await s.row(), s.puts, await s.clean(), await overlay(page).count()], [...before, [], 0, 0], what); };
  await s.carry(await s.ring('blog'), middle);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await same('Escape');
  await s.carry(await s.ring('blog'), { x: space.x + space.width - 200, y: space.y + space.height - 15 });
  await page.mouse.up();
  await same('a drop back in the row');
  await s.carry(await s.dot('letters'), middle);
  await page.mouse.up();
  await same('a drop on the map it stands on');
  await s.carry(await s.dot('Repo'), low(space));
  assert.equal(await page.locator('.carry-chip').innerText().then((text) => text.replace(/\s+/g, ' ')), 'Repo stays here: a session there asks you');
  await page.mouse.up();
  await same('one that has to stay');
  await s.carry(await s.ring('blog'), middle);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.up();
  await same('a window that lost the keyboard');

  // From on top of a session the map moves, and no project does.
  const at = async () => s.dot('letters'), from = await at(), node = (await s.node('Sort the letters').locator('.node-dot').boundingBox())!;
  await s.carry({ x: node.x + 4, y: node.y + 4 }, { x: node.x + 64, y: node.y + 44 });
  assert.equal(await page.locator('.carry-chip').count(), 0);
  await page.waitForTimeout(100); // held still, so that the map does not glide on
  await page.mouse.up();
  await s.settled();
  assert.ok((await at()).x - from.x > 30 && (await at()).y - from.y > 20, 'the map moved');
  // A press held for a while, in the row and on the map.
  for (const find of [() => s.ring('blog'), () => s.dot('letters')]) {
    const place = await find();
    await page.mouse.move(place.x, place.y); await page.mouse.down(); await page.waitForTimeout(250); await page.mouse.up();
    await overlay(page).waitFor();
    await s.settled();
    await page.keyboard.press('Escape');
    await closed(page);
    await s.settled();
  }
  assert.deepEqual([s.puts, s.failures], [[], []]);
});

test('a save that fails puts it back and says so, and one that starts to ask meanwhile goes to the bar later', { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  const space = (await page.locator('.graph-space').boundingBox())!;
  await page.route('**/api/graph/place', (route) => route.fulfill({ status: 500, json: { error: 'Where you put it could not be saved.' } }));
  await s.carry(await s.ring('blog'), { x: space.x + 300, y: space.y + 200 });
  await page.mouse.up();
  await page.getByText('Where you put it could not be saved.').waitFor();
  assert.deepEqual([await s.row(), await s.clean()], [['blog', 'dashboard'], 0]);
  // It stays over the next reading, until the user moves one again or closes it.
  const note = page.locator('.graph-dock .finished-note');
  await page.waitForResponse((response) => response.url().endsWith('/api/graph'), { timeout: 20_000 });
  await page.waitForTimeout(100);
  assert.equal(await note.locator('span').innerText(), 'blog: Where you put it could not be saved.');
  await page.unroute('**/api/graph/place');
  await note.getByRole('button', { name: 'Try again' }).click();
  await s.hub('blog').waitFor();
  assert.equal(await note.count(), 0);
  await s.settled();
  // The screen has not read yet that a session there asks.
  s.session('Sort the letters', '/srv/example/letters', 1, 'asks');
  await page.waitForTimeout(5_200); // the app keeps Claude Code's list for 5 s
  await s.carry(await s.dot('letters'), low(space));
  await page.mouse.up();
  await page.getByText('letters goes to the bar later: a session there asks you.').waitFor();
  assert.deepEqual([await s.hub('letters').count(), await note.getAttribute('role'), await note.getByRole('button').allInnerTexts(), await page.locator('.graph-notes').count()], [1, 'status', ['Close'], 0], 'saved, so no error');
  await note.getByRole('button', { name: 'Close' }).click();
  assert.equal(await note.count(), 0);
});

test('two dragged up before the first is saved each stand on the side where they were dropped', { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t), { page } = s;
  await s.openGraph();
  await s.settled();
  const space = (await page.locator('.graph-space').boundingBox())!, { x, width } = (await page.locator('.you').boundingBox())!;
  const held: (() => void)[] = [];
  await page.route('**/api/graph/place', async (route) => { await new Promise<void>((go) => held.push(go)); await route.fallback(); });
  await s.carry(await s.ring('blog'), { x: space.x + space.width - 260, y: space.y + 130 });
  await page.mouse.up();
  await s.carry(await s.ring('dashboard'), { x: space.x + space.width - 300, y: space.y + space.height - 160 });
  await page.mouse.up();
  while (held.length < 2) await page.waitForTimeout(20);
  for (const go of held) go();
  await s.hub('blog').waitFor();
  await s.hub('dashboard').waitFor();
  await s.settled();
  for (const name of ['blog', 'dashboard']) assert.ok((await s.dot(name)).x > x + width / 2, name);
  assert.deepEqual([await s.clean(), s.failures], [0, []]);
});

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const) test(`on ${size} the panel’s button moves a project without dragging, by the keyboard too`, { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t, options), { page } = s, up = overlay(page).getByRole('button', { name: 'Move up to the graph' }), down = overlay(page).getByRole('button', { name: 'Move down to the bar' });
  await s.openGraph();
  await s.settled();
  await s.item('blog').click();
  await up.focus();
  await page.keyboard.press('Enter');
  await down.waitFor();
  assert.deepEqual([await s.hub('blog').count(), await s.item('blog').count()], [1, 0]);
  await page.keyboard.press('Enter');
  await up.waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  await s.settled();
  assert.deepEqual([await s.row(), s.puts.map(({ place }) => place)], [['blog', 'dashboard'], ['up', 'down']]);
  // One that has to stay says why in its place.
  await s.hub('Repo').click();
  await overlay(page).getByText('On the graph: a session there asks you').waitFor();
  assert.equal(await down.count(), 0);
  assert.deepEqual(s.failures, []);
});

test('a touch drags a project out of the bar, and a second finger on the map zooms and drops nothing', { timeout: 60_000 }, async (t) => {
  const s = await dragScene(t, { viewport: { width: 1180, height: 820 }, hasTouch: true }), { page } = s;
  await s.openGraph();
  await s.settled();
  const cdp = await page.context().newCDPSession(page), touch = (type: string, ...points: { x: number; y: number }[]) => cdp.send('Input.dispatchTouchEvent', { type: type as any, touchPoints: points.map((point, id) => ({ ...point, id })) });
  const letters = await s.dot('letters'), moved = { x: letters.x - 200, y: letters.y + 40 }, zoom = () => page.locator('[data-zoom=level]').innerText(), level = await zoom();
  await touch('touchStart', letters);
  await touch('touchMove', { x: letters.x + 10, y: letters.y + 10 });
  await page.locator('.carry-chip').waitFor();
  await touch('touchMove', moved);
  await touch('touchStart', moved, { x: moved.x + 120, y: moved.y });
  await touch('touchMove', moved, { x: moved.x + 260, y: moved.y });
  await page.locator('.carry-chip').waitFor({ state: 'detached' });
  await touch('touchEnd');
  // By as much as the fingers went apart since the second came down, and not since the project was picked up.
  assert.ok(Math.abs(parseInt(await zoom()) / parseInt(level) - 260 / 120) < 0.05, `${level} to ${await zoom()}`);
  assert.deepEqual([s.puts, await s.clean()], [[], 0]);
  await page.locator('[data-zoom=all]').click();
  await s.settled();
  const from = await s.ring('blog');
  await touch('touchStart', from);
  for (let step = 1; step <= 6; step++) await touch('touchMove', { x: from.x, y: from.y - step * 60 });
  await touch('touchEnd');
  await s.hub('blog').waitFor();
  assert.deepEqual([s.puts.length, await s.clean(), s.failures], [1, 0, []]);
});
