import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { postStatus } from '../../packages/coding-mailbox/src/message-log.ts';
import { claudeAgents } from '../fixture.ts';
import { decide, graphScene, message, overlay, PHONE, tab, wentOut } from './graph-scene.ts';

const TITLE = 'Speed up the import', why = 'The import cannot stream while Ledger writes one file.';
const MAILBOX = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";
const REFUSED = { ok: false, error: 'not now', code: 'EBUSY' };
const you = (page: Page) => page.getByRole('button', { name: /^You, / });

/** The scene with a session of Repo that needs `project`, and what the stand-in daemon was given. */
async function needing(t: TestContext, project = 'ledger', options?: BrowserContextOptions) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t, options), { works, other } = s.sides, id = (side: string) => side.split(':')[1]!;
  const need = (needsProject?: { project: string; why: string }) => postStatus(s.db, works, { purpose: 'The import takes minutes.', now: 'Measuring the import', ...(needsProject ? { needsProject } : {}) });
  need({ project, why });
  const card = overlay(s.page).locator('.waiting-card').filter({ hasText: TITLE });
  return { ...s, need, card, press: (name: string) => card.getByRole('button', { name, exact: true }).click(),
    /** Presses what sends, and waits until it went. */
    sends: async (name: string) => { await card.getByRole('button', { name, exact: true }).click(); await wentOut(s.page); },
    openYou: async () => { await s.openGraph(); await you(s.page).click(); await decide(s.page, TITLE); },
    sent: () => s.daemon.requests.map(({ text, short }) => [short, text]),
    posts: () => { const posts: string[] = []; s.page.on('request', (request) => { if (request.method() === 'POST' && !/events|activity/.test(request.url())) posts.push(new URL(request.url()).pathname); }); return posts; },
    ask: [id(other).slice(0, 8), `I approve one change session in ledger for this request from a session in Repo:

> ${why}

This approves starting that one session and nothing else: no merge, push, deploy or permission mode. Work out the details with the asking session.

@${TITLE} = ${works} · Repo
${MAILBOX}`],
    tell: [id(works).slice(0, 8), `I asked the orchestrator of ledger to start one change session for this request:

> ${why}

Work out the details with that orchestrator. If your status has needsProject for this, take it out.

@ledger orchestrator = ${other} · ledger
${MAILBOX}`],
    keep: [id(works).slice(0, 8), 'Keep this change in Repo. Do not ask ledger for a change. Take needsProject out of your status and go on in Repo.'] };
}

/** Waits until that many messages went: the message box's card closes once the first arrived. */
async function went(s: { page: Page; sent: () => unknown[] }, count: number) {
  for (let tries = 0; s.sent().length < count && tries < 100; tries++) await s.page.waitForTimeout(50);
  assert.equal(s.sent().length, count);
}
/** A second screen on the same app. */
async function another(s: { page: Page; local: string }) {
  const second = await s.page.context().browser()!.newPage();
  await second.route('https://coding.example.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: s.local + url.pathname + url.search }) });
  });
  return second;
}

test('Ask tells the orchestrator and then the session, word for word as the card shows, and nothing goes without the press', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), { page, card } = s, posts = s.posts();
  await s.openYou();
  const shown = await card.locator('.receives pre').allInnerTexts();
  assert.deepEqual(shown, [s.ask[1], s.tell[1], s.keep[1]]);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await you(page).click();
  await decide(page, TITLE);
  assert.deepEqual([posts, s.sent()], [[], []]);
  await s.sends('Ask ledger');
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(s.sent(), [s.ask, s.tell]);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await you(page).click();
  await overlay(page).locator('.waiting-card').first().waitFor();
  assert.equal(await card.count(), 0);
  assert.deepEqual([s.sent().length, s.failures], [2, []]);
});

test('Keep it sends the session its one message, and the card also leaves with the need', { timeout: 60_000 }, async (t) => {
  const s = await needing(t);
  await s.openYou();
  await s.sends('Keep it in Repo');
  await s.card.waitFor({ state: 'detached' });
  assert.deepEqual(s.sent(), [s.keep]);
  s.need({ project: 'ledger', why: 'Another reason.' });
  await s.page.reload();
  await s.page.locator('.graph-canvas').waitFor();
  await you(s.page).click();
  await decide(s.page, TITLE);
  await s.card.getByText('Another reason.').first().waitFor();
  s.need();
  await s.page.reload();
  await s.page.locator('.graph-canvas').waitFor();
  await you(s.page).click();
  await overlay(s.page).locator('.waiting-card').first().waitFor();
  assert.deepEqual([await s.card.count(), s.sent().length, s.failures], [0, 1, []]);
});

