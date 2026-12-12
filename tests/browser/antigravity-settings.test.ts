// Antigravity's model and mode settings on the screen, against the stand-in `agy` and the synthetic agy store only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOLD, MODELS_LISTING } from '../agy-stand-in.ts';
import { agyLines, antigravityStore, chooseWorkspace, gitTarget, parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const LISTED = JSON.parse(MODELS_LISTING).command.data.models as { id: string; label: string }[];

/** The screen over a workspace that allows Antigravity, its data folder seeded first by `seed`, at the workspace's home view. */
async function opened(t: { after: (fn: () => unknown) => void }, seed: (data: string) => void = () => {}) {
  const fixture = await setup(t, (dir) => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    seed(join(dir, 'data'));
    return [{ ...gitTarget(dir), agents: ['antigravity'], permissionMode: 'default' }];
  });
  const store = antigravityStore(join(fixture.dir, 'antigravity'));
  fixture.agy.answers['session/new'] = (params) => { const id = randomUUID(); store.conversation(id, { workspace: params.cwd }); return { sessionId: id }; };
  const { page, local } = await servedPage(t, fixture.app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  const show = async () => {
    await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    await chooseWorkspace(page, 'Repo');
  };
  return { ...fixture, store, page, show };
}

test('the + form lists agy\'s models with no Effort menu, and the composer\'s menu shows the chosen model, when a change applies, and keeping agy\'s current model', { timeout: 20_000 }, async (t) => {
  const { agy, page, show } = await opened(t);
  await show();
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

  // Keeping Antigravity's current model clears the one chosen here.
  const chosen = menu.getByRole('combobox', { name: 'Model', exact: true });
  assert.deepEqual(await chosen.locator('option').allInnerTexts(), ['Keep Antigravity’s current model', ...LISTED.map(({ label }) => label)]);
  await chosen.selectOption({ label: 'Keep Antigravity’s current model' });
  await page.locator('.composer .settings > button').filter({ hasNotText: LISTED[1].id }).waitFor();
  assert.equal(await chosen.inputValue(), '');
});

test('with a chosen model and no model list from agy, the composer\'s menu still offers keeping agy\'s current model, with the chosen one as its current entry', { timeout: 20_000 }, async (t) => {
  const conversation = 'a9300001-0000-4000-8000-000000000001';
  const { agyModels, store, page, show, dir } = await opened(t, (data) =>
    writeFileSync(join(data, 'antigravity-runs.json'), JSON.stringify({ [conversation]: { mode: 'default', model: 'gemini-retired' } })));
  agyModels.commands['--output-format=json models'] = () => ({ stdout: '', code: 1 });
  store.conversation(conversation, { title: 'Retired model', workspace: join(dir, 'repo') });
  store.steps(conversation, agyLines());
  await show();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Retired model' }).click();
  await page.locator('.composer .settings > button').click();
  const model = page.locator('.settings-menu').getByRole('combobox', { name: 'Model', exact: true });
  assert.deepEqual(await model.locator('option').allInnerTexts(), ['gemini-retired', 'Keep Antigravity’s current model']);
  assert.equal(await model.inputValue(), 'gemini-retired');
  await model.selectOption({ label: 'Keep Antigravity’s current model' });
  await page.locator('.composer .settings > button').filter({ hasNotText: 'gemini-retired' }).waitFor();
});

test('a page read before agy\'s model list arrived, as every open page is right after a restart, shows the Model menu once agy lists its models', { timeout: 20_000 }, async (t) => {
  const conversation = 'a9300001-0000-4000-8000-000000000002';
  const { agyModels, store, page, show, dir } = await opened(t);
  const held: { socket: { write: (line: string) => void } }[] = [];
  agyModels.commands['--output-format=json models'] = (spawn) => { held.push(spawn); return HOLD; };
  store.conversation(conversation, { title: 'Before the list', workspace: join(dir, 'repo') });
  store.steps(conversation, agyLines());
  await show();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Before the list' }).click();
  await page.locator('.composer .settings > button').click();
  const model = page.locator('.settings-menu').getByRole('combobox', { name: 'Model', exact: true });
  await page.locator('.settings-menu').getByRole('combobox', { name: 'Permission mode', exact: true }).waitFor();
  assert.equal(await model.count(), 0);
  assert.equal(held.length, 1); // the page and the composer's ask share one read
  held[0].socket.write(JSON.stringify({ stdout: MODELS_LISTING + '\n', code: 0 }) + '\n');
  await model.waitFor();
  assert.deepEqual(await model.locator('option').allInnerTexts(), ['Keep Antigravity’s current model', ...LISTED.map((entry) => entry.label)]);
});
