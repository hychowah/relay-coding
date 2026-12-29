import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameLocator, Locator, Page, Route } from 'playwright';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, codexLines, gitTarget, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// Click through the screen's overlay at the scaled position of the visible element.
async function pick(page: Page, element: Locator, offset?: number) {
  const bounds = await element.boundingBox();
  assert.ok(bounds);
  await page.mouse.click(bounds.x + (offset ?? bounds.width / 2), bounds.y + (offset ?? bounds.height / 2));
}

// Design opens the canvas only once the worktree's design listing has answered, which its count shows. Pressed
// before that, it opens the Code only layout's design pane instead.
async function openCanvas(page: Page | FrameLocator, designs: number) {
  const design = page.getByRole('button', { name: 'Design', exact: true });
  await design.locator('.count').filter({ hasText: new RegExp(`^${designs}$`) }).waitFor();
  await design.click();
}

// Pick a destination from the comment's short list, opening it first when a session is already chosen.
async function chooseSession(destination: Locator, id: string) {
  const change = destination.getByRole('button', { name: 'Change session' });
  if (await change.count()) await change.click();
  await destination.locator('li button').and(destination.getByTitle(new RegExp(id.slice(0, 8)))).click();
}

test('desktop and phone designs load embedded images without fetching linked images', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local } = await servedPage(t, app);
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return ['webp', 'png', 'jpeg'].map((type) => canvas.toDataURL('image/' + type));
  });
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  writeFileSync(join(folder, 'photos.html'), images.map((src) => `<img src="${src}">`).join('') +
    '<img src="/photo.png"><img src="https://example.test/photo.png">');
  const requests: string[] = [];
  await page.route('**/photo.png', (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await openCanvas(page, 1);
  for (const title of ['Desktop design', 'Phone design']) {
    const frame = page.frameLocator(`iframe[title="${title}"]`);
    const widths = await frame.locator('body').evaluate(async () => Promise.all(
      Array.from(document.images, async (image) => image.decode().then(() => image.naturalWidth, () => 0))));
    assert.deepEqual(widths, [1, 1, 1, 0, 0], title);
  }
  assert.deepEqual(requests, []);
});

