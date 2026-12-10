import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { serve } from '@hono/node-server';
import { base, claudeAgents, claudeLines, codexLines, gitTarget, parent, setup, transcript } from '../fixture.ts';

test('embedded Stop confirmation expires with its run and submits only once', { timeout: 30_000 }, async (t) => {
  const { app, codex, dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), id = '33333333-3333-4333-8333-333333333333';
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id,
    pid: process.pid, cwd: root, status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  // A Codex conversation this app's connection follows after a send, whose status and turns come from Codex.
  const running = '019f0000-0000-7000-8000-000000000001', lines = codexLines(running);
  lines[0] = { ...lines[0], payload: { ...lines[0].payload, cwd: root } };
  lines[2] = { ...lines[2], payload: { ...lines[2].payload, content: [{ type: 'input_text', text: 'Running session' }] } };
  transcript(dir, 'codex', running, lines);
  assert.equal((await post(`/api/conversations/codex/${running}/messages`, { text: 'Go on.', requestId: crypto.randomUUID() })).status, 200);
  let turnStartedAt = Math.floor(Date.now() / 1000);
  const status = (activeFlags?: string[]) => codex.notify('thread/status/changed', { threadId: running,
    status: activeFlags ? { type: 'active', activeFlags } : { type: 'idle' } });
  const turn = () => codex.notify('turn/started', { threadId: running, turn: { id: `turn-${turnStartedAt}`, startedAt: turnStartedAt } });
  turn();
  status([]);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  t.after(async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await browser.close(); });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [], stops: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('request', (request) => { if (request.url().endsWith('/stop')) stops.push(request.url()); });
  const screenOrigin = 'https://coding.example.test';
  await page.route(`${screenOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: origin + url.pathname + url.search }) });
  });
  await page.route(`${parent}/stop-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>addEventListener('message', event => { window.appContext = event.data.context; });</script>
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/stop-test`);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: /Open workspace/ }).click();
  await frame.getByRole('button', { name: 'Repo', exact: true }).click();
  await frame.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await frame.locator('.session-row .session').filter({ hasText: 'Running session' }).click();
  const headerStop = frame.locator('.workbench-header').getByRole('button', { name: 'Stop', exact: true });
  const dialog = frame.getByRole('dialog', { name: 'Stop the current run?' });
  const message = frame.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('Keep my draft.');
  await headerStop.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await dialog.waitFor();
  assert.equal(await frame.locator('.stop-dialog').count(), 1);
  assert.ok(await dialog.getByRole('button', { name: 'Cancel' }).evaluate((element) => element === document.activeElement));
  await page.keyboard.press('Enter'); // The default choice cancels.
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(stops, []);
  assert.equal(await message.inputValue(), 'Keep my draft.');
  const refreshSnapshot = async (agent = 'codex', conversationId = running) => {
    await Promise.all([page.waitForResponse(screenOrigin + `/api/conversations/${agent}/${conversationId}`), page.evaluate(({ origin, agent, conversationId }) => {
      window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: 'refresh',
        expectedGeneration: (window as any).appContext.generation,
        intent: { viewId: 'conversation', state: { agent, id: conversationId } } }, origin);
    }, { origin: screenOrigin, agent, conversationId })]);
    await frame.locator('.session-heading').evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  await headerStop.click();
  await dialog.waitFor();
  status();
  await refreshSnapshot();
  await headerStop.waitFor({ state: 'hidden' });
  await dialog.waitFor({ state: 'hidden' });
  turnStartedAt += 1;
  turn();
  status([]);
  await refreshSnapshot();
  await headerStop.waitFor();
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(stops, []);
  await headerStop.click();
  const approval = codex.ask('item/commandExecution/requestApproval', { threadId: running, turnId: `turn-${turnStartedAt}`, itemId: 'call-1',
    startedAtMs: 5, command: 'npm test' });
  status(['waitingOnApproval']);
  await refreshSnapshot();
  assert.ok(await dialog.isVisible()); // Waiting for approval still offers Stop for this turn.
  turnStartedAt += 1;
  turn();
  status([]);
  await refreshSnapshot();
  await dialog.waitFor({ state: 'hidden' }); // A different known turn cannot inherit confirmation.
  codex.notify('serverRequest/resolved', { threadId: running, requestId: approval });
  await refreshSnapshot();
  assert.deepEqual(stops, []);
  await headerStop.click();
  await dialog.waitFor();
  // Relay may present a different view while the modal is open; presentation cannot stop anything.
  await page.evaluate((origin) => {
    window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: 'leave',
      expectedGeneration: (window as any).appContext.generation, intent: { viewId: 'home' } }, origin);
  }, screenOrigin);
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(stops, []);
  await frame.locator('.session-row .session').filter({ hasText: 'Running session' }).click();
  assert.equal(await dialog.count(), 0);
  codex.answers['thread/loaded/list'] = () => ({ data: [running], nextCursor: null });
  codex.answers['thread/turns/list'] = () => ({ data: [{ id: `turn-${turnStartedAt}`, status: 'inProgress' }] });
  codex.answers['turn/interrupt'] = () => ({});
  const stopPath = `**/api/conversations/codex/${running}/stop`;
  let releaseStop!: () => Promise<void>;
  await page.route(stopPath, (route) => { releaseStop = () => route.fallback(); }, { times: 1 });
  await headerStop.click();
  await Promise.all([page.waitForRequest(stopPath), dialog.getByRole('button', { name: 'Stop run', exact: true }).click()]);
  await headerStop.click(); // A request already in flight cannot be repeated.
  assert.equal(await dialog.count(), 0);
  assert.equal(stops.length, 1);
  await Promise.all([page.waitForResponse(stopPath), releaseStop()]);
  assert.deepEqual(codex.calls.filter((call) => call.method === 'turn/interrupt').map((call) => call.params),
    [{ threadId: running, turnId: `turn-${turnStartedAt}` }]);
  await frame.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
  await message.fill('Keep the blocked draft too.');
  await frame.getByRole('button', { name: 'Stop run', exact: true }).click();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(stops.length, 1);
  assert.equal(await message.inputValue(), 'Keep the blocked draft too.');
  await frame.getByRole('button', { name: 'Stop run', exact: true }).click();
  await refreshSnapshot('claude', id);
  assert.ok(await dialog.isVisible()); // A still-blocked Claude run remains confirmable after refresh.
  await Promise.all([page.waitForResponse(`**/api/conversations/claude/${id}/stop`), dialog.getByRole('button', { name: 'Stop run', exact: true }).click()]);
  assert.equal(stops.length, 2);
  assert.ok(claudeAgents.ran().some((call) => call.args[0] === 'stop' && call.args[1] === id.slice(0, 8)));
  assert.deepEqual(failures, []);
});

test('another session under a Claude Code conversation\'s name stops only after its own confirmation, once', { timeout: 20_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), id = '33333333-3333-4333-8333-333333333333', copy = '44444444-4444-4444-8444-444444444444';
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  const running = (sessionId: string) => ({ kind: 'background', id: sessionId.slice(0, 8), sessionId, pid: process.pid, cwd: root,
    status: 'idle', state: 'done', name: 'orchestrator-a' });
  writeFileSync(claudeAgents.list, JSON.stringify([running(id), running(copy)]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  claudeAgents.ran();
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  t.after(() => browser.close());
  page.setDefaultTimeout(5_000);
  const failures: string[] = [], stops: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('request', (request) => { if (request.url().endsWith('/stop')) stops.push(request.url()); });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Repo', exact: true }).click();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'orchestrator-a' }).click();

  // The header names what other sessions reach it by, and the other session listed under that name.
  await page.locator('.session-details .session-id').filter({ hasText: 'Claude Code name:' })
    .getByText('orchestrator-a', { exact: true }).waitFor();
  const namesakes = page.locator('.session-namesakes');
  await namesakes.getByText(copy.slice(0, 8), { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Rename in this app', exact: true }).waitFor();
  const dialog = page.getByRole('dialog', { name: `Stop session ${copy.slice(0, 8)}?` });
  await namesakes.getByRole('button', { name: 'Stop', exact: true }).click();
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(stops, []);
  await namesakes.getByRole('button', { name: 'Stop', exact: true }).click();
  await Promise.all([page.waitForResponse(`${origin}/api/conversations/claude/${copy}/stop`),
    dialog.getByRole('button', { name: 'Stop session', exact: true }).click()]);
  await namesakes.waitFor({ state: 'detached' });
  assert.deepEqual(stops, [`${origin}/api/conversations/claude/${copy}/stop`]);
  assert.deepEqual(claudeAgents.ran().map((call) => call.args), [['stop', copy.slice(0, 8)]]);
  assert.deepEqual(failures, []);
});
