import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, codexLines, gitTarget, parent, setup, shells, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('Design previews checked files and only drafts feedback in chat', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), file = join(root, 'sample.html');
  const id = '88888888-8888-4888-8888-888888888888';
  const lines = codexLines(id);
  lines[0].payload.cwd = root;
  transcript(dir, 'codex', id, lines);
  const requests: string[] = [];
  const { page, local } = await servedPage(t, { fetch(request) {
    const path = new URL(request.url).pathname;
    if ((request.method !== 'GET' && !path.startsWith('/api/events/')) || path.includes('preview-probe')) requests.push(path);
    return app.fetch(request);
  } }, { viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Sessions 1').click();
  await page.locator('.session-row .session').filter({ hasText: 'Add a test.' }).click();
  // Code only hides the conversation, composer included; its draft is still read there.
  const message = page.getByRole('textbox', { name: 'Message', exact: true, includeHidden: true });
  await message.fill('A landing page');
  // With no .design files, Design opens its pane in Code only; the brief returns to Chat.
  await button('Design').click();
  assert.equal(await button('Code only').getAttribute('aria-pressed'), 'true');
  await button('Add design brief to draft').click();
  assert.equal(await button('Chat').getAttribute('aria-pressed'), 'true');
  assert.match(await message.inputValue(), /^A landing page\n\nCreate a responsive UI mockup/);
  await message.fill('');
  await button('Design').click();
  writeFileSync(file, `<!doctype html><meta name="viewport" content="width=device-width"><style>@media(max-width:500px){h1{color:red}}</style>
    <h1>Welcome</h1><details><summary>More</summary>Details</details>
    <script>document.querySelector('h1').remove()</script>
    <img src="/api/preview-probe"><link rel="stylesheet" href="/preview-probe.css">
    <iframe src="/preview-probe"></iframe><form action="/preview-probe"><button>Submit</button></form>`);
  await page.locator('.design-file').filter({ hasText: 'sample.html' }).click();
  const frame = page.frameLocator('iframe[title="Design preview"]');
  await frame.getByText('Welcome').waitFor();
  assert.equal(await page.locator('.design-stage iframe').getAttribute('sandbox'), '');
  assert.equal(await page.locator('.design-stage iframe').evaluate((el) => (el as HTMLIFrameElement).contentDocument), null);
  await frame.getByText('Submit').click();
  await frame.getByText('More').click();
  await button('Phone').click();
  assert.equal(await frame.locator('h1').evaluate((el) => getComputedStyle(el).color), 'rgb(255, 0, 0)');
  await button('Request changes').click();
  assert.equal(await button('Chat').getAttribute('aria-pressed'), 'true');
  assert.ok(await message.isVisible());
  assert.match(await message.inputValue(), /"sample.html".*390px/);
  await button('Code only').click();
  await button('Desktop').click();
  assert.equal(await frame.locator('body').evaluate(() => innerWidth), 1440);
  assert.equal(await frame.locator('details').evaluate((el) => el.hasAttribute('open')), true);
  await page.getByRole('button', { name: /Review changes/ }).click();
  await page.locator('.change-list button').filter({ hasText: 'sample.html' }).click();
  await page.locator('.code-diff').waitFor();
  assert.equal(await button('Diff').getAttribute('aria-pressed'), 'true');
  await button('Source').click();
  await page.locator('.cm-content').waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  await button('Preview').click();
  await frame.getByText('Welcome').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Desktop').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  writeFileSync(file, '<h1>Updated design</h1>');
  await frame.getByText('Updated design').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('Chat').click();
  // Hold the attachment send until the composer has stopped offering draft insertion.
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/messages', async (route) => {
    await pending;
    await route.fulfill({ json: { status: 'sent' } });
  }, { times: 1 });
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  await page.locator('.attachment-tray').getByText('notes.txt').waitFor();
  try {
    await button('Send').click();
    await button('Sending…').waitFor();
    // The preview shows in Code only, where it offers no draft insertion while the send is pending.
    await button('Code only').click();
    await frame.getByText('Updated design').waitFor();
    assert.equal(await button('Request changes').count(), 0);
  } finally {
    release();
  }
  await button('Request changes').waitFor();
  assert.equal(await message.inputValue(), '');
  await button('Chat').click();
  await message.fill('Keep in the original session');
  const draft = await message.inputValue();
  writeFileSync(join(dir, 'repo-fix-x', 'other.htm'), '<h1>Another worktree</h1>');
  await button('Browse fix-x').click();
  await button('Design').click();
  await page.locator('.design-file').filter({ hasText: 'other.htm' }).waitFor();
  assert.equal(await button('Add design brief to draft').count(), 0);
  await page.locator('.design-file').filter({ hasText: 'other.htm' }).click();
  await frame.getByText('Another worktree').waitFor();
  assert.equal(await button('Request changes').count(), 0);
  assert.equal(await message.inputValue(), draft);
  assert.deepEqual(requests, []);
  assert.deepEqual(shells(dir), { opened: 0, live: 0 });
});

