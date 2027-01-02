import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseWorkspace, parent, permissionRequest, runPermissionHook, shells } from '../fixture.ts';
import { ORIGIN, PHONE, closed, decide, graphScene, message, overlay, tab, wentOut } from './graph-scene.ts';

test('a session opens from the graph as Summary, then Chat; Escape closes it and gives the keyboard back; an unsent message survives', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  assert.equal(await page.locator('.graph .node').count(), 8);
  await s.node('Speed up the import').getByText('Measuring the import').waitFor();
  await s.node('Speed up the import').click();
  await overlay(page).getByText('The import takes minutes.').waitFor();
  assert.equal(await overlay(page).locator('.stages .here').innerText(), 'Building');
  const inert = () => page.locator('.graph-space').evaluate((space: HTMLElement) => space.inert);
  assert.equal(await inert(), false, 'the graph stays in use beside Summary');
  await tab(page, 'Chat').click();
  assert.equal(await inert(), true, 'and lies under Chat');
  await overlay(page).getByText('The parser reads the new format.').waitFor();
  await message(page).fill('Half a thought');
  await tab(page, 'Summary').click();
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'Half a thought');
  await overlay(page).locator('h2').click();
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('Speed up the import')), true);
  await page.keyboard.press('Enter');
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'Half a thought');
  // A deployment refresh brings the panel and its words back.
  await page.waitForTimeout(1100); // A version check waits for one second without input.
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  await overlay(page).getByText('The parser reads the new format.').waitFor();
  assert.equal(await message(page).inputValue(), 'Half a thought');
  await overlay(page).getByRole('button', { name: 'Close' }).click();
  await closed(page);
  // A press on the background closes it too, or on the veil beside Chat, and the same draft is in Workspace.
  await s.node('Speed up the import').click();
  await overlay(page).waitFor();
  await page.mouse.click(500, 780);
  await closed(page);
  await s.node('Speed up the import').click();
  await tab(page, 'Chat').click();
  await page.mouse.click(200, 780);
  await closed(page);
  await s.node('Speed up the import').click();
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).click();
  await page.locator('.session-heading').getByText('Speed up the import').waitFor();
  assert.equal(await message(page).inputValue(), 'Half a thought');
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('an answer goes to the session once with its question named, and leaves the list; a dismissed question sends nothing', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  const you = page.getByRole('button', { name: /^You, / });
  assert.equal(await you.getAttribute('aria-label'), 'You, 2 for you');
  await you.click();
  const card = await decide(page, 'Should a file without');
  await card.getByRole('button', { name: 'Other answer' }).click();
  await card.getByRole('textbox').fill('No, refuse it');
  const receives = await card.locator('.receives pre').innerText();
  assert.match(receives, new RegExp(`Should a file without a version.*${s.question}.*\\n\\nNo, refuse it$`, 's'));
  // An unsent answer survives closing the list.
  await page.keyboard.press('Escape');
  await closed(page);
  await you.click();
  await decide(page, 'Should a file without');
  assert.equal(await card.getByRole('textbox', { name: 'Your answer' }).inputValue(), 'No, refuse it');
  assert.equal(s.daemon.requests.length, 0);
  await card.getByRole('button', { name: 'Send answer' }).click();
  await card.waitFor({ state: 'detached' });
  assert.equal(s.daemon.requests.length, 0, 'the next decision shows at once, and nothing went yet');
  await wentOut(page);
  assert.deepEqual(s.daemon.requests.map(({ text }: any) => text), [receives]);
  assert.equal(await overlay(page).locator('.waiting-card').count(), 1);

  // The stopped session: its card says what Continue sends; Remind me tomorrow takes it off the list and sends nothing.
  await overlay(page).getByText('Move the callers').waitFor();
  await overlay(page).getByRole('button', { name: 'Remind me tomorrow' }).click();
  await overlay(page).getByText('Nothing needs you').waitFor();
  await page.keyboard.press('Escape');
  await s.node('Clean up the date helpers').getByText('Stopped, back tomorrow').waitFor();
  assert.equal(s.daemon.requests.length, 1);
  assert.deepEqual(s.failures, []);
});

