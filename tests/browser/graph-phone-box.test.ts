import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Locator, Page } from 'playwright';
import { postStatus } from '../../packages/coding-mailbox/src/message-log.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { PHONE, closed, graphScene, message, overlay, tab } from './graph-scene.ts';

// The message box at the bottom of a phone's panels, and what else is a phone's alone there. The cards' own answers are in
// graph-answers.test.ts, and the messages of an ask in project-ask.test.ts.
const TITLE = 'Show totals per month';
const scene = (t: TestContext, options: object = PHONE, direct = false) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 }); // past what the app keeps of Claude Code's list
  return graphScene(t, options, direct);
};
const box = (page: Page) => overlay(page).locator('.in-panel');
/** Nothing covers the element, and the screen shows it whole. */
const inReach = (element: Locator) => element.evaluate((one) => {
  const { left, top, right, bottom, width, height } = one.getBoundingClientRect();
  return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight && one.contains(document.elementFromPoint(left + width / 2, top + height / 2));
});

test('on a phone Summary, Chat and Workspace have one draft, with its files, and one press sends once', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s, posts: any[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/messages', async (route) => { posts.push(route.request().postData()); await held; await route.fulfill({ json: { ok: true, status: 'sent' } }); });
  await s.openGraph();
  await s.node(TITLE).tap();
  assert.equal(await message(page).getAttribute('placeholder'), 'Message this session');
  await message(page).fill('Show the year first.');
  await box(page).locator('input[type=file]').setInputFiles({ name: 'years.txt', mimeType: 'text/plain', buffer: Buffer.from('2026') });
  await tab(page, 'Chat').tap();
  await overlay(page).getByText('years.txt').waitFor();
  assert.equal(await message(page).inputValue(), 'Show the year first.');
  await message(page).fill('Show the month first.');
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).tap();
  await closed(page);
  await page.getByText('years.txt').waitFor();
  assert.equal(await message(page).inputValue(), 'Show the month first.');
  await message(page).fill('Show the week first.');
  await page.locator('.show-bar').tap();
  await s.show('Graph');
  await s.node(TITLE).tap();
  await box(page).getByText('years.txt').waitFor();
  assert.equal(await message(page).inputValue(), 'Show the week first.');

  await box(page).getByRole('button', { name: 'Send', exact: true }).tap();
  await tab(page, 'Chat').tap();
  assert.equal(await overlay(page).getByRole('button', { name: 'Sending…' }).isDisabled(), true);
  await message(page).press('Enter');
  await tab(page, 'Summary').tap();
  assert.equal(await box(page).getByRole('button', { name: 'Sending…' }).isDisabled(), true);
  await message(page).press('Enter');
  release();
  await box(page).getByRole('button', { name: 'Send', exact: true }).waitFor();
  assert.deepEqual([posts.length, await message(page).inputValue(), await overlay(page).getByText('years.txt').count()], [1, '', 0]);
  await tab(page, 'Chat').tap();
  await overlay(page).locator('.composer-unfold').tap();
  assert.equal(await message(page).inputValue(), '');
  assert.deepEqual(s.failures, []);
});

