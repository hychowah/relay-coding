import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { serve } from '@hono/node-server';
import { Server as SocketServer } from 'socket.io';
import { base, gitTarget, parent, setup } from '../fixture.ts';

// Optional real-browser suite: npm run test:browser. Every session and shell is a local stand-in.
test('read-only browsing, draft insertion, reload and terminal lifetime stay independent', { timeout: 30_000 }, async (t) => {
  const { app, hapi, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), fix = join(dir, 'repo-fix-x');
  mkdirSync(join(root, 'src'));
  const code = 'export const token = "<script>plain text</script>";\nexport const revoked = false;\n';
  writeFileSync(join(root, 'src', 'token.ts'), code);
  writeFileSync(join(fix, 'long.ts'), Array.from({ length: 400 }, (_, i) => `export const line${i} = ${i};`).join('\n'));
  const session = { id: 'browser-session', active: true, createdAt: Date.now(), metadata: { name: 'Browser session', path: root, flavor: 'codex' }, agentState: {} };
  hapi.behaviour.sessions = [session]; hapi.behaviour.session[session.id] = session;
  let releaseEvents!: () => void;
  hapi.behaviour.eventsHeld = new Promise<void>((done) => { releaseEvents = done; });
  t.after(() => releaseEvents());
  const terminalEvents: string[] = [];
  const io = new SocketServer(hapi.server);
  t.after(() => { io.close(); });
  io.of('/terminal').on('connection', (socket) => {
    socket.on('terminal:create', ({ terminalId, sessionId }) => {
      terminalEvents.push('create'); socket.emit('terminal:ready', { terminalId });
      socket.emit('terminal:output', { terminalId, sessionId, data: 'Stand-in shell\r\n$ ' });
    });
    socket.on('terminal:close', () => terminalEvents.push('close'));
  });
  // The fixture app keeps its checked origin while the browser uses an ephemeral local listener.
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  await page.goto(`http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Repo', exact: true }).click();
  await page.getByRole('button', { name: /src/ }).first().click();
  await page.getByRole('button', { name: /token.ts/ }).first().click();
  await page.locator('.cm-content').waitFor();
  assert.equal(await page.locator('.cm-content').getAttribute('contenteditable'), 'false');
  assert.deepEqual(terminalEvents.slice(), []);
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.getByRole('button', { name: /Browser session/ }).first().click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('Explain this code:');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home'); await page.keyboard.press('Control+Shift+End');
  await page.getByRole('button', { name: 'Ask agent', exact: true }).click();
  const draft = 'Explain this code:\n\nCode from src/token.ts:1-2\n\n' + code;
  assert.equal(await message.inputValue(), draft);
  assert.deepEqual(hapi.calls.filter((call) => call.body && call.path !== '/api/auth'), []);
  await page.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  assert.equal(await message.inputValue(), draft);
  await page.locator('.cm-content').click(); await page.keyboard.type('never written');
  assert.ok(!(await page.locator('.cm-content').innerText()).includes('never written'));
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search worktree' }).fill('revoked');
  await page.getByRole('combobox', { name: 'Search scope' }).selectOption('text');
  await page.getByRole('button', { name: /src\/token.ts:2/ }).click();
  await page.getByRole('button', { name: 'Find in file', exact: true }).click();
  assert.equal(await page.locator('.cm-search').count(), 1);
  await page.getByRole('separator', { name: 'Sidebar width' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(Math.round((await page.locator('.bar').boundingBox())!.width), 300);
  await page.getByRole('button', { name: 'Browse fix-x', exact: true }).click();
  await page.getByRole('button', { name: /long.ts/ }).first().click();
  await page.locator('.cm-content').waitFor();
  await page.locator('.cm-scroller').evaluate((element) => { element.scrollTop = 1200; });
  // Trigger the real deployment checkpoint path once. It must retain the independent root and scroll.
  await page.waitForTimeout(1200);
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
  await page.locator('.cm-content').waitFor();
  assert.match(await page.locator('.branch-label').innerText(), /fix-x/);
  assert.equal(await message.inputValue(), draft);
  assert.ok(await page.locator('.cm-scroller').evaluate((element) => element.scrollTop) > 1000);
  assert.deepEqual(terminalEvents.slice(), []);
  // Explicit Terminal opens one stand-in shell; collapse, workspace selection and file reads keep it.
  await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
  await page.getByText('Opening the terminal…', { exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Notes site', exact: true }).click();
  assert.equal(await message.inputValue(), draft);
  assert.deepEqual(terminalEvents.slice(), ['create']);
  // Leaving the session through + closes its stream; selecting code alone never did.
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  for (let i = 0; i < 20 && !terminalEvents.includes('close'); i++) await page.waitForTimeout(20);
  assert.deepEqual(terminalEvents.slice(), ['create', 'close']);
  assert.deepEqual(failures, []);
});