test('the canvas shows actual progress, detects a pause and retries a stalled design', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  writeFileSync(join(folder, 'slow.html'), '<h1>Ready</h1>');
  let reads = 0;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const { page, local } = await servedPage(t, { fetch(request) {
    if (new URL(request.url).pathname.endsWith('/browser/text') && ++reads === 1)
      return new Response(body,
        { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    return app.fetch(request);
  } });
  page.setDefaultTimeout(5_000);
  await page.clock.install();
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const request = page.waitForRequest('**/browser/text?*');
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const original = await request;
  await canvas.getByText('Waiting for the design…').waitFor();
  stream.enqueue(new TextEncoder().encode('{"text":"'.padEnd(2048)));
  await canvas.getByText(/2.0 KiB received/).waitFor();
  const retry = canvas.getByRole('button', { name: 'Retry' });
  assert.equal(await retry.count(), 0);
  await page.clock.fastForward(11_000);
  await canvas.getByText(/No new data/).waitFor();
  await canvas.getByText(/[1-9]\d+s elapsed/).waitFor();
  assert.equal(reads, 1);
  stream.enqueue(new TextEncoder().encode(' '.repeat(2048)));
  await canvas.getByText(/4.0 KiB received/).waitFor();
  await retry.waitFor({ state: 'hidden' });
  await page.clock.fastForward(11_000);
  const cancelled = page.waitForEvent('requestfailed', (r) => r === original);
  await retry.click();
  await cancelled;
  await canvas.frameLocator('iframe[title="Desktop design"]').getByText('Ready').waitFor();
  assert.equal(reads, 2);
  assert.equal(await retry.count(), 0);
});

test('a newer design revision supersedes a stalled read and stays cached only in this worktree', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const file = join(dir, 'repo', '.design', 'demo.html');
  for (const repo of ['repo', 'repo-fix-x']) mkdirSync(join(dir, repo, '.design'));
  writeFileSync(file, '<h1>One</h1>');
  writeFileSync(join(dir, 'repo-fix-x', '.design', 'demo.html'), '<h1>Fix</h1>');
  let reads = 0;
  const { page, local } = await servedPage(t, { fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/browser/text') && url.searchParams.has('preview') && ++reads === 2)
      return new Response(new ReadableStream(), { headers: { 'Cache-Control': 'no-store' } });
    return app.fetch(request);
  } });
  page.setDefaultTimeout(5000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const desktop = page.frameLocator('[title="Desktop design"]');
  await openCanvas(page, 1);
  await desktop.getByText('One').waitFor();
  const edit = async (title: string) => {
    writeFileSync(file, '<h1>' + title + '</h1>');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  const next = page.waitForRequest('**/browser/text?*preview=1');
  await edit('Two');
  const stalled = await next;
  const cancelled = page.waitForEvent('requestfailed', (request) => request === stalled);
  await edit('New');
  await cancelled;
  await desktop.getByText('New').waitFor();
  await button('Close canvas').click();
  await openCanvas(page, 1);
  await desktop.getByText('New').waitFor();
  assert.equal(reads, 3);
  for (const [branch, title] of [['fix-x', 'Fix'], ['main', 'New']]) {
    await button('Close canvas').click();
    await button('Browse ' + branch).click();
    await openCanvas(page, 1);
    await desktop.getByText(title).waitFor();
  }
  assert.equal(reads, 5);
});

test('the canvas keeps at most three downloaded designs', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  for (const name of ['A', 'B', 'C', 'D']) writeFileSync(join(folder, name + '.html'), '<h1>' + name + '</h1>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(5000);
  const reads: string[] = [];
  page.on('request', (request) => {
    const params = new URL(request.url()).searchParams;
    if (params.has('preview')) reads.push(params.get('path')!);
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await openCanvas(page, 4);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const heading = canvas.frameLocator('[title="Desktop design"]').locator('h1');
  const first = await heading.innerText();
  const others = ['A', 'B', 'C', 'D'].filter((name) => name !== first);
  for (const name of [...others, others[0], first]) {
    await canvas.getByLabel(/^Design file:/).click();
    await canvas.getByRole('button', { name: new RegExp(name + '\\.html') }).click();
    await heading.filter({ hasText: name }).waitFor();
  }
  assert.deepEqual(reads, [first, ...others, first].map((name) => '.design/' + name + '.html'));
});

test('an incomplete design response offers Retry instead of staying on the loading screen', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  writeFileSync(join(folder, 'retry.html'), '<h1>Recovered</h1>');
  const { page, local } = await servedPage(t, app);
  await page.clock.install();
  await page.route('**/browser/text?*', (route) => route.fulfill({ contentType: 'application/json', body: '{"text":' }), { times: 1 });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  await canvas.getByText('The design response was incomplete.').waitFor();
  // Leave no chance for the next discovery poll to mask a broken Retry.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)));
  const next = page.waitForRequest('**/browser/text?*', { timeout: 2000 });
  await canvas.getByRole('button', { name: 'Retry' }).click();
  await page.clock.runFor(250);
  await next;
  await page.clock.resume();
  await canvas.frameLocator('iframe[title="Desktop design"]').getByText('Recovered').waitFor();
});

test('large local HTML stays isolated in previews and downloads with its own scripts intact', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design', 'offline');
  mkdirSync(folder, { recursive: true });
  const file = 'Assembly-3D.html';
  const source = '\uFEFF<h1>Assembly 零件</h1><script>document.querySelector("h1").remove()</script>'
    + '<script type="application/octet-stream">' + 'A'.repeat(7 * 1024 * 1024) + '</script><p>End</p>';
  writeFileSync(join(folder, file), source);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(10_000);
  let previewReads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).searchParams.has('preview')) previewReads++;
  });
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('.canvas-unavailable')?.textContent?.includes('Preparing preview'))
        document.documentElement.dataset.preparing = 'seen';
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  for (const title of ['Desktop design', 'Phone design']) {
    const frame = canvas.frameLocator(`iframe[title="${title}"]`);
    await frame.getByText('End', { exact: true }).waitFor();
    assert.equal(await frame.locator('h1').textContent(), 'Assembly 零件');
  }
  assert.equal(await page.locator('html').getAttribute('data-preparing'), 'seen');
  assert.ok(await canvas.getByRole('button', { name: 'Versions' }).isDisabled());
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const pending = page.waitForEvent('download');
  await canvas.getByRole('button', { name: 'Download HTML' }).click();
  const saved = await pending;
  assert.equal(saved.suggestedFilename(), file);
  assert.ok(readFileSync(await saved.path()).equals(Buffer.from(source)));
  await canvas.getByRole('button', { name: 'Source' }).click();
  await page.getByText(/larger than 512 KiB/).waitFor();
  await button('Preview').click();
  await page.frameLocator('iframe[title="Design preview"]').getByText('Assembly 零件').waitFor();
  await button('Download HTML').waitFor();
  assert.equal(previewReads, 1, 'Files reuses the large preview from the canvas');
  assert.ok(await button('Versions').isDisabled());
  await button('Source').click();
  await page.getByText(/larger than 512 KiB/).waitFor();
  assert.equal(await page.locator('.cm-content').count(), 0);
});

