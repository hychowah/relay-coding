// Antigravity's model and mode settings on the screen, against the stand-in `agy` and the synthetic agy store only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { MODELS_LISTING } from '../agy-stand-in.ts';
import { antigravityStore, chooseWorkspace, gitTarget, parent, setup, base } from '../fixture.ts';

const LISTED = JSON.parse(MODELS_LISTING).command.data.models as { id: string; label: string }[];

test('the + form lists agy\'s models with no Effort menu, and the composer\'s menu shows the chosen model and when a change applies', { timeout: 20_000 }, async (t) => {
  const { app, agy, dir } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ['antigravity'], permissionMode: 'default' }]);
  const store = antigravityStore(join(dir, 'antigravity'));
  agy.answers['session/new'] = (params) => { const id = randomUUID(); store.conversation(id, { workspace: params.cwd }); return { sessionId: id }; };
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  await page.goto(`http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();

  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  await model.locator('option').nth(LISTED.length).waitFor({ state: 'attached' });
  assert.deepEqual(await model.locator('option').allInnerTexts(), ['Default', ...LISTED.map(({ label }) => label)]);
  assert.equal(await page.getByRole('combobox', { name: 'Effort', exact: true }).count(), 0);
  await model.selectOption(LISTED[1].id);
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('List the files.');
  await page.getByRole('button', { name: 'Start', exact: true }).click();

  await page.locator('.composer .settings > button').waitFor();
  await page.locator('.composer .settings > button').click();
  const menu = page.locator('.settings-menu');
  await menu.getByText('A change applies from your next message.', { exact: false }).waitFor();
  assert.equal(await menu.getByRole('combobox', { name: 'Model', exact: true }).inputValue(), LISTED[1].id);
  assert.equal(await menu.getByRole('combobox', { name: 'Effort', exact: true }).count(), 0);
  assert.deepEqual(agy.sent('session/set_model').map((params) => params.modelId), [LISTED[1].id]);
});
