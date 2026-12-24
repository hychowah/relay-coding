import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator } from 'playwright';
import { parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('Weekly usage reads while the sidebar shows, keeps its last reading on screen and takes the one the server was updating', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  // The server's answers in turn: a reading, the same reading while the server reads again, the new reading, then
  // a failure.
  const reading = (usedPercent: number) => ({ claude: { usedPercent, resetsAt: null, readAt: Date.now() }, codex: null });
  const answers = [reading(10), { ...reading(10), updating: true }, reading(25)];
  let asked = 0, release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/usage', async (route) => {
    const index = asked++;
    if (index === 1) await held;
    await route.fulfill(index < answers.length ? { json: answers[index] } : { status: 503, json: { error: 'The server is restarting.' } });
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const panel = page.getByRole('button', { name: /Weekly usage/ });
  const claude = page.locator('.usage-row').filter({ hasText: 'Claude Code' });
  // Closed, the panel shows each platform's figure in one row, with its reset time as the tooltip.
  const summary = page.locator('.usage-summary');
  await summary.getByRole('img', { name: 'Claude Code 90% left', exact: true }).waitFor();
  assert.equal(await summary.getByRole('img', { name: 'Codex Unavailable', exact: true }).count(), 1);
  assert.deepEqual(await summary.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('title'))),
    ['Claude Code', 'Codex · Unavailable']);
  // Opened, it shows the full list from the same reading.
  await panel.click();
  await claude.getByText('90% left', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-row').filter({ hasText: 'Codex' }).getByText('Unavailable', { exact: true }).count(), 1);
  assert.equal(await summary.count(), 0);
  assert.equal(asked, 1);
  // A screen shown again shows the last reading while it asks for a new one.
  const showAgain = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const again = page.waitForRequest('**/api/usage');
  await showAgain();
  await again;
  assert.equal(await claude.getByText('90% left', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Checking limits…').count(), 0);
  // The server said it was updating, so the panel asks again within seconds, not two minutes.
  release();
  await claude.getByText('75% left', { exact: true }).waitFor();
  assert.equal(asked, 3);
  // A server that does not answer leaves the last reading in place.
  const failed = page.waitForResponse('**/api/usage');
  await showAgain();
  await failed;
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await claude.getByText('75% left', { exact: true }).count(), 1);
  assert.equal(asked, 4);
  // Once that reading is over five minutes old, it says when it was read.
  assert.equal(await claude.locator('.read-at').count(), 0);
  await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 6 * 60_000; });
  await showAgain();
  assert.match(await claude.locator('.read-at').innerText(), /^Read \S/);
  assert.equal(await claude.getByText('75% left', { exact: true }).count(), 1);
  assert.deepEqual(failures, []);
});