test('when the first message fails the second is not sent, and when only the second fails it alone goes again, also after a reload', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), { page, card } = s;
  s.daemon.answer(REFUSED);
  await s.openYou();
  await s.sends('Ask ledger');
  await decide(page, TITLE);
  await card.getByText(`ledger’s orchestrator was not asked, and ${TITLE} was not told.`).waitFor();
  assert.deepEqual(s.sent(), [s.ask]);
  s.daemon.answer({ ok: true, op: 'reply' }, REFUSED);
  await page.waitForTimeout(1_100); // the buttons that came take no click for a second
  await s.sends('Ask ledger');
  await decide(page, TITLE);
  await card.getByText(`ledger’s orchestrator has your request, but ${TITLE} was not told.`).waitFor();
  assert.deepEqual(s.sent(), [s.ask, s.ask, s.tell]);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await you(page).click();
  await decide(page, TITLE);
  await card.getByText('but Speed up the import was not told.').waitFor();
  assert.equal(await card.getByRole('button', { name: 'Ask ledger' }).count(), 0);
  s.daemon.answer({ ok: true, op: 'reply' });
  await page.waitForTimeout(1_100);
  await s.sends('Send it again');
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([s.sent(), s.failures], [[s.ask, s.ask, s.tell, s.tell], []]);
});

test('a message of unknown outcome is said to be so, and goes no second time by itself', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), { page, card } = s;
  s.daemon.answer(null);
  await s.openYou();
  await s.sends('Ask ledger');
  await decide(page, TITLE);
  await card.getByText('Nobody can say whether the message to ledger’s orchestrator arrived.').waitFor();
  assert.equal(await card.getByRole('button', { name: 'Ask ledger' }).count(), 0);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await you(page).click();
  await decide(page, TITLE);
  s.daemon.answer({ ok: true, op: 'reply' });
  await page.waitForTimeout(1_100);
  await s.press('It arrived');
  await card.getByText('Speed up the import does not know yet.').waitFor();
  assert.deepEqual(s.sent(), [s.ask]);
  await page.waitForTimeout(1_100);
  await s.sends('Tell this session');
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([s.sent(), s.failures], [[s.ask, s.tell], []]);
});

test('two screens that press at once ask once', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), second = await another(s);
  await s.openYou();
  await second.goto(s.page.url());
  await second.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await second.locator('.graph-canvas').waitFor();
  await you(second).click();
  const there = (await decide(second, TITLE)).getByRole('button', { name: 'Ask ledger' });
  await there.waitFor();
  await Promise.all([s.press('Ask ledger'), there.click()]);
  await Promise.all([s.page, second].map(wentOut));
  await s.card.waitFor({ state: 'detached' });
  await second.unrouteAll({ behavior: 'ignoreErrors' });
  await second.close();
  assert.deepEqual([s.sent(), s.failures], [[s.ask, s.tell], []]);
});

test('a sleeping orchestrator is woken by the message', { timeout: 60_000 }, async (t) => {
  const s = await needing(t, 'harbor'), folder = join(s.dir, 'harbor');
  mkdirSync(folder);
  const side = s.session('Harbor orchestrator', folder, 30), lead = side.split(':')[1]!; // no process runs it
  s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(folder, side);
  await s.openYou();
  await s.card.waitFor();
  const words = await s.card.locator('.receives pre').allInnerTexts();
  claudeAgents.ran();
  await s.sends('Ask harbor');
  await s.card.waitFor({ state: 'detached' });
  assert.deepEqual([await s.card.locator('.error').allInnerTexts(), s.sent().map(([, text]) => text)], [[], words.slice(0, 2)]);
  assert.deepEqual(claudeAgents.ran().map(({ args }) => args.includes('--resume') && args.includes(lead)), [true]);
});

