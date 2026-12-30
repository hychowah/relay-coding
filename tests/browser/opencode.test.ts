import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, opencodeId, opencodeStore, parent, setup, transcript } from '../fixture.ts';
import { decide, graphScene } from './graph-scene.ts';
import { servedPage } from './served-page.ts';

test('an OpenCode session shows its history and why it takes no message, and cannot be mentioned in another session', async (t) => {
  const { app, dir } = await setup(t, (root) => [gitTarget(root)]), repo = join(dir, 'repo'), at = Date.now() - 3_600_000;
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
  await page.getByText('This app only shows OpenCode sessions for now. Continue it in OpenCode.').waitFor();
  assert.equal(await page.locator('.agent strong', { hasText: 'trails' }).count(), 1);
  await page.getByText('Shall I <b>sort</b> them?').waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Message', exact: true }).count(), 0);
  for (const name of ['Send', 'Stop', 'Resume']) assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
  // In another session's message box it is listed, but cannot be chosen.
  await page.locator('.session-row .session').filter({ hasNotText: 'Trail notes' }).click();
  const box = page.getByRole('textbox', { name: 'Message', exact: true });
  await box.pressSequentially('Ask @Trail');
  const option = page.getByRole('option').filter({ hasText: 'Trail notes' });
  await option.getByText('The mailbox cannot reach it yet').waitFor();
  assert.equal(await option.getAttribute('aria-disabled'), 'true');
  await option.click({ force: true });
  assert.equal(await box.inputValue(), 'Ask @Trail');
});

test("the graph's card for an OpenCode session that asks says why, and offers nothing to send, also with an orchestrator", { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, at = Date.now() - 600_000, id = opencodeId('ses', 1), store = opencodeStore(join(s.dir, 'opencode'));
  store.session(id, { title: 'Trail notes', folder: join(s.dir, 'repo'), at });
  store.answer(id, 1, at, [{ type: 'text', text: 'Shall I sort the trails?' }]);
  await s.openGraph();
  await page.getByRole('button', { name: /^You, / }).click();
  const card = await decide(page, 'Shall I sort the trails?');
  await card.getByText('This app only shows OpenCode sessions for now. Continue it in OpenCode.').first().waitFor();
  assert.equal(await card.getByRole('textbox').count(), 0);
  assert.deepEqual((await card.getByRole('button').allInnerTexts()).filter((name) => !['See session', 'Later', 'Dismiss', 'Not waiting'].includes(name)), []);
  assert.deepEqual([s.daemon.requests, s.failures], [[], []]);
});
