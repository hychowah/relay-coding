import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, opencodeId, opencodeStore, parent, setup, transcript } from '../fixture.ts';
import { decide, graphScene, tab } from './graph-scene.ts';
import { servedPage } from './served-page.ts';

test('an OpenCode session starts in a mode that says what it does, takes messages when it rests, and can be mentioned in another session and mention one', async (t) => {
  const { app, dir, opencode } = await setup(t, (root) => [{ ...gitTarget(root), agents: ['claude', 'opencode'] }]), repo = join(dir, 'repo'), at = Date.now() - 3_600_000;
  const store = opencodeStore(join(dir, 'opencode')), id = opencodeId('ses', 1);
  store.session(id, { title: 'Trail notes', folder: repo, at });
  store.prompt(id, 1, at, 'List the trails.');
  store.answer(id, 2, at + 1, [{ type: 'text', text: 'Two **trails**.' }, { type: 'text', text: 'Shall I <b>sort</b> them?' }]);
  transcript(dir, 'claude', '99999999-9999-4999-8999-999999999999', claudeLines.map((line) => ({ ...line, cwd: repo })), at - 60_000);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(7000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Trail notes' }).click();
  await page.getByText('Shall I <b>sort</b> them?').waitFor();
  assert.equal(await page.locator('.agent strong', { hasText: 'trails' }).count(), 1);
  const box = page.getByRole('textbox', { name: 'Message', exact: true });
  await box.fill('Yes, sort them.');
  assert.equal(await page.getByRole('button', { name: 'Attach', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Ask a project', exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('.user').filter({ hasText: 'Yes, sort them.' }).waitFor();
  assert.equal(await box.inputValue(), '');
  // While its turn runs, the draft waits.
  await opencode.put({ status: { [id]: { type: 'busy' } } });
  await opencode.event(repo, 'session.status');
  await page.getByText('OpenCode takes the next message once this turn ends.').waitFor();
  await box.fill('And the maps.');
  assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'And the maps.');
  // It can name another session, and another session can name it.
  await box.fill('');
  await box.pressSequentially('Ask @');
  await page.locator('.mention-option').first().click();
  await page.getByText(/= claude:99999999-9999-4999-8999-999999999999/).waitFor();
  await box.fill('');
  await page.locator('.session-row .session').filter({ hasNotText: 'Trail notes' }).click();
  await page.getByText('OpenCode takes the next message once this turn ends.').waitFor({ state: 'detached' });
  await box.pressSequentially('Ask @Trail');
  const option = page.getByRole('option').filter({ hasText: 'Trail notes' });
  await option.click();
  await page.getByText(new RegExp(`= opencode:${id}`)).waitFor();
  await box.fill('');
  // + starts with OpenCode's own model, takes no file, and says what the mode does.
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('button', { name: 'OpenCode', exact: true }).click();
  await page.getByText('OpenCode asks only where your OpenCode settings say so').waitFor();
  await page.locator('.pill').filter({ hasText: 'Permission' }).locator('select').selectOption('ask-first');
  await page.getByText('can empty a file').waitFor();
  assert.deepEqual([await page.getByRole('button', { name: 'Model: Default' }).count(), await page.getByRole('button', { name: 'Attach' }).count()], [1, 0]);
  await opencode.put({ agent: [{ name: 'build', permission: [{ permission: '*', pattern: '*', action: 'allow' }] }] });
  await page.getByRole('textbox', { name: 'Request' }).fill('Draw the map.');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.locator('.user').filter({ hasText: 'Draw the map.' }).waitFor();
  await page.getByRole('button', { name: /OpenCode · .*Ask first/ }).click();
  // A change waits for the next message, and the closed menu says so too.
  const mode = page.getByLabel('Permission mode');
  await mode.selectOption('plan');
  await page.getByText('Your choice goes out with your next message here').waitFor();
  await page.getByRole('button', { name: /OpenCode · .*Plan · from your next message/ }).click();
  await box.fill('And the legend.');
  await box.press('Enter');
  await page.locator('.user').filter({ hasText: 'And the legend.' }).waitFor();
  await page.getByRole('button', { name: /OpenCode · .*Plan ⌄/ }).waitFor();
  assert.equal(opencode.requests().findLast(({ path }) => path.endsWith('/prompt_async'))!.body.agent, 'plan');
});

test("the graph's card for an OpenCode session that asks sends the user's answer", { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, at = Date.now() - 600_000, id = opencodeId('ses', 1), store = opencodeStore(join(s.dir, 'opencode'));
  store.session(id, { title: 'Trail notes', folder: join(s.dir, 'repo'), at });
  store.answer(id, 1, at, [{ type: 'text', text: 'Shall I sort the trails?' }]);
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const card = await decide(page, 'Shall I sort the trails?');
  await card.getByRole('textbox').fill('Yes, by length.');
  await card.getByRole('button', { name: 'Send answer' }).click();
  const sent = () => s.opencode.requests().filter(({ path }) => path.endsWith('/prompt_async')).map(({ body }) => body.parts[0].text);
  for (let tries = 0; tries < 100 && !sent().length; tries++) await page.waitForTimeout(100);
  assert.deepEqual([sent(), s.daemon.requests, s.failures], [['Yes, by length.'], [], []]);
});

// Two small providers and one with 366 models, as a router has.
const providers = { providers: [{ id: 'labs', name: 'Example Labs', models: { pro: { name: 'Example Pro', variants: { low: {}, high: {} } }, flash: { name: 'Example Flash' } } },
  { id: 'router', name: 'Northwind Router', models: Object.fromEntries(Array.from({ length: 366 }, (_, n) => [`maker-${n % 12}/birch-${n}`, { name: `Birch ${n}`, variants: n % 2 ? { high: {} } : {} }])) },
  { id: 'local', name: 'On this computer', models: { small: { name: 'Small' } } }] };

for (const [name, viewport] of [['a wide window', { width: 1280, height: 800 }], ['a phone', { width: 390, height: 844 }]] as const)
  test(`OpenCode's models are loaded on a press, searched and chosen in ${name}`, { timeout: 60_000 }, async (t) => {
    const { app, dir, opencode } = await setup(t, (root) => [{ ...gitTarget(root), agents: ['claude', 'opencode'] }]), repo = join(dir, 'repo'), at = Date.now() - 3_600_000;
    const store = opencodeStore(join(dir, 'opencode')), id = opencodeId('ses', 1);
    store.session(id, { title: 'Trail notes', folder: repo, at });
    store.prompt(id, 1, at, 'List the trails.');
    store.answer(id, 2, at + 1, [{ type: 'text', text: 'Two trails.' }]);
    opencode.behave({ providers });
    const runs = (model: string) => store.write((database) => database.prepare('UPDATE session SET model = ? WHERE id = ?').run(JSON.stringify({ id: model, providerID: 'labs', variant: 'default' }), id));
    runs('gone');
    const { page, local } = await servedPage(t, app), shot = async (state: string) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${viewport.width}-${state}.png`) }); };
    page.setDefaultTimeout(7000);
    await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    await chooseWorkspace(page, 'Repo');
    await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Trail notes' }).click();
    await page.getByText('Two trails.').waitFor();
    await page.setViewportSize(viewport);
    const unfold = page.locator('.composer-unfold');
    if (await unfold.isVisible()) await unfold.click();
    // Nothing starts before the press.
    await page.getByRole('button', { name: /OpenCode · .*⌄/ }).click();
    const model = page.locator('.model-button');
    await model.click();
    await page.getByText('No list yet.').waitFor();
    await shot('no-list');
    assert.equal(opencode.starts().length, 0);
    await page.getByRole('button', { name: 'Load models', exact: true }).click();
    const search = page.getByRole('combobox', { name: 'Search models' }), options = page.locator('.model-list [role=option]');
    await search.waitFor();
    assert.equal(await options.count(), 369);
    await page.getByText('Not in this list').waitFor();
    await shot('list');
    // Every word counts, wherever it stands, and the keys do the rest.
    await search.fill('');
    const began = Date.now();
    await search.pressSequentially('router 36');
    assert.ok(Date.now() - began < 3000, 'typing in a long list must not be slow');
    await page.getByText('10 found').waitFor();
    await page.getByText('10 of 366').waitFor();
    await shot('search');
    await search.fill('nothing like it');
    await page.getByText('No model matches').waitFor();
    await shot('no-match');
    await search.fill('birch 36');
    await search.press('ArrowDown');
    await search.press('ArrowUp');
    await search.press('Enter');
    await page.getByText('Your choice goes out with your next message here').waitFor();
    assert.match(await model.innerText(), /Birch 36/);
    await shot('chosen');
    // A failed load keeps the old list and says why.
    await page.waitForFunction(() => document.activeElement?.className === 'model-button');
    await page.keyboard.press('Enter');
    await search.waitFor();
    opencode.behave({ providers: {} });
    await page.getByRole('button', { name: 'Load again' }).click();
    await page.locator('.model-list [role=alert]').waitFor();
    assert.equal(await options.count(), 369);
    await shot('failed');
    // Escape leaves only the list.
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.className === 'model-button');
    // The terminal changed the session meanwhile: that shows without the menu.
    await model.press('Escape');
    runs('other');
    await page.locator('.settings-warning', { hasText: 'so your choice was dropped' }).waitFor();
    await shot('dropped');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  });

test("+ and the graph's New session offer OpenCode's models, and say when the last one is gone", { timeout: 60_000 }, async (t) => {
  const { app, dir, opencode } = await setup(t, (root) => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'last-models.json'), JSON.stringify({ opencode: { model: 'labs/gone' } }));
    return [{ ...gitTarget(root), agents: ['opencode'] }];
  });
  opencodeStore(join(dir, 'opencode'));
  opencode.behave({ providers });
  const { page, local } = await servedPage(t, app), shot = async (state: string) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `form-${state}.png`) }); };
  page.setDefaultTimeout(7000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const gone = page.getByText('labs/gone was used last and is not in the list now'), search = page.getByRole('combobox', { name: 'Search models' });
  await gone.waitFor();
  // The keyboard goes into the list, also while there is nothing to search, and comes back.
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.className);
  await page.getByRole('button', { name: 'Model: Default' }).click();
  await page.getByText('No list yet.').waitFor();
  assert.equal(await focused(), 'model-list');
  await page.keyboard.press('Escape');
  assert.deepEqual([await page.getByText('No list yet.').count(), await focused()], [0, 'Model: Default']);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Load models', exact: true }).click();
  await search.waitFor();
  assert.equal(await focused(), 'Search models');
  assert.equal(await gone.isVisible(), true);
  await shot('plus-list');
  await page.keyboard.type('pro');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Model: Example Pro' }).waitFor();
  assert.equal(await gone.count(), 0);
  await page.locator('.pill').filter({ hasText: 'Effort' }).locator('select').selectOption('high');
  await shot('plus-chosen');
  await page.getByRole('textbox', { name: 'Request' }).fill('Draw the map.');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.locator('.user').filter({ hasText: 'Draw the map.' }).waitFor();
  const { model, variant } = opencode.requests().findLast(({ path }) => path.endsWith('/prompt_async'))!.body;
  assert.deepEqual([model, variant], [{ providerID: 'labs', modelID: 'pro' }, 'high']);
  // The graph's form has the same list, with the model of the last start.
  await page.getByRole('button', { name: 'Graph', exact: true }).click();
  await page.getByRole('button', { name: /New session/ }).first().click();
  const button = page.locator('.new-settings').getByRole('button', { name: 'Model: Example Pro' });
  await button.click();
  await page.keyboard.type('small');
  assert.equal(await search.inputValue(), 'small');
  await shot('graph-list');
  await page.keyboard.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.equal(await button.evaluate((element) => element === document.activeElement), true);
  await button.click();
  await page.locator('.model-list [role=option]').first().click(); // OpenCode's own
  await page.locator('.new-settings').getByRole('button', { name: 'Model: Default' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.new-settings').getByRole('button', { name: 'Model: Default' }).click();
  await search.waitFor();
  await shot('graph-phone');
});

test('messages of other sessions wait at the message box, and one that is held asks in the graph who may let it go on', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, at = Date.now() - 600_000, id = opencodeId('ses', 1), store = opencodeStore(join(s.dir, 'opencode')), folder = join(s.dir, 'repo');
  const shot = async (state: string) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `mail-${state}.png`) }); };
  store.session(id, { title: 'Trail notes', folder, at });
  store.prompt(id, 1, at, 'List the trails.');
  store.answer(id, 2, at + 1, [{ type: 'text', text: 'Two trails.' }]);
  const mail = (text: string) => ({ messageId: randomUUID(), from: s.sides.lead, text, resume: true });
  assert.equal(await s.take(id, mail('Check the first map.')), 'sent');
  await s.opencode.put({ status: { [id]: { type: 'busy' } } });
  await s.opencode.event(folder, 'session.status');
  await s.openGraph();
  for (const text of ['Check the <b>second</b> map.', 'Check the third map.']) while (await s.take(id, mail(text)) !== 'queued') await page.waitForTimeout(50);
  await page.getByRole('button', { name: /Trail notes/ }).first().click();
  await tab(page, 'Chat').click();
  const queue = page.locator('.message-queue');
  await queue.getByText('Queued (2)').waitFor();
  await queue.getByText('Check the <b>second</b> map.').waitFor();
  await shot('queued');
  await queue.getByRole('button', { name: 'Hold', exact: true }).click();
  await queue.getByText('Stopped (2)').waitFor();
  await shot('held');
  await s.opencode.put({ status: {} });
  await s.opencode.event(folder, 'session.status');
  await s.open(); // the graph again, read anew before its own timer
  await page.getByRole('button', { name: /^You, / }).click();
  const card = await decide(page, '2 messages wait for you to let them go on, the first from the Repo orchestrator');
  if (process.env.SHOTS) await card.screenshot({ path: join(process.env.SHOTS, 'mail-card.png') });
  await card.locator('li').filter({ hasText: 'third' }).getByRole('button', { name: 'Remove' }).click();
  await queue.getByText('Stopped (1)').waitFor();
  await queue.getByRole('button', { name: 'Go on', exact: true }).click();
  const sent = () => s.opencode.requests().filter(({ path }) => path.endsWith('/prompt_async')).map(({ body }) => body.parts[0].text);
  for (let tries = 0; tries < 100 && sent().length < 2; tries++) await page.waitForTimeout(100);
  await queue.waitFor({ state: 'detached' });
  assert.deepEqual([sent(), s.failures], [['Check the first map.', 'Check the <b>second</b> map.'], []]);
});

test('messages to a session that was archived stand on a card of their own, each with its sender and only Remove', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, at = Date.now() - 1_000, id = opencodeId('ses', 1), store = opencodeStore(join(s.dir, 'opencode')), session = { title: 'Trail notes', folder: join(s.dir, 'repo'), at };
  store.session(id, session);
  store.message(id, 1, at, { role: 'assistant', time: { created: at } }, [{ type: 'text', text: 'Working' }]);
  for (const text of ['Check the <b>first</b> map.', `Check the second map. ${'Compare each distance with your notes. '.repeat(8)}`.trim()]) assert.equal(await s.take(id, { messageId: randomUUID(), from: s.sides.lead, text, resume: true }), 'queued');
  store.session(id, { ...session, archived: at });
  // It stops at its next try, without the user.
  await page.waitForTimeout(11_000);
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  // Pressed far down in the panel, it opens at the top, in sight.
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.locator('.decision-lines').evaluate((lines) => lines.scrollIntoView({ block: 'start' }));
  const card = await decide(page, '2 messages cannot reach “Trail notes”, which is archived in OpenCode');
  assert.ok(await card.locator('header').evaluate((header) => header.getBoundingClientRect().top >= header.closest('.overlay-body')!.getBoundingClientRect().top), 'its start is in sight');
  await card.getByText('Check the <b>first</b> map.').waitFor();
  assert.equal(await card.getByText('From the Repo orchestrator').count(), 2);
  assert.deepEqual(await card.getByRole('button').allTextContents(), ['Remove', 'Remove']);
  assert.ok(await card.locator('.message-queue').evaluate((list) => list.scrollHeight <= list.clientHeight + 1), 'every message shows without scrolling in the card');
  if (process.env.SHOTS) await card.screenshot({ path: join(process.env.SHOTS, 'mail-archived.png') });
  await card.getByRole('button', { name: 'Remove' }).first().click();
  const left = await decide(page, 'A message cannot reach “Trail notes”, which is archived in OpenCode');
  await left.getByRole('button', { name: 'Remove' }).click();
  await left.waitFor({ state: 'detached' });
  assert.deepEqual(s.failures, []);
});