test('Dismiss takes a question off the list with no message, and a failed answer stays to send again', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  await s.node('Read the new export format').click();
  const card = overlay(page).locator('.waiting-card');
  await card.getByRole('button', { name: 'Other answer' }).click();
  await card.getByRole('textbox').fill('Refuse it, with a clear error.');
  await page.route('**/messages', (route) => route.fulfill({ status: 502, json: { error: 'The session did not take it.' } }), { times: 1 });
  await card.getByRole('button', { name: 'Send answer' }).click();
  await card.waitFor({ state: 'detached' });
  await card.getByText('The session did not take it.').waitFor({ timeout: 20_000 });
  await card.getByText('The question stays open.').waitFor();
  assert.equal(await card.getByRole('textbox').inputValue(), 'Refuse it, with a clear error.');
  // Chat shows the same card with the same words, above the message box.
  await tab(page, 'Chat').click();
  assert.equal(await card.getByRole('textbox').inputValue(), 'Refuse it, with a clear error.');
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('a reply that asks is answered on its card, or leaves with Dismiss, and Continue sends the words it shows', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s;
  for (const title of ['Pick a colour', 'Pick a font']) s.session(title, '/srv/example/atlas', 5, 'asks', 'Which one do you want?');
  await s.openGraph();
  await page.getByRole('button', { name: 'You, 4 for you' }).click();
  const font = await decide(page, 'Pick a font');
  await font.getByText('Which one do you want?').first().waitFor();
  await font.getByRole('button', { name: 'Dismiss' }).click();
  await font.waitFor({ state: 'detached' });
  const colour = await decide(page, 'Pick a colour');
  await colour.getByRole('textbox').fill('The green one.');
  await colour.getByRole('button', { name: 'Send answer' }).click();
  await wentOut(page);
  const stopped = await decide(page, 'Clean up the date helpers'), words = await stopped.locator('.receives pre').innerText();
  await stopped.getByRole('button', { name: 'Continue' }).click();
  for (let tries = 0; tries < 300 && s.daemon.requests.length < 2; tries++) await page.waitForTimeout(50); // it is resumed first
  assert.deepEqual(s.daemon.requests.map(({ text }: any) => text), ['The green one.', words]);
  assert.match(words, /^Please continue/);
  assert.deepEqual(s.failures, []);
});