test('Relay’s default frame opens an app-owned save link without rendering workspace HTML in the tab', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  const file = '<em>example.html';
  const source = '<h2>Site</h2><script>document.body.remove()</script>';
  writeFileSync(join(folder, file), source);
  const { page, local } = await servedPage(t, app, { permissions: ['local-network-access'] });
  page.setDefaultTimeout(8000);
  await page.route(parent + '/', (route) => route.fulfill({ contentType: 'text/html', body:
    `<iframe width="1000" height="720" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      src="${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(parent);
  const screen = page.frameLocator('iframe');
  await chooseWorkspace(screen, 'Repo');
  await openCanvas(screen, 1);
  const popup = page.waitForEvent('popup');
  await screen.getByRole('button', { name: 'Download HTML' }).click();
  const tab = await popup;
  assert.equal(await tab.locator('h1').textContent(), file);
  assert.equal(await tab.locator('em, h2, script').count(), 0);
  assert.ok(await tab.evaluate(() => window.opener === null));
  const pending = tab.waitForEvent('download');
  await tab.getByRole('link', { name: 'Save HTML file' }).click();
  assert.equal(readFileSync(await (await pending).path(), 'utf8'), source);
});

test('the canvas compares interactive layouts and sends a selected element only to the chosen session', async (t) => {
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
    <img src="/canvas-probe"><form name="elementFromPoint" action="/canvas-probe"><button>Submit</button></form>
    <a href="/canvas-probe">Link</a><input type="password"><p id="1">One</p><p id="hidden${hidden}">Fallback</p>
    <x-\u200Btag>Hidden tag</x-\u200Btag><div id="card">Card <span contenteditable="true">Editable</span></div>`);
  let previewReads = 0;
  const unexpected: string[] = [];
  const { page, local } = await servedPage(t, { fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.endsWith('/browser/text') && url.searchParams.has('preview')) previewReads++;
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
  const secondId = (await second).url().split('/').at(-1)!;
  await page.locator('.composer textarea').filter({ visible: true }).waitFor();
  await message.fill('Second draft');
  await openCanvas(page, 1);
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
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, phone.locator('input'));
  await canvas.getByText(/input:nth-child/).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /private/);
  await button('Cancel comment').click();
  await pick(page, phone.getByText('Card'), 3);
  await canvas.locator('.canvas-element code').filter({ hasText: 'Selector: "#card"' }).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /private note/);
  await button('Cancel comment').click();
  await pick(page, phone.getByText('One'));
  await canvas.locator('.canvas-element code').filter({ hasText: JSON.stringify('#\\31 ').slice(1, -2) }).waitFor();
  await button('Cancel comment').click();
  await pick(page, phone.getByText('Fallback'));
  await canvas.locator('.canvas-element code').filter({ hasText: 'p:nth-child' }).waitFor();
  assert.doesNotMatch(await canvas.innerText(), /hidden/);
  await button('Cancel comment').click();
  await pick(page, phone.getByText('Hidden tag'));
  await canvas.getByText(/No unique selector/).waitFor();
  assert.equal(await canvas.getByRole('button', { name: 'Send', exact: true }).count(), 0);
  await pick(page, phone.getByText('Pay now'));
  const comment = canvas.getByRole('textbox', { name: 'Comment' });
  await comment.waitFor();
  assert.ok(await comment.evaluate((el) => el === document.activeElement));
  const text = 'Make the phone button larger.\nKeep the color.';
  await comment.fill(text);
  await pick(page, desktop.getByText('Menu'));
  assert.equal(await comment.inputValue(), text);
  await canvas.locator('.canvas-element code').filter({ hasText: 'Selector: "#pay"' }).waitFor();
  // The open conversation starts chosen, so sending is one press away.
  const destination = canvas.getByRole('group', { name: 'Destination session' });
  await destination.locator('strong').and(destination.getByTitle(new RegExp(secondId.slice(0, 8)))).waitFor();
  await canvas.getByRole('button', { name: 'Send', exact: true, disabled: false }).waitFor();
  await destination.getByRole('button', { name: 'Change session' }).click();
  assert.equal(await destination.locator('li').count(), 2);
  assert.equal(await destination.getByTitle(/33333333/).count(), 0);
  assert.equal(await destination.getByRole('searchbox').count(), 0);
  const other = ids.slice(0, 2).find((id) => id !== secondId)!;
  const target = '/api/conversations/codex/' + other;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + target, async (route) => { await pending; await route.continue(); }, { times: 1 });
  const loading = page.waitForRequest('**' + target);
  try {
    await chooseSession(destination, other);
    await loading;
    assert.ok(await canvas.getByRole('button', { name: 'Send', exact: true }).isDisabled());
  } finally { release(); }
  await canvas.getByRole('button', { name: 'Send', exact: true, disabled: false }).waitFor();
  for (const value of ['', '  ']) {
    await comment.fill(value);
    assert.ok(await canvas.getByRole('button', { name: 'Send', exact: true }).isDisabled());
  }
  await comment.fill(text);
  // A send under way holds the card and the canvas; one that got no answer keeps the note, and its retry the request ID.
  const sends: { path: string; text: string; requestId: string }[] = [];
  let answer!: (route: Route) => Promise<void>, held = Promise.resolve();
  await page.route('**/messages', async (route) => {
    sends.push({ path: new URL(route.request().url()).pathname, ...route.request().postDataJSON() });
    await held;
    await answer(route);
  });
  held = new Promise<void>((resolve) => { release = resolve; });
  answer = (route) => route.abort();
  await canvas.getByRole('button', { name: 'Send', exact: true }).click();
  await canvas.getByText('Sending your comment…').waitFor();
  assert.ok(await button('Close canvas').isDisabled());
  // Chromium closes a dialog itself on a second Escape, so the canvas has to come back.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.ok(await canvas.evaluate((node) => node.matches(':modal')));
  release();
  await canvas.getByRole('alert').filter({ hasText: 'The send could not be confirmed.' }).waitFor();
  assert.equal(await comment.inputValue(), text);
  assert.ok(await comment.evaluate((el) => el === document.activeElement));
  answer = (route) => route.fulfill({ json: {} });
  await canvas.getByRole('button', { name: 'Send', exact: true }).click();
  await canvas.getByText(/^Sent to .* · Click an element to comment again$/).waitFor();
  assert.equal(await comment.count(), 0);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0], sends[1]);
  assert.equal(sends[0].path, target + '/messages');
  assert.equal(sends[0].text, 'Design element in ".design/demo.html" · Phone (390 × 844px)\nSelector: "#pay"\nLabel: "Pay now"\nRequested change: ' + text);
  assert.doesNotMatch(sends[0].text, /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u0085]/u);
  // The canvas stays for the next comment, which is a message of its own. A refused one can move to the draft.
  await pick(page, phone.getByText('Card'), 3);
  await comment.fill('Round the card.');
  answer = (route) => route.fulfill({ status: 502, json: { error: 'The message was not sent: no worker.' } });
  assert.equal(await button('Add to draft').count(), 0);
  await canvas.getByRole('button', { name: 'Send', exact: true }).click();
  await canvas.getByRole('alert').filter({ hasText: 'no worker' }).waitFor();
  // The reason belongs to the session that refused, not to another one chosen since.
  await chooseSession(destination, secondId);
  await canvas.getByRole('button', { name: 'Send', exact: true, disabled: false }).waitFor();
  assert.equal(await canvas.getByRole('alert').count() + await button('Add to draft').count(), 0);
  await chooseSession(destination, other);
  assert.notEqual(sends[2].requestId, sends[0].requestId);
  await canvas.getByRole('button', { name: 'Add to draft', disabled: false }).click();
  await canvas.waitFor({ state: 'hidden' });
  // The sent comment never reached the draft the session already had.
  assert.match(await message.inputValue(), /^First draft\n\nDesign element in .*\nSelector: "#card"\n(Label: .*\n)?Requested change: Round the card\.$/);
  await row.nth(1).click();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === 'Second draft');
  await button('Design').click();
  await button('Comment').click();
  await pick(page, desktop.getByText('Menu'));
  assert.equal(previewReads, 1, 'returning after Add to draft reuses the working HTML');
  await comment.fill('Tighten the menu');
  await destination.waitFor();
  await page.route('**' + target, (route) => route.fulfill({ status: 502, json: { error: 'Session unreachable' } }));
  await chooseSession(destination, other);
  await canvas.getByText('Session unreachable').waitFor();
  assert.equal(await comment.inputValue(), 'Tighten the menu');
  assert.ok(await canvas.getByRole('button', { name: 'Send', exact: true }).isDisabled());
  await chooseSession(destination, secondId);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === 'Second draft');
  writeFileSync(join(root, '.design', 'ahead.html'), '<h1>Different file</h1>');
  writeFileSync(file, '<meta http-equiv="refresh" content="0;url=/">');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await canvas.getByText(/This file redirects/).waitFor();
  assert.equal(await canvas.locator('iframe').count(), 0);
  assert.equal(await comment.inputValue(), 'Tighten the menu');
  writeFileSync(file, '<h1>New layout</h1>');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await desktop.getByText('New layout').waitFor();
  assert.equal(await canvas.getByLabel('Destination session').count(), 0);
  await canvas.getByText(/Design changed/).waitFor();
  assert.ok(await canvas.evaluate((node) => node.matches(':modal')));
  await button('Interact').click();
  await button('Pan').click();
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, desktop.getByText('New layout'));
  await destination.locator('strong').and(destination.getByTitle(new RegExp(secondId.slice(0, 8)))).waitFor();
  assert.equal(await comment.inputValue(), 'Tighten the menu');
  await page.keyboard.press('Escape');
  await comment.waitFor({ state: 'hidden' });
  await button('Close canvas').click();
  assert.deepEqual(unexpected, []);
});

