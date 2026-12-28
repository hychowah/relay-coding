import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseWorkspace } from '../fixture.ts';
import { PHONE, graphScene, message, overlay, tab } from './graph-scene.ts';

// The cards that answer, and the one draft they share with Chat and Workspace. The rest of the graph is in graph.test.ts.
const long = 'Should the importer keep every line of a file that names no version, although some of those files were written by the first release and would then be read with the wrong column order and without their totals?';

test('a long question and bold text show whole in the panel', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  const id = s.session('Name the parts', '/srv/example/atlas', 5, 'busy', `Done. **${long}** Tell me.`).slice('claude:'.length);
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    Object.assign(snapshot.session, { status: 'blocked', prompt: { question: { id: 'q1', text: long, options: [{ label: 'Keep them' }] } } });
    await route.fulfill({ json: snapshot });
  });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, waiting: [...answer.waiting, { kind: 'request', session: `claude:${id}`, at: Date.now() }] } }));
  await s.openGraph();
  await s.node('Name the parts').click();
  const whole = (text: string) => overlay(page).locator('strong', { hasText: text }).evaluate((element: HTMLElement) => {
    const range = document.createRange(), box = element.closest('.overlay')!.getBoundingClientRect();
    range.selectNodeContents(element);
    const own = range.getBoundingClientRect();
    return getComputedStyle(element).whiteSpace !== 'nowrap' && element.scrollWidth <= Math.max(element.clientWidth, element.offsetWidth) && own.right <= box.right && own.height > 30;
  });
  await overlay(page).getByRole('radio', { name: 'Keep them' }).waitFor();
  assert.equal(await whole(long), true, 'the question on its card');
  await tab(page, 'Chat').click();
  await overlay(page).locator('.agent strong', { hasText: long }).waitFor();
  assert.equal(await overlay(page).locator('.agent strong', { hasText: long }).evaluate((element) => getComputedStyle(element).display), 'inline');
  assert.deepEqual(s.failures, []);
});