for (const [project, says, start] of [['atlas', 'atlas has no orchestrator to ask.', true], ['nowhere', 'The app knows no project called “nowhere”', false], ['repo', '“repo” is this session’s own project', false]] as const)
  test(`a session that needs ${project} cannot ask it, and the card says why`, { timeout: 60_000 }, async (t) => {
    const s = await needing(t, project);
    if (project === 'atlas') s.db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES ('/srv/example/atlas', NULL, 1)").run();
    const posts = s.posts();
    await s.openYou();
    await s.card.getByText(says).waitFor();
    assert.equal(await s.card.getByRole('button', { name: /^Ask/ }).count(), 0);
    assert.equal(await s.card.getByRole('button', { name: 'Start orchestrator' }).count(), start ? 1 : 0);
    if (start) {
      await s.press('Start orchestrator');
      await overlay(s.page).getByRole('heading', { name: 'atlas' }).waitFor();
    }
    assert.deepEqual([posts, s.sent(), s.failures], [[], [], []]);
  });

test('Ask a project in the message box asks with what was typed, then tells the session', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), { page } = s;
  s.need();
  await s.openGraph();
  await s.node(TITLE).click();
  await tab(page, 'Chat').click();
  await message(page).fill('Publish the schema\nas its own file.');
  await page.getByRole('button', { name: 'Ask a project' }).click();
  const group = page.getByRole('group', { name: 'Ask a project' });
  assert.equal(await group.getByRole('button', { name: 'Repo', exact: true }).count(), 0);
  await group.getByRole('button', { name: 'ledger', exact: true }).click();
  const texts = await group.locator('.receives pre').allInnerTexts();
  assert.equal(texts.length, 2);
  assert.match(texts[0]!, /\n> Publish the schema\n> as its own file\.\n/);
  assert.equal(s.sent().length, 0);
  await group.getByRole('button', { name: 'Ask ledger' }).click();
  await went(s, 2);
  await group.locator('.waiting-card').waitFor({ state: 'detached' });
  assert.deepEqual(s.sent().map(([, text]) => text), texts);
  assert.equal(await message(page).inputValue(), '');
  // A refused one that is dismissed leaves nothing to press; one that goes at the second try takes the words along.
  s.daemon.answer(REFUSED);
  await message(page).fill('Rename the field.');
  const choose = () => group.getByRole('button', { name: 'ledger', exact: true }).click(), ask = group.getByRole('button', { name: 'Ask ledger' });
  for (const end of ['Dismiss', 'Ask ledger']) {
    await choose();
    await ask.click();
    await group.getByText('was not asked').waitFor();
    if (end === 'Ask ledger') s.daemon.answer({ ok: true, op: 'reply' });
    await group.getByRole('button', { name: end }).click();
    await group.locator('.waiting-card').waitFor({ state: 'detached' });
    assert.equal(await message(page).inputValue(), end === 'Dismiss' ? 'Rename the field.' : '');
  }
  await went(s, 6);
  // One on its way moves on in the open panel.
  await message(page).fill('Once more.');
  let asked = 0;
  await page.route('**/asks', async (route) => {
    const answer = await route.fetch({ url: s.local + new URL(route.request().url()).pathname }), body = await answer.json();
    if (route.request().method() === 'GET' && body.asks.length && asked++ < 1) body.asks = body.asks.map((one: object) => ({ ...one, step: 'ask', how: 'queued', offers: [] }));
    await route.fulfill({ response: answer, json: body });
  });
  s.daemon.answer({ ok: true, op: 'reply' }, REFUSED);
  await choose();
  await ask.click();
  await group.getByRole('button', { name: 'Send it again' }).waitFor();
  assert.ok(asked > 1);
  assert.deepEqual(s.failures, []);
});

test('on a phone the card fits the screen and asks', { timeout: 60_000 }, async (t) => {
  const s = await needing(t, 'ledger', PHONE);
  await s.openYou();
  const box = (await s.card.boundingBox())!;
  assert.ok(box.x >= 0 && box.x + box.width <= 390);
  for (const button of await s.card.locator('.actions button:visible').all()) assert.ok((await button.boundingBox())!.height >= 40);
  await s.sends('Ask ledger');
  await s.card.waitFor({ state: 'detached' });
  assert.deepEqual([s.sent(), s.failures], [[s.ask, s.tell], []]);
});

