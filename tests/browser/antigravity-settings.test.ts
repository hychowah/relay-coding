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
/** The Model menu's labels for MODELS_LISTING: agy's entries as models, without their efforts. */
const MODELS = ['Gemini 3.7 Flash', 'GPT-OSS 120B'];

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

test('the + form and the composer\'s menu show agy\'s models and each model\'s Effort menu (in the + form with the effort it takes chosen), a change of either, when it applies, and keeping agy\'s current model', { timeout: 20_000 }, async (t) => {
  const { agy, page, show } = await opened(t);
  await show();
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();

  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  const effort = page.getByRole('combobox', { name: 'Effort', exact: true });
  await model.locator('option').nth(MODELS.length).waitFor({ state: 'attached' });
  assert.deepEqual(await model.locator('option').allInnerTexts(), ['Default', ...MODELS]);
  // agy's own model: no effort to choose.
  assert.equal(await effort.count(), 0);
  // A model with efforts shows the one it takes chosen, the first agy lists for it, and no Default.
  await model.selectOption('gemini-3.7-flash');
  assert.deepEqual([await effort.inputValue(), await effort.locator('option').allInnerTexts()], ['high', ['medium', 'high']]);
  await model.selectOption('gpt-oss-120b');
  assert.deepEqual([await effort.inputValue(), await effort.locator('option').allInnerTexts()], ['medium', ['medium']]);
  await model.selectOption('gemini-3.7-flash');
  assert.equal(await effort.inputValue(), 'high');
  await effort.selectOption('medium');
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('List the files.');
  const sent = page.waitForRequest((request) => request.url().endsWith('/api/sessions') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  assert.deepEqual([(await sent).postDataJSON().model, (await sent).postDataJSON().effort], ['gemini-3.7-flash', 'medium']);

  const button = page.locator('.composer .settings > button');
  await button.waitFor();
  await button.click();
  const menu = page.locator('.settings-menu');
  await menu.getByText('A change applies from your next message.', { exact: false }).waitFor();
  const chosen = menu.getByRole('combobox', { name: 'Model', exact: true }), chosenEffort = menu.getByRole('combobox', { name: 'Effort', exact: true });
  assert.equal(await chosen.inputValue(), 'gemini-3.7-flash');
  assert.deepEqual([await chosenEffort.inputValue(), await chosenEffort.locator('option').allInnerTexts()], ['medium', ['medium', 'high']]);
  assert.deepEqual(agy.sent('session/set_model').map((params) => params.modelId), [LISTED[1].id]);

  // An effort change is the same model's entry with that effort, from the next message.
  await chosenEffort.selectOption('high');
  await button.filter({ hasText: 'gemini-3.7-flash · high' }).waitFor();
  // Another model keeps the effort it has: GPT-OSS has only medium, so it takes that.
  await chosen.selectOption('gpt-oss-120b');
  await button.filter({ hasText: 'gpt-oss-120b · medium' }).waitFor();
  assert.deepEqual(await chosenEffort.locator('option').allInnerTexts(), ['medium']);

  // Keeping Antigravity's current model clears the one chosen here, and with it the Effort menu.
  assert.deepEqual(await chosen.locator('option').allInnerTexts(), ['Keep Antigravity’s current model', ...MODELS]);
  await chosen.selectOption({ label: 'Keep Antigravity’s current model' });
  await button.filter({ hasNotText: 'gpt-oss-120b' }).waitFor();
  assert.equal(await chosen.inputValue(), '');
  assert.equal(await chosenEffort.count(), 0);
  await menu.getByText('there is no effort to choose here: choose a model first.', { exact: false }).waitFor();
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
  assert.equal(await page.locator('.settings-menu').getByRole('combobox', { name: 'Effort', exact: true }).count(), 0);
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
  assert.deepEqual(await model.locator('option').allInnerTexts(), ['Keep Antigravity’s current model', ...MODELS]);
});

test('Antigravity shows the files sent from + and from the composer without a caption', { timeout: 20_000 }, async (t) => {
  const { page, show } = await opened(t);
  await show();
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const notes = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') };
  await page.locator('.start-form input[type=file]').setInputFiles(notes);
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Review these.');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const names = page.locator('.user .attached-name');
  await names.getByText('notes.txt').waitFor();
  await page.locator('.composer input[type=file]').setInputFiles({ ...notes, name: 'more.txt' });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await names.getByText('more.txt').waitFor();
  assert.deepEqual(await names.allTextContents(), ['notes.txt', 'more.txt']);
});
