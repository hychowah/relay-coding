import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { ORIGIN, PHONE, decide, graphScene, overlay, wentOut } from './graph-scene.ts';
import { answerFrom } from './served-page.ts';

// For you: one decision open, the seconds in which a press can be undone, and what never sends.
const YOU = /^You, /, STOPPED = 'Clean up the date helpers', ASKS = 'Should a file without';
const held = (page: Page) => page.locator('.held-note:not(.failed)');
const SECONDS = 5_600; // past the wait
/** A second page of the user's on the same app, with You open. */
async function another(s: { page: Page; local: string }) {
  const page = await s.page.context().browser()!.newPage();
  page.setDefaultTimeout(10_000);
  await page.route(`${ORIGIN}/**`, async (route) => new URL(route.request().url()).pathname.endsWith('/events') ? route.fulfill({ contentType: 'text/event-stream', body: '' }) : route.fulfill({ response: await answerFrom(s.local, route) }));
  await page.goto(s.page.url());
  await page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await page.getByRole('button', { name: YOU }).click();
  return page;
}

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} one decision shows at a time, the next comes at once, and Undo sends nothing`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, long = `Work out ${'which of the many colours goes with the paper '.repeat(20)}`;
    askUser(s.db, s.sides.atlas, { question: 'Which coast first?', choices: ['North', 'South'] });
    s.session(long, '/srv/example/atlas', 5, 'idle', 'Shall I use blue?');
    await s.openGraph();
    await page.getByRole('button', { name: 'You, 4 for you' }).click();
    const cards = overlay(page).locator('.waiting-card'), lines = overlay(page).locator('.decision-lines button');
    assert.deepEqual([await cards.count(), await lines.count()], [1, 3]);
    assert.deepEqual(await overlay(page).evaluate((panel) => [...panel.querySelectorAll('.overlay-body, .waiting-list, .waiting-list *')].filter((part) => part.getBoundingClientRect().right > panel.getBoundingClientRect().right + 1).map((part) => part.className || part.tagName)), [], 'a title that is a whole prompt stays inside');
    await overlay(page).evaluate((sheet) => Promise.all(sheet.getAnimations().map(({ finished }) => finished)));
    if (options) for (const button of await overlay(page).locator('.answers button, .decision-lines button').all()) assert.ok((await button.boundingBox())!.height >= 44);

    const card = await decide(page, 'Which coast first?');
    await card.getByRole('button', { name: 'North' }).click();
    await card.waitFor({ state: 'detached' });
    await cards.waitFor();
    await held(page).getByText('Going to Draw the coast lines').waitFor();
    await page.getByRole('button', { name: 'You, 3 for you', includeHidden: true }).waitFor();
    await held(page).getByRole('button', { name: 'Undo' }).click();
    await card.waitFor(); // open again
    await page.waitForTimeout(SECONDS);
    assert.deepEqual([s.daemon.requests, await held(page).count()], [[], 0]);

    // Two at once each have their own seconds.
    await card.getByRole('button', { name: 'South' }).click();
    await (await decide(page, ASKS)).getByRole('button', { name: 'No, refuse it' }).click();
    assert.equal(await held(page).count(), 2);
    await wentOut(page);
    await wentOut(page);
    assert.deepEqual(s.daemon.requests.map(({ text }) => text.split('\n').at(-1)).sort(), ['No, refuse it', 'South']);
    await page.getByRole('button', { name: 'You, 2 for you', includeHidden: true }).waitFor();
    assert.deepEqual(s.failures, []);
  });

test('a page that is hidden, reloaded or closed within the seconds sends nothing', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, posts: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && /messages|approvals|finish/.test(request.url())) posts.push(request.url()); });
  await s.openGraph();
  const you = page.getByRole('button', { name: YOU });
  await you.click();
  const hide = (hidden: boolean) => page.evaluate((hidden) => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
  const card = await decide(page, STOPPED);
  await card.getByRole('button', { name: 'Continue' }).click();
  await held(page).waitFor();
  await hide(true);
  await hide(false);
  await card.getByText('This was not sent, because you left the page').waitFor();
  await page.waitForTimeout(SECONDS);
  assert.equal(posts.length, 0);

  await card.getByRole('button', { name: 'Continue' }).click();
  await held(page).waitFor();
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await page.waitForTimeout(SECONDS);
  if (!await overlay(page).count()) await you.click();
  await decide(page, STOPPED);
  const second = await another(s);
  second.on('request', (request) => { if (request.method() === 'POST' && /messages|approvals|finish/.test(request.url())) posts.push(request.url()); });
  await (await decide(second, STOPPED)).getByRole('button', { name: 'Mark as finished' }).click();
  await held(second).waitFor();
  await second.close();
  await new Promise((done) => setTimeout(done, SECONDS));
  assert.deepEqual([posts, s.daemon.requests, s.failures], [[], [], []]);
});

test('a session with an answer on its way is not finished, its message box waits, and a failure shows on any panel', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 42_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s;
  s.session('Pick a paper', '/srv/example/atlas', 5, 'idle', 'Shall I take the thick one?');
  await s.openGraph();
  await s.node('Pick a paper').click();
  const card = overlay(page).locator('.waiting-card'), box = overlay(page).locator('.overlay-chat textarea');
  await card.getByRole('textbox').fill('Yes, that one.');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await overlay(page).getByRole('button', { name: 'Mark as finished' }).click();
  await overlay(page).getByText('goes in a few seconds').waitFor();
  assert.equal(await overlay(page).getByRole('button', { name: 'Finish', exact: true }).count(), 0);
  await overlay(page).getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click();
  await box.waitFor();
  const sends = overlay(page).locator('.overlay-chat .composer-row .primary');
  assert.equal(await sends.isDisabled(), true, 'the same words go once');
  await held(page).getByRole('button', { name: 'Undo' }).click();
  assert.deepEqual([await box.inputValue(), await sends.isDisabled()], ['Yes, that one.', false]);

  // Pressed under You, it fails while another session's panel is open.
  await page.route('**/messages', (route) => route.fulfill({ status: 502, json: { error: 'Not confirmed.' } }));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: YOU }).click();
  await (await decide(page, STOPPED)).getByRole('button', { name: 'Continue' }).click();
  await page.keyboard.press('Escape');
  await s.node('Pick a paper').click();
  await page.locator('.held-note.failed').getByText('Not confirmed.').waitFor({ timeout: 20_000 });
  assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
});

test('two pages that answer one decision send once, and the other says why it did not', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  await page.getByRole('button', { name: YOU }).click();
  const second = await another(s);
  await Promise.all([page, second].map(async (one) => (await decide(one, STOPPED)).getByRole('button', { name: 'Continue' }).click()));
  await Promise.all([page, second].map(wentOut));
  assert.equal(s.daemon.requests.length, 1);
  assert.equal(await page.getByText('Your answer to this is on its way.').or(page.getByText('This no longer waits for you.')).count() + await second.getByText('Your answer to this is on its way.').or(second.getByText('This no longer waits for you.')).count(), 1);
  await second.unrouteAll({ behavior: 'ignoreErrors' });
  await second.close();
  assert.deepEqual(s.failures, []);
});

test('Later puts a decision at the end, Dismiss takes it away for good, and with none left it says so', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  const you = page.getByRole('button', { name: YOU });
  await you.click();
  const card = overlay(page).locator('.waiting-card');
  assert.match(await card.innerText(), /Clean up the date helpers/);
  await card.getByRole('button', { name: 'Later' }).click();
  await card.getByRole('heading', { name: ASKS }).waitFor();
  await overlay(page).locator('.decision-lines small', { hasText: 'later' }).waitFor();
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await card.getByRole('heading', { name: STOPPED }).waitFor();
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await overlay(page).getByText('Nothing needs you').waitFor();
  await page.reload();
  await page.getByRole('button', { name: 'You, nothing for you' }).waitFor();
  assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
});

for (const [device, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${device} a stopped session whose folder was removed says so, and can only be put away`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, title = 'Sort the old photos';
    await s.say(s.sides.lead, s.session(title, `${s.dir}/removed`, 95), 'brief', 'Build this change as the plan says.');
    s.db.prepare('UPDATE session_messages SET sent_at = sent_at - ? WHERE body = ?').run(95 * 60_000, 'Build this change as the plan says.');
    await s.openGraph();
    await page.getByRole('button', { name: YOU }).click();
    // One whose folder is there keeps what it had.
    const there = await decide(page, STOPPED);
    for (const name of ['Continue', 'Other answer']) await there.getByRole('button', { name }).waitFor();
    const card = await decide(page, `“${title}” stopped with work left`);
    await card.getByText('The folder this session ran in was removed, so it cannot go on.').waitFor();
    assert.deepEqual((await card.getByRole('button').allInnerTexts()).map((text) => text.split('\n')[0]), ['See session', 'Mark as finished', 'Remind me tomorrow', 'Later', 'Dismiss']);
    assert.deepEqual([await card.getByText('Continue sends').count(), await card.getByRole('textbox').count()], [0, 0]);
    await card.getByRole('button', { name: 'Mark as finished' }).click();
    await wentOut(page);
    await overlay(page).getByText(title).waitFor({ state: 'detached' });
    assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
  });