test('a failed Continue comes back with its reason and repeats its request only on another press; Mark as finished goes once its seconds are over', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, sent: any[] = [];
  await page.route('**/messages', (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 502, json: { error: 'Not confirmed. Check the conversation.' } }); });
  await s.openGraph();
  const you = page.getByRole('button', { name: /^You, / }), card = overlay(page).locator('.waiting-card').filter({ hasText: 'Clean up the date helpers' });
  await you.click();
  await decide(page, 'Clean up the date helpers');
  await card.getByRole('button', { name: 'Continue' }).click();
  await card.waitFor({ state: 'detached' });
  await card.getByText('Not confirmed.').waitFor({ timeout: 20_000 });
  await page.keyboard.press('Escape');
  await closed(page);
  await you.click();
  await decide(page, 'Clean up the date helpers');
  await card.getByText('Not confirmed.').waitFor();
  assert.equal(sent.length, 1);
  await card.getByRole('button', { name: 'Continue' }).click();
  for (let tries = 0; tries < 400 && sent.length < 2; tries++) await page.waitForTimeout(20);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].requestId, sent[0].requestId);
  await card.getByRole('button', { name: 'Continue' }).waitFor();
  assert.deepEqual(await card.locator('.answers strong').allInnerTexts(), ['Continue', 'Mark as finished']);
  await card.getByRole('button', { name: 'Mark as finished' }).click();
  await card.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  // The press shows over the graph too, and Undo there brings the decision back.
  await page.locator('.held-note').getByRole('button', { name: 'Undo' }).click();
  await page.getByRole('button', { name: 'You, 2 for you' }).click();
  await decide(page, 'Clean up the date helpers');
  await card.getByRole('button', { name: 'Mark as finished' }).click();
  await page.keyboard.press('Escape');
  await s.node('Clean up the date helpers').waitFor({ state: 'detached', timeout: 20_000 });
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('a permission request is approved on its card, and grouped answers last while the panel is closed', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t), { page } = s;
  const asks = s.session('Copy the notes', '/srv/example/atlas', 5, 'asks').slice('claude:'.length), groups = s.session('Name the parts', '/srv/example/atlas', 5, 'asks').slice('claude:'.length);
  const hook = runPermissionHook(s.permissionSocket, permissionRequest(asks, { tool_input: { command: 'cp notes copy' } }));
  for (let tries = 0; !s.claudePermissions.held(asks) && tries < 250; tries++) await page.waitForTimeout(20);
  // Claude Code's grouped questions, as the server's snapshot gives them.
  await page.route(`**/api/conversations/claude/${groups}`, async (route) => {
    const snapshot = await (await s.request(`/api/conversations/claude/${groups}`)).json();
    snapshot.session.prompt = { group: { id: 'group-1', questions: [{ id: 'one', text: 'Which first name?', options: [] }, { id: 'two', text: 'Which last name?', options: [] }] } };
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/api/graph', async (route) => {
    const graph = await (await s.request('/api/graph')).json();
    for (const item of graph.forYou.decisions) if (item.session.endsWith(groups)) Object.assign(item, { kind: 'form', requestId: 'group-1' });
    await route.fulfill({ json: graph });
  });
  await s.openGraph();
  await s.node('Copy the notes').click();
  const card = overlay(page).locator('.waiting-card');
  await card.getByText('Claude Code asks to use Bash.').waitFor();
  assert.match(await card.locator('pre').innerText(), /cp notes copy/);
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  assert.equal(JSON.parse((await hook.done).stdout).hookSpecificOutput.decision.behavior, 'allow');
  await page.keyboard.press('Escape');
  await closed(page);
  await s.node('Name the parts').click();
  await card.getByRole('textbox', { name: 'Your answer to Which first name?' }).fill('Left');
  await page.keyboard.press('Escape');
  await closed(page);
  await s.node('Name the parts').click();
  assert.equal(await card.getByRole('textbox', { name: 'Your answer to Which first name?' }).inputValue(), 'Left');
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('an answer taken back out of the queue may be written again, and a failed Stop says so in Chat', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, answer = await (await s.request('/api/graph')).json();
  let answering = false;
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { ...answer.forYou, decisions: answer.forYou.decisions.map((item: any) => item.kind === 'question' && answering ? { ...item, answering } : item) } } }));
  await page.route('**/messages', (route) => { answering = true; return route.fulfill({ status: 202, json: { status: 'queued' } }); });
  await page.route('**/stop', (route) => route.fulfill({ status: 502, json: { error: 'The run could not be stopped.' } }));
  await s.openGraph();
  await s.node('Read the new export format').click();
  const card = overlay(page).locator('.waiting-card');
  await card.getByRole('button', { name: 'No, refuse it' }).click();
  await card.getByText('Your answer waits in this session’s queue').waitFor({ timeout: 20_000 });
  answering = false;
  await card.getByRole('button', { name: 'No, refuse it' }).waitFor({ timeout: 20_000 }); // the next reading, within 15 s
  await page.keyboard.press('Escape');
  await closed(page);
  await s.node('Speed up the import').click();
  await tab(page, 'Chat').click();
  await message(page).waitFor();
  await page.getByTitle('Stop (Esc)', { exact: true }).click();
  await page.locator('.stop-dialog').getByRole('button', { name: 'Stop run' }).click();
  await overlay(page).filter({ hasText: 'The run could not be stopped.' }).waitFor();
  assert.deepEqual(s.failures, []);
});

test('a start that answers late closes the panel instead of changing its session, and a refresh keeps Workspace to be lined up', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await held;
    await route.fulfill({ json: { agent: 'claude', id: s.sides.waits.slice('claude:'.length) } });
  });
  await s.open();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: /^New session/ }).first().click();
  await page.getByRole('textbox', { name: 'Request' }).fill('Build it');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await s.show('Graph');
  await s.node('Speed up the import').click();
  await tab(page, 'Chat').click();
  await message(page).fill('For the import');
  release();
  await closed(page);
  await s.node('Speed up the import').click();
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'For the import');
  await page.waitForTimeout(1100); // A version check waits for one second without input.
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).click();
  await page.locator('.session-heading').getByText('Speed up the import').waitFor();
  await page.getByText('Code:', { exact: false }).waitFor({ state: 'detached' });
  assert.deepEqual([s.failures, s.daemon.requests], [[], []]);
});

test('a line opens the messages between its two sessions, by keyboard too', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  const line = page.getByRole('button', { name: /^Hand-back from Show totals per month to Repo orchestrator, .*waiting for a reply$/ });
  await line.focus();
  await page.keyboard.press('Enter');
  await overlay(page).getByText('Waiting for a reply for').waitFor();
  assert.deepEqual(await overlay(page).locator('.mail strong').allInnerTexts(), ['Brief', 'Hand-back']);
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await line.evaluate((element) => element === document.activeElement), true);
  const failed = page.getByRole('button', { name: /^Question from Retire the old endpoint/ });
  await failed.focus();
  await page.keyboard.press('Enter');
  await overlay(page).getByText('Not delivered: The session could not be reached.').waitFor();
  assert.deepEqual(s.failures, []);
});

