import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { closed, graphScene, overlay, PHONE, settings, tab } from './graph-scene.ts';

const DAY = 24 * 60, SIZES = [['a computer', undefined], ['a phone', PHONE]] as const;

/** The scene with orchestrators at rest: Blog and those `more` names, days ago. `up` and `down` move Blog's in the server's
 * answer, which the test then holds, and let the screen read it. */
async function restScene(t: TestContext, options?: BrowserContextOptions, more: string[] = ['dashboard', 'invoices']) {
  const s = await graphScene(t, options), { page } = s;
  for (const [index, name] of ['blog', ...more].entries()) {
    const folder = join(s.dir, name);
    execFileSync('git', ['init', '-q', '-b', 'main', folder]);
    assert.equal((await s.post('/api/workspaces', { folder })).status, 200);
    s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(folder, s.session(`${name} lead`, folder, (index * 2 + 1) * DAY));
  }
  const answer = await (await s.request('/api/graph')).json(), blog = answer.quiet.find(({ name }: any) => name === 'blog'), quiet = answer.quiet;
  await page.route('**/api/graph', (route) => route.fulfill({ json: answer }));
  let changed = false;
  await page.route('**/api/events', async (route) => { const body = `retry: 50\n${changed ? 'data: {"type":"graph-changed"}\n' : ''}\n`; changed = false; await route.fulfill({ contentType: 'text/event-stream', body }); });
  const change = async (edit: () => void) => { edit(); await Promise.all([page.waitForResponse('**/api/graph'), changed = true]); };
  const project = { key: blog.key, name: 'blog', orchestrator: { ...blog.orchestrator, state: 'working' },
    sessions: [{ ...answer.projects.flatMap(({ sessions }: any) => sessions).find(({ title }: any) => title === 'Speed up the import'), key: 'claude:feed', title: 'Fix the feed' }] };
  const item = (name: string) => page.locator('.graph-rest button', { hasText: name }), hub = page.locator('.graph .hub', { hasText: 'blog' });
  const center = (part: ReturnType<typeof item>) => part.evaluate((element) => { const { x, y, width, height } = element.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; });
  return { ...s, answer, change, item, hub, ring: (name: string) => center(item(name).locator('[data-ring]')), dot: () => center(hub.locator('.hub-dot')),
    up: () => change(() => { answer.quiet = quiet.filter((one: any) => one !== blog); answer.projects.push(project); }),
    down: () => change(() => { answer.projects = answer.projects.filter((one: any) => one !== project); answer.quiet = quiet; }),
    /** Notes from now on, in every frame, where Blog's ring and its session are, how much of the ring shows, and whether the row holds an item's place for it. */
    watch: () => page.evaluate(() => {
      const w = window as any, frames: any[] = w.frames = [], ask = w.ask ??= window.requestAnimationFrame.bind(window), turn = w.turn = (w.turn ?? 0) + 1;
      const at = (element?: Element | null) => { const box = element?.getBoundingClientRect(); return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 }; };
      const named = (kind: string, text: string) => [...document.querySelectorAll(`.graph ${kind}`)].find((element) => element.textContent!.includes(text)) as HTMLElement | undefined;
      const look = () => {
        if (w.turn !== turn) return;
        const hub = named('.hub', 'blog'), feed = named('.node', 'Fix the feed');
        frames.push({ ring: at(hub?.querySelector('.hub-dot')), flying: hub?.hasAttribute('data-flying'), seen: hub && Number(hub.style.opacity || 1), feed: at(feed?.querySelector('.node-dot')), feedSeen: feed && Number(feed.style.opacity || 1),
          held: document.querySelectorAll('.graph-rest [data-landing]').length, hubs: [...document.querySelectorAll('.graph .hub')].filter((element) => element.textContent!.includes('blog')).length });
        ask(look);
      };
      look();
    }),
    frames: () => page.evaluate(() => (window as any).frames as any[]),
    settled: () => page.evaluate(() => new Promise<void>((done) => {
      const where = () => Array.from(document.querySelectorAll<HTMLElement>('.graph-space [data-place]'), (place) => `${place.style?.translate}${place.style?.scale}`).join() + document.querySelectorAll('.leaving > *').length;
      let last = where(), same = 0;
      const look = () => { const now = where(); same = now === last ? same + 1 : 0; last = now; if (same > 12) done(); else setTimeout(look, 20); };
      look();
    })) };
}
const far = (a: any, b: any) => Math.hypot(a.x - b.x, a.y - b.y);