test('a design that animates hundreds of elements at once is shown at its end state, and a few animations still play', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const folder = join(dir, 'repo', '.design');
  mkdirSync(folder);
  const write = (name: string, start: string, count: number, rules = '') => writeFileSync(join(folder, name), `<style>i { display: inline-block }
    @keyframes arrive { from { opacity: 0 } to { opacity: .5 } } ${start} { animation: arrive 60s both !important }
    ${rules}</style><img name="getAnimations"><input type="checkbox">${'<i>x</i>'.repeat(count)}`);
  // One starts its motion as it loads, one on a press, one follows the scroll, and one is light but fades every colour
  // on a press. The last written opens first.
  const files: [string, string, number, string?][] = [['light.html', 'i:nth-of-type(-n+20)', 600, ':checked ~ i { color: red } i { transition: color 60s }'],
    ['scroll.html', 'i', 600, 'i { animation-timeline: view() !important }'], ['press.html', ':checked ~ i', 600], ['load.html', 'i', 600]];
  files.forEach(([name, start, count, rules], index) => {
    write(name, start, count, rules);
    utimesSync(join(folder, name), index + 1, index + 1);
  });
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  const devtools = await page.context().newCDPSession(page);
  let layers = 0;
  devtools.on('LayerTree.layerTreeDidChange', (event) => { layers = Math.max(layers, event.layers?.length ?? 0); });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await devtools.send('LayerTree.enable');
  await openCanvas(page, 4);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const status = canvas.getByText('Motion is off: this design runs too many animations at once');
  const frame = canvas.frameLocator('iframe[title="Desktop design"]');
  const opacity = () => frame.locator('i').first().evaluate((element) => getComputedStyle(element).opacity);
  const choose = async (name: string) => {
    await canvas.locator('.canvas-files summary').click();
    await canvas.getByRole('list', { name: 'Designs' }).getByRole('button', { name }).click();
  };
  await status.waitFor();
  assert.equal(await opacity(), '0.5');
  // Its elements can still be picked.
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, frame.locator('i').first());
  await canvas.getByText('i:nth-child(3)').waitFor();
  await canvas.getByRole('button', { name: 'Cancel comment' }).click();

  await choose('press.html');
  await frame.locator('input').waitFor();
  assert.equal(await status.count(), 0);
  assert.equal(await opacity(), '1');
  await frame.locator('input').click();
  await status.waitFor();
  assert.equal(await opacity(), '0.5');

  await choose('scroll.html');
  await status.waitFor();
  assert.equal(await opacity(), '0.5');
  await page.waitForTimeout(100);
  assert.ok(layers > 0 && layers < 200, `${layers} layers`);

  await choose('light.html');
  await frame.locator('input').click();
  await page.waitForTimeout(300);
  assert.ok(Number(await opacity()) < .1);
  assert.equal(await status.count(), 0);
  // The code pane's frame runs no script to count with, so nothing moves there.
  await canvas.getByRole('button', { name: 'Source' }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  assert.equal(await page.frameLocator('iframe[title="Design preview"]').locator('i').first()
    .evaluate((element) => getComputedStyle(element).opacity), '0.5');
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
    assert.equal(await canvas.getByRole('button', { name: 'Download HTML' }).count(), 0);
    assert.equal(await canvas.getByRole('button', { name: 'Comment' }).count(), 0);
    assert.deepEqual(await canvas.locator('iframe').evaluateAll((frames) => frames.map((frame) => frame.getAttribute('sandbox'))), ['', '']);
    await button('Close canvas').click();
  };
  // Design opens the canvas on the working file; its Versions leaves the canvas for the version editor.
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  await canvas.locator('iframe').nth(1).waitFor();
  assert.equal(await canvas.getByRole('button', { name: 'Comment' }).count(), 0);
  assert.deepEqual(await canvas.locator('iframe').evaluateAll((frames) => frames.map((frame) => frame.getAttribute('sandbox'))), ['', '']);
  await canvas.getByRole('button', { name: 'Versions' }).click();
  await canvas.waitFor({ state: 'hidden' });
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
  const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => `7777777${n}-aaaa-4111-8111-111111111111`), id = ids[0];
  // The later the id, the more recently it was used.
  ids.forEach((each, n) => {
    const lines = codexLines(each);
    lines[0].payload.cwd = folder;
    lines[2].payload.content[0].text = `Session ${n + 1}: check the meeting we had two or three weeks ago on the gearbox`;
    transcript(dir, 'codex', each, lines, Date.now() - (ids.length - n) * 60_000);
  });
  mkdirSync(join(folder, '.design'));
  writeFileSync(join(folder, '.design', 'alias.html'), '<button id="buy">Buy</button>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, added.name);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Browse fix-x').click();
  await openCanvas(page, 1);
  await button('Comment').click();
  await pick(page, page.frameLocator('[title="Desktop design"]').getByText('Buy'));
  await page.getByRole('textbox', { name: 'Comment' }).fill('Rename this');
  // With no session open, the most recent few show and typing finds the rest.
  const destination = page.getByRole('group', { name: 'Destination session' });
  assert.deepEqual((await destination.locator('li button').evaluateAll((rows) => rows.map((row) => (row as HTMLElement).title.split(' · ').at(-1)))),
    ids.slice(2).reverse().map((each) => each.slice(0, 8)));
  await destination.getByText('2 more. Type to narrow.').waitFor();
  // A title longer than the card is cut short inside it, so nothing scrolls sideways out of reach.
  const card = page.getByRole('region', { name: 'Element comment' });
  assert.ok(await destination.locator('.title').first().evaluate((el) => el.scrollWidth > el.clientWidth));
  assert.equal(await card.evaluate((el) => el.scrollWidth - el.clientWidth), 0);
  const search = destination.getByRole('searchbox', { name: 'Find a session' });
  await search.fill('no such session');
  await destination.getByText('No session matches.').waitFor();
  await search.fill('77777771');
  assert.equal(await destination.locator('li').count(), 1);
  await search.press('Enter');
  await destination.locator('strong').and(destination.getByTitle(new RegExp(id.slice(0, 8)))).waitFor();
  // Cancel after Change keeps the session already chosen.
  await destination.getByRole('button', { name: 'Change session' }).click();
  await destination.getByRole('button', { name: 'Cancel' }).click();
  await destination.locator('strong').and(destination.getByTitle(new RegExp(id.slice(0, 8)))).waitFor();
  const sent = page.waitForRequest('**/messages');
  await page.route('**/messages', (route) => route.fulfill({ json: {} }));
  await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true, disabled: false }).click();
  assert.match((await sent).postDataJSON().text, /alias.html.*Desktop.*\nSelector: "#buy"/);
  await page.getByText(/^Sent to /).waitFor();
});

