import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, chooseWorkspace, claudeAgents, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';

const first = '66666666-6666-4666-8666-666666666666', second = '77777777-7777-4777-8777-777777777777';

test('an unsent draft stays with its conversation across other sessions, sends still out and reloads, until a day passes or it stops', { timeout: 60_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), config = join(dir, 'claude');
  for (const [id, title] of [[first, 'First session'], [second, 'Second session']])
    transcript(dir, 'claude', id, [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, said('u1', 1, 'user', 'Look at this.'),
      said('a1', 2, 'assistant', [{ type: 'text', text: 'Looked.' }])].map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, JSON.stringify([first, second].map((id) => ({ kind: 'background', id: id.slice(0, 8), sessionId: id,
    pid: process.pid, cwd: root, status: 'idle', state: 'done' }))));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });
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
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  const open = async (title: string) => {
    await page.locator('.session-row .session').filter({ hasText: title }).click();
    await page.locator('.session-heading').getByText(title).waitFor();
  };
  const message = page.getByRole('textbox', { name: 'Message', exact: true });

  await open('First session');
  await message.fill('Draft for the first.');
  await open('Second session');
  assert.equal(await message.inputValue(), '');
  await message.fill('Draft for the second.');
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');
  await open('Second session');
  assert.equal(await message.inputValue(), 'Draft for the second.');

  // A send confirmed after the user left its conversation does not come back as a draft.
  const messages = `${origin}/api/conversations/claude/${second}/messages`;
  let release!: () => Promise<void>;
  await page.route(messages, (route) => { release = () => route.fallback(); }, { times: 1 });
  await Promise.all([page.waitForRequest(messages), page.getByRole('button', { name: 'Send', exact: true }).click()]);
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');
  await Promise.all([page.waitForResponse(messages), release()]);
  await open('Second session');
  assert.equal(await message.inputValue(), '');
  assert.deepEqual(daemon.requests.map((request) => [request.short, request.text]), [[second.slice(0, 8), 'Draft for the second.']]);
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');

  // A deployment refresh while another conversation is shown keeps the draft's text.
  await open('Second session');
  await page.waitForTimeout(1100); // A version check waits for one second without input.
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  await page.locator('.session-heading').getByText('Second session').waitFor();
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');

  // Coming back while a send is still out shows it sending, so it cannot be sent again, and its outcome arrives here.
  await open('Second session');
  await message.fill('Second again.');
  await page.route(messages, (route) => { release = () => route.fallback(); }, { times: 1 });
  await Promise.all([page.waitForRequest(messages), page.getByRole('button', { name: 'Send', exact: true }).click()]);
  await open('First session');
  await open('Second session');
  const sendingButton = page.getByRole('button', { name: 'Sending…', exact: true });
  assert.ok(await sendingButton.isDisabled());
  await Promise.all([page.waitForResponse(messages), release()]);
  await page.waitForFunction(() => (document.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(daemon.requests.map((request) => request.text), ['Draft for the second.', 'Second again.']);

  // A send that fails after the user left keeps the draft and shows why on return.
  await message.fill('Not delivered.');
  await page.route(messages, (route) => { release = () => route.fulfill({ status: 502, json: { error: 'Synthetic refusal.' } }); }, { times: 1 });
  await Promise.all([page.waitForRequest(messages), page.getByRole('button', { name: 'Send', exact: true }).click()]);
  await open('First session');
  await Promise.all([page.waitForResponse(messages), release()]);
  await open('Second session');
  assert.equal(await message.inputValue(), 'Not delivered.');
  await page.getByText('Synthetic refusal.').waitFor();
  assert.equal(daemon.requests.length, 2);

  // Drafts are kept in this browser, so reloading the page keeps them, with a failed send's error until the text changes.
  const reopen = async () => {
    await page.reload();
    await chooseWorkspace(page, 'Repo');
    await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  };
  await reopen();
  await open('Second session');
  assert.equal(await message.inputValue(), 'Not delivered.');
  await page.getByText('Synthetic refusal.').waitFor();
  await message.fill('Not delivered, edited.');
  await open('First session');
  await open('Second session');
  assert.equal(await message.inputValue(), 'Not delivered, edited.');
  assert.equal(await page.getByText('Synthetic refusal.').count(), 0);
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');

  // A draft left untouched for a day goes. The key and its `at` field are drafts.js's storage format.
  await page.evaluate((key) => {
    const record = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...record, at: Date.now() - 25 * 60 * 60 * 1000 }));
  }, `coding.draft:/api/conversations/claude/${second}`);
  await reopen();
  await open('Second session');
  assert.equal(await message.inputValue(), '');

  // A page that comes back while a send was still out warns before the text is sent again.
  await message.fill('Out when reloaded.');
  await page.route(messages, () => {}, { times: 1 });
  await Promise.all([page.waitForRequest(messages), page.getByRole('button', { name: 'Send', exact: true }).click()]);
  await reopen();
  await open('Second session');
  assert.equal(await message.inputValue(), 'Out when reloaded.');
  await page.getByText('The send could not be confirmed. Check the conversation before trying again.').waitFor();

  // A Claude Code conversation that stops while it is not shown drops its draft. One typed while it is stopped stays.
  await open('Second session');
  await message.fill('Kept for the second.');
  // A listing that could not ask Claude Code which conversations run shows them all stopped; it drops nothing.
  writeFileSync(claudeAgents.list, 'not a list');
  await page.waitForTimeout(5_100); // The server keeps Claude Code's agent list for 5 seconds.
  await reopen();
  await page.getByText('Claude Code could not say which of its conversations are running', { exact: false }).waitFor();
  await open('First session');
  assert.equal(await message.inputValue(), 'Draft for the first.');
  await open('Second session');
  assert.equal(await message.inputValue(), 'Kept for the second.');
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: second.slice(0, 8), sessionId: second,
    pid: process.pid, cwd: root, status: 'idle', state: 'done' }]));
  await reopen();
  await open('First session');
  assert.equal(await message.inputValue(), '');
  await message.fill('Typed while stopped.');
  await open('Second session');
  assert.equal(await message.inputValue(), 'Kept for the second.');
  await open('First session');
  assert.equal(await message.inputValue(), 'Typed while stopped.');
  assert.deepEqual(failures, []);
});
