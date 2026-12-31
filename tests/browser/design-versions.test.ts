import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseDevices } from '../../src/devices.ts';
import { createRemoteWorkspaces } from '../../src/remote/remote-workspace.ts';
import { codexBuild } from '../../src/remote/worker.ts';
import { chooseWorkspace, gitTarget, parent, setup } from '../fixture.ts';
import { devicesSupported, REMOTE_WORKSPACE, standInDevices } from '../remote-stand-in.ts';
import { servedPage } from './served-page.ts';

test('standalone designs branch from any version and preview the saved HTML in isolation', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(5_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Design').click();
  await page.getByLabel('Design filename').fill('library');
  await button('New design').click();
  const dialog = page.getByRole('dialog', { name: 'Design versions' });
  const tree = dialog.getByRole('navigation', { name: 'Version tree' });
  const editor = dialog.getByLabel('Design HTML');
  const save = async (name: string, source: string) => {
    await button('Edit HTML').click();
    await editor.fill(source);
    await dialog.getByLabel('Version name').fill(name);
    await button('Save version').click();
    await tree.locator('[aria-current=true]').filter({ hasText: name }).waitFor();
  };
  await save('Original', '<h1>Library</h1>');
  await save('Light', '<h1>Light theme</h1>');
  await tree.getByText('Original').click();
  const frame = dialog.frameLocator('iframe');
  await frame.getByText('Library').waitFor();
  await save('Dark', '<h1>Dark theme</h1><script>document.body.remove()</script>');
  await frame.getByText('Dark theme').waitFor();
  assert.equal(await dialog.locator('iframe').getAttribute('sandbox'), '');
  assert.equal(await tree.locator('ol > li > ol > li').count(), 2);
  assert.equal(await tree.locator('ol > li > ol > li > ol').count(), 0);
  await button('Edit HTML').click();
  await editor.fill('<h1>Unsaved</h1>');
  await tree.getByText('Light').click();
  await button('Keep editing').click();
  assert.equal(await editor.inputValue(), '<h1>Unsaved</h1>');
  await button('Close').click();
  await button('Discard changes').click();
  assert.equal(existsSync(join(dir, 'repo', 'library.html')), false);
  await page.reload();
  await chooseWorkspace(page, 'Repo');
  await button('Design').click();
  await page.frameLocator('.saved-preview iframe').getByText('Dark theme').waitFor();
  await page.getByRole('button', { name: /library.html.*3 versions/ }).click();
  await frame.getByText('Dark theme').waitFor();
  await tree.getByText('Light').click();
  await frame.getByText('Light theme').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await save('Redirect', '<meta http-equiv=refresh content="0;url=/">');
  await dialog.getByText('This file redirects. Preview is off.').waitFor();
  assert.equal(await dialog.locator('iframe').count(), 0);
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
});

test('a worktree preview can be saved and reopened independently of the file', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const path = join(dir, 'repo', 'page.html');
  writeFileSync(path, '<h1>From disk</h1>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Design').click();
  await page.locator('.design-file').filter({ hasText: 'page.html' }).click();
  await button('Versions').click();
  const dialog = page.getByRole('dialog', { name: 'Design versions' });
  await dialog.frameLocator('iframe').getByText('From disk').waitFor();
  await dialog.getByLabel('Version name').fill('Baseline');
  await button('Save version').click();
  await dialog.getByText('Baseline', { exact: true }).waitFor();
  await button('Edit HTML').click();
  await dialog.getByLabel('Design HTML').fill('<h1>Edited</h1>');
  await dialog.getByLabel('Version name').fill('Alternative');
  await button('Save version').click();
  await dialog.frameLocator('iframe').getByText('Edited').waitFor();
  await button('Close').click();
  assert.equal(readFileSync(path, 'utf8'), '<h1>From disk</h1>');
  const refresh = async (title: string) => {
    writeFileSync(path, `<h1>${title}</h1>`);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.frameLocator('.code-pane iframe').getByText(title).waitFor();
  };
  await refresh('Captured');
  await button('Versions').click();
  await dialog.frameLocator('iframe').getByText('Captured').waitFor();
  await refresh('Changed later');
  await dialog.getByText('Baseline', { exact: true }).click();
  await dialog.frameLocator('iframe').getByText('From disk').waitFor();
  await button('Use open file').click();
  await dialog.frameLocator('iframe').getByText('Captured').waitFor();
  await dialog.getByLabel('Version name').fill('Sibling');
  await button('Save version').click();
  await dialog.getByText('Sibling', { exact: true }).waitFor();
  assert.equal(await dialog.locator('ol > li > ol > li').count(), 2);
  await button('Close').click();
  unlinkSync(path);
  await button('Design').click();
  await page.getByRole('button', { name: /page.html.*3 versions/ }).click();
  await dialog.frameLocator('iframe').getByText('Captured').waitFor();
});