test('the comment button follows the status of its Claude Code session, and its send goes on when the design changes meanwhile', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '88888888-aaaa-4111-8111-111111111111', root = join(dir, 'repo');
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  mkdirSync(join(root, '.design'));
  const file = join(root, '.design', 'card.html');
  writeFileSync(file, '<button id="buy">Buy</button>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/messages', async (route) => { await held; await route.fulfill({ json: { status: 'queued' } }); });
  // The transcript alone reads as stopped; the page is told the other states.
  let status: string | undefined = 'blocked', asking = false;
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const response = await route.fetch(), json = await response.json();
    if (status) json.session.status = status;
    if (asking) json.session.asking = true;
    await route.fulfill({ response, json });
  });
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').click();
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, canvas.frameLocator('[title="Desktop design"]').getByText('Buy'));
  const comment = canvas.getByRole('textbox', { name: 'Comment' });
  await comment.fill('Rename this');
  await canvas.getByText('This session is waiting for your answer. Answer it in Chat first.').waitFor();
  assert.ok(await canvas.getByRole('button', { name: 'Send', exact: true }).isDisabled());
  status = 'running';
  await refresh();
  await canvas.getByRole('button', { name: 'Queue', exact: true, disabled: false }).waitFor();
  // A question of the agent's own form takes no comment; a reply that only asks does.
  [status, asking] = ['waiting', true];
  await refresh();
  await canvas.getByText('This session is waiting for your answer. Answer it in Chat first.').waitFor();
  status = undefined;
  await refresh();
  const sent = page.waitForRequest('**/messages');
  await canvas.getByRole('button', { name: 'Resume and send', disabled: false }).click();
  assert.equal((await sent).postDataJSON().resume, true);
  // The session rewrites the design before the send settles, which redraws both boards.
  writeFileSync(file, '<button id="buy">Order</button>');
  await refresh();
  const redrawn = canvas.frameLocator('[title="Desktop design"]').getByText('Order');
  await redrawn.waitFor();
  await canvas.getByText('Sending your comment…').waitFor();
  // No second pick takes the note while it is being sent.
  await pick(page, redrawn);
  await page.waitForTimeout(100);
  assert.equal(await comment.count(), 0);
  release();
  await canvas.getByText(/^Queued for Login fix/).waitFor();
  assert.equal(await comment.count(), 0);
});