test('Workspace keeps its terminal, its draft and its place under the graph, and the view is remembered', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page, dir } = s;
  await s.open();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: /^Sessions \d/ }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Show totals per month' }).click();
  await message(page).fill('Written in Workspace');
  await page.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name: 'Terminal', exact: true }).click();
  const box = page.locator('.terminal-box'), ran = box.getByText('before:/', { exact: false });
  await box.locator('textarea').focus();
  await page.keyboard.type('echo before:$PWD\n');
  await ran.waitFor();
  await s.show('Graph');
  await s.node('Draw the coast lines').click(); // a session of another project, with no worktree here
  await overlay(page).waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(shells(dir).live, 1);
  assert.equal(await page.locator('.workspace-view').evaluate((view: HTMLElement) => view.inert && view.hidden), true);
  await s.node('Show totals per month').click();
  await tab(page, 'Chat').click();
  assert.equal(await message(page).inputValue(), 'Written in Workspace');
  await message(page).fill('Written in the graph');
  await s.show('Workspace');
  await ran.waitFor();
  assert.deepEqual(shells(dir), { opened: 1, live: 1 });
  await page.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name: 'Chat', exact: true }).click();
  assert.equal(await message(page).inputValue(), 'Written in the graph');
  assert.match(await page.getByRole('group', { name: 'View', exact: true }).innerText(), /Graph\s*2/);

  await s.show('Graph');
  await page.locator('.graph-canvas').waitFor();
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  assert.deepEqual(s.failures, []);
});

test('on a phone the graph stands upright, You is under it, and a panel is a sheet inside the screen', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  await s.openGraph();
  const inside = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await inside();
  await page.getByRole('button', { name: 'You, 2 for you' }).tap();
  await overlay(page).getByText('Should a file without a version count').waitFor();
  // The slide from the right is the docked panel's; here it would reach past the screen. Nothing else here is the map's.
  assert.equal(await overlay(page).evaluate((sheet) => getComputedStyle(sheet).animationName), 'graph-open');
  assert.deepEqual(await page.locator('.graph').evaluate((graph) => [...new Set([graph, ...graph.querySelectorAll('*')].map((element) => getComputedStyle(element).animationName))].filter((name) => /^(words-|graph-(took|more|dock))/.test(name))), []);
  await overlay(page).evaluate((sheet) => Promise.all(sheet.getAnimations().map(({ finished }) => finished)));
  const { y, height } = (await overlay(page).boundingBox())!;
  assert.ok(Math.abs(y + height - 844) <= 2, `the sheet ends at ${y + height}`);
  await inside();
  await decide(page, 'Should a file without');
  await overlay(page).getByRole('button', { name: 'See session' }).tap();
  await tab(page, 'Chat').tap();
  const card = overlay(page).locator('.chat-cards');
  await card.getByRole('button', { name: 'Other answer' }).tap();
  await card.getByRole('button', { name: 'Send answer' }).scrollIntoViewIfNeeded();
  const send = (await card.getByRole('button', { name: 'Send answer' }).boundingBox())!, unfold = (await page.locator('.composer-unfold').boundingBox())!;
  assert.ok(send.y + send.height <= unfold.y || send.x + send.width <= unfold.x, 'the message button stands clear of the answer');
  await inside();
  await overlay(page).getByRole('button', { name: 'Close' }).tap();
  await closed(page);
  await s.node('Read the new export format').tap();
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).tap();
  await page.locator('.session-heading').getByText('Read the new export format').waitFor();
  // Again with that session open: Workspace shows it, not the sidebar the switch was pressed in.
  await page.locator('.show-bar').tap();
  await s.show('Graph');
  await s.node('Read the new export format').tap();
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).tap();
  await page.locator('.session-heading').getByText('Read the new export format').waitFor();
  assert.equal(await page.locator('.app.bar-open').count(), 0);
  assert.deepEqual(s.failures, []);
});

