import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { closed, graphScene, overlay, PHONE, tab } from './graph-scene.ts';
import { answerFrom } from './served-page.ts';

const ASKS = 'Read the new export format', WORKS = 'Speed up the import';

/** The scene with a graph the test changes: `change` edits the server's answer and lets the screen read it. */
async function mapScene(t: TestContext, options?: BrowserContextOptions) {
  const s = await graphScene(t, options), { page } = s, answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: answer }));
  // The stream comes back every 50 ms, and says once for each change that the graph changed.
  let changed = false;
  await page.route('**/api/events', async (route) => { const body = `retry: 50\n${changed ? 'data: {"type":"graph-changed"}\n' : ''}\n`; changed = false; await route.fulfill({ contentType: 'text/event-stream', body }); });
  await s.openGraph();
  const place = async (title: string) => { const { x, y, width, height } = (await s.node(title).locator('.node-dot').boundingBox())!; return { x: x + width / 2, y: y + height / 2 }; };
  const settled = async (work?: () => Promise<unknown>) => { await work?.(); await rest(page); };
  await settled();
  return { ...s, answer, place, settled,
    session: (title: string) => answer.projects.flatMap(({ sessions }: any) => sessions).find((session: any) => session.title === title),
    change: async (edit: () => void) => { edit(); await Promise.all([page.waitForResponse('**/api/graph'), changed = true]); },
    asks(title: string) { const session = this.session(title); session.state = 'asking'; answer.forYou.decisions.unshift({ kind: 'reply', id: title, asked: 'a', says: 'Which?', session: session.key, about: [session.key], at: Date.now() - 5 * 60_000 }); answer.forYou.count++; },
    answered(title: string) { const session = this.session(title); session.state = 'working'; answer.forYou.decisions = answer.forYou.decisions.filter((item: any) => item.session !== session.key); answer.forYou.count--; } };
}
/** Waits until nothing on the map has moved for a while. */
const rest = (page: Page) => page.evaluate(() => new Promise<void>((done) => {
  const where = () => Array.from(document.querySelectorAll<HTMLElement>('.graph-map [data-place]'), (place) => place.style?.translate).join() + document.querySelector('.leaving [data-place]')?.outerHTML;
  let last = where(), same = 0;
  const look = () => { const now = where(); same = now === last ? same + 1 : 0; last = now; if (same > 12) done(); else setTimeout(look, 20); };
  look();
}));
const near = (a: { x: number; y: number }, b: { x: number; y: number }, by = 3) => Math.hypot(a.x - b.x, a.y - b.y) <= by;
const drag = async (page: Page, from: [number, number], by: [number, number]) => {
  await page.mouse.move(...from);
  await page.mouse.down();
  for (let step = 1; step <= 5; step++) await page.mouse.move(from[0] + by[0] * step / 5, from[1] + by[1] * step / 5);
  await page.waitForTimeout(80); // held still, so it does not run on
  await page.mouse.up();
};

test('a question travels to the queue under You and goes home after the answer; nothing else moves', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, others = ['Show totals per month', 'Clean up the date helpers', 'Draw the coast lines', 'Publish the export schema'];
  const home = await s.place(WORKS), before = await Promise.all(others.map(s.place)), first = await s.place(ASKS);
  await s.node(ASKS).getByText('Repo, asked just now').waitFor();
  await page.evaluate(() => { (window as any).element = [...document.querySelectorAll('.node')].find((node) => node.textContent!.includes('Speed up the import')); });
  await s.change(() => s.asks(WORKS));
  await s.node(WORKS).getByText('Repo, asked 5m ago').waitFor();
  const way = await s.place(WORKS);
  await s.settled();
  const there = await s.place(WORKS);
  assert.ok(!near(way, there), 'it is on its way first');
  assert.ok(near(there, first), 'the longest wait stands first');
  assert.ok((await s.place(ASKS)).y > there.y + 20);
  assert.ok((await Promise.all(others.map(s.place))).every((now, index) => near(now, before[index]!)), 'the others stay');
  assert.equal(await page.locator('.home').count(), 2);
  assert.equal(await page.evaluate(() => (window as any).element.isConnected), true, 'the same element travels');
  await s.change(() => s.answered(WORKS));
  await s.node(WORKS).getByText('Measuring the import').waitFor();
  await s.settled();
  assert.ok(near(await s.place(WORKS), home), 'home again');
  assert.deepEqual(s.failures, []);
});

