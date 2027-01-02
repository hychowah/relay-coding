import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { chooseWorkspace } from '../fixture.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { PHONE, decide, graphScene, message, overlay, tab, wentOut } from './graph-scene.ts';

// The cards that answer, and the one draft they share with Chat and Workspace. The rest of the graph is in graph.test.ts.
/** What For you says of a session's own question, for a snapshot that a test makes. */
const form = (session: string, requestId: string, says = 'It asks', kind = 'form') => ({ kind, id: `${session}:${requestId}`, requestId, session, about: [session], at: Date.now(), says });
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
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { ...answer.forYou, decisions: [...answer.forYou.decisions, form(`claude:${id}`, 'q1', long)] } } }));
  await s.openGraph();
  await s.node('Name the parts').click();
  const whole = (text: string) => overlay(page).locator('h4', { hasText: text }).evaluate((element: HTMLElement) => {
    const range = document.createRange(), box = element.closest('.overlay')!.getBoundingClientRect();
    range.selectNodeContents(element);
    const own = range.getBoundingClientRect();
    return getComputedStyle(element).whiteSpace !== 'nowrap' && element.scrollWidth <= Math.max(element.clientWidth, element.offsetWidth) && own.right <= box.right && own.height > 30;
  });
  await overlay(page).getByRole('button', { name: 'Keep them' }).waitFor();
  assert.equal(await whole(long), true, 'the question on its card');
  await tab(page, 'Chat').click();
  await overlay(page).locator('.agent strong', { hasText: long }).waitFor();
  assert.equal(await overlay(page).locator('.agent strong', { hasText: long }).evaluate((element) => getComputedStyle(element).display), 'inline');
  assert.deepEqual(s.failures, []);
});

test('answers that get another receiver take no press meant for the one before, and typed words stay', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, key = s.session('Pick a colour', '/srv/example/atlas', 5, 'busy', 'I ask below.');
  const asks = (id: string, text: string, choices: string[], more: object = {}) => ({ kind: 'question', id, session: key, about: [key], at: Date.now(), says: text, text, choices, laterMessages: 0, ...more });
  const answer = await (await s.request('/api/graph')).json(), lead = { conversation: { agent: 'claude', id: s.sides.lead.split(':')[1] }, title: 'Repo orchestrator', status: 'idle' };
  let more: object = {};
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { count: 2, decisions: [asks('q1', 'Which colour has the button?', ['Green']), asks('q2', 'Keep the files?', ['Yes, keep them', 'No, drop them'], more)] } } }));
  await s.openGraph();
  await s.node('Pick a colour').click();
  assert.equal(await (await decide(page, 'Which colour has the button?')).locator('.answers button').innerText(), 'Green');

  const own = await decide(page, 'Keep the files?'), list = own.locator('.answers');
  await own.getByRole('button', { name: 'Other answer' }).click();
  await own.getByRole('textbox').fill('Ask me on Friday.');
  await decide(page, 'Which colour has the button?');
  assert.equal(await (await decide(page, 'Keep the files?')).getByRole('textbox').inputValue(), 'Ask me on Friday.');
  await page.waitForTimeout(1_500); // the cards settle
  const blocked = () => list.evaluate((element) => { for (let at: Element | null = element; at; at = at.parentElement) if ((at as HTMLElement).style.pointerEvents === 'none') return true; return false; });
  assert.equal(await blocked(), false);
  // Seen in the page itself, at the drawing that swaps them.
  await list.evaluate((element) => { const box = element.closest('.overlay')!; new MutationObserver(() => { if (box.textContent!.includes('so Repo orchestrator gets the words')) (window as any).swapped ??= [...box.querySelectorAll<HTMLElement>('*')].some(({ style }) => style.pointerEvents === 'none'); }).observe(box, { childList: true, subtree: true, characterData: true }); });
  more = { instead: { why: 'folder-gone', to: lead } };
  await page.waitForFunction(() => (window as any).swapped !== undefined, undefined, { timeout: 30_000 });
  assert.equal(await page.evaluate(() => (window as any).swapped), true);
  assert.equal(await own.getByRole('textbox').inputValue(), 'Ask me on Friday.');
  assert.deepEqual(s.failures, []);
});

