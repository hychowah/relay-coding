import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, claudeAgents, claudeLines, gitTarget, parent, setup, transcript } from '../fixture.ts';

// Synthetic hapi messages in the shapes hapi stores, as in tests/conversation-actions.test.ts.
const user = (id: string, text: string) => ({ id, localId: null, seq: 1, createdAt: 1_000, content: { role: 'user', content: { type: 'text', text } } });
const reply = (id: string, text: string) => ({ id, localId: null, seq: 2, createdAt: 2_000, content: { role: 'agent', content: { type: 'output',
  data: { type: 'assistant', uuid: id, parentUuid: null, message: { role: 'assistant', content: [{ type: 'text', text }] } } } } });

// A phone-sized touch page that has opened the session titled `title` from the sidebar.
async function openOnPhone(t: { after: (fn: () => unknown) => void }, app: Hono, title: string) {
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
  const page = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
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
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Repo', exact: true }).click();
  // Choosing a workspace folds the sidebar on a phone.
  await page.locator('.show-bar').click();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: title }).click();
  return { page, failures };
}

// This test runs first: the server keeps Claude Code's agent list for 5 seconds per process (src/claude.ts),
// so the list it writes must come before any screen in this file has read one.
test('a phone offers Reply for Claude Code\'s questions and opens on their choices', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '44444444-4444-4444-8444-444444444444', short = id.slice(0, 8), root = join(dir, 'repo');
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: short, sessionId: id, pid: process.pid, status: 'waiting' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  const job = join(dir, 'claude', 'jobs', short);
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: id, tempo: 'blocked', block: { questions: [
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
  const { app, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  const session = { id: 'phone', active: true, thinking: false, createdAt: Date.now(),
    metadata: { name: 'Phone session', path: root, flavor: 'claude' }, agentState: { requests: {} } };
  hapi.behaviour.sessions = [session]; hapi.behaviour.session[session.id] = session;
  const paragraphs = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} of a long reply to read on a phone.`);
  hapi.behaviour.messages = [user('u1', 'Explain the change.'), reply('a1', paragraphs.join('\n\n'))];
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
  assert.ok(await message.evaluate((element) => element === document.activeElement));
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
  assert.ok(hapi.calls.some((call) => call.path === '/api/sessions/phone/messages' && call.body?.text === 'Keep this draft.'));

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