test('the view is the user’s once they moved it, and Show all brings everything back', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, start = await s.place(WORKS), level = page.locator('[data-zoom=level]');
  await s.settled(() => drag(page, [500, 750], [140, -90]));
  const moved = await s.place(WORKS);
  assert.ok(near(moved, { x: start.x + 140, y: start.y - 90 }), 'the graph goes with the pointer');
  await s.settled(() => s.change(() => { for (let more = 0; more < 6; more++) s.answer.projects[0].sessions.push({ ...s.session('Fix the time zone'), key: `claude:more${more}`, title: `More ${more}`, state: 'working' }); }));
  await s.node('More 5').waitFor();
  assert.ok(near(await s.place(WORKS), moved), 'a new reading moves no view');
  // The wheel zooms around the pointer; a drag that starts on a session moves the map and opens nothing.
  await page.mouse.move(moved.x, moved.y);
  await s.settled(() => page.mouse.wheel(0, -200));
  assert.ok(near(await s.place(WORKS), moved), 'what is under the pointer stays there');
  await s.settled(() => drag(page, [moved.x, moved.y], [60, 40]));
  assert.ok(near(await s.place(WORKS), { x: moved.x + 60, y: moved.y + 40 }));
  assert.equal(await overlay(page).count(), 0);
  const zoomed = await level.innerText();
  await s.show('Workspace');
  await s.show('Graph');
  await s.settled();
  assert.deepEqual([await level.innerText(), near(await s.place(WORKS), { x: moved.x + 60, y: moved.y + 40 })], [zoomed, true], 'a look at Workspace keeps it');
  await s.settled(() => page.getByRole('button', { name: 'Show all' }).click());
  for (const node of await page.locator('.graph .node').all()) { const box = (await node.boundingBox())!; assert.ok(box.x >= 0 && box.x + box.width <= 1440 && box.y >= 58 && box.y + box.height <= 900); }
  assert.deepEqual(s.failures, []);
});

test('what asks outside the view has a label at the edge that leads there, an orchestrator too', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, labels = page.locator('.edge-label:visible');
  assert.equal(await labels.count(), 0);
  await s.settled(() => drag(page, [500, 750], [900, 0]));
  assert.equal(await labels.innerText(), ASKS);
  await s.change(() => s.asks('Draw the coast lines'));
  await labels.getByText('2 waiting for you').waitFor();
  await s.settled(() => labels.click());
  assert.equal(await labels.count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.node[data-queued]')), true);
  // An orchestrator keeps its ring, with a line to You.
  await s.change(() => { s.answer.projects.find(({ name }: any) => name === 'ledger').orchestrator.state = 'asking'; });
  await page.locator('.hub.asking').waitFor();
  await s.settled(() => drag(page, [460, 750], [-1100, 0]));
  await labels.filter({ hasText: /waiting for you|ledger orchestrator/ }).first().waitFor();
  assert.equal(await page.locator('.link.asking').count(), 3);
  assert.deepEqual(s.failures, []);
});

test('the light on a line that waits has a colour, and the map hides none of the app’s own variables', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s;
  for (const kind of ['due', 'crossing', 'asking']) {
    const strokes = await page.locator(`.link.${kind} .light path`).evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
    assert.ok(strokes.length && strokes.every((stroke) => /^(rgb|color)\(/.test(stroke)), `${kind}: ${[...new Set(strokes)]}`);
  }
  // What the map writes on itself, its children inherit: a name the app already uses would change there without a word.
  const names = await page.locator('.graph-map').evaluate((map: HTMLElement) => [...map.style].filter((name) => name.startsWith('--')).map((name) => [name, getComputedStyle(map.parentElement!).getPropertyValue(name)]));
  assert.ok(names.length >= 6);
  assert.deepEqual(names.filter(([, value]) => value), []);
  assert.deepEqual(s.failures, []);
});