test('an answer to the session’s own words is the conversation’s one draft, in Summary, Chat and Workspace', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 18_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, sent: any[] = [];
  s.session('Pick a colour', '/srv/example/atlas', 5, 'asks', 'Which one do you want?');
  await page.route('**/messages', (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 502, json: { error: 'Not confirmed. Check the conversation.' } }); });
  await s.openGraph();
  await s.node('Pick a colour').click();
  const card = overlay(page).locator('.waiting-card'), send = card.getByRole('button', { name: 'Send answer' });
  await card.getByRole('textbox').fill('The green one.');
  await send.click();
  await card.getByText('Not confirmed.').waitFor();
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'The green one.');
  await overlay(page).getByText('Not confirmed.').waitFor();
  // Either place retries the same send.
  await overlay(page).getByRole('button', { name: 'Send', exact: true }).click();
  for (let tries = 0; tries < 100 && sent.length < 2; tries++) await page.waitForTimeout(20);
  assert.deepEqual(sent[1], sent[0]);
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).click();
  assert.equal(await message(page).inputValue(), 'The green one.');
  await message(page).fill('The blue one.');
  await s.show('Graph');
  await s.node('Pick a colour').click();
  assert.equal(await card.getByRole('textbox').inputValue(), 'The blue one.');
  // Files are only in the message box, so an answer that has some is finished there.
  await tab(page, 'Chat').click();
  await overlay(page).locator('input[type=file]').setInputFiles({ name: 'blue.txt', mimeType: 'text/plain', buffer: Buffer.from('blue') });
  await overlay(page).getByText('blue.txt').waitFor();
  await tab(page, 'Summary').click();
  await card.getByText('has files. Finish it in Chat.').waitFor();
  await card.getByRole('button', { name: 'Open Chat' }).click();
  await overlay(page).getByText('blue.txt').waitFor();
  assert.equal(await message(page).inputValue(), 'The blue one.');
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('words from before a question do not answer it until edited, and a message that names a session is finished in Chat', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length);
  let asks = false;
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    if (asks) Object.assign(snapshot.session, { status: 'blocked', prompt: { question: { id: 'q1', text: 'Which colour?', options: [{ label: 'Green' }] } } });
    await route.fulfill({ json: snapshot });
  });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, waiting: [{ kind: 'request', session: side, at: Date.now() }] } }));
  await s.openGraph();
  await s.node('Pick a colour').click();
  await tab(page, 'Chat').click();
  await message(page).fill('Also tidy the names');
  asks = true;
  await tab(page, 'Summary').click();
  const card = overlay(page).locator('.waiting-card'), send = card.getByRole('button', { name: 'Send answer' });
  await card.getByText('your unsent message from before the question').waitFor();
  assert.deepEqual([await card.getByRole('textbox').inputValue(), await send.isDisabled()], ['Also tidy the names', true]);
  await card.getByRole('radio', { name: 'Green' }).check();
  assert.deepEqual([await card.getByRole('textbox').inputValue(), await send.isDisabled()], ['Green', false]);

  await page.evaluate((path) => localStorage.setItem(`coding.mentions:${path}`, JSON.stringify({ at: Date.now(), list: [{ token: '@Import', agent: 'claude', id: 'x', workspace: 'Repo', branch: 'main' }] })),
    `/api/conversations/claude/${id}`);
  await card.getByRole('textbox').fill('As in @Import');
  await card.getByText('has mentions of other sessions. Finish it in Chat.').waitFor();
  assert.equal(await send.count(), 0);
  await card.getByRole('button', { name: 'Open Chat' }).click();
  assert.equal(await message(page).inputValue(), 'As in @Import');
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('grouped answers behave in Workspace as in the graph: kept when left, with their send’s error, until they are sent', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, sent: any[] = [];
  const id = s.sides.waits.slice('claude:'.length);
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    Object.assign(snapshot.session, { status: 'blocked', prompt: { group: { id: 'group-1', questions: [{ id: 'one', text: 'Which first name?', options: [] }, { id: 'two', text: 'Which last name?', options: [] }] } } });
    await route.fulfill({ json: snapshot });
  });
  let release!: () => void, held = new Promise<void>((done) => { release = done; }), ok = false;
  await page.route('**/messages', async (route) => {
    sent.push(route.request().postDataJSON());
    await held;
    await (ok ? route.fulfill({ json: { status: 'sent' } }) : route.abort());
  });
  await s.open();
  await chooseWorkspace(page, 'Repo');
  const open = (title: string) => page.locator('.session-row .session').filter({ hasText: title }).click();
  await page.getByRole('button', { name: /^Sessions \d/ }).click();
  await open('Show totals per month');
  const field = (name: string) => page.getByRole('textbox', { name: `Your answer to Which ${name} name?` });
  await field('first').fill('Left');
  await field('last').fill('Right');
  await page.getByRole('button', { name: 'Send answers' }).click();
  for (let tries = 0; tries < 100 && !sent.length; tries++) await page.waitForTimeout(20);
  await open('Speed up the import');
  await page.locator('.session-heading').getByText('Speed up the import').waitFor();
  await open('Show totals per month');
  await page.getByRole('button', { name: 'Sending…' }).waitFor(); // still out, so it cannot go twice
  release();
  await page.getByText('The send could not be confirmed.').waitFor();
  assert.deepEqual([await field('first').inputValue(), await field('last').inputValue()], ['Left', 'Right']);
  held = new Promise((done) => { release = done; });
  ok = true;
  await page.getByRole('button', { name: 'Send answers' }).click();
  for (let tries = 0; tries < 100 && sent.length < 2; tries++) await page.waitForTimeout(20);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(sent[0].text, '1. Which first name?\nLeft\n\n2. Which last name?\nRight');
  await open('Speed up the import');
  await page.locator('.session-heading').getByText('Speed up the import').waitFor();
  release();
  await page.waitForTimeout(100);
  await open('Show totals per month');
  // Sent, and the prompt is still there: a form opened again starts empty, as it always did in Workspace.
  await field('first').waitFor();
  assert.deepEqual([await field('first').inputValue(), await field('last').inputValue(), await page.getByText('could not be confirmed').count()], ['', '', 0]);
  assert.deepEqual(s.failures, []);
});

test('after a card leaves, the one that moves up takes no click for a second', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, choices: string[] = [];
  s.session('Pick a colour', '/srv/example/atlas', 4, 'asks', 'Which one do you want?');
  await page.route('**/not-waiting', (route) => { choices.push(route.request().url()); return route.fulfill({ json: {} }); });
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const cards = overlay(page).locator('.waiting-card'), skip = cards.filter({ hasText: 'Pick a colour' }).getByRole('button', { name: 'Not waiting' });
  await skip.waitFor();
  // The first card's question is dismissed, and a second click lands just as the next card moves up.
  const pressed = page.evaluate(() => new Promise<string>((done) => {
    const list = document.querySelector('.waiting-list')!;
    new MutationObserver((_, observer) => {
      if (list.textContent!.includes('Should a file without')) return;
      observer.disconnect();
      const button = [...list.querySelectorAll('button')].find((button) => button.textContent === 'Not waiting')!, { x, y, width, height } = button.getBoundingClientRect();
      done(document.elementFromPoint(x + width / 2, y + height / 2) === button ? 'live' : 'quiet');
    }).observe(list, { childList: true, subtree: true });
  }));
  await cards.filter({ hasText: 'Should a file without' }).getByRole('button', { name: 'Dismiss' }).click();
  assert.equal(await pressed, 'quiet');
  assert.deepEqual(choices, []);
  await skip.click(); // waits until the second is over
  assert.equal(choices.length, 1);
  assert.deepEqual(s.failures, []);
});

