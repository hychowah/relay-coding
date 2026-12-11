import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';

test('Claude Code composer selects several files, previews pasted screenshots and retains refused drafts', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '33333333-3333-4333-8333-333333333333', short = id.slice(0, 8);
  const root = join(dir, 'repo');
  const saved = transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  const config = join(dir, 'claude');
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: short, sessionId: id, pid: process.pid, status: 'busy' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: false, code: 'ENOJOB' });

  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const local = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const origin = 'https://coding.example.test', path = `/api/conversations/claude/${id}/messages`;
  const submitted: { requestId: string; files: { filename: string; content: string }[]; text: string }[] = [];
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === path) submitted.push(route.request().postDataJSON());
    // Skip the persistent event streams. The running session also refreshes its transcript by polling.
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
  const message = page.getByRole('textbox', { name: 'Message' });
  const selected = page.locator('.attachment-tray'), queue = page.getByRole('button', { name: 'Queue', exact: true });
  const pick = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach', exact: true }).click();
    await (await chooser).setFiles(files);
  };
  const choose = async (bytes: string) => {
    await pick([{ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from(bytes) }]);
    await selected.getByText('test.txt').waitFor();
  };
  const send = async () => {
    const [response] = await Promise.all([page.waitForResponse(origin + path), queue.click()]);
    return response.status();
  };
  await message.fill('Review this.');
  await choose('first file');
  assert.equal(submitted.length, 0);
  assert.equal(await send(), 502);
  await page.getByText(/could not accept|could not deliver/).waitFor();
  assert.equal(await message.inputValue(), 'Review this.');
  await selected.getByText('test.txt').waitFor();
  assert.equal(await send(), 502);
  assert.equal(submitted[0].requestId, submitted[1].requestId);
  await selected.getByRole('button', { name: 'Remove test.txt' }).click();
  await choose('different bytes');
  assert.equal(await send(), 502);
  assert.notEqual(submitted[2].requestId, submitted[1].requestId);
  assert.deepEqual(submitted[2].files.map((file) => Buffer.from(file.content, 'base64').toString()), ['different bytes']);

  await selected.getByRole('button', { name: 'Remove test.txt' }).click();
  // The draft's retry attempt is kept with it in this browser (src/view/drafts.js); removing the file cleared it.
  await page.addInitScript(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith('coding.draft:'));
    const draft = key && JSON.parse(localStorage.getItem(key)!);
    sessionStorage.setItem('test:attachment-retry-cleared', String(!!draft && draft.text === 'Review this.' && !draft.attempt));
  });
  await page.waitForTimeout(1100); // A version check waits for one second without input.
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('test:attachment-retry-cleared')), 'true');
  assert.equal(await message.inputValue(), 'Review this.');
  await message.fill('');
  // Synthetic clipboard event with a PNG, equivalent to the file exposed by a native screenshot paste.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2sAAAAASUVORK5CYII=';
  await message.evaluate((element, png) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, png);
  await selected.getByText('image.png').waitFor();
  // The pasted image shows a preview drawn from the page's own object URL.
  const preview = selected.locator('.attachment-chip').filter({ hasText: 'image.png' }).locator('img');
  await page.waitForFunction((image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0, await preview.elementHandle());
  const previewUrl = await preview.getAttribute('src');
  assert.match(previewUrl!, /^blob:/);
  // The page's CSP allows blob: only for images, so an image load is the probe of whether the URL is still live.
  const loads = (url: string) => page.evaluate((url) => new Promise((done) => {
    const image = new Image();
    image.onload = () => done('loaded');
    image.onerror = () => done('revoked');
    image.src = url;
  }), url);
  assert.equal(await loads(previewUrl!), 'loaded');
  // A multi-select pick appends to the paste, in order.
  await pick(['notes.txt', 'extra.txt'].map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })));
  await selected.getByText('extra.txt').waitFor();
  assert.deepEqual(await selected.locator('.attached-name').allTextContents(), ['image.png', 'notes.txt', 'extra.txt']);
  // A pick past ten files is refused as a whole, and the chosen files stay.
  await pick(Array.from({ length: 8 }, (_, i) => ({ name: `more-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') })));
  await page.getByText(/Attach up to 10 nonempty files/).waitFor();
  assert.equal(await selected.locator('.attachment-chip').count(), 3);
  await selected.getByRole('button', { name: 'Remove extra.txt' }).click();
  await page.getByText('extra.txt').waitFor({ state: 'hidden' });
  assert.equal(submitted.length, 3);
  daemon.answer({ ok: true, op: 'reply' });
  assert.equal(await send(), 200);
  await selected.waitFor({ state: 'hidden' });
  // Sending removed the chips, and their previews with them.
  assert.equal(await loads(previewUrl!), 'revoked');
  const notice = page.getByText('Follow-up queued for Claude’s next turn.');
  await notice.waitFor();
  assert.deepEqual([submitted[3].text, submitted[3].files.map((file) => file.filename), submitted[3].files[0].content],
    ['', ['image.png', 'notes.txt'], png]);
  const prompt = daemon.requests.at(-1)!.text, lines = prompt.split('\n');
  assert.equal(lines.length, 4);
  const stagedPath = (line: string) => line.slice('Read the attached file at @"'.length, -1);
  assert.equal(readFileSync(stagedPath(lines[1])).toString('base64'), png);
  assert.equal(readFileSync(stagedPath(lines[3])).toString(), 'notes.txt');
  const queued = { ...said('queued-screenshot', 40, 'user', prompt), type: 'attachment',
    attachment: { type: 'queued_command', source_uuid: 'pasted-screenshot', origin: { kind: 'human' },
      commandMode: 'prompt', humanTurn: true, prompt } };
  appendFileSync(saved, JSON.stringify(queued) + '\n');
  await page.locator('.user .attached-name').getByText('image.png').waitFor({ timeout: 10_000 });
  await page.locator('.user .attached-name').getByText('notes.txt').waitFor();
  await notice.waitFor({ state: 'hidden' });
});