test('a panel docks at the right: the map moves aside and back, but not once the user moved it', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, coast = 'Draw the coast lines', start = await s.place(coast), level = await page.locator('[data-zoom=level]').innerText();
  await s.settled(() => s.node(coast).click());
  assert.equal(await overlay(page).evaluate((panel) => getComputedStyle(panel).animationName), 'graph-dock');
  const panel = (await overlay(page).boundingBox())!, beside = (await s.node(coast).boundingBox())!;
  assert.ok(Math.abs(panel.x + panel.width - 1424) <= 2 && beside.x + beside.width <= panel.x, `${beside.x + beside.width} is clear of ${panel.x}`);
  assert.equal(await page.locator('[data-zoom=level]').innerText(), level, 'nothing zooms');
  const aside = await s.place(coast);
  await s.settled(() => tab(page, 'Chat').click());
  assert.ok(near(await s.place(coast), aside), 'Chat moves nothing');
  await tab(page, 'Summary').click();
  // Another session opens straight from the map.
  await s.settled(() => s.node(ASKS).click());
  await overlay(page).getByRole('heading', { name: ASKS }).waitFor();
  await s.settled(() => page.keyboard.press('Escape'));
  await closed(page);
  await s.settled();
  assert.ok(near(await s.place(coast), start), 'back where it was');
  await s.settled(() => s.node(coast).click());
  await s.settled(() => drag(page, [500, 750], [-80, -30]));
  const kept = await s.place(coast);
  await page.keyboard.press('Escape');
  await closed(page);
  await s.settled();
  assert.ok(near(await s.place(coast), kept), 'the user’s view stays');
  assert.deepEqual(s.failures, []);
});

test('the keyboard reaches, moves and zooms, and keeps its place when things move or leave', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, map = page.locator('.graph-map'), level = page.locator('[data-zoom=level]');
  const has = () => page.evaluate(() => document.activeElement?.querySelector('strong')?.textContent ?? document.activeElement?.className);
  const start = await s.place(WORKS), before = await level.innerText();
  await map.focus();
  await s.settled(() => page.keyboard.press('ArrowRight'));
  assert.ok(near(await s.place(WORKS), { x: start.x - 110, y: start.y }));
  await s.settled(() => page.keyboard.press('+'));
  assert.notEqual(await level.innerText(), before);
  await s.settled(() => page.keyboard.press('0'));
  assert.equal(await level.innerText(), before);
  await page.keyboard.press('Tab');
  assert.equal(await has(), 'You');
  await page.keyboard.press('Tab');
  assert.equal(await has(), ASKS, 'then what waits');
  await page.keyboard.press('ArrowUp');
  assert.equal(await has(), 'You');
  await s.node(WORKS).focus();
  await s.settled(() => s.change(() => s.asks(WORKS)));
  await s.node(WORKS).getByText('asked').waitFor();
  assert.equal(await has(), WORKS, 'it travels with the session');
  await s.change(() => { s.answered(WORKS); const [repo] = s.answer.projects; repo.sessions = repo.sessions.filter(({ title }: any) => title !== WORKS); });
  await s.node(WORKS).waitFor({ state: 'detached' });
  assert.equal(await has(), 'Repo', 'and goes to its project when the session leaves');
  assert.deepEqual(s.failures, []);
});

