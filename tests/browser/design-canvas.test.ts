import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, codexLines, gitTarget, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('the canvas compares interactive layouts and adds a selected element only to the chosen draft', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  const ids = ['11111111', '22222222', '33333333'].map((start) => start + '-aaaa-4111-8111-111111111111');
  for (const id of ids) {
    const lines = codexLines(id);
    lines[0].payload.cwd = id === ids[2] ? join(dir, 'repo-fix-x') : root;
    transcript(dir, 'codex', id, lines);
  }
  mkdirSync(join(root, '.design'));
  const hidden = '\u{E0069}\u200B\u200D\u200E\u200F\u061C\u2028\u2029\u0085\uFE0F\u{E0100}';
  const file = join(root, '.design', 'demo.html');
  writeFileSync(file, `<style>body{margin:32px}button{padding:24px} @media(max-width:500px){button{color:red}}</style>
    <details><summary>Menu</summary><button id="pay" aria-label="Pay now${hidden}" onclick="this.remove()">Pay now</button></details>
    <script>document.querySelector('details').remove()</script>
    <img src="/canvas-probe"><form action="/canvas-probe"><button>Submit</button></form>
    <a href="/canvas-probe">Link</a><input type="password"><p id="1">One</p><p id="hidden${hidden}">Fallback</p>
    <x-\u200Btag>Hidden tag</x-\u200Btag><div id="card">Card <span contenteditable="true">Editable</span></div>`);
  const unexpected: string[] = [];
  const { page, local } = await servedPage(t, { fetch(request) {
    const path = new URL(request.url).pathname;
    if ((request.method !== 'GET' && !path.startsWith('/api/events/')) || path.includes('canvas-probe')) unexpected.push(path);
    return app.fetch(request);
  } }, { viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', (error) => unexpected.push(error.message));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Sessions 3').click();
  const row = page.locator('.session-row .session').filter({ hasText: 'main' });
  await row.first().click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('First draft');
  const second = page.waitForRequest(/\/api\/conversations\/codex\/[a-f0-9-]+$/);
  await row.nth(1).click();
  const secondId = (await second).url().split('/').at(-1);
  await page.locator('.composer textarea').filter({ visible: true }).waitFor();
  await message.fill('Second draft');
  await button('Design').click();
  await button('Desktop + phone').click();
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const desktop = canvas.frameLocator('[title="Desktop design"]');
  const phone = canvas.frameLocator('[title="Phone design"]');
  await phone.getByText('Menu').click();
  assert.equal(await desktop.locator('details').evaluate((el) => el.hasAttribute('open')), false);
  assert.equal(await desktop.locator('body').evaluate(() => innerWidth), 1440);
  assert.equal(await phone.locator('body').evaluate(() => innerWidth), 390);
  assert.equal(await phone.locator('button#pay').evaluate((el) => getComputedStyle(el).color), 'rgb(255, 0, 0)');
  for (const frame of await canvas.locator('iframe').all()) {
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await frame.evaluate((el) => (el as HTMLIFrameElement).contentDocument), null);
  }
  await phone.getByText('Pay now').click();
  await phone.getByText('Link').click();
  await phone.getByText('Submit').click();
  await phone.locator('input').fill('private');
  await phone.locator('[contenteditable]').fill('private note');
  await button('Select element').click();
  await phone.locator('input').click();
  await canvas.getByText(/input:nth-child/).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /private/);
  await phone.getByText('Card').click({ position: { x: 3, y: 4 } });
  await canvas.getByText('#card', { exact: true }).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /private note/);
  await phone.getByText('One').click();
  await canvas.locator('.canvas-element code').filter({ hasText: '#\\31' }).waitFor();
  await phone.getByText('Fallback').click();
  await canvas.locator('.canvas-element code').filter({ hasText: 'p:nth-child' }).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /hidden/);
  await phone.getByText('Hidden tag').click();
  await canvas.getByText(/No unique selector/).waitFor();
  assert.equal(await button('Add to draft').count(), 0);
  await phone.getByText('Pay now').click();
  await canvas.getByText('#pay', { exact: true }).waitFor();
  const destination = canvas.getByLabel('Destination session');
  assert.equal(await destination.locator('option').count(), 3);
  assert.doesNotMatch(await destination.innerHTML(), /33333333/);
  assert.equal(await destination.inputValue(), '');
  assert.ok(await button('Add to draft').isDisabled());
  const other = ids.slice(0, 2).find((id) => id !== secondId)!;
  const target = '/api/conversations/codex/' + other;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + target, async (route) => { await pending; await route.continue(); }, { times: 1 });
  const loading = page.waitForRequest('**' + target);
  try {
    await destination.selectOption(target);
    await loading;
    assert.ok(await button('Add to draft').isDisabled());
  } finally { release(); }
  await button('Add to draft').click();
  await canvas.waitFor({ state: 'hidden' });
  assert.match(await message.inputValue(), /^First draft\n\nDesign element in "\.design\/demo.html" · Phone \(390 × 844px\)\nSelector: "#pay"\nLabel: "Pay now"\nRequested change: /);
  assert.doesNotMatch(await message.inputValue(), /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u0085]/u);
  await row.nth(1).click();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === 'Second draft');
  await button('Design').click();
  await button('Desktop + phone').click();
  await button('Select element').click();
  await desktop.getByText('Menu').click();
  await destination.waitFor();
  await page.route('**' + target, (route) => route.fulfill({ status: 502, json: { error: 'Session unreachable' } }));
  await destination.selectOption(target);
  await canvas.getByText('Session unreachable').waitFor();
  assert.ok(await button('Add to draft').isDisabled());
  await destination.selectOption('/api/conversations/codex/' + secondId);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === 'Second draft');
  writeFileSync(file, '<h1>New layout</h1>');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await desktop.getByText('New layout').waitFor();
  assert.equal(await canvas.getByLabel('Destination session').count(), 0);
  await button('Close canvas').click();
  assert.deepEqual(unexpected, []);
});