test('a graph that cannot be read says so and tries again; one whose code cannot load leaves the switch working', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.open();
  await chooseWorkspace(page, 'Repo');
  await page.route('**/api/graph', (route) => route.fulfill({ status: 500, json: { error: 'The sessions could not be listed.' } }), { times: 1 });
  await s.show('Graph');
  await page.getByText('The sessions could not be listed.').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.locator('.graph-canvas').waitFor();
  assert.equal(await page.getByText('The sessions could not be listed.').count(), 0);

  await page.route(/graph[^/]*\.js/, (route) => route.abort());
  await page.reload();
  await page.locator('.graph-view .error').waitFor();
  await s.show('Workspace');
  await page.locator('.workspace-view .bar').waitFor();
});

test('a slow count holds up no sidebar, an answer on its way takes no second one, and an unread mailbox shows no number', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/graph/waiting', async (route) => { await held; await route.fallback(); }, { times: 1 });
  await s.open();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: /^Sessions [1-9]/ }).waitFor();
  const graph = page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ });
  assert.equal(await graph.innerText(), 'Graph');
  release();
  await page.getByRole('button', { name: /^Graph\s*2$/ }).waitFor();

  const answer = await (await s.request('/api/graph')).json(), question = answer.forYou.decisions.find(({ kind }: any) => kind === 'question');
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { decisions: [{ ...question, answering: true }], count: 0 } } }), { times: 1 });
  await graph.click();
  await page.getByRole('button', { name: 'You, nothing for you' }).click();
  await overlay(page).getByText('Your answer waits in this session’s queue').waitFor();
  assert.equal(await overlay(page).getByRole('textbox').count(), 0);
  await page.keyboard.press('Escape');
  await closed(page);
  await s.show('Workspace');
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { decisions: [] }, lines: [], incomplete: true, notice: 'The coding mailbox could not be read just now.' } }), { times: 1 });
  await graph.click();
  await page.getByRole('button', { name: 'You, not known just now' }).waitFor();
  await page.getByText('The coding mailbox could not be read just now. Sessions show without lines.').waitFor();
  assert.deepEqual(s.failures, []);
});

test('nothing moves under reduced motion or on a hidden page', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  const moves = (expected: boolean) => page.waitForFunction((expected) => ['graph-light', 'graph-turn'].every((name) => expected === document.getAnimations().some((animation) =>
    (animation as CSSAnimation).animationName === name && animation.playState === 'running')), expected);
  await moves(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await moves(false);
  // The ring stays, so that a running session still differs in shape from one at rest.
  const ring = (title: string) => s.node(title).locator('.node-dot').evaluate((dot) => getComputedStyle(dot, '::after').backgroundImage.includes('conic-gradient'));
  assert.deepEqual([await ring('Speed up the import'), await ring('Show totals per month')], [true, false]);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await moves(true);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.locator('.graph.still').waitFor();
  await moves(false);
});