test('a comment sends only what its card shows and keeps its element, note and reason through late picks and failed checks', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '99999999-aaaa-4111-8111-111111111111', root = join(dir, 'repo');
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  mkdirSync(join(root, '.design'));
  const file = join(root, '.design', 'odd\u202E\u200B\u{E0041}.html');
  writeFileSync(file, '<button id="first">First</button><button id="second">Second</button>');
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6000);
  // Holds a frame's answer to a click until the test lets it through.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const late = window as any;
    window.addEventListener('message', (event) => {
      if (!late.hold || !event.data?.selector) return;
      event.stopImmediatePropagation();
      late.answer = { data: event.data, origin: event.origin, source: event.source };
    });
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').click();
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const desktop = canvas.frameLocator('[title="Desktop design"]');
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, desktop.getByText('First'));
  const comment = canvas.getByRole('textbox', { name: 'Comment' });
  await comment.waitFor();
  await page.evaluate(() => { (window as any).hold = true; });
  await pick(page, desktop.getByText('Second'));
  await page.waitForFunction(() => (window as any).answer);
  await comment.fill('Rename this');
  await page.evaluate(() => {
    const late = window as any;
    late.hold = false;
    window.dispatchEvent(new MessageEvent('message', late.answer));
  });
  await page.waitForTimeout(100);
  const shown = await canvas.locator('.canvas-element code').innerText();
  assert.equal(shown, 'Design element in ".design/odd\\u{202e}\\u{200b}\\u{e0041}.html" · Desktop (1440 × 900px)\nSelector: "#first"\nLabel: "First"\nRequested change:');
  await page.route('**/messages', (route) => route.fulfill({ status: 409, json: { error: 'A stale record.', staleClaim: true } }));
  const sent = page.waitForRequest('**/messages');
  await canvas.getByRole('button', { name: 'Resume and send', disabled: false }).click();
  assert.equal((await sent).postDataJSON().text, shown + ' Rename this');
  const reason = canvas.getByRole('alert').filter({ hasText: 'A stale record. Choose Add to draft, then finish it in Chat.' });
  await reason.waitFor();
  // A check that fails once says nothing about the files.
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.route('**/browser/designs?*', (route) => route.fulfill({ status: 502, json: { error: 'Try later.' } }));
  const failed = page.waitForResponse((response) => response.url().includes('/browser/designs?') && response.status() === 502);
  await refresh();
  await failed;
  await page.waitForTimeout(100);
  assert.equal(await comment.inputValue(), 'Rename this');
  assert.ok(await reason.isVisible());
  await page.unroute('**/browser/designs?*');
  writeFileSync(file, '<meta http-equiv="refresh" content="0;url=/">');
  await refresh();
  await canvas.getByText(/This file redirects/).waitFor();
  assert.equal(await comment.inputValue(), 'Rename this');
  assert.ok(await reason.isVisible());
});

