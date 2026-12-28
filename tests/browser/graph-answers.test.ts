import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { chooseWorkspace } from '../fixture.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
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

/** Whether the button `name` of the card with `text` would take a click at its middle, read in the page as soon as `text` without `gone` shows. */
const takesClick = (page: Page, text: string, name: string, gone: string) => page.evaluate(([text, name, gone]) => new Promise<boolean>((done) => {
  const look = () => {
    const card = [...document.querySelectorAll('.waiting-card')].find((card) => card.textContent!.includes(text));
    const button = [...card?.querySelectorAll('button') ?? []].find((button) => button.textContent === name);
    if (!button || (gone && document.querySelector('.waiting-list')!.textContent!.includes(gone))) return;
    observer.disconnect();
    const { x, y, width, height } = button.getBoundingClientRect();
    done(document.elementFromPoint(x + width / 2, y + height / 2) === button);
  };
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true });
}), [text, name, gone] as const);

test('an approval that moves up under one just given waits, though the first card stays, and typing stops no click', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, approved: string[] = [], waiting: object[] = [];
  for (const [title, request] of [['Copy the notes', 'ra'], ['Remove the copies', 'rb']]) {
    const side = s.session(title!, '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length);
    waiting.push({ kind: 'request', session: side, at: Date.now() });
    await page.route(`**/api/conversations/claude/${id}`, async (route) => {
      const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
      if (!approved.includes(request!)) snapshot.blocks.push({ kind: 'step', id: 'run', at: 1, title: 'Run', detail: 'make', state: 'pending', approval: { requestId: request, state: 'pending', asks: `make ${request}` } });
      await route.fulfill({ json: snapshot });
    });
    await page.route(`**/approvals/${request}`, (route) => { approved.push(request!); return route.fulfill({ json: {} }); });
  }
  const answer = await (await s.request('/api/graph')).json();
  let slow = false;
  await page.route('**/api/graph', async (route) => { if (slow) await new Promise((done) => setTimeout(done, 3_000)); await route.fulfill({ json: { ...answer, waiting: [...waiting, ...answer.waiting] } }).catch(() => {}); });
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const list = overlay(page).locator('.waiting-list'), first = list.getByRole('button', { name: 'Approve' }).first();
  await list.getByText('make rb').waitFor();
  await page.waitForTimeout(1_100); // the forms that came settle
  slow = true;
  const live = takesClick(page, 'make rb', 'Approve', 'make ra');
  const { x, y, width, height } = (await first.boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  assert.equal(await live, false);
  await page.mouse.click(x + width / 2, y + height / 2);
  await list.getByText('Nothing more to answer here just now.').waitFor();
  assert.deepEqual(approved, ['ra']);
  await first.click(); // waits until the second is over
  await list.getByText('make rb').waitFor({ state: 'detached' });
  assert.deepEqual(approved, ['ra', 'rb']);
  await page.waitForTimeout(1_100);
  await list.getByRole('textbox').first().fill('Refuse it');
  await list.getByText('The session receives:').waitFor();
  assert.equal(await list.evaluate((element: HTMLElement) => element.style.pointerEvents), '');
  await list.getByRole('textbox').first().fill('');
  assert.equal(await list.evaluate((element: HTMLElement) => element.style.pointerEvents), '');
  assert.deepEqual(s.failures, []);
});

test('a card that arrives in Summary or Chat waits too', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s;
  await s.openGraph();
  for (const [title, side, view] of [['Speed up the import', s.sides.works, 'Summary'], ['Draw the coast lines', s.sides.atlas, 'Chat']] as const) {
    await s.node(title).click();
    await tab(page, view).click();
    await overlay(page).getByText(view === 'Chat' ? 'The parser reads the new format.' : 'The import takes minutes.').waitFor();
    const live = takesClick(page, 'Which way?', 'Dismiss', '');
    askUser(s.db, side, { question: 'Which way?', choices: [] });
    assert.equal(await live, false, view);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(s.failures, []);
});

test('Sent stands only for the question that was answered, after a reload and when an earlier answer settles late', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length), path = `/api/conversations/claude/${id}`;
  let asked = 'q2', release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route(`**${path}`, async (route) => {
    const snapshot = await (await s.request(path)).json();
    Object.assign(snapshot.session, { status: 'blocked', prompt: { question: { id: asked, text: `Which colour, ${asked}?`, options: [] } } });
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/messages', async (route) => { await held; await route.fulfill({ json: { status: 'sent' } }); });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, waiting: [{ kind: 'request', session: side, at: Date.now() }] } }));
  await s.openGraph();
  const card = overlay(page).locator('.waiting-card'), field = card.getByRole('textbox', { name: 'Your answer' });
  const reload = async (about: string) => {
    await page.evaluate(({ id, path, about }) => history.replaceState({ 'coding-sessions:reload': { view: 'graph', panel: { kind: 'session', tab: 'summary' }, space: 'repo', filter: '',
      barOpen: true, text: '', notice: '', route: { view: 'conversation', agent: 'claude', id }, fields: { [`${path}:sent`]: { about, how: 'sent' } } } }, ''), { id, path, about });
    await page.reload();
  };
  await reload('q2');
  await card.getByText('Sent.').waitFor();
  await reload('q1');
  await field.waitFor();
  assert.equal(await card.getByText('Sent.').count(), 0);

  await field.fill('Green');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await card.getByRole('button', { name: 'Sending…' }).waitFor();
  asked = 'q3';
  await tab(page, 'Chat').click();
  await tab(page, 'Summary').click();
  await card.getByText('Which colour, q3?').waitFor();
  release();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.waiting-card textarea')?.disabled === false);
  assert.deepEqual([await field.inputValue(), await card.getByText('Sent.').count()], ['', 0]);
  await field.fill('Blue');
  assert.equal(await card.getByRole('button', { name: 'Send answer' }).isEnabled(), true);
  assert.deepEqual(s.failures, []);
});

test('a stop that takes the card away keeps its half-typed answer', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length), path = `/api/conversations/claude/${id}`;
  let stopped = false;
  await page.route(`**${path}`, async (route) => {
    const snapshot = await (await s.request(path)).json();
    Object.assign(snapshot.session, stopped ? { status: 'stopped' } : { status: 'blocked', prompt: { question: { id: 'q1', text: 'Which colour?', options: [] } } });
    await route.fulfill({ json: snapshot });
  });
  const answer = await (await s.request('/api/graph')).json();
  const own = answer.projects.flatMap(({ sessions }: any) => sessions).find((session: any) => session.key === side);
  await page.route('**/api/graph', (route) => {
    own.status = stopped ? 'stopped' : 'blocked';
    return route.fulfill({ json: { ...answer, waiting: [...answer.waiting, ...stopped ? [] : [{ kind: 'request', session: side, at: Date.now() }]] } });
  });
  await page.route('**/dismiss', (route) => route.fulfill({ json: {} }));
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const card = overlay(page).locator('.waiting-card').filter({ hasText: 'Which colour?' });
  await card.getByRole('textbox').fill('Green, but');
  stopped = true;
  await overlay(page).getByRole('button', { name: 'Dismiss' }).click(); // the graph is read again
  await card.waitFor({ state: 'detached' });
  const kept = await page.evaluate((path) => JSON.parse(localStorage.getItem(`coding.draft:${path}`)!), path);
  assert.deepEqual([kept.text, kept.status], ['Green, but', 'stopped']);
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
  await card.waitFor({ state: 'hidden' });
  assert.equal(s.daemon.requests.length, 1);
  assert.deepEqual(s.failures, []);
});