for (const [size, options] of SIZES) test(`on ${size} a project rises from its place in the row with its session after it, and goes back there, once per change`, { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, options), { page } = s;
  await s.openGraph();
  await s.settled();
  assert.deepEqual(await page.locator('.graph-rest button').allInnerTexts().then((all) => all.map((text) => text.replace(/\s+/g, ' '))), ['blog Yesterday', 'dashboard 3 days ago', 'invoices 5 days ago']);
  const from = await s.ring('blog'), next = await s.item('dashboard').boundingBox();
  await s.watch();
  await s.up();
  await s.hub.waitFor();
  await s.settled();
  assert.equal(await s.item('blog').count(), 0);
  const to = await s.dot(), rise = (await s.frames()).filter(({ ring }) => ring);
  assert.ok(far(rise[0].ring, from) < 40, `it starts at its ring: ${JSON.stringify([rise[0].ring, from])}`);
  assert.ok(rise.some(({ ring }) => far(ring, from) > 60 && far(ring, to) > 60), 'and is on its way');
  assert.ok(rise.every(({ seen, hubs }) => seen === 1 && hubs === 1), 'one ring, whole all the way');
  assert.ok(rise.filter(({ flying }) => flying).every(({ feedSeen }) => !feedSeen), 'its session waits for it');
  const out = rise.find(({ feedSeen }) => feedSeen > 0);
  assert.ok(far(out.feed, out.ring) < 45, `and comes out of it: ${JSON.stringify(out)}`);
  assert.ok((await s.item('dashboard').boundingBox())!.x !== next!.x, 'the row closed up');
  if (options) assert.equal(await page.locator('.graph .hub strong').evaluateAll((all) => all.sort((a, b) => a.getBoundingClientRect().y - b.getBoundingClientRect().y)[0]!.textContent), 'blog', 'it takes the top');
  // The same again moves nothing.
  await s.watch();
  await s.change(() => {});
  await page.waitForTimeout(300);
  assert.ok((await s.frames()).every(({ ring, flying }) => !flying && far(ring, to) < 1));
  await s.watch();
  await s.down();
  await s.item('blog').waitFor();
  await s.settled();
  const fall = await s.frames(), flight = fall.filter(({ flying }) => flying);
  assert.ok(flight.length && flight.every(({ seen, held }) => seen === 1 && held === 1), 'the row keeps its place');
  assert.ok(far(flight.at(-1).ring, from) < 12, `it lands on its ring: ${JSON.stringify([flight.at(-1).ring, from])}`);
  assert.deepEqual([await s.hub.count(), await s.node('Fix the feed').count(), await page.locator('[data-landing], .leaving > *').count()], [0, 0, 0]);
  assert.ok(far(await s.ring('blog'), from) < 1 && Math.abs((await s.item('dashboard').boundingBox())!.x - next!.x) < 1, 'and the row stands as before');
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of SIZES) test(`on ${size} changes in a row turn a project round on its way, nothing runs at rest, and with reduced motion or an unread mailbox nothing flies`, { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, options), { page } = s;
  await s.openGraph();
  await s.settled();
  const from = await s.ring('blog');
  await s.up();
  await page.waitForTimeout(250);
  const way = await s.dot();
  await s.watch();
  await s.down();
  await page.waitForTimeout(250);
  const [first] = (await s.frames()).filter(({ ring }) => ring);
  assert.ok(far(first.ring, way) < 160 && far(way, from) > 20, 'it turns where it is');
  await s.up();
  await s.settled();
  assert.deepEqual([await s.hub.count(), await s.node('Fix the feed').count(), await s.item('blog').count(), await page.locator('.leaving > *, [data-flying], [data-landing]').count()], [1, 1, 0, 0]);
  await s.down();
  await s.settled();
  assert.ok(far(await s.ring('blog'), from) < 1);
  const runs = await page.evaluate(() => new Promise<number>((done) => {
    let count = 0;
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (run) => { count++; return ask(run); };
    setTimeout(() => { window.requestAnimationFrame = ask; done(count); }, 400);
  }));
  assert.equal(runs, 0);
  // Nobody knows who has a role: the orchestrator comes as a session of its project, and the row is not there.
  const known = s.answer.quiet, projects = s.answer.projects, session = { ...known[0].orchestrator, key: 'claude:lead', title: 'The lead', state: 'asking' };
  await s.watch();
  await s.change(() => { s.answer.incomplete = true; s.answer.quiet = []; s.answer.projects = [...projects, { key: known[0].key, name: 'blog', sessions: [session] }]; });
  await s.node('The lead').waitFor();
  assert.equal(await s.node('The lead').getAttribute('data-queued'), null, 'who had a role when it was last known is no session under You');
  assert.equal(await page.locator('.graph-rest').count(), 0);
  await s.change(() => { delete s.answer.incomplete; s.answer.quiet = known; s.answer.projects = projects; });
  await s.item('blog').waitFor();
  await s.settled();
  assert.ok((await s.frames()).every(({ flying }) => !flying));
  // Nor when an agent cannot say what runs, which brings those up that may work.
  await s.change(() => { s.answer.warning = 'Claude Code did not answer.'; });
  await s.up();
  await s.hub.waitFor();
  await s.change(() => { delete s.answer.warning; });
  await s.down();
  await s.item('blog').waitFor();
  await s.settled();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await s.watch();
  await s.up();
  await s.hub.waitFor();
  await page.waitForTimeout(100);
  const end = await s.dot();
  assert.ok((await s.frames()).filter(({ ring }) => ring).every(({ ring }) => far(ring, end) < 2), 'at once');
  await s.down();
  await s.item('blog').waitFor();
  await s.settled();
  assert.deepEqual([await s.hub.count(), await page.locator('[data-landing]').count()], [0, 0]);
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of SIZES) test(`on ${size} a project at rest opens its orchestrator, and coming up loses neither the panel nor what is typed there`, { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, options), { page } = s, button = (name: string) => overlay(page).getByRole('button', { name, exact: true });
  await s.openGraph();
  await s.item('blog').click();
  await overlay(page).getByRole('heading', { name: 'blog lead' }).waitFor();
  const about = overlay(page).locator('.overlay-about');
  assert.match(await about.innerText(), /^Orchestrator · Claude Code · last active yesterday/);
  // On a computer the line has the panel's width, on a phone it stays beside the close button. Tab goes as it reads.
  const [wide, lines] = await about.evaluate((line) => [line.clientWidth / line.closest('.overlay')!.clientWidth, line.querySelector('span')!.getClientRects().length === 1 && line.querySelector('span')!.clientHeight < 30]);
  assert.ok(options || (lines && wide! > .85), `${wide}`);
  assert.deepEqual(await overlay(page).locator('.overlay-head button').evaluateAll((all) => all.map((button) => button.getAttribute('aria-label') ?? button.textContent)),
    options ? ['Open in Workspace', 'New session', '↑ Move up to the graph', 'Summary', 'Chat', 'Close'] : ['Summary', 'Chat', 'Close', 'Open in Workspace', 'New session', '↑ Move up to the graph']);
  await button('Edit start message').click();
  const words = overlay(page).getByRole('textbox', { name: 'Start message' });
  await words.fill('Lead it.');
  await s.up();
  await s.hub.waitFor({ state: 'attached' });
  await s.settled();
  assert.deepEqual([await words.inputValue(), await words.evaluate((field) => field === document.activeElement)], ['Lead it.', true]);
  assert.doesNotMatch(await overlay(page).locator('.overlay-about').innerText(), /last active/);
  await s.down();
  await s.item('blog').waitFor();
  await s.settled();
  assert.deepEqual([await words.inputValue(), await words.evaluate((field) => field === document.activeElement)], ['Lead it.', true]);
  // The panel gives the keyboard back to the row, and what has it goes along both ways.
  const on = () => page.evaluate(() => { const place = document.activeElement?.closest('[data-place]'); return place && `${place.querySelector('strong')?.textContent} ${place.closest('.graph-rest') ? 'at rest' : 'up'}`; });
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await on(), 'blog at rest');
  await s.up();
  await s.settled();
  assert.equal(await on(), 'blog up');
  await s.node('Fix the feed').focus();
  await s.down();
  await s.settled();
  assert.equal(await on(), 'blog at rest');
  // New session is for that project, from its panel; one no workspace lists has none.
  await s.item('blog').click();
  await button('New session').click();
  await overlay(page).getByText('Runs in blog on main').waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  await page.locator('.hub', { hasText: 'ledger' }).click();
  await tab(page, 'Chat').waitFor();
  assert.equal(await button('New session').count(), 0);
  assert.deepEqual(s.failures, []);
});