test('a missing save response and a concurrent first save both keep the design draft', async (t) => {
  const { app, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Design', exact: true }).click();
  await page.getByLabel('Design filename').fill('draft');
  await page.getByRole('button', { name: 'New design' }).click();
  const editor = page.getByLabel('Design HTML'), title = page.getByLabel('Version name');
  const save = page.getByRole('button', { name: 'Save version' });
  await editor.fill('<p>Keep this</p>');
  await title.fill('My version');
  await page.route('**/repo/designs?worktree=*', (route) => route.fulfill({ status: 201, body: '' }), { times: 1 });
  await save.click();
  await page.getByText(/Save could not be confirmed/).waitFor();
  const first = await post('/api/workspaces/repo/designs?worktree=' + encodeURIComponent(join(dir, 'repo')), {
    file: '.design/draft.html', title: 'Other editor', parent: null, source: '<p>First</p>',
  });
  const { version } = await first.json();
  await save.click();
  await page.getByText(/The tree changed/).waitFor();
  await page.getByLabel('Parent').selectOption(String(version.id));
  assert.equal(await editor.inputValue(), '<p>Keep this</p>');
  assert.equal(await title.inputValue(), 'My version');
  await save.click();
  await page.frameLocator('dialog iframe').getByText('Keep this').waitFor();
  await page.getByText('My version', { exact: true }).waitFor();
});

test('the canvas file menu starts a new design and opens saved versions without a file, and waits for an unsent comment', async (t) => {
  const { app, post, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  writeFileSync(join(folder, 'basket.html'), '<h1>Your basket</h1>');
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(5_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const design = page.getByRole('button', { name: 'Design', exact: true });
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const versions = page.getByRole('dialog', { name: 'Design versions' });
  const menu = canvas.getByLabel('Design file: .design/basket.html');
  const name = canvas.getByLabel('Design filename'), start = canvas.getByRole('button', { name: 'New design', exact: true });
  await design.locator('.count').filter({ hasText: '1' }).waitFor();
  await design.click();

  await canvas.getByRole('button', { name: 'Comment' }).click();
  const heading = await canvas.frameLocator('[title="Desktop design"]').getByText('Your basket').boundingBox();
  assert.ok(heading);
  await page.mouse.click(heading.x + 10, heading.y + heading.height / 2);
  const note = canvas.getByRole('textbox', { name: 'Comment' });
  await note.fill('Larger prices');
  await menu.click();
  await canvas.getByText('Send or cancel your comment to change files or start a new design.').waitFor();
  assert.ok(await name.isDisabled());
  assert.ok(await start.isDisabled());
  assert.equal(await note.inputValue(), 'Larger prices');
  await menu.click();
  await canvas.getByRole('button', { name: 'Cancel comment' }).click();

  await menu.click();
  assert.ok(await start.isDisabled());
  await name.fill('gift-card');
  await start.click();
  await canvas.waitFor({ state: 'hidden' });
  await versions.getByText('.design/gift-card.html').waitFor();
  assert.equal(await versions.getByLabel('Design HTML').inputValue(), '');
  assert.equal(existsSync(join(folder, '.versions')), false);
  await versions.getByLabel('Design HTML').fill('<h1>Gift card</h1>');
  await versions.getByLabel('Version name').fill('First');
  await versions.getByRole('button', { name: 'Save version' }).click();
  await versions.getByRole('navigation', { name: 'Version tree' }).getByText('First').waitFor();
  assert.equal(existsSync(join(folder, 'gift-card.html')), false);
  assert.equal(readFileSync(join(folder, 'basket.html'), 'utf8'), '<h1>Your basket</h1>');
  await versions.getByRole('button', { name: 'Close' }).click();

  // A tree without a working file, never created or deleted since, opens from the menu; one with its file is not repeated.
  const root = encodeURIComponent(join(dir, 'repo'));
  for (const file of ['basket', 'old-banner']) assert.equal((await post(`/api/workspaces/repo/designs?worktree=${root}`,
    { file: `.design/${file}.html`, title: 'Saved', parent: null, source: `<h1>Saved ${file}</h1>` })).status, 201);
  await design.click();
  await menu.click();
  const others = canvas.getByRole('list', { name: 'Other saved versions' });
  await others.getByRole('button', { name: /old-banner\.html/ }).waitFor();
  assert.deepEqual(await others.locator('button span').allInnerTexts(), ['gift-card.html', 'old-banner.html']);
  await others.getByRole('button', { name: /old-banner\.html/ }).click();
  await canvas.waitFor({ state: 'hidden' });
  await versions.frameLocator('iframe').getByText('Saved old-banner').waitFor();
  await versions.getByRole('button', { name: 'Close' }).click();

  // On a phone the field stays inside the menu, and Enter starts the design.
  await design.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await menu.click();
  const field = await name.boundingBox(), button = await start.boundingBox();
  assert.ok(field && button && field.width > 120 && button.x + button.width <= 390);
  assert.ok(await canvas.locator('.canvas-files-menu').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await name.fill('receipt.htm');
  await name.press('Enter');
  await versions.getByText('.design/receipt.htm', { exact: true }).waitFor();
  await versions.getByRole('button', { name: 'Close' }).click();

  // A host that saves no versions offers none.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/repo/designs?worktree=*', (route) => route.fulfill({ json: { designs: [], writable: false } }));
  const listed = page.waitForResponse('**/repo/designs?worktree=*');
  await design.click();
  await (await listed).finished();
  await menu.click();
  await canvas.getByRole('list', { name: 'Designs' }).waitFor();
  assert.equal(await start.count(), 0);
});

// Where the worktree is on another device, the menu has no New design.
for (const place of ['this computer', 'a device']) test(`on ${place}, the canvas file menu says when only some designs are listed and when they cannot be read`,
  { timeout: 60_000, skip: place === 'a device' && !devicesSupported() && 'bubblewrap cannot give a stand-in device its own folders here' }, async (t) => {
  const remote = place === 'a device';
  let stand!: ReturnType<typeof standInDevices>;
  const { app, dir } = await setup(t, (dir) => {
    if (!remote) return [gitTarget(dir)];
    stand = standInDevices(dir, { a: {} });
    return [{ id: 'repo', name: 'Repo', description: 'A workspace on a stand-in device.', directory: REMOTE_WORKSPACE, agents: [], permissionMode: 'default', device: 'a' }];
  }, remote ? { remote: () => createRemoteWorkspaces(parseDevices([{ id: 'a', name: 'Device a', ssh: 'a' }]),
    { sshPath: stand.ssh, build: () => codexBuild(stand.codexPath, stand.workersDir) }) } : {});
  if (remote) execFileSync('git', ['init', '-q', '-b', 'main', stand.devices.a.workspace]);
  const folder = join(remote ? stand.devices.a.workspace : join(dir, 'repo'), '.design');
  mkdirSync(folder, { recursive: true });
  const write = (from: number, to: number) => { for (let n = from; n <= to; n++) writeFileSync(join(folder, `d${n}.html`), `<h1>Design ${n}</h1>`); };
  write(1, 3);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const design = page.getByRole('button', { name: 'Design', exact: true });
  await design.locator('.count').filter({ hasText: /^3$/ }).waitFor();
  await design.click();
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const list = canvas.getByRole('list', { name: 'Designs' }), some = canvas.getByText('Only some designs could be listed.');
  const refused = canvas.getByText('This path is unavailable. It may have moved or be a symbolic link.');
  await canvas.getByLabel(/^Design file: /).click();
  await list.waitFor();
  if (!remote) await canvas.getByRole('button', { name: 'New design', exact: true }).waitFor();
  else assert.equal(await canvas.getByRole('button', { name: 'New design', exact: true }).count(), 0);
  assert.equal(await some.count() + await refused.count(), 0);
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  // In sight without scrolling a long list, and inside the menu, on a computer and a phone.
  const seen = async (message: typeof some) => {
    for (const [device, width, height] of [['computer', 1280, 800], ['phone', 390, 844]] as const) {
      await page.setViewportSize({ width, height });
      const line = await message.boundingBox(), menu = await canvas.locator('.canvas-files-menu').boundingBox(), first = await list.boundingBox();
      assert.ok(line && menu && first);
      assert.ok(line.y >= menu.y && line.y + line.height <= first.y && line.x >= 0 && line.x + line.width <= width, device);
    }
  };

  // A failed read keeps the last good list, so the canvas stays open and its menu says what went wrong.
  // Root reads a folder whatever its mode.
  if (process.getuid?.() !== 0) {
    chmodSync(folder, 0o000);
    try {
      await refresh();
      await refused.waitFor();
      assert.equal(await list.getByRole('button').count(), 3);
      await seen(refused);
    } finally { chmodSync(folder, 0o755); }
  }

  // The next good read clears it. The listing stops at 200 designs.
  write(4, 201);
  await refresh();
  await some.waitFor();
  assert.equal(await refused.count(), 0);
  assert.equal(await list.getByRole('button').count(), 200);
  await seen(some);
});

test('Design discovers and previews ignored HTML automatically as it appears and changes', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), designs = join(root, '.design');
  writeFileSync(join(root, '.gitignore'), '.design/\n');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(8_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const design = page.getByRole('button', { name: 'Design', exact: true });
  await design.click();
  await page.getByText('No other HTML files open or changed.').waitFor();
  mkdirSync(designs);
  writeFileSync(join(designs, 'a.html'), '<h1>Automatic</h1>');
  writeFileSync(join(designs, 'b.htm'), '<h1>Alternative</h1>');
  const frame = page.frameLocator('.discovered-design iframe');
  await frame.getByText('Automatic').waitFor();
  assert.match(await design.innerText(), /2/);
  await page.getByLabel('Design file', { exact: true }).selectOption('.design/b.htm');
  await frame.getByText('Alternative').waitFor();
  writeFileSync(join(designs, 'b.htm'), '<h1>Updated</h1>');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await frame.getByText('Updated').waitFor();
  await page.getByRole('button', { name: 'Browse fix-x' }).click();
  await design.click();
  await page.getByText('No other HTML files open or changed.').waitFor();
  assert.equal(await page.locator('.discovered-design').count(), 0);
});

for (const timestamps of [true, false]) test(
  'discovery leaves a slow preview read in flight across refreshes ' + (timestamps ? 'with timestamps' : 'without timestamps'), async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  writeFileSync(join(folder, 'slow.html'), '<h1>Slow preview</h1>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(8_000);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  if (!timestamps) await page.route('**/browser/designs?*', (route) =>
    route.fulfill({ json: { files: ['.design/slow.html'], truncated: false } }));
  let requests = 0;
  await page.route('**/browser/text?*', async (route) => {
    requests++;
    await pending;
    await route.continue();
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  // Once discovery has found the design, Design opens it on the full-screen canvas.
  const design = page.getByRole('button', { name: 'Design', exact: true });
  await design.locator('.count').filter({ hasText: '1' }).waitFor();
  const reading = page.waitForRequest('**/browser/text?*');
  await design.click();
  const preview = page.getByRole('dialog', { name: 'Design canvas' }).frameLocator('[title="Desktop design"]');
  await reading;
  const refreshed = page.waitForResponse('**/browser/designs?*');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await refreshed;
  release();
  await preview.getByText('Slow preview').waitFor();
  assert.equal(requests, 1);

  // Only a timestamp lets discovery reuse a completed read. A same-size edit refreshes it either way.
  const scan = async () => {
    const response = page.waitForResponse('**/browser/designs?*');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await (await response).finished();
  };
  if (timestamps) {
    await scan();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(requests, 1);
  }
  writeFileSync(join(folder, 'slow.html'), '<h1>Fast preview</h1>');
  await scan();
  await preview.getByText('Fast preview').waitFor();
  assert.equal(requests, 2);
});