test('a follow-up under an approval waits when it moves up, shows the newest error, and stays open to a dismissal after a reply', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 36_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 4, 'busy', 'Two things.'), id = side.slice('claude:'.length);
  let approval = true;
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    snapshot.blocks.push(...approval ? [{ kind: 'step', id: 'run', at: 1, title: 'Run', detail: 'make', state: 'pending', approval: { requestId: 'a', state: 'pending', asks: 'make' } }] : [],
      { kind: 'step', id: 'ask', at: 1, title: 'Question', state: 'pending', approval: { requestId: 'q', state: 'pending', followUp: { id: 'q', text: 'Which colour?', options: [] } } });
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/approvals/a', (route) => { approval = false; return route.fulfill({ json: {} }); });
  const replies: any[] = [];
  await page.route('**/questions/q', (route) => {
    const body = route.request().postDataJSON();
    replies.push(body);
    return body.dismiss ? route.fulfill({ status: 409, json: { error: 'No longer available.' } })
      : replies.length === 1 ? route.fulfill({ status: 502, json: { error: 'Not confirmed.' } }) : route.fulfill({ json: { status: 'sent' } });
  });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, waiting: [{ kind: 'request', session: side, at: Date.now() }] } }));
  await s.openGraph();
  await s.node('Pick a colour').click();
  const card = overlay(page).locator('.waiting-card'), dismiss = card.getByRole('button', { name: 'Dismiss' });
  const quiet = page.evaluate(() => new Promise<boolean>((done) => new MutationObserver((_, observer) => {
    const card = document.querySelector('.waiting-card')!, buttons = [...card.querySelectorAll('button')];
    if (!card.textContent!.includes('Which colour?') || buttons.some((button) => button.textContent === 'Approve')) return;
    observer.disconnect();
    const button = buttons.find((button) => button.textContent === 'Dismiss')!, { x, y, width, height } = button.getBoundingClientRect();
    done(document.elementFromPoint(x + width / 2, y + height / 2) !== button);
  }).observe(document.body, { childList: true, subtree: true })));
  await card.getByRole('button', { name: 'Approve' }).click();
  assert.equal(await quiet, true);

  await card.getByRole('textbox').fill('Green');
  await card.getByRole('button', { name: 'Send reply' }).click();
  await card.getByText('Not confirmed.').waitFor();
  await dismiss.click();
  await card.getByText('No longer available.').waitFor();
  assert.equal(await card.getByText('Not confirmed.').count(), 0);
  await card.getByRole('button', { name: 'Send reply' }).click();
  await card.getByText('Reply submitted.').waitFor();
  await page.keyboard.press('Escape');
  await s.node('Pick a colour').click();
  await dismiss.waitFor(); // still asked, so still the user's to clear
  assert.deepEqual(replies, [{ text: 'Green' }, { dismiss: true }, { text: 'Green' }]);
  assert.deepEqual(s.failures, []);
});

test('on a phone the answer in Chat can be finished, also over a keyboard', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  await s.openGraph();
  await s.node('Read the new export format').tap();
  await tab(page, 'Chat').tap();
  const card = overlay(page).locator('.chat-cards'), send = card.getByRole('button', { name: 'Send answer' });
  for (const height of [844, 450]) {
    await page.setViewportSize({ width: 390, height });
    if (height === 844) await card.getByRole('textbox').fill('Refuse it, with a clear error that names the file and says how to convert it.');
    await card.getByText('The session receives:').waitFor();
    await page.waitForTimeout(100);
    const field = (await card.getByRole('textbox').boundingBox())!;
    const button = (await send.boundingBox())!, box = (await card.boundingBox())!, message = (await page.locator('.composer-unfold').boundingBox())!;
    assert.ok(field.y >= box.y && field.y + field.height <= button.y, `the answer shows above its buttons at ${height}`);
    assert.ok(button.y >= box.y && button.y + button.height <= box.y + box.height, `Send answer shows at ${height}`);
    assert.ok(box.y + box.height <= message.y, `the message button is below the card at ${height}`);
    assert.ok(message.y + message.height <= height);
    assert.equal(await send.evaluate((element) => { const { x, y, width, height } = element.getBoundingClientRect(); return document.elementFromPoint(x + width / 2, y + height / 2) === element; }), true);
  }
  await send.tap();
  await card.waitFor({ state: 'detached' });
  assert.equal(s.daemon.requests.length, 1);
  assert.deepEqual(s.failures, []);
});