test('Weekly usage draws every account the reading has, one row per platform with its mark: Antigravity with one meter per group, the time to its reset and 5-hour figure left', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  // A reset 3 days 22 hours and a half away reads "in 3d 22h" for half an hour.
  const resets = Date.now() + ((3 * 24 + 22) * 60 + 30) * 60_000;
  const answers = [
    { claude: { usedPercent: 10, resetsAt: Date.now() + (4 * 60 + 12.5) * 60_000, dayPercent: 0.4, daySince: Date.now() - 9 * 3_600_000 }, codex: null, antigravity: { groups: [
      { name: 'Gemini Models', windows: [{ window: 'weekly', usedPercent: 42, resetsAt: resets, dayPercent: 4, daySince: Date.now() - 24 * 3_600_000 }, { window: '5h', usedPercent: 40, resetsAt: null }] },
      { name: '<b>Claude and GPT models</b>', windows: [{ window: '5h', usedPercent: 0, resetsAt: null }] }] } },
    { claude: null, codex: null, antigravity: null },
  ];
  let asked = 0;
  await page.route('**/api/usage', (route) => route.fulfill({ json: answers[Math.min(asked++, answers.length - 1)] }));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const panel = page.getByRole('button', { name: /Weekly usage/ });
  // Closed, Antigravity shows its most used group's weekly figure left, named with the time to its reset and the past
  // hour's use in the tooltip.
  const shown = await page.evaluate((at) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), resets);
  const summary = page.locator('.usage-summary');
  await summary.getByRole('img', { name: 'Antigravity Gemini Models 58% left', exact: true }).waitFor();
  assert.equal(await summary.locator('li').nth(2).getAttribute('title'), 'Antigravity · Gemini Models · Resets in 3d 22h · 4% used in the past 24 hours');
  // Its bar is what is left, then what the past 24 hours used. On show it fills to both, then drains to what is left, the
  // two parts together keeping their width.
  const parts = (bar: Locator, at: number) => bar.evaluate((bar, at) => {
    for (const animation of bar.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = at; }
    return [...bar.children].map((part) => [part.className, Math.round(parseFloat(getComputedStyle(part).width) / bar.clientWidth * 100)]);
  }, at);
  const antigravity = summary.locator('li').nth(2).locator('.usage-bar');
  assert.deepEqual(await parts(antigravity, 850), [['rest', 62], ['day', 0]]);
  assert.deepEqual(await summary.locator('.mark').allTextContents(), ['✱', '>_', '▲']);
  // A reset under a day reads in hours and minutes; under 1% reads as <1%, over the span the server's oldest reading covers.
  assert.equal(await summary.locator('li').first().getAttribute('title'), 'Claude Code · Resets in 4h 12m · <1% used in the past 9 hours');
  // The panel opens upward from the sidebar's foot: its chevron turns to point down once open.
  const turn = () => page.locator('.usage .chevron').evaluate((chevron) => getComputedStyle(chevron).transform);
  assert.notEqual(await turn(), 'none');
  await panel.click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.usage .chevron')!).transform === 'none');
  const groups = page.locator('.usage-groups').filter({ hasText: 'Antigravity' });
  const gemini = groups.locator('.usage-meter').filter({ hasText: 'Gemini Models' });
  await gemini.getByText('58% left', { exact: true }).waitFor();
  assert.deepEqual(await parts(gemini.locator('.usage-bar'), 5_000), [['rest', 58], ['day', 4]]);
  // The past 24 hours' use is named under the bar, so it needs no pointer; nothing when there is no figure.
  assert.equal(await gemini.getByText('4% used in 24 h', { exact: true }).getAttribute('title'), '4% used in the past 24 hours');
  assert.equal(await page.locator('.usage-row').filter({ hasText: 'Claude Code' }).getByText('<1% used in 9 h', { exact: true }).count(), 1);
  assert.equal(await page.locator('.usage-meter .past').count(), 2);
  // With reduced motion the bars stand at their figures at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await panel.click();
  await panel.click();
  assert.equal(await page.locator('.usage').evaluate((usage) => usage.getAnimations({ subtree: true }).length), 0);
  assert.deepEqual(await parts(gemini.locator('.usage-bar'), 0), [['rest', 58], ['day', 4]]);
  // The time to the reset, with the local time as its tooltip, then the 5-hour figure.
  assert.equal(await gemini.getByText('Resets in 3d 22h · 5-hour: 60% left', { exact: true }).getAttribute('title'), shown);
  // Each platform is a row of the list, marked as the sidebar marks its sessions.
  const list = page.getByRole('list', { name: 'Weekly usage by platform' });
  assert.deepEqual(await list.locator(':scope > li > .mark').allTextContents(), ['✱', '>_', '▲']);
  // A group's name is agy's text, drawn as text; a group without a weekly window has no meter.
  const other = groups.locator('.usage-meter').filter({ hasText: '<b>Claude and GPT models</b>' });
  assert.deepEqual([await other.getByText('Unavailable', { exact: true }).count(), await other.locator('.usage-bar').count(),
    await other.getByText('5-hour: 100% left', { exact: true }).count()], [1, 0, 1]);
  assert.equal(await page.locator('.usage-platforms > .usage-row').filter({ hasText: 'Codex' }).getByText('Unavailable', { exact: true }).count(), 1);
  // Antigravity unavailable is a row like the others.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const unavailable = page.locator('.usage-platforms > .usage-row:not(.usage-groups)').filter({ hasText: 'Antigravity' });
  await unavailable.getByText('Unavailable', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-groups').count(), 0);
  assert.deepEqual(failures, []);
});

test('Weekly usage shows every account Unavailable when its first read fails', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  await page.route('**/api/usage', (route) => route.fulfill({ status: 503, json: { error: 'The server is restarting.' } }));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Weekly usage/ }).click();
  const rows = page.locator('.usage-platforms > .usage-row');
  await rows.filter({ hasText: 'Antigravity' }).getByText('Unavailable', { exact: true }).waitFor();
  assert.deepEqual(await rows.locator('strong').allInnerTexts(), ['Claude Code', 'Codex', 'Antigravity']);
  assert.equal(await rows.getByText('Unavailable', { exact: true }).count(), 3);
});