test('an answer that failed comes back with its reason and is not sent again by itself', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  await page.getByRole('button', { name: /^You/ }).click();
  s.daemon.answer({ ok: false, code: 'EBUSY', error: 'It is busy' });
  const card = await decide(page, 'Should a file without a version');
  await card.getByRole('button', { name: 'Yes, as the old format' }).click();
  await card.waitFor({ state: 'detached' });
  await wentOut(page);
  await card.getByRole('alert').getByText('“Yes, as the old format”').waitFor();
  await page.waitForTimeout(1_000);
  assert.equal(s.daemon.requests.length, 1);
  s.daemon.answer({ ok: true, op: 'reply' });
  await card.getByRole('button', { name: 'No, refuse it' }).click();
  await wentOut(page);
  const short = s.sides.asks.split(':')[1]!.slice(0, 8);
  assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text.split('\n').at(-1), short]), [['Yes, as the old format', short], ['No, refuse it', short]]);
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
  await card.getByText('Not confirmed.').waitFor({ timeout: 20_000 });
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'The green one.');
  await overlay(page).getByText('Not confirmed.').waitFor();
  // Either place retries the same send.
  await overlay(page).getByRole('button', { name: 'Send', exact: true }).click();
  for (let tries = 0; tries < 100 && sent.length < 2; tries++) await page.waitForTimeout(20);
  assert.deepEqual([sent[1].text, sent[1].requestId], [sent[0].text, sent[0].requestId]);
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
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { count: 1, decisions: asks ? [form(side, 'q1', 'Which colour?')] : [] } } }));
  await s.openGraph();
  await s.node('Pick a colour').click();
  await tab(page, 'Chat').click();
  await message(page).fill('Also tidy the names');
  asks = true;
  await tab(page, 'Summary').click();
  await page.waitForResponse('**/api/graph', { timeout: 20_000 });
  const card = overlay(page).locator('.waiting-card'), send = card.getByRole('button', { name: 'Send answer' });
  await card.getByText('your unsent message from before the question').waitFor();
  assert.deepEqual([await card.getByRole('textbox').inputValue(), await send.isDisabled()], ['Also tidy the names', true]);
  await card.getByRole('button', { name: 'Green' }).waitFor(); // an option answers without them
  await card.getByRole('textbox').fill('Green, and tidy the names');
  assert.equal(await send.isDisabled(), false);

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

test('after a decision leaves, the next one takes no click for a second', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, calls: string[] = [];
  page.on('request', (request) => { if (/for-you/.test(request.url())) calls.push(request.postDataJSON().id); });
  s.session('Pick a colour', '/srv/example/atlas', 4, 'asks', 'Which one do you want?');
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const card = await decide(page, 'Should a file without');
  const quiet = page.evaluate(() => new Promise<boolean>((done) => {
    const list = document.querySelector('.waiting-list')!;
    new MutationObserver((_, observer) => {
      const card = list.querySelector('.waiting-card')!;
      if (card.textContent!.includes('Should a file without')) return;
      observer.disconnect();
      const { x, y, width, height } = [...card.querySelectorAll('button')].find((button) => button.textContent === 'Dismiss')!.getBoundingClientRect();
      done(!card.contains(document.elementFromPoint(x + width / 2, y + height / 2)));
    }).observe(list, { childList: true, subtree: true });
  }));
  await card.getByRole('button', { name: 'Dismiss' }).click();
  assert.equal(await quiet, true);
  assert.equal(calls.length, 1);
  await overlay(page).getByRole('button', { name: 'Dismiss' }).click(); // waits until the second is over
  await page.waitForTimeout(200);
  assert.equal(calls.length, 2);
  assert.deepEqual(s.failures, []);
});