test('panning a zoomed design keeps a phone comment on its target and the editor on screen', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo', '.design');
  mkdirSync(root);
  writeFileSync(join(root, 'edge.html'), '<button id="edge" style="position:fixed;bottom:4px;right:4px;padding:14px">Save</button>');
  const { page, local } = await servedPage(t, app, { viewport: { width: 1080, height: 740 } });
  page.setDefaultTimeout(5000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await openCanvas(page, 1);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const phone = canvas.frameLocator('[title="Phone design"]').getByText('Save');
  await button('Zoom in').click();
  await button('Pan').click();
  const before = await phone.boundingBox();
  assert.ok(before && before.x > 1080);
  await page.mouse.move(900, 320);
  await page.mouse.down();
  await page.mouse.move(400, 320, { steps: 6 });
  await page.mouse.up();
  const after = await phone.boundingBox();
  assert.ok(after && after.x < 1080);
  await canvas.getByRole('button', { name: 'Comment' }).click();
  await pick(page, phone);
  const card = canvas.getByRole('region', { name: 'Element comment' });
  await card.getByText('#edge').waitFor();
  const bounds = await card.boundingBox();
  assert.ok(bounds && bounds.x + bounds.width < after.x + after.width && bounds.y + bounds.height < 740);
  await card.getByRole('textbox').fill('Keep the Save button visible.');
  await button('Fit both screens').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => innerWidth === 390);
  const mobile = await card.boundingBox();
  assert.ok(mobile && mobile.x >= 0 && mobile.x + mobile.width <= 390 && mobile.y + mobile.height <= 844);
  assert.equal(await card.getByRole('textbox').inputValue(), 'Keep the Save button visible.');
  // A deployment waits even when the author pauses to inspect the layout.
  await page.waitForTimeout(1100);
  let checked = false;
  await page.route('**/api/version', (route) => {
    checked = true;
    return route.fulfill({ json: { version: 'a'.repeat(64) } });
  }, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await button('Cancel comment').click();
  await card.waitFor({ state: 'hidden' });
  assert.equal(checked, false);
  await button('Interact').click();
  await button('Close canvas').click();
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  assert.equal(checked, true);
});