test('a change in the row moves no view that is the user’s, and a project alone still travels', { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, undefined, []), { page } = s, import_ = s.node('Speed up the import').locator('.node-dot');
  await s.openGraph();
  await page.locator('.graph-map').focus();
  await page.keyboard.press('ArrowRight');
  await s.settled();
  const before = (await import_.boundingBox())!, stays = async (what: string) => { const { x, y } = (await import_.boundingBox())!; assert.ok(Math.hypot(x - before.x, y - before.y) < 1, what); };
  await s.up();
  await s.settled();
  assert.equal(await page.locator('.graph-rest').count(), 0, 'nobody rests');
  await stays('the row left');
  await s.down();
  await s.settled();
  await stays('the row came back');
  assert.equal(await page.locator('.graph-rest').evaluate((row) => row.clientHeight), 56);
  // Everything at rest: only you and the row, and the first to work rises.
  await s.change(() => { s.answer.projects = []; s.answer.lines = []; s.answer.forYou = { decisions: [], count: 0 }; s.answer.features = []; });
  await s.settled();
  assert.deepEqual([await page.locator('.graph .you').count(), await page.locator('.graph-map > .hub, .graph-map > .node').count()], [1, 0]);
  const from = await s.ring('blog');
  await s.watch();
  await s.up();
  await s.hub.waitFor();
  await s.settled();
  const [first] = (await s.frames()).filter(({ flying }) => flying);
  assert.ok(first && far(first.ring, from) < 15, `it starts at its ring, though the row goes: ${JSON.stringify([first?.ring, from])}`);
  assert.deepEqual(s.failures, []);
});