test('what was typed leaves the message box once the orchestrator has it, also when the box did not show, and never goes again from another screen', { timeout: 60_000 }, async (t) => {
  const s = await needing(t), { page } = s, group = (on: Page) => on.getByRole('group', { name: 'Ask a project' });
  s.need();
  const type = async (on: Page, text: string) => {
    await message(on).fill(text);
    if (!await group(on).count()) await on.getByRole('button', { name: 'Ask a project' }).click();
    await group(on).getByRole('button', { name: 'ledger', exact: true }).click();
  };
  const chat = async (on: Page) => { await on.locator('.graph-canvas').waitFor(); await overlay(on).count() || await s.node(TITLE).click(); await tab(on, 'Chat').click(); };
  await s.openGraph();
  await s.node(TITLE).click();
  await tab(page, 'Chat').click();
  await type(page, 'Publish the schema.');
  const other = await another(s);
  other.setDefaultTimeout(5_000);
  await other.goto(page.url());
  await other.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await other.locator('.graph .node', { hasText: TITLE }).click();
  await tab(other, 'Chat').click();
  await type(other, 'Publish the schema.');
  // The panel shows Summary when the answer comes.
  let go = () => {};
  const held = new Promise<void>((done) => { go = done; });
  await page.route(new RegExp(`${s.sides.works.split(':')[1]}/messages$`), async (route) => { await held; await route.fallback(); });
  await group(page).getByRole('button', { name: 'Ask ledger' }).click();
  await tab(page, 'Summary').click();
  await page.waitForFunction(() => !Object.keys(localStorage).some((key) => key.startsWith('coding.draft:') && localStorage.getItem(key)!.includes('Publish the schema.')));
  assert.equal(s.sent().length, 1, 'gone although the second message is still out');
  await chat(page);
  assert.equal(await message(page).inputValue(), '');
  go();
  await went(s, 2);
  await group(other).getByRole('button', { name: 'Ask ledger' }).click();
  await group(other).getByText(/You asked ledger in these words .* Nothing was sent\. You can ask in other words\./).waitFor();
  await group(other).getByText(/You already asked ledger for this session/).waitFor();
  assert.equal(s.sent().length, 2);
  await other.close();
  // One that names a session, whose reference goes along.
  await message(page).fill('');
  await message(page).pressSequentially('Work with @coast');
  await page.getByRole('option', { name: /Draw the coast lines/ }).click();
  await page.getByRole('button', { name: 'Ask a project' }).click();
  await group(page).getByRole('button', { name: 'ledger', exact: true }).click();
  await group(page).getByRole('button', { name: 'Ask ledger' }).click();
  await went(s, 4);
  await group(page).locator('.waiting-card').waitFor({ state: 'detached' });
  assert.equal(await message(page).inputValue(), '');
  assert.ok(s.sent()[2]![1]!.includes(`> @Draw the coast lines = ${s.sides.atlas}`));
  // One that waits in the orchestrator's queue is not there yet, so its words stay.
  await page.route(/\/messages$/, (route) => route.fulfill({ json: { status: 'queued', ask: { step: 'ask', how: 'queued', rev: 2 } } }), { times: 1 });
  await type(page, 'Publish the keys.');
  const answered = page.waitForResponse((response) => response.url().endsWith('/asks'));
  await group(page).getByRole('button', { name: 'Ask ledger' }).click();
  await answered;
  assert.equal(await message(page).inputValue(), 'Publish the keys.');
  // One of unknown outcome, settled on the card under You.
  s.daemon.answer(null);
  await type(page, 'Publish the index.');
  await group(page).getByRole('button', { name: 'Ask ledger' }).click();
  await group(page).getByRole('button', { name: 'It arrived' }).waitFor();
  assert.equal(await message(page).inputValue(), 'Publish the index.');
  await page.keyboard.press('Escape');
  await you(page).click();
  await decide(page, TITLE);
  await s.card.getByRole('button', { name: 'It arrived' }).waitFor();
  await page.waitForTimeout(1_100); // the buttons that came take no click for a second
  await s.press('It arrived');
  await s.card.getByRole('button', { name: 'Tell this session' }).waitFor();
  await page.keyboard.press('Escape');
  await chat(page);
  assert.equal(await message(page).inputValue(), '');
  assert.deepEqual(s.failures, []);
});