test('the box stays in reach over a keyboard, and Chat has the whole screen', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  await s.openGraph();
  for (const title of [TITLE, 'Speed up the import', 'Clean up the date helpers']) {
    await page.setViewportSize(PHONE.viewport);
    await s.node(title).tap();
    await message(page).fill('One line\nand a second\nand a third\nand a fourth\nand a fifth');
    for (const [width, height] of [[390, 844], [390, 450], [320, 450], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      const send = box(page).locator('.composer-row .primary'), body = overlay(page).locator('.overlay-body');
      await body.evaluate((element) => { element.scrollTop = 1e6; });
      assert.deepEqual([await inReach(send), await inReach(message(page)), await inReach(overlay(page).getByRole('button', { name: 'Close' }))], [true, true, true], `${title} at ${width} x ${height}`);
      assert.ok((await body.boundingBox())!.height >= 48, `some of the content of ${title} shows at ${width} x ${height}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && scrollY === 0), true);
    }
    await message(page).fill('');
    await overlay(page).getByRole('button', { name: 'Close' }).tap();
    await closed(page);
  }
  await page.setViewportSize(PHONE.viewport);
  await s.node(TITLE).tap();
  await tab(page, 'Chat').tap();
  const whole = (await overlay(page).boundingBox())!;
  assert.deepEqual([whole.x, whole.y, whole.width, whole.height], [0, 0, 390, 844]);
  assert.equal(await page.locator('.graph-view > header').evaluate((element: HTMLElement) => element.inert), true);
  for (const name of ['Open in Workspace', 'Close']) assert.equal(await inReach(overlay(page).getByRole('button', { name })), true);
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await page.locator('.graph-view > header').evaluate((element: HTMLElement) => element.inert), false);
  assert.deepEqual(s.failures, []);
});

test('on a phone a question has one field: its card’s when that names the question, else the box', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length), sent: any[] = [];
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    Object.assign(snapshot.session, { status: 'blocked', prompt: { question: { id: 'q1', text: 'Which colour?', options: [{ label: 'Green' }] } } });
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/messages', (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, status: 'sent' } }); });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { ...answer.forYou, decisions: [...answer.forYou.decisions, { kind: 'form', id: 'q1', requestId: 'q1', session: side, at: Date.now(), says: 'It asks' }] } } }));
  await s.openGraph();
  // The mailbox's question: the answer in its card says which question it is for.
  await s.node('Read the new export format').tap();
  await overlay(page).getByRole('button', { name: 'Other answer' }).tap();
  await overlay(page).getByRole('textbox', { name: 'Your answer' }).waitFor();
  await box(page).getByRole('button', { name: 'Message' }).waitFor();
  assert.equal(await overlay(page).getByRole('textbox').count(), 1);
  await box(page).getByRole('button', { name: 'Message' }).tap();
  assert.equal(await message(page).getAttribute('placeholder'), 'Message this session', 'not an answer');
  await box(page).getByRole('button', { name: 'Hide' }).tap();
  await message(page).waitFor({ state: 'hidden' });
  await overlay(page).getByRole('button', { name: 'Close' }).tap();
  // The session's own question: its next message answers it, with the question's name.
  await s.node('Pick a colour').tap();
  await overlay(page).getByText('Answer in your own words in the message box below.').waitFor();
  assert.deepEqual([await overlay(page).getByRole('textbox').count(), await message(page).getAttribute('placeholder')], [1, 'Or answer in your own words']);
  await overlay(page).locator('.waiting-card').getByText('It asks').waitFor();
  assert.doesNotMatch(await box(page).innerText(), /^0$/m);
  // A message with files answers nothing, and says so.
  await box(page).locator('input[type=file]').setInputFiles({ name: 'blue.txt', mimeType: 'text/plain', buffer: Buffer.from('blue') });
  await box(page).getByText('It does not answer the question.').waitFor();
  await overlay(page).locator('.waiting-card').getByText('It asks').waitFor();
  await box(page).getByRole('button', { name: /^Remove/ }).tap();
  await box(page).getByRole('radio', { name: 'Green' }).check();
  await box(page).getByRole('button', { name: 'Send reply' }).tap();
  for (let tries = 0; tries < 100 && !sent.length; tries++) await page.waitForTimeout(20);
  assert.deepEqual(sent.map(({ text, answerTo }) => [text, answerTo]), [['Green', 'q1']]);
  assert.deepEqual(s.failures, []);
});

test('the lists of the box show whole in a low panel, and a question that comes while the user types takes no field away', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, PHONE, true), { page } = s, side = s.sides.atlas;
  await s.openGraph();
  await s.node('Draw the coast lines').tap(); // no summary, so little stands in its panel
  await message(page).fill('Look at @');
  const list = box(page).locator('.mention-picker');
  await list.waitFor();
  for (const [width, height] of [[390, 844], [390, 450], [320, 450]] as const) {
    await page.setViewportSize({ width, height });
    assert.equal(await inReach(box(page).locator('.composer-row .primary')), true, `Send at ${width} x ${height}`);
    await list.evaluate((element) => element.scrollIntoView({ block: 'nearest' }));
    const [own, panel] = [(await list.boundingBox())!, (await box(page).boundingBox())!];
    assert.ok(own.height > 60 && own.y >= panel.y - 1, `the list at ${width} x ${height}`);
  }
  await page.setViewportSize(PHONE.viewport);
  await message(page).fill('Look at the north');
  await box(page).getByRole('button', { name: /Claude Code/ }).tap();
  assert.equal(await inReach(box(page).locator('.settings-menu')), true);
  await box(page).getByRole('button', { name: /Claude Code/ }).tap();
  await message(page).focus();
  askUser(s.db, side, { question: 'Which coast first?', choices: ['North', 'South'] });
  await overlay(page).locator('.waiting-card').getByRole('heading', { name: 'Which coast first?' }).waitFor();
  await page.keyboard.type(' coast');
  assert.equal(await message(page).inputValue(), 'Look at the north coast');
  assert.deepEqual(s.failures, []);
});

test('a phone whose graph cannot be read keeps its header in use over a reload in Chat', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  await s.openGraph();
  await s.node(TITLE).tap();
  await tab(page, 'Chat').tap();
  await message(page).or(overlay(page).locator('.composer-unfold')).first().waitFor();
  await page.route('**/api/graph', (route) => route.fulfill({ status: 500, json: { error: 'The sessions could not be listed.' } }));
  await page.reload();
  await page.getByText('The sessions could not be listed.').waitFor();
  assert.equal(await page.locator('.graph-view > header').evaluate((element: HTMLElement) => element.inert), false);
  await s.show('Workspace');
  await page.locator('.graph-view').waitFor({ state: 'detached' });
});

test('on a phone the ask card is short, and shows both messages whole before the press', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  postStatus(s.db, s.sides.works, { purpose: 'The import takes minutes.', needsProject: { project: 'ledger', why: 'The import cannot stream while Ledger writes one file.' } });
  await s.openGraph();
  await s.node('Speed up the import').tap();
  const card = overlay(page).locator('.waiting-card'), texts = card.locator('.receives pre');
  await card.getByRole('button', { name: 'Ask ledger' }).waitFor();
  assert.equal(await texts.first().isVisible(), false);
  await card.getByText('Ask ledger lets this session talk to that orchestrator, and lets the orchestrator start one session for it.').waitFor();
  await card.getByText('What the app sends').tap();
  await texts.first().waitFor();
  const [ask, tell] = await texts.allInnerTexts();
  assert.equal(await texts.evaluateAll((all) => all.every((one) => one.scrollHeight <= one.clientHeight + 1 && one.scrollWidth <= one.clientWidth + 1)), true, 'nothing is cut');
  await card.getByRole('button', { name: 'Ask ledger' }).tap();
  for (let tries = 0; tries < 200 && s.daemon.requests.length < 2; tries++) await page.waitForTimeout(50);
  assert.deepEqual(s.daemon.requests.map(({ text }) => text), [ask, tell]);
  assert.deepEqual(s.failures, []);
});

test('on a phone both sessions of a feature get a message from the box, once each', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s, { works, ledgerWorks } = s.sides;
  postStatus(s.db, works, { feature: { name: 'Stream the export', sessions: [ledgerWorks] } });
  postStatus(s.db, ledgerWorks, { feature: { name: 'Stream the export', sessions: [works] } });
  await s.openGraph();
  await s.node('Speed up the import').tap();
  await overlay(page).getByRole('button', { name: /^Part of a shared feature/ }).tap();
  const both = box(page).getByRole('textbox', { name: 'Message both sessions' });
  await both.fill('Use names, not numbers.');
  await box(page).getByText('To both sessions').waitFor();
  assert.equal(await inReach(box(page).getByRole('button', { name: 'Send' })), true);
  await box(page).getByRole('button', { name: 'Send' }).tap();
  for (const name of ['Speed up the import', 'Publish the export schema']) await box(page).locator('li', { hasText: name }).getByText(/^(Sent|Queued)$/).waitFor();
  assert.deepEqual(s.daemon.requests.map(({ text }) => text), ['Use names, not numbers.', 'Use names, not numbers.']);
  await box(page).getByRole('button', { name: 'Write another message' }).tap();
  assert.equal(await both.inputValue(), '');
  assert.deepEqual(s.failures, []);
});

test('on a phone the assistant is asked from You, and its chat opens for the answer', { timeout: 60_000 }, async (t) => {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, PHONE, true), { page } = s, part = overlay(page).locator('.assistant'), sent: any[] = [];
  s.sealed.set({ reply: JSON.stringify({ check: '{check}', recap: 'One session asks.', items: [] }) });
  await page.route('**/messages', (route) => { sent.push([new URL(route.request().url()).pathname, route.request().postDataJSON().text]); return route.fulfill({ json: { ok: true, status: 'sent' } }); });
  await s.openGraph();
  await page.getByRole('button', { name: /^You/ }).tap();
  await part.getByRole('button', { name: 'Codex' }).tap();
  assert.equal(await box(page).count(), 0, 'nobody to ask yet');
  await part.getByRole('button', { name: 'Turn on' }).tap();
  await part.getByText('Its first check comes within a minute.').waitFor();
  await s.check();
  await s.check();
  await box(page).getByText('Assistant, reads only').waitFor();
  const { session } = await (await s.request('/api/assistant')).json();
  assert.equal(await message(page).getAttribute('placeholder'), 'Ask what is going on');
  assert.deepEqual([await box(page).getByRole('button', { name: 'Attach' }).count(), await box(page).getByRole('button', { name: 'Ask a project' }).count()], [0, 0]);
  await message(page).fill('What is going on?');
  await box(page).getByRole('button', { name: 'Send', exact: true }).tap();
  await overlay(page).getByRole('heading', { name: 'Assistant' }).waitFor();
  await tab(page, 'Chat').waitFor();
  assert.deepEqual(sent, [[`/api/conversations/codex/${session.id}/messages`, 'What is going on?']]);
  assert.deepEqual(s.failures, []);
});

for (const [size, options] of [['a computer', { viewport: { width: 1440, height: 900 } }], ['a phone', PHONE]] as const)
  test(`on ${size} the panel says once when the summary was written, and has the box ${size === 'a phone' ? 'on every session' : 'only in Chat'}`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, options), { page } = s, phone = size === 'a phone';
    await s.openGraph();
    await s.node(TITLE).click();
    const line = overlay(page).locator('.overlay-about');
    await overlay(page).getByText(phone ? /summary written just now/ : /^Written just now$/).waitFor();
    assert.deepEqual([await overlay(page).getByText(/written/i).count(), /summary written/.test(await line.innerText()), await box(page).count()], [1, phone, phone ? 1 : 0]);
    await s.node('Draw the coast lines').evaluate((node: HTMLElement) => node.click()); // it has written none
    await overlay(page).getByRole('heading', { name: 'Draw the coast lines' }).waitFor();
    assert.equal(/written/.test(await line.innerText()), false);
    assert.deepEqual(s.failures, []);
  });