test('changes in a row end in the right places, a session that comes back is drawn once, and nothing runs at rest', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, home = await s.place(WORKS), session = s.session(WORKS), [repo] = s.answer.projects, line = s.answer.lines.length;
  await s.change(() => s.asks(WORKS));
  await page.waitForTimeout(120);
  await s.change(() => { s.answered(WORKS); repo.sessions = repo.sessions.filter((one: any) => one !== session); });
  await page.waitForTimeout(60);
  await s.change(() => { repo.sessions.push(session); });
  await s.settled();
  assert.deepEqual([await s.node(WORKS).count(), await page.locator('.graph .leaving > *').count(), await page.locator('.graph-map .link .touch').count()], [1, 0, line]);
  const row = await s.place(WORKS);
  assert.ok(Math.abs(row.x - home.x) < 40, 'beside its project again');
  const frames = await page.evaluate(() => new Promise<number>((done) => {
    let count = 0;
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (run) => { count++; return ask(run); };
    setTimeout(() => { window.requestAnimationFrame = ask; done(count); }, 400);
  }));
  assert.equal(frames, 0);
  // With reduced motion everything is where it belongs at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await s.change(() => s.asks(WORKS));
  await s.node(WORKS).getByText('asked').waitFor();
  const at = await s.place(WORKS);
  await s.settled();
  assert.ok(near(at, await s.place(WORKS), .5));
  assert.deepEqual(s.failures, []);
});

test('a touch drags from on top of a session, and a press that ends outside the map holds nothing', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t, { hasTouch: true }), { page } = s, start = await s.place(WORKS), touch = await page.context().newCDPSession(page);
  const finger = (type: string, ...points: [number, number][]) => touch.send('Input.dispatchTouchEvent', { type: type as any, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  await finger('touchStart', [start.x, start.y]);
  for (let step = 1; step <= 6; step++) await finger('touchMove', [start.x + step * 20, start.y + step * 10]);
  await page.waitForTimeout(80);
  await finger('touchEnd');
  await s.settled();
  const moved = await s.place(WORKS);
  assert.ok(near(moved, { x: start.x + 120, y: start.y + 60 }, 4), `${JSON.stringify(start)} to ${JSON.stringify(moved)}`);
  assert.equal(await overlay(page).count(), 0);
  // Two fingers: what is between them stays there while it grows.
  const level = async () => Number.parseInt(await page.locator('[data-zoom=level]').innerText()), before = await level();
  await finger('touchStart', [moved.x - 40, moved.y], [moved.x + 40, moved.y]);
  for (let step = 1; step <= 5; step++) await finger('touchMove', [moved.x - 40 - step * 8, moved.y], [moved.x + 40 + step * 8, moved.y]);
  await finger('touchEnd');
  await s.settled();
  assert.ok(Math.abs(await level() - before * 2) <= 3 && near(await s.place(WORKS), moved, 4), 'twice as large, in place');
  const kept = await s.place(WORKS);
  await page.mouse.move(700, 61);
  await page.mouse.down();
  await page.mouse.move(700, 40);
  await page.mouse.up();
  await page.mouse.move(600, 300);
  await s.settled();
  assert.ok(near(await s.place(WORKS), kept), 'the map does not stick to the pointer');
  assert.deepEqual(s.failures, []);
});

test('without the mailbox the queue stays as it stood, and names go and stages come with the zoom', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, queued = () => page.locator('.node[data-queued] strong').allInnerTexts(), [repo] = s.answer.projects;
  await s.change(() => s.asks(WORKS));
  await page.locator('.node[data-queued]').nth(1).waitFor();
  assert.deepEqual(await queued(), [WORKS, ASKS]);
  const role = repo.orchestrator, all = s.answer.forYou;
  // Nobody knows who has a role, so an orchestrator with a prompt comes as a session, and a mailbox question is missing.
  await s.change(() => { s.answer.incomplete = true; s.answer.forYou = { decisions: [] }; s.session(WORKS).state = 'idle'; repo.orchestrator = null; repo.sessions.push({ ...role, key: `claude:${role.conversation.id}`, title: 'The lead', state: 'asking' }); });
  await s.node('The lead').waitFor();
  assert.deepEqual(await queued(), [WORKS, ASKS]);
  await s.change(() => { delete s.answer.incomplete; s.answer.forYou = all; s.session(WORKS).state = 'asking'; repo.orchestrator = role; repo.sessions.pop(); });
  await s.node('The lead').waitFor({ state: 'detached' });
  const node = s.node('Draw the coast lines'), shows = async (part: string) => node.locator(part).evaluate((element) => element.checkVisibility({ opacityProperty: true }));
  assert.deepEqual([await shows('strong'), await shows('small')], [true, true]);
  await page.locator('.graph-map').focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press('-');
  await s.settled();
  assert.deepEqual([await shows('strong'), await shows('small'), await page.locator('.node[data-queued] strong').first().isVisible()], [false, false, true]);
  await page.locator('.graph-map').focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('+');
  await s.settled();
  assert.equal(await page.locator('.node .stages').first().evaluate((element) => getComputedStyle(element).display), 'grid');
  assert.deepEqual(s.failures, []);
});