test('Design opens the newest design full screen; the wheel zooms around the pointer and a drag pans', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo', '.design');
  mkdirSync(root);
  writeFileSync(join(root, 'older.html'), '<h1>Older design</h1>');
  writeFileSync(join(root, 'newer.html'), '<h1 style="margin:200px">Newer design</h1>');
  const hour = Date.now() / 1000 - 3600;
  utimesSync(join(root, 'older.html'), hour, hour);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(5000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  assert.deepEqual(await page.locator('.view-modes button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
    ['Chat', 'Code only', 'Terminal']);
  await openCanvas(page, 2);
  const canvas = page.getByRole('dialog', { name: 'Design canvas' });
  const desktop = canvas.frameLocator('[title="Desktop design"]');
  const heading = desktop.getByText('Newer design');
  await heading.waitFor();
  // The file menu switches designs without leaving the canvas.
  await canvas.getByLabel('Design file: .design/newer.html').click();
  await canvas.getByRole('button', { name: /older\.html/ }).click();
  await desktop.getByText('Older design').waitFor();
  await canvas.getByLabel('Design file: .design/older.html').click();
  await canvas.getByRole('button', { name: /newer\.html/ }).click();
  await heading.waitFor();
  // Over a board in Comment mode the wheel reaches the canvas: zoom in and keep that point under the pointer.
  await canvas.getByRole('button', { name: 'Comment' }).click();
  const fit = await canvas.getByRole('button', { name: 'Fit both screens' }).innerText();
  const before = (await heading.boundingBox())!;
  const at = { x: before.x + 4, y: before.y + before.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(0, -400);
  await page.waitForFunction((fit) => document.querySelector('[aria-label="Fit both screens"]')?.textContent !== fit, fit);
  const zoomed = (await heading.boundingBox())!;
  assert.ok(zoomed.width > before.width * 1.5);
  assert.ok(Math.abs(zoomed.x + 4 * zoomed.width / before.width - at.x) < 12 && Math.abs(zoomed.y + zoomed.height / 2 - at.y) < 12);
  // A drag across the board pans instead of picking; a click there still picks.
  await page.mouse.down();
  await page.mouse.move(at.x - 300, at.y - 150, { steps: 8 });
  await page.mouse.up();
  const moved = (await heading.boundingBox())!;
  assert.ok(Math.abs(moved.x - (zoomed.x - 300)) < 12 && Math.abs(moved.y - (zoomed.y - 150)) < 12);
  assert.equal(await canvas.getByRole('region', { name: 'Element comment' }).count(), 0);
  await pick(page, heading);
  await canvas.getByRole('region', { name: 'Element comment' }).waitFor();
  // An unsent note keeps the file menu's actions shut; once cancelled, Source leaves for Code only.
  await canvas.getByRole('textbox', { name: 'Comment' }).fill('Bigger heading');
  await canvas.getByLabel('Design file: .design/newer.html').click();
  assert.ok(await canvas.getByRole('button', { name: /older\.html/ }).isDisabled());
  assert.ok(await canvas.getByRole('button', { name: 'Source', exact: true }).isDisabled());
  await canvas.getByLabel('Design file: .design/newer.html').click();
  await page.getByRole('button', { name: 'Cancel comment', exact: true }).click();
  await canvas.getByRole('button', { name: 'Source', exact: true }).click();
  await canvas.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: 'Code only', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.locator('.cm-content').filter({ hasText: 'Newer design' }).waitFor();
});