test('Weekly usage shows Antigravity as Checking… while its first read runs, and its groups once the 2 s re-ask finds them', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  const answers = [
    { claude: { usedPercent: 10, resetsAt: null }, codex: null, antigravity: { pending: true }, updating: true },
    { claude: { usedPercent: 10, resetsAt: null }, codex: null, antigravity: { groups: [
      { name: 'Gemini Models', windows: [{ window: 'weekly', usedPercent: 1, resetsAt: null }] }] } },
  ];
  let asked = 0;
  await page.route('**/api/usage', (route) => route.fulfill({ json: answers[Math.min(asked++, answers.length - 1)] }));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Weekly usage/ }).click();
  const claude = page.locator('.usage-platforms > .usage-row').filter({ hasText: 'Claude Code' });
  await claude.getByText('90% left', { exact: true }).waitFor();
  const checking = page.locator('.usage-platforms > .usage-row').filter({ hasText: 'Antigravity' });
  assert.deepEqual([await checking.getByText('Checking…', { exact: true }).count(), await checking.getByText('Unavailable').count(),
    await checking.locator('.usage-bar').count()], [1, 0, 0]);
  await page.locator('.usage-groups .usage-meter').filter({ hasText: 'Gemini Models' }).getByText('99% left', { exact: true }).waitFor();
  assert.equal(asked, 2);
});

test('Weekly usage shows an account still being checked as Unavailable when the server stops answering, and keeps the others', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  let asked = 0;
  await page.route('**/api/usage', (route) => route.fulfill(asked++ === 0
    ? { json: { claude: { usedPercent: 10, resetsAt: null }, codex: null, antigravity: { pending: true }, updating: true } }
    : { status: 503, json: { error: 'The server is restarting.' } }));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Weekly usage/ }).click();
  const agy = page.locator('.usage-platforms > .usage-row').filter({ hasText: 'Antigravity' });
  await agy.getByText('Checking…', { exact: true }).waitFor();
  // The 2 s re-ask fails: nothing is checking any more.
  await agy.getByText('Unavailable', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-platforms > .usage-row').filter({ hasText: 'Claude Code' }).getByText('90% left', { exact: true }).count(), 1);
});

test('Weekly usage shows an old reading with when it was read, until the 2 s re-ask finds the new one', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  const groups = (usedPercent: number) => [{ name: 'Gemini Models', windows: [{ window: 'weekly', usedPercent, resetsAt: null }] }];
  const answers = [
    { claude: { usedPercent: 10, resetsAt: null, readAt: Date.now() - 3 * 60 * 60_000 }, codex: null,
      antigravity: { groups: groups(3), readAt: Date.now() - 3 * 60 * 60_000 }, updating: true },
    { claude: { usedPercent: 17, resetsAt: null }, codex: null, antigravity: { groups: groups(4) } },
  ];
  let asked = 0;
  await page.route('**/api/usage', (route) => route.fulfill({ json: answers[Math.min(asked++, answers.length - 1)] }));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  // Closed, the saved reading's tooltip says when it was read.
  await page.locator('.usage-summary').getByRole('img', { name: 'Antigravity Gemini Models 97% left', exact: true }).waitFor();
  assert.match((await page.locator('.usage-summary li').nth(2).getAttribute('title'))!, /^Antigravity · Gemini Models · Read \S/);
  assert.match((await page.locator('.usage-summary li').first().getAttribute('title'))!, /^Claude Code · Read \S/);
  await page.getByRole('button', { name: /Weekly usage/ }).click();
  const group = page.locator('.usage-groups .usage-meter').filter({ hasText: 'Gemini Models' });
  await group.getByText('97% left', { exact: true }).waitFor();
  assert.match(await page.locator('.usage-groups > .read-at').innerText(), /^Read \S/);
  const claude = page.locator('.usage-row').filter({ hasText: 'Claude Code' });
  assert.match(await claude.locator('.read-at').innerText(), /^Read \S/);
  await group.getByText('96% left', { exact: true }).waitFor();
  await claude.getByText('83% left', { exact: true }).waitFor();
  assert.equal(await page.locator('.usage-platforms').getByText(/^Read /).count(), 0);
});