test('a press that is held moves nothing from under the pointer, and opens what it is on', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s;
  // Names on both sides, a session under You, a project's ring and You: each is put in place in its own way.
  for (const kind of ['.node[data-words="left"]', '.node[data-words="right"]:not([data-queued])', '.node[data-queued]', '.hub', '.you']) {
    const place = page.locator(`.graph-map ${kind}`).first(), at = () => place.evaluate((element) => { const { left, right, top, bottom } = element.getBoundingClientRect(); return [left, right, top, bottom]; });
    const rest = await at(), box = (await place.boundingBox())!;
    // By the end of the name that is farthest from the dot.
    await page.mouse.move(kind.includes('left') ? box.x + 8 : box.x + box.width - 8, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(250); // longer than the press takes to show
    const held = await at();
    assert.ok(held.every((edge, index) => Math.abs(edge - rest[index]!) <= 6), `${kind} stays: ${rest} became ${held}`);
    assert.equal(await place.evaluate((element) => element.matches(':active')), true);
    await page.mouse.up();
    await overlay(page).waitFor();
    await overlay(page).locator('.overlay-close').click();
    await closed(page);
    await s.settled();
  }
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} a line between projects fades over 30 minutes while the page stays open, goes, and comes back with the next message`, { timeout: 60_000 }, async (t) => {
    const s = await mapScene(t, options), { page } = s, minute = 60_000, lead = s.answer.projects.find(({ name }: any) => name === 'Repo').key;
    const line = s.answer.lines.find(({ a, b }: any) => [a, b].includes(lead) && [a, b].includes(s.answer.projects.find(({ name }: any) => name === 'ledger').key));
    const crossing = page.locator('.link.crossing'), strength = () => crossing.locator('stop').evaluateAll((stops) => stops.map((stop) => +Number(stop.getAttribute('stop-opacity')).toFixed(2)));
    /** How bright the front of its light is, or nothing where none runs. */
    const light = () => crossing.locator('.light path:last-child').evaluateAll((paths) => paths.filter((path) => getComputedStyle(path).animationName === 'graph-light').map((path) => +Number(path.getAttribute('stroke-opacity')).toFixed(2)));
    const now = Date.now(), full = [.3, .45, .9];
    /** The page's clock, and a reading that brings nothing new. */
    const after = async (minutes: number) => {
      await page.evaluate((to) => { const began = performance.now(); Date.now = () => to + performance.now() - began; }, now + minutes * minute);
      await s.settled(() => s.change(() => {}));
    };
    const { due } = line;
    assert.ok(due);
    // Due for hours: full, with its light.
    await after(5 * 60);
    assert.deepEqual([await strength(), await light()], [full, [.55]]);
    // Answered now: it still moves, and its light dims with it.
    line.newest.at = now;
    delete line.due;
    await after(0);
    assert.deepEqual([await strength(), await light()], [full, [.55]]);
    const places = () => page.locator('.graph [data-place]:not(path)').evaluateAll((all) => all.map((place) => JSON.stringify(place.getBoundingClientRect())));
    const before = await places();
    await after(15);
    assert.ok((await strength()).every((value, index) => Math.abs(value - full[index]! / 2) < .02));
    const half = await light();
    assert.ok(half.length === 1 && Math.abs(half[0]! - .275) < .02, `light ${half}`);
    // Its messages are open as it goes.
    await crossing.locator('.touch').dispatchEvent('click');
    await overlay(page).getByText('Messages between them').waitFor();
    await after(31);
    await crossing.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.leaving .link').count(), 0);
    assert.equal(await overlay(page).getByText('Messages between them').count(), 1);
    await page.keyboard.press('Escape');
    await closed(page);
    await s.settled();
    assert.deepEqual(await places(), before, 'nothing else moved');
    // At rest it draws only when the page has read something, here or for the code beside it: soon a whole second passes without a change.
    if (!options) {
      const quiet = await page.evaluate(() => new Promise<boolean>((done) => {
        const over = (result: boolean) => { watch.disconnect(); clearTimeout(second); clearTimeout(limit); done(result); };
        const wait = () => setTimeout(() => over(!watch.takeRecords().length), 1_000), limit = setTimeout(() => over(false), 12_000);
        const watch = new MutationObserver(() => { clearTimeout(second); second = wait(); });
        let second = wait();
        watch.observe(document.querySelector('.graph-map')!, { attributes: true, childList: true, subtree: true });
      }));
      assert.ok(quiet, 'it goes on drawing at rest');
    }
    // The next message.
    line.newest.at = now + 31 * minute;
    await s.settled(() => s.change(() => {}));
    assert.ok((await strength()).every((value, index) => Math.abs(value - full[index]!) < .02));
    // One that did not arrive stays red, and nothing is due on it.
    line.newest.delivery = 'failed';
    await after(5 * 60);
    assert.equal(await crossing.count(), 0);
    assert.ok(await page.locator('.link.failed').count() >= 2);
    assert.equal(await page.locator(`[data-line="${line.a}|${line.b}"] .light`).count(), 0, 'and it stands still');
    assert.deepEqual(s.failures, []);
  });

// `stays`: one that makes room for the others there.
for (const [size, options, stays] of [['a computer', undefined, 2], ['a phone', PHONE, 0]] as const)
  test(`on ${size} each of several lines between projects is pressed on its own, and they make room without a jump`, { timeout: 60_000 }, async (t) => {
    const s = await mapScene(t, options), { page } = s, [repo, ledger, atlas] = ['Repo', 'ledger', 'atlas'].map((name) => s.answer.projects.find((project: any) => project.name === name));
    const own = s.answer.lines.find(({ a, b }: any) => [a, b].includes(repo.key) && [a, b].includes(ledger.key)), works = s.session(WORKS).key;
    const line = (from: string, to: string) => { const [a, b] = [from, to].sort(); return { ...own, a, b, newest: { ...own.newest, from, to, at: Date.now(), delivery: 'delivered' }, due: undefined }; };
    const inside = s.answer.lines.filter((one: any) => one !== own), three = [line(repo.key, ledger.key), line(works, ledger.key), line(works, atlas.key)];
    const show = async (...lines: any[]) => { await s.settled(() => s.change(() => { s.answer.lines = [...inside, ...lines]; })); await still(); };
    const paths = () => page.locator('.graph-canvas > svg:not(.leaving) .link.crossing').evaluateAll((all) => all.map((link) => [link.getAttribute('data-line')!, link.querySelector('.stroke')!.getAttribute('d')!] as const).sort());
    /** Until no line moves. */
    const still = async () => { let last = '', now = JSON.stringify(await paths()); while (now !== last) { await page.waitForTimeout(150); last = now; now = JSON.stringify(await paths()); } };
    const places = () => page.locator('.graph [data-place]:not(path)').evaluateAll((all) => all.map((place) => JSON.stringify(place.getBoundingClientRect())));
    await show(three[stays]);
    const before = await places(), [alone] = await paths();
    await show(...three);
    assert.equal((await paths()).length, 3);
    assert.deepEqual(await places(), before, 'a line moves no place');
    // Halfway between its ends or near them, each line has a stretch where the pointer is on it and no other.
    const strokes = await page.locator('.link.crossing .touch').evaluateAll((all) => (all as unknown as SVGPathElement[]).map((path) => {
      const long = path.getTotalLength(), box = path.ownerSVGElement!.getBoundingClientRect();
      const mine = Array.from({ length: 40 }, (_, index) => path.getPointAtLength(long * (index + .5) / 40)).filter(({ x, y }) => document.elementFromPoint(box.x + x, box.y + y) === path);
      const middle = mine[Math.floor(mine.length / 2)]!;
      return { share: mine.length / 40, x: box.x + middle.x, y: box.y + middle.y, label: path.getAttribute('aria-label') };
    }));
    for (const { share, label } of strokes) assert.ok(share > .5, `${label}: the pointer finds it on ${share} of its way`);
    // The newest message of one goes the other way: it keeps its way.
    const turned = { ...three[1], newest: { ...three[1].newest, from: ledger.key, to: works } }, ends = (d: string) => d.match(/-?[\d.]+/g)!.map(Number);
    const [was] = (await paths()).filter(([key]) => key === `${three[1].a}|${three[1].b}`);
    await show(three[0], turned, three[2]);
    const [now] = (await paths()).filter(([key]) => key === was![0]);
    assert.deepEqual([ends(now![1]).slice(0, 2), ends(now![1]).slice(-2)], [ends(was![1]).slice(-2), ends(was![1]).slice(0, 2)]);
    // Two go, and the one that stays glides to its old way.
    await page.evaluate((key) => {
      const path = document.querySelector(`[data-line="${key}"] .stroke`)!, seen: string[] = (window as any).ways = [path.getAttribute('d')!];
      new MutationObserver(() => seen.push(path.getAttribute('d')!)).observe(path, { attributes: true, attributeFilter: ['d'] });
    }, alone![0]);
    await show(three[stays]);
    assert.deepEqual(await paths(), [alone]);
    const ways: string[] = await page.evaluate(() => (window as any).ways);
    assert.ok(ways[0] !== alone![1] && new Set(ways).size > 4, `${new Set(ways).size} steps`);
    await show(...three);
    for (const { x, y, label } of strokes) {
      await page.mouse.click(x, y);
      await overlay(page).getByText('Messages between them').waitFor();
      const [from, to] = label!.match(/from (.+) to (.+), /)!.slice(1) as [string, string], opened = (await overlay(page).getAttribute('aria-label'))!;
      assert.ok(opened.includes(from) && opened.includes(to), `${label}: ${opened}`);
      await overlay(page).getByRole('button', { name: 'Close', exact: true }).click();
      await closed(page);
      await s.settled();
    }
    assert.deepEqual(s.failures, []);
  });

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} a line stays when its session comes into the project at its other end or leaves it, and an old one goes`, { timeout: 60_000 }, async (t) => {
    const s = await mapScene(t, options), { page } = s, [repo, ledger] = ['Repo', 'ledger'].map((name) => s.answer.projects.find((project: any) => project.name === name));
    const works = s.session(WORKS), key = [works.key, ledger.key].sort().join('|'), [a, b] = key.split('|'), own = s.answer.lines[0], drawn = page.locator(`.graph-canvas > svg:not(.leaving) [data-line="${key}"]`);
    const written = (minutes: number) => { s.answer.lines = [{ ...own, a, b, newest: { ...own.newest, from: works.key, to: ledger.key, at: Date.now() - minutes * 60_000, delivery: 'delivered' }, due: undefined }]; };
    const move = (from: any, to: any) => { from.sessions = from.sessions.filter((one: any) => one !== works); to.sessions.push(works); };
    const places = await page.locator('.graph .node').count();
    const shows = async (kind: 'crossing' | 'settled') => {
      await drawn.and(page.locator(`.${kind}`)).waitFor();
      assert.match((await drawn.locator('.stroke').getAttribute('d'))!, /^M [-\d. CL]+$/);
      assert.equal(await page.locator('.graph .node').count(), places);
      assert.deepEqual(s.failures, []);
    };
    await s.settled(() => s.change(() => written(1)));
    await shows('crossing');
    await s.settled(() => s.change(() => move(repo, ledger)));
    await shows('settled');
    await s.settled(() => s.change(() => move(ledger, repo)));
    await shows('crossing');
    // Within a project an old line stays, dim. Between two it goes, here while its session is on the way.
    await s.settled(() => s.change(() => { move(repo, ledger); written(60); }));
    await shows('settled');
    await s.settled(() => s.change(() => move(ledger, repo)));
    await page.locator(`[data-line="${key}"]`).waitFor({ state: 'detached' });
    assert.equal(await page.locator('.graph .node').count(), places);
    assert.deepEqual(s.failures, []);
  });

