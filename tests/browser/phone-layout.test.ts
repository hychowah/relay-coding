import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';

// The server keeps Claude Code's agent list for 5 seconds per process (src/claude/claude.ts), so one list, written before any
// screen in this file reads it, names every test's worker. Each test's sidebar shows only its own transcripts.
const asking = '44444444-4444-4444-8444-444444444444', idle = '55555555-5555-4555-8555-555555555555';
writeFileSync(claudeAgents.list, JSON.stringify([
  { kind: 'background', id: asking.slice(0, 8), sessionId: asking, pid: process.pid, status: 'waiting' },
  { kind: 'background', id: idle.slice(0, 8), sessionId: idle, pid: process.pid, status: 'idle', state: 'done' },
]));

// A phone-sized touch page that has opened the session titled `title` from the sidebar.
async function openOnPhone(t: { after: (fn: () => unknown) => void }, app: Hono, title: string) {
  // The page passes every request through route.fetch(), and still reads (its workspace listing, say) as the test ends.
  // Closing the browser disposes of the request context such a read is waiting on, and a closed server refuses it, so
  // the routes are let go first, ignoring reads still in flight, then the browser closes, then the server. Hooks run
  // in the order they are added.
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  t.after(async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const local = `http://127.0.0.1:${address.port}`;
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
  await page.locator('.show-bar').click();
  await chooseWorkspace(page, 'Repo');
  // Choosing a workspace folds the sidebar on a phone.
  await page.locator('.show-bar').click();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: title }).click();
  return { page, failures };
}

test('a phone offers Reply for Claude Code\'s questions and opens on their choices', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  transcript(dir, 'claude', asking, claudeLines.map((line) => ({ ...line, cwd: root })));
  const job = join(dir, 'claude', 'jobs', asking.slice(0, 8));
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: asking, tempo: 'blocked', block: { questions: [
    { question: 'When?', options: [{ label: 'Later' }] },
    { question: 'Where?', options: [{ label: 'Here' }] },
  ] } }));
  const { page, failures } = await openOnPhone(t, app, 'Login fix');
  const unfold = page.locator('.composer-unfold');
  await unfold.filter({ hasText: 'Reply' }).waitFor();
  assert.match(await unfold.getAttribute('class') ?? '', /\bprimary\b/);
  const answer = page.getByRole('textbox', { name: 'Your answer to Where?' });
  assert.equal(await answer.isVisible(), false);
  await unfold.tap();
  await answer.waitFor();
  // The choices come first: opening takes the keyboard to no box.
  assert.ok(await page.evaluate(() => !document.activeElement?.matches('textarea')));
  assert.deepEqual(failures, []);
});

test('a phone shows the session title row and a message button until the user opens them', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), config = join(dir, 'claude');
  const paragraphs = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} of a long reply to read on a phone.`);
  transcript(dir, 'claude', idle, [{ type: 'ai-title', aiTitle: 'Phone session', sessionId: 'x' }, said('u1', 1, 'user', 'Explain the change.'),
    said('a1', 2, 'assistant', [{ type: 'text', text: paragraphs.join('\n\n') }])].map((line) => ({ ...line, cwd: root })));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });
  const { page, failures } = await openOnPhone(t, app, 'Phone session');
  await page.locator('.conversation').getByText('Paragraph 30 of a long reply', { exact: false }).waitFor();

  // The heading is one row: the title, its status and the details toggle.
  const header = page.locator('.workbench-header');
  const toggle = header.getByRole('button', { name: 'Session details' });
  const hiddenUntilOpen = [header.locator('.session-details'), header.getByRole('group', { name: 'Layout' }),
    header.getByRole('button', { name: /Review changes/ }), header.getByRole('button', { name: 'Rename' })];
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  for (const hidden of hiddenUntilOpen) assert.equal(await hidden.isVisible(), false);
  const folded = (await header.boundingBox())!.height;
  assert.ok(folded < 50, `the folded heading is ${folded}px tall`);
  // A tap on the title opens the rest; the toggle closes it again.
  await header.locator('h1').tap();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  for (const shown of hiddenUntilOpen) await shown.waitFor();
  await toggle.tap();
  for (const hidden of hiddenUntilOpen) await hidden.waitFor({ state: 'hidden' });

  // The composer folds behind a button. Opening it focuses the message box; Hide folds it with the draft kept.
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  const unfold = page.locator('.composer-unfold');
  const label = async () => (await unfold.textContent())!.replace('✎', '').trim();
  assert.equal(await message.isVisible(), false);
  assert.equal(await label(), 'Message');
  const conversation = page.locator('.conversation');
  const reading = (await conversation.boundingBox())!.height;
  await unfold.tap();
  await message.waitFor();
  // It takes the keyboard on the next frame.
  await page.waitForFunction(() => document.activeElement?.matches('textarea[aria-label="Message"]'));
  // A reader at the end of the conversation stays there as the composer takes its space.
  await page.waitForFunction(() => {
    const el = document.querySelector('.conversation')!;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  });
  assert.ok((await conversation.boundingBox())!.height < reading - 100);
  await message.fill('Keep this draft.');
  await page.getByRole('button', { name: 'Hide', exact: true }).tap();
  await message.waitFor({ state: 'hidden' });
  assert.equal(await label(), 'Draft');

  // A confirmed send folds the composer again.
  await unfold.tap();
  assert.equal(await message.inputValue(), 'Keep this draft.');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await message.waitFor({ state: 'hidden' });
  assert.equal(await label(), 'Message');
  assert.deepEqual(daemon.requests.map((request) => [request.short, request.text]), [[idle.slice(0, 8), 'Keep this draft.']]);

  // A wider screen shows the whole heading and composer, without either toggle.
  await page.setViewportSize({ width: 1000, height: 800 });
  await message.waitFor();
  await header.locator('.session-details').waitFor();
  assert.equal(await toggle.isVisible(), false);
  assert.equal(await unfold.isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Hide', exact: true }).isVisible(), false);
  // There the title is not a toggle: the heading is still folded at phone width again.
  await header.locator('h1').click();
  await page.setViewportSize({ width: 412, height: 860 });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await header.locator('.session-details').waitFor({ state: 'hidden' });
  assert.deepEqual(failures, []);
});
