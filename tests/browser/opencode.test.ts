import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, opencodeId, opencodeStore, parent, setup, transcript } from '../fixture.ts';
import { decide, graphScene } from './graph-scene.ts';
import { servedPage } from './served-page.ts';

test('an OpenCode session starts in a mode that says what it does, takes messages when it rests, and cannot be mentioned in another session', async (t) => {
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
  for (const name of ['Attach', 'Ask a project']) assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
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
  // In another session's message box it is listed, but cannot be chosen.
  await page.locator('.session-row .session').filter({ hasNotText: 'Trail notes' }).click();
  await page.getByText('OpenCode takes the next message once this turn ends.').waitFor({ state: 'detached' });
  await box.pressSequentially('Ask @Trail');
  const option = page.getByRole('option').filter({ hasText: 'Trail notes' });
  await option.getByText('The mailbox cannot reach it yet').waitFor();
  assert.equal(await option.getAttribute('aria-disabled'), 'true');
  await option.click({ force: true });
  assert.equal(await box.inputValue(), 'Ask @Trail');
  await page.keyboard.press('Escape');
  // + names no model, takes no file, and says what the mode does.
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('button', { name: 'OpenCode', exact: true }).click();
  await page.getByText('OpenCode asks only where your OpenCode settings say so').waitFor();
  await page.locator('.pill').filter({ hasText: 'Permission' }).locator('select').selectOption('ask-first');
  await page.getByText('can empty a file').waitFor();
  assert.deepEqual([await page.locator('.pill').filter({ hasText: 'Model' }).count(), await page.getByRole('button', { name: 'Attach' }).count()], [0, 0]);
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