test('many projects at rest scroll in the row alone, and on a phone what the user reads stays while one comes up above it', { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, { ...PHONE, viewport: { width: 390, height: 500 } }, ['dashboard', 'invoices', 'a-project-with-a-name-that-goes-on-for-longer-than-a-phone', 'notes']), { page } = s;
  await s.openGraph();
  await s.settled();
  const row = page.locator('.graph-rest .scrolls'), space = page.locator('.graph-space');
  assert.ok(await row.evaluate((row) => row.scrollWidth > row.clientWidth));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // Under the lanes, over You, wherever they are scrolled to, with the line to You beside it.
  const { y, height } = (await page.locator('.graph-rest').boundingBox())!, you = (await page.locator('.you-bar').boundingBox())!;
  assert.ok(Math.abs(y + height - you.y) < 1);
  assert.equal(await page.locator('.graph-rest.passed').count(), 1);
  await space.evaluate((space) => { space.scrollTop = 150; });
  assert.equal((await page.locator('.graph-rest').boundingBox())!.y, y);
  const read = s.node('Draw the coast lines'), before = (await read.boundingBox())!.y;
  await s.up();
  await s.settled();
  assert.ok(Math.abs((await read.boundingBox())!.y - before) < 1.5, 'what they read stays');
  assert.ok(await space.evaluate((space) => space.scrollTop) > 200);
  // Also at the end of the lanes, which then become shorter, as far as there is still something to scroll.
  await space.evaluate((space) => { space.scrollTop = space.scrollHeight; });
  await s.settled();
  const last = s.node('Publish the export schema'), end = (await last.boundingBox())!.y;
  await s.down();
  await s.settled();
  assert.ok(Math.abs((await last.boundingBox())!.y - end) < 1.5, 'and what they read at the end');
  await s.item('notes').scrollIntoViewIfNeeded();
  await s.item('notes').click();
  await overlay(page).getByRole('heading', { name: 'notes lead' }).waitFor();
  assert.deepEqual(s.failures, []);
});

test('a project that comes up while the mouse is held moves the view only after the release, and the wheel scrolls a long row alone', { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, undefined, Array.from({ length: 12 }, (_, index) => `project-at-rest-${index}`)), { page } = s;
  await s.openGraph();
  await s.settled();
  const you = page.locator('.graph .you'), level = page.locator('[data-zoom="level"]'), view = async () => { const { x, y } = (await you.boundingBox())!; return [Math.round(x), Math.round(y), await level.innerText()]; };
  const before = await view(), row = page.locator('.graph-rest .scrolls'), { x, y, width, height } = (await row.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.wheel(0, 300);
  await page.waitForFunction(() => document.querySelector('.graph-rest .scrolls')!.scrollLeft > 200);
  assert.deepEqual(await view(), before, 'the map stays');
  // Eight sessions come with it, for which the map has to go farther away.
  await page.mouse.move(60, 150);
  await page.mouse.down();
  await s.change(() => { const [blog, ...rest] = s.answer.quiet, [one] = s.answer.projects.flatMap(({ sessions }: any) => sessions); s.answer.quiet = rest;
    s.answer.projects.push({ key: blog.key, name: 'blog', orchestrator: blog.orchestrator, sessions: Array.from({ length: 12 }, (_, index) => ({ ...one, key: `claude:new-${index}`, title: `New ${index}` })) }); });
  await s.hub.waitFor();
  await s.settled();
  assert.deepEqual(await view(), before, 'not under the hand');
  await page.mouse.up();
  await s.settled();
  assert.notDeepEqual(await view(), before);
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of SIZES) test(`on ${size} the bar of a finished session stands above the row, and a hidden workspace leaves it`, { timeout: 60_000 }, async (t) => {
  const s = await restScene(t, options), { page } = s;
  await page.unroute('**/api/graph');
  await s.openGraph();
  await s.node('Fix the time zone').click();
  await overlay(page).getByRole('button', { name: 'Mark as finished' }).click();
  const bar = (await page.locator('.finished-note').boundingBox())!, row = (await page.locator('.graph-rest').boundingBox())!;
  assert.ok(bar.y + bar.height <= row.y, `${bar.y + bar.height} is above ${row.y}`);
  await settings(page).click();
  await page.getByRole('checkbox', { name: 'blog' }).uncheck();
  await s.item('blog').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.graph-rest button').count(), 2);
  assert.deepEqual(s.failures, []);
});