test('the code behind the graph is not read again and draws nothing, and Workspace reads it at once', { timeout: 60_000 }, async (t) => {
  const s = await mapScene(t), { page } = s, code = /\/worktrees\/changes\?|\/browser\/designs\?/, repo = join(s.dir, 'repo');
  const asked: string[] = [], readings: string[] = [];
  page.on('request', (request) => { if (code.test(request.url())) asked.push(request.url().includes('designs') ? 'designs' : 'changes'); });
  page.on('response', (response) => { if (/\/api\/(graph|usage)$/.test(response.url())) readings.push(response.url()); });
  await page.evaluate(() => { const drawn = ((window as any).drawn = { times: 0 }); new MutationObserver(() => drawn.times++).observe(document.querySelector('.graph-map')!, { attributes: true, childList: true, subtree: true }); });
  await page.waitForTimeout(6_000);
  const drawn = await page.evaluate(() => (window as any).drawn.times);
  assert.deepEqual(asked, []);
  assert.ok(drawn <= readings.length, `${drawn} drawings after ${readings.length} readings`);
  // Changed meanwhile: there at once, well before the next check.
  const count = page.locator('.review-changes .count'), before = Number(await count.textContent());
  writeFileSync(join(repo, 'one.txt'), 'one\n');
  await s.show('Workspace');
  await count.getByText(String(before + 1), { exact: true }).waitFor({ timeout: 2_000 });
  assert.deepEqual(asked.toSorted(), ['changes', 'designs']);
  await page.waitForTimeout(5_500);
  assert.ok(['changes', 'designs'].every((what) => asked.filter((one) => one === what).length >= 2), 'and goes on there');
  // A page that a deployment reloads out of sight on the graph makes its first check when it is seen, so that the pane is ready.
  await s.show('Graph');
  await page.addInitScript(() => { (window as any).away = true; Object.defineProperty(document, 'hidden', { get: () => (window as any).away }); });
  await page.evaluate((folder) => history.replaceState({ 'coding-sessions:reload': { view: 'graph', panel: null, space: 'repo', filter: '', barOpen: true, route: { view: 'home' }, notice: '', text: '',
    browserRoot: { targetId: 'repo', folder, branch: 'main', git: true }, fields: {} } }, ''), repo);
  asked.length = 0;
  await page.reload();
  await page.locator('.graph-view').waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(asked, []);
  await page.evaluate(() => { (window as any).away = false; document.dispatchEvent(new Event('visibilitychange')); });
  for (let n = 0; asked.length < 2 && n < 30; n++) await page.waitForTimeout(100);
  assert.deepEqual(asked.toSorted(), ['changes', 'designs']);
  await s.show('Workspace');
  // A check still out from before the graph has the old answer, so another follows it.
  let release = () => {}, held = false;
  const released = new Promise<void>((done) => { release = done; });
  await page.route(/\/worktrees\/changes\?/, async (route) => { const response = await answerFrom(s.local, route); held = true; await released; await route.fulfill({ response }); }, { times: 1 });
  for (let n = 0; !held && n < 80; n++) await page.waitForTimeout(100);
  assert.ok(held);
  await s.show('Graph');
  writeFileSync(join(repo, 'two.txt'), 'two\n');
  await s.show('Workspace');
  release();
  await count.getByText(String(before + 2), { exact: true }).waitFor({ timeout: 2_000 });
  assert.deepEqual(s.failures, []);
});