test('archived files, version drafts and noscript markup keep empty canvas sandboxes', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(join(folder, '.versions'), { recursive: true });
  writeFileSync(join(folder, '.versions', '1.html'), '<p>Saved</p>');
  writeFileSync(join(folder, 'plain.html'), '<noscript>Static</noscript>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const compare = async () => {
    await button('Desktop + phone').last().click();
    const canvas = page.getByRole('dialog', { name: 'Design canvas' });
    await canvas.waitFor();
    assert.equal(await canvas.getByText('Select element').count(), 0);
    assert.deepEqual(await canvas.locator('iframe').evaluateAll((frames) => frames.map((frame) => frame.getAttribute('sandbox'))), ['', '']);
    await button('Close canvas').click();
  };
  await button('Design').click();
  await compare();
  await button('Versions').click();
  await button('Edit HTML').click();
  await page.getByLabel('Design HTML').fill('<h1>Draft</h1>');
  await button('Preview').click();
  await compare();
  await button('Close').click();
  await button('Discard changes').click();
  for (const folder of ['.design', '.versions']) await page.locator('.folder-entry').filter({ hasText: folder }).click();
  await page.locator('.file-entry').filter({ hasText: '1.html' }).click();
  await button('Preview').click();
  await compare();
});

test('choosing a session through a second listing of its worktree keeps the canvas and destination', async (t) => {
  const { app, dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo-fix-x');
  const added = (await (await post('/api/workspaces', { folder })).json()).workspace;
  const id = '77777777-aaaa-4111-8111-111111111111', lines = codexLines(id);
  lines[0].payload.cwd = folder;
  transcript(dir, 'codex', id, lines);
  mkdirSync(join(folder, '.design'));
  writeFileSync(join(folder, '.design', 'alias.html'), '<button id="buy">Buy</button>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, added.name);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Browse fix-x').click();
  await button('Design').click();
  await button('Desktop + phone').click();
  await button('Select element').click();
  await page.frameLocator('[title="Desktop design"]').getByText('Buy').click();
  await page.getByLabel('Destination session').selectOption('/api/conversations/codex/' + id);
  await button('Add to draft').click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  assert.match(await message.inputValue(), /alias.html.*Desktop.*\nSelector: "#buy"/);
});