test('on a phone two questions leave some of the conversation in sight', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  askUser(s.db, s.sides.asks, { question: 'And should a file with two versions count as the newer one, or be refused as well?', choices: ['The newer one', 'Refuse it'] });
  await s.openGraph();
  await s.node('Read the new export format').tap();
  await tab(page, 'Chat').tap();
  const cards = overlay(page).locator('.chat-cards'), talk = overlay(page).locator('.conversation');
  await cards.locator('.waiting-card').nth(1).waitFor();
  for (const height of [844, 450]) {
    await page.setViewportSize({ width: 390, height });
    for (const index of [0, 1]) {
      const card = cards.locator('.waiting-card').nth(index), field = card.getByRole('textbox'), send = card.getByRole('button', { name: 'Send answer' });
      await field.fill('Refuse it, with a clear error that names the file.');
      await field.scrollIntoViewIfNeeded();
      const button = (await send.boundingBox())!, box = (await cards.boundingBox())!, input = (await field.boundingBox())!, own = (await talk.boundingBox())!;
      assert.ok(input.y >= box.y && input.y + input.height <= button.y && button.y + button.height <= box.y + box.height, `card ${index} at ${height}`);
      assert.ok(own.height >= (height === 844 ? 150 : 48) && own.y + own.height <= box.y + 1, `the conversation at ${height}: ${own.height}`);
    }
    assert.equal(await talk.evaluate((element) => { element.scrollTop = 0; const top = element.scrollTop; element.scrollTop = 1e6; return element.scrollTop > top; }), true);
  }
  assert.deepEqual(s.failures, []);
});