test('two requests of one session are two decisions, and a reply that failed can still be dismissed', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 36_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s, side = s.session('Pick a colour', '/srv/example/atlas', 4, 'busy', 'Two things.'), id = side.slice('claude:'.length);
  let open = ['a', 'q'];
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
    snapshot.blocks.push(...open.includes('a') ? [{ kind: 'step', id: 'run', at: 1, title: 'Run', detail: 'make', state: 'pending', approval: { requestId: 'a', state: 'pending', asks: 'make' } }] : [],
      { kind: 'step', id: 'ask', at: 1, title: 'Question', state: 'pending', approval: { requestId: 'q', state: 'pending', followUp: { id: 'q', text: 'Which colour?', options: [] } } });
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/approvals/a', (route) => { open = ['q']; return route.fulfill({ json: {} }); });
  const replies: any[] = [], dismissed: any[] = [];
  await page.route('**/questions/q', (route) => { replies.push(route.request().postDataJSON()); return route.fulfill({ status: 502, json: { error: 'Not confirmed.' } }); });
  await page.route('**/for-you/dismiss', (route) => { dismissed.push(route.request().postDataJSON()); open = []; return route.fulfill({ json: { ok: true } }); });
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { count: open.length, decisions: open.map((id) => id === 'a' ? form(side, 'a', 'It asks to run', 'approval') : form(side, 'q', 'Which colour?', 'follow-up')) } } }));
  await s.openGraph();
  await s.node('Pick a colour').click();
  const card = overlay(page).locator('.waiting-card');
  await card.getByRole('button', { name: 'Approve' }).click();
  await card.getByRole('textbox').fill('Green');
  await card.getByRole('button', { name: 'Send reply' }).click();
  await card.getByText('Not confirmed.').waitFor({ timeout: 20_000 });
  assert.deepEqual([replies, await card.getByRole('textbox').inputValue(), await card.getByRole('button', { name: 'Dismiss' }).count()], [[{ text: 'Green' }], 'Green', 1]);
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([dismissed, s.failures], [[{ id: `${side}:q` }], []]);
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

test('an approval that takes the place of one just given waits, and typing stops no click', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, approved: string[] = [], asks: any[] = [];
  for (const [title, request] of [['Copy the notes', 'ra'], ['Remove the copies', 'rb']]) {
    const side = s.session(title!, '/srv/example/atlas', 5, 'busy', 'Working.'), id = side.slice('claude:'.length);
    asks.push(form(side, request!, `It asks to run ${request}`, 'approval'));
    await page.route(`**/api/conversations/claude/${id}`, async (route) => {
      const snapshot = await (await s.request(`/api/conversations/claude/${id}`)).json();
      if (!approved.includes(request!)) snapshot.blocks.push({ kind: 'step', id: 'run', at: 1, title: 'Run', detail: 'make', state: 'pending', approval: { requestId: request, state: 'pending', asks: `make ${request}` } });
      await route.fulfill({ json: snapshot });
    });
    await page.route(`**/approvals/${request}`, (route) => { approved.push(request!); return route.fulfill({ json: {} }); });
  }
  const answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => { const decisions = [...asks.filter(({ requestId }) => !approved.includes(requestId)), ...answer.forYou.decisions]; return route.fulfill({ json: { ...answer, forYou: { decisions, count: decisions.length } } }); });
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const list = overlay(page).locator('.waiting-list'), first = list.getByRole('button', { name: 'Approve' });
  await list.getByText('make ra').waitFor();
  await page.waitForTimeout(1_100); // the forms that came settle
  const live = takesClick(page, 'make rb', 'Approve', 'make ra');
  const { x, y, width, height } = (await first.boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  assert.equal(await live, false);
  await page.mouse.click(x + width / 2, y + height / 2);
  assert.equal(await page.locator('.held-note').count(), 1);
  await first.click(); // waits until the second is over
  await wentOut(page);
  await wentOut(page);
  assert.deepEqual(approved, ['ra', 'rb']);
  const card = await decide(page, 'Should a file without');
  await card.getByRole('button', { name: 'Other answer' }).click();
  await page.waitForTimeout(1_100);
  await card.getByRole('textbox').fill('Refuse it');
  await card.getByText('The session receives:').waitFor();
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
    return route.fulfill({ json: { ...answer, forYou: { ...answer.forYou, decisions: [...stopped ? [] : [form(side, 'q1', 'Which colour?')], ...answer.forYou.decisions] } } });
  });
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const card = overlay(page).locator('.waiting-card').filter({ hasText: 'Which colour?' });
  await card.getByRole('textbox').fill('Green, but');
  stopped = true;
  await card.waitFor({ state: 'detached', timeout: 20_000 }); // with the graph's next reading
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
  await card.getByRole('button', { name: 'Other answer' }).tap();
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
  await wentOut(page);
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
  await cards.locator('.waiting-card').waitFor();
  for (const height of [844, 450]) {
    await page.setViewportSize({ width: 390, height });
    for (const index of ['Should a file without', 'And should a file']) {
      const card = await decide(page, index);
      if (!await card.getByRole('textbox').count()) await card.getByRole('button', { name: 'Other answer' }).click();
      const field = card.getByRole('textbox'), send = card.getByRole('button', { name: 'Send answer' });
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
