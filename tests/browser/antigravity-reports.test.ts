import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyStep, antigravityStore, chooseWorkspace, gitTarget, parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('subagent reports open on demand with safe Markdown and no routing details', async (t) => {
  const { app, dir } = await setup(t, (root) => [{ ...gitTarget(root), agents: ['antigravity'], permissionMode: 'default' }]);
  const store = antigravityStore(join(dir, 'antigravity'));
  const id = 'a9300001-0000-4000-8000-000000000001';
  store.conversation(id, { title: 'Review', workspace: join(dir, 'repo') });
  const heading = 'Findings ' + 'X'.repeat(100);
  const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.
<SYSTEM_MESSAGE>
[Message] timestamp=2026-01-01T00:00:00Z sender=${id} priority=MESSAGE_PRIORITY_HIGH
content=## ${heading}

**Result** <img src="example"> ![diagram](example)
</SYSTEM_MESSAGE>`;
  store.steps(id, [agyStep(0, 1, 'SYSTEM_MESSAGE', { content }), agyStep(1, 2, 'SYSTEM_MESSAGE', { content: 'Ordinary notice' })]);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(7000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Review' }).click();
  await page.getByText('Ordinary notice').waitFor();
  const report = page.locator('details').filter({ hasText: 'Subagent report · Findings' });
  assert.equal(await report.locator('summary').innerText(), `Subagent report · ${heading.slice(0, 79)}…`);
  assert.equal(await report.locator('strong').isVisible(), false);
  await page.setViewportSize({ width: 375, height: 750 });
  assert.ok(await report.locator('summary').evaluate((row) => row.scrollWidth <= row.clientWidth));
  await report.locator('summary').click();
  await report.getByRole('heading', { name: heading, exact: true }).waitFor();
  assert.equal(await report.locator('strong').innerText(), 'Result');
  assert.match(await report.innerText(), /<img src="example">/);
  assert.equal(await report.locator('img').count(), 0);
  assert.doesNotMatch(await report.innerText(), /SYSTEM_MESSAGE|sender=|priority=/);
});