test('Design refuses meta refresh before creating a preview frame', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  writeFileSync(join(root, 'redirect.html'), '<MeTa content="0;url=/preview-probe?a>b" HTTP-EQUIV = "ReFrEsH">');
  writeFileSync(join(root, 'encoded.html'), '<meta http-equiv=refr&#101;sh content="0;url=/preview-probe">');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const frames: string[] = [];
  page.on('frameattached', () => frames.push('attached'));
  for (const file of ['redirect.html', 'encoded.html']) {
    await page.getByRole('button', { name: 'Design', exact: true }).click();
    await page.locator('.design-file').filter({ hasText: file }).click();
    await page.getByText('This file redirects. Preview is off.').waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await page.locator('.cm-content').getByText(/preview-probe/).first().waitFor();
  }
  assert.deepEqual(frames, []);
});

test('Files offers Retry even when the initial design scan stalls before the HTML read', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  writeFileSync(join(dir, 'repo', 'demo.html'), '<h1>Demo</h1>');
  let scans = 0;
  const { page, local } = await servedPage(t, { fetch(request) {
    const url = new URL(request.url);
    if (url.searchParams.get('watch') === 'demo.html' && ++scans === 1)
      return new Response(new ReadableStream(), { headers: { 'Cache-Control': 'no-store' } });
    return app.fetch(request);
  } });
  page.setDefaultTimeout(5_000);
  await page.clock.install();
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.locator('.file-entry').filter({ hasText: 'demo.html' }).click();
  const first = page.waitForRequest('**/browser/designs?*watch=demo.html*');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const scan = await first;
  await page.getByText(/0 B received/).waitFor();
  await page.clock.fastForward(11_000);
  const cancelled = page.waitForEvent('requestfailed', (r) => r === scan);
  await page.getByRole('button', { name: 'Retry' }).click();
  await cancelled;
  await page.frameLocator('iframe[title="Design preview"]').getByText('Demo').waitFor();
  assert.equal(scans, 2);
});

test('a Files preview outside .design reads HTML only when its revision changes', { timeout: 25_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const path = join(dir, 'repo', 'model.html');
  const write = (title: string) => writeFileSync(path, ('<h1>' + title + '</h1>').padEnd(600 * 1024));
  write('Before');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(8_000);
  let reads = 0;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/browser/text') && url.searchParams.get('preview') === '1') reads++;
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.locator('.file-entry').filter({ hasText: 'model.html' }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Design preview"]');
  await frame.getByText('Before').waitFor();
  // Both polls still run. Give the UI time to apply the new listing before checking the read count.
  const [scan] = await Promise.all([
    page.waitForResponse('**/browser/designs?*watch=model.html*'),
    page.waitForResponse('**/worktrees/changes?*'),
  ]);
  await scan.finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(reads, 1);
  write('After!');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await frame.getByText('After!').waitFor();
  assert.equal(reads, 2);
});