for (const [size, options] of [['a computer', undefined], ['a phone', { ...PHONE, viewport: { width: 390, height: 420 } }]] as const) test(`on ${size} a ring turns around each session and orchestrator that runs, until it stops or is out of sight`, { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, options), { page } = s, answer = await (await s.request('/api/graph')).json();
  await page.route('**/api/graph', (route) => route.fulfill({ json: answer }));
  let changed = false;
  await page.route('**/api/events', async (route) => { const body = `retry: 50\n${changed ? 'data: {"type":"graph-changed"}\n' : ''}\n`; changed = false; await route.fulfill({ contentType: 'text/event-stream', body }); });
  await s.openGraph();
  /** Waits until the rings of exactly these turn. */
  const turning = (...names: string[]) => page.waitForFunction((names) => {
    const turns = document.getAnimations().filter((animation) => (animation as CSSAnimation).animationName === 'graph-turn')
      .map((animation) => ((animation.effect as KeyframeEffect).target as Element).closest('[data-place]')!.querySelector('strong')!.textContent!);
    return JSON.stringify(turns.sort()) === JSON.stringify(names);
  }, names.sort());
  const all = ['Repo', 'Speed up the import', 'ledger', 'Publish the export schema', 'Retire the old endpoint', 'Draw the coast lines'];
  const project = (name: string) => answer.projects.find((one: any) => one.name === name);
  if (options) {
    const space = page.locator('.graph-space'), to = (place: string) => space.evaluate((space, place) => { space.scrollTop = place === 'end' ? 1e6 : 0; }, place);
    const shown = () => page.evaluate(() => { // the running ones whose row is in the scroller's box
      const box = document.querySelector('.graph-space')!.getBoundingClientRect();
      return [...document.querySelectorAll('.graph-canvas > .working')].filter((place) => { const { top, bottom } = place.getBoundingClientRect(); return bottom > box.top && top < box.bottom; }).map((place) => place.querySelector('strong')!.textContent!);
    });
    await page.locator('.graph-canvas > .working').nth(all.length - 1).waitFor({ state: 'attached' }); // the graph is drawn
    for (const place of ['top', 'end', 'top']) {
      await to(place);
      const names = await shown();
      assert.ok(names.length && names.length < all.length, names.join());
      await turning(...names);
    }
    // Under the open panel nothing turns, and a session that stopped meanwhile does not turn after it.
    const before = await shown();
    await page.getByRole('button', { name: /^You, / }).first().click();
    await turning();
    project('Repo').orchestrator.state = 'idle';
    changed = true;
    await page.locator('.hub.idle', { hasText: 'Repo' }).waitFor();
    await page.keyboard.press('Escape');
    await closed(page);
    assert.ok(before.includes('Repo') && before.length > 1, before.join());
    await turning(...before.filter((name) => name !== 'Repo'));
    assert.deepEqual(s.failures, []);
    return;
  }
  await turning(...all);
  // Each in its own moment, and at the same place and size as a dot at rest.
  const moments = await page.evaluate(() => document.getAnimations().filter((animation) => (animation as CSSAnimation).animationName === 'graph-turn').map((animation) => animation.effect!.getTiming().delay));
  assert.equal(new Set(moments).size, all.length);
  const sizeOf = (title: string) => s.node(title).locator('.node-dot').evaluate((dot) => dot.getBoundingClientRect().width);
  assert.equal(await sizeOf('Speed up the import'), await sizeOf('Show totals per month'));

  project('Repo').orchestrator.state = 'idle';
  project('Repo').sessions.find(({ title }: any) => title === 'Speed up the import').state = 'idle';
  changed = true;
  const still = all.filter((name) => !['Repo', 'Speed up the import'].includes(name));
  await turning(...still);
  // Dragged out of the view, nothing turns; back in it, the same ones do.
  const drag = async (from: number, to: number) => { await page.mouse.move(700, from); await page.mouse.down(); await page.mouse.move(700, (from + to) / 2); await page.mouse.move(700, to); await page.mouse.up(); };
  await drag(150, 850);
  await drag(150, 850);
  await turning();
  await page.getByRole('button', { name: 'Show all' }).click();
  await turning(...still);
  await s.show('Workspace');
  await turning();
  assert.deepEqual(s.failures, []);
});

test('a conversation Relay opens shows in Workspace, and the user’s own choice of the graph is kept', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await page.route(`${parent}/graph-test`, (route) => route.fulfill({ contentType: 'text/html', body: `<script>
    addEventListener('message', ({ data }) => { if (data?.context) window.appContext = data.context; if (data?.type === 'relay.presented') window.presented = data; });</script>
    <iframe style="width:1300px;height:800px" src="${ORIGIN}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/graph-test`);
  const frame = page.frameLocator('iframe'), reports = (viewId: string, id?: string, targetId?: string) =>
    page.waitForFunction(({ viewId, id, targetId }) => { const context = (window as any).appContext; return context?.viewId === viewId && context.state?.id === id && context.state?.targetId === targetId; }, { viewId, id, targetId });
  await frame.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await frame.locator('.graph .node', { hasText: 'Speed up the import' }).click();
  await frame.getByRole('dialog').waitFor();
  const id = s.sides.works.slice('claude:'.length), other = s.sides.waits.slice('claude:'.length);
  await reports('conversation', id);
  await frame.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await reports('home');
  await page.evaluate(({ origin }) => window.frames[0]!.postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: 'home',
    expectedGeneration: (window as any).appContext.generation, intent: { viewId: 'home', state: { targetId: 'repo' } } }, origin), { origin: ORIGIN });
  await reports('home', undefined, 'repo');
  await page.evaluate(() => { (window as any).presented = null; });
  await frame.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await frame.locator('.graph-canvas').waitFor();
  await page.evaluate(({ origin, id }) => window.frames[0]!.postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: 'open',
    expectedGeneration: (window as any).appContext.generation, intent: { viewId: 'conversation', state: { agent: 'claude', id } } }, origin), { origin: ORIGIN, id: other });
  await page.waitForFunction(() => (window as any).presented?.status === 'applied');
  await frame.locator('.session-heading').getByText('Show totals per month').waitFor();
  await page.goto(`${parent}/graph-test`);
  await frame.locator('.graph-canvas').waitFor();
  assert.deepEqual(s.failures, []);
});
