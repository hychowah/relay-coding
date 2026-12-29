import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PHONE, graphScene, overlay } from './graph-scene.ts';

// The page assistant in You. When it runs is in assistant.test.ts, and what each agent is told in assistant-agents.test.ts.
const viewport = { width: 1440, height: 900 };
const answer = (items: object[]) => JSON.stringify({ check: '{check}', recap: 'One session asks about <b>old files</b>.', items });
const found = [{ kind: 'question', source: 'T1', quote: 'Should a file without a version', text: 'It still asks [here](https://example.org) about files without a version.' },
  { kind: 'problem', source: 'T1', quote: 'These words are nowhere.', text: 'An invented one.' }];

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`the user turns the assistant on, reads what it found and pauses it, on ${device}`, { timeout: 60_000 }, async (t) => {
    t.mock.method(console, 'info', () => {});
    const s = await graphScene(t, options, true), { page, sealed } = s, part = overlay(page).locator('.assistant');
    sealed.set({ reply: answer(found) });
    await page.route('**/api/choices/codex', async (route) => { const response = await route.fetch(); await route.fulfill({ json: { ...await response.json(), last: { model: 'gpt-5-mini', effort: 'low' } } }); });
    await s.openGraph();
    await page.getByRole('button', { name: /^You/ }).click();
    await part.getByText('The text of all shown sessions goes to the chosen agent.').waitFor();
    assert.deepEqual(await part.locator('.agent-cards strong').allTextContents(), ['Claude Code', 'Codex']);
    await part.getByRole('button', { name: 'Codex' }).click();
    assert.equal(await part.getByRole('combobox').first().inputValue(), '', 'Default, not what the last session took');
    assert.equal(await part.getByText('Permission').count(), 0);
    const every = part.getByRole('spinbutton', { name: 'Minutes between checks' });
    assert.equal(await every.inputValue(), '5');
    await every.fill('10');
    assert.deepEqual(sealed.calls(), []);
    await part.getByRole('button', { name: 'Turn on' }).click();
    await part.getByText('Its first check comes within a minute.').waitFor();
    await s.check(); // sends it
    await s.check(); // reads the answer
    await part.getByRole('heading', { name: 'Found by the assistant' }).waitFor();
    await part.getByText('One session asks about <b>old files</b>.').waitFor();
    await part.getByText('It still asks [here](https://example.org) about files without a version.').waitFor();
    assert.deepEqual([await part.locator('li').count(), await part.locator('a, b').count()], [1, 0], 'only the item with a real quote, and only as text');
    await part.getByText('Checked just now. It looks every 10 minutes while something changes.').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // Its finding leads to the session, and Ask to its own chat.
    await part.getByRole('button', { name: 'Read the new export format', exact: true }).click();
    await overlay(page).getByRole('heading', { name: 'Read the new export format' }).waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: /^You/ }).click();
    await part.getByRole('button', { name: device === 'a phone' ? 'Open chat' : 'Ask', exact: true }).click();
    await overlay(page).getByRole('heading', { name: 'Assistant' }).waitFor();
    await overlay(page).getByRole(device === 'a phone' ? 'button' : 'textbox', { name: 'Message', exact: true }).waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    assert.equal(await page.locator('.graph .node', { hasText: 'Assistant' }).count(), 0);

    await page.getByRole('button', { name: /^You/ }).click();
    await part.getByRole('button', { name: /^Dismiss/ }).click();
    await part.locator('li').waitFor({ state: 'detached' });
    await part.getByRole('button', { name: 'Pause' }).click();
    await part.getByText('Paused.').waitFor();
    await part.getByRole('button', { name: 'Turn on' }).click();
    await part.getByRole('button', { name: 'Pause' }).waitFor();
    assert.deepEqual(s.failures, []);
  });

test('a start that did not work says why, and a changed setting is saved', { timeout: 60_000 }, async (t) => {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, { viewport }, true), { page, sealed } = s, part = overlay(page).locator('.assistant');
  sealed.set({ on: ['shell_tool'] });
  await s.openGraph();
  await page.getByRole('button', { name: /^You/ }).click();
  await part.getByRole('button', { name: 'Codex' }).click();
  await part.getByRole('button', { name: 'Turn on' }).click();
  await part.getByText('Codex did not confirm that this session has no tools. Still on: its shell_tool feature.').waitFor();
  // While a start runs, a screen that is loaded again offers no second one.
  sealed.set({ hold: true });
  await part.getByRole('button', { name: 'Try again' }).click();
  await page.reload();
  await page.getByRole('button', { name: /^You/ }).click();
  await part.getByText('Starting…').waitFor();
  assert.equal(await part.getByRole('button', { name: 'Try again' }).isDisabled(), true);
  sealed.set({ reply: answer([]) });
  await part.getByText('Its first check comes within a minute.').waitFor();
  await part.getByRole('button', { name: 'Settings' }).click();
  const every = part.getByRole('spinbutton', { name: 'Minutes between checks' });
  await every.fill('0');
  await part.getByRole('button', { name: 'Save' }).click();
  assert.equal(await every.evaluate((input: HTMLInputElement) => input.validity.valid), false);
  await every.fill('20');
  await every.press('Enter');
  await every.waitFor({ state: 'detached' });
  assert.equal((await (await s.request('/api/assistant')).json()).settings.minutes, 20);
  // A stop that failed can be tried again.
  await page.route('**/api/assistant', async (route) => { const response = await route.fetch(), body = await response.json(); await route.fulfill({ json: body.on ? body : { ...body, problem: { text: 'It could not be stopped', at: Date.now(), unstopped: true } } }); });
  await part.getByRole('button', { name: 'Pause' }).click();
  await part.getByText('It could not be stopped.').waitFor();
  const again = page.waitForRequest(/\/api\/assistant\/pause$/);
  await part.getByRole('button', { name: 'Stop again' }).click();
  await again;
  assert.deepEqual(s.failures, []);
});
