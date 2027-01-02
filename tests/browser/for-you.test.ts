import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { postStatus } from '../../packages/coding-mailbox/src/message-log.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { ORIGIN, PHONE, decide, graphScene, overlay, wentOut } from './graph-scene.ts';
import { said, transcript } from '../fixture.ts';
import { answerFrom } from './served-page.ts';

// For you: one decision open, the seconds in which a press can be undone, and what never sends.
const YOU = /^You, /, STOPPED = 'Clean up the date helpers', ASKS = 'Should a file without', AGAIN = 'Ask the orchestrator again';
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
  page.on('request', (request) => { if (request.method() === 'POST' && /messages|approvals|ask-again/.test(request.url())) posts.push(request.url()); });
  await s.openGraph();
  const you = page.getByRole('button', { name: YOU });
  await you.click();
  const hide = (hidden: boolean) => page.evaluate((hidden) => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
  const card = await decide(page, ASKS);
  await card.getByRole('button', { name: 'No, refuse it' }).click();
  await held(page).waitFor();
  await hide(true);
  await hide(false);
  await card.getByText('This was not sent, because you left the page').waitFor();
  await page.waitForTimeout(SECONDS);
  assert.equal(posts.length, 0);

  await card.getByRole('button', { name: 'No, refuse it' }).click();
  await held(page).waitFor();
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await page.waitForTimeout(SECONDS);
  if (!await overlay(page).count()) await you.click();
  await decide(page, ASKS);
  const second = await another(s);
  second.on('request', (request) => { if (request.method() === 'POST' && /messages|approvals|ask-again/.test(request.url())) posts.push(request.url()); });
  await (await decide(second, STOPPED)).getByRole('button', { name: AGAIN }).click();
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
  await page.route('**/ask-again', (route) => route.fulfill({ status: 502, json: { error: 'Not confirmed.' } }));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: YOU }).click();
  await (await decide(page, STOPPED)).getByRole('button', { name: AGAIN }).click();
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
  await Promise.all([page, second].map(async (one) => (await decide(one, ASKS)).getByRole('button', { name: 'No, refuse it' }).click()));
  await Promise.all([page, second].map(wentOut));
  assert.equal(s.daemon.requests.length, 1);
  assert.equal(await page.getByText('Your answer to this is on its way.').or(page.getByText(/This no longer waits for you|already answered or dismissed/)).count() + await second.getByText('Your answer to this is on its way.').or(second.getByText(/This no longer waits for you|already answered or dismissed/)).count(), 1);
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
  await card.getByText(STOPPED).first().waitFor();
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await overlay(page).getByText('Nothing needs you').waitFor();
  await page.reload();
  await page.getByRole('button', { name: 'You, nothing for you' }).waitFor();
  assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
});

for (const [device, options] of [['a computer', undefined], ['a phone', PHONE]] as const) {
  test(`on ${device} one card has all quiet sessions of a project, each to open or finish, and the orchestrator can be asked again`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options, false, { quiet: { titles: [STOPPED, 'Sort the old photos'] } }), { page } = s, title = 'Sort the old photos';
    // The second one's folder was removed, which changes nothing here.
    await s.say(s.sides.lead, s.session(title, `${s.dir}/repo`, 200), 'brief', 'Sort them.');
    s.db.prepare('UPDATE session_messages SET sent_at = sent_at - ? WHERE body = ?').run(200 * 60_000, 'Sort them.');
    await s.openGraph();
    await page.getByRole('button', { name: 'You, 2 for you' }).click();
    const card = await decide(page, '2 sessions are quiet, and the orchestrator did not answer'), rows = card.locator('.quiet-sessions li');
    assert.deepEqual(await rows.locator('strong').allInnerTexts(), [title, STOPPED], 'the longest quiet first');
    await rows.nth(1).getByText('Left: Move the callers, Delete the copies').waitFor();
    assert.deepEqual((await card.getByRole('button').allInnerTexts()).map((text) => text.split('\n')[0]), ['Open', 'Mark as finished', 'Open', 'Mark as finished', AGAIN, 'Later', 'Dismiss']);
    assert.equal(await card.getByRole('textbox').count(), 0);
    if (options) for (const button of await rows.getByRole('button').all()) assert.ok((await button.boundingBox())!.height >= 40);
    await rows.nth(0).getByRole('button', { name: 'Mark as finished' }).click();
    await rows.nth(1).waitFor({ state: 'detached' });
    await overlay(page).getByRole('heading', { name: '“Clean up the date helpers” is quiet' }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.finished-note').getByRole('button', { name: 'Undo' }).waitFor();
    await page.getByRole('button', { name: YOU }).click();
    await (await decide(page, STOPPED)).getByRole('button', { name: AGAIN }).click();
    await held(page).getByText('Going to Repo orchestrator').waitFor();
    await wentOut(page);
    await overlay(page).locator('.decision-lines button, .waiting-card h4').filter({ hasText: 'is quiet' }).waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    assert.deepEqual([s.daemon.requests, s.failures], [[], []], 'its orchestrator works, so the question waits');
  });
  test(`on ${device} a session that was asked about shows that and needs nobody`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options, false, { quiet: { ago: 50 } }), { page } = s;
    await s.openGraph();
    await page.getByRole('button', { name: 'You, 1 for you' }).waitFor();
    await s.node(STOPPED).getByText(/^Quiet for \dh, orchestrator asked$/).waitFor();
    await s.node(STOPPED).click();
    await overlay(page).getByText(/^Only if it has not answered by /).waitFor();
    await overlay(page).getByText('Move the callers, Delete the copies').waitFor();
    await overlay(page).getByText('What the app sent').click();
    await overlay(page).getByText(/^These sessions of your project are quiet with work open/).waitFor();
    assert.equal(await overlay(page).locator('.waiting-card').count(), 0);
    assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
  });
  test(`on ${device} a session that was cut off in a project without an orchestrator has a card at once`, { timeout: 60_000 }, async (t) => {
    const title = 'Name the lakes', atlas = '/srv/example/atlas', folder = `${atlas}/.claude/worktrees/lakes`, s = await graphScene(t, options, false, { quiet: { project: atlas, titles: [title], ago: 1, asked: false } }), { page } = s;
    const side = s.session(title, folder, 40), timestamp = new Date(Date.now() - 40 * 60_000).toISOString();
    transcript(s.dir, 'claude', side.split(':')[1]!, [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, said('u1', 1, 'user', 'Look at this.'),
      said('a1', 2, 'assistant', [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'ls' } }])].map((line) => ({ ...line, ...('timestamp' in line ? { timestamp } : {}), cwd: folder })), Date.now() - 40 * 60_000);
    postStatus(s.db, side, { purpose: 'Every lake has its name.', next: ['Name the last three'] });
    s.db.prepare('UPDATE session_statuses SET updated_at = updated_at - ? WHERE session = ?').run(40 * 60_000, side);
    await s.openGraph();
    await s.node(title).getByText(/^Cut off \d+m ago$/).waitFor();
    await page.getByRole('button', { name: YOU }).click();
    const card = await decide(page, `“${title}” was cut off`);
    assert.deepEqual((await card.getByRole('button').allInnerTexts()).map((text) => text.split('\n')[0]), ['Open', 'Mark as finished', 'Later', 'Dismiss']);
    await card.getByRole('button', { name: 'Open', exact: true }).click();
    await overlay(page).getByRole('heading', { name: title, exact: true }).waitFor();
    assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
  });
}
