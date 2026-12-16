import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const ACTIVITY_ID = /^[a-z][a-z0-9._-]{0,63}$/;
const PHASES = new Set(['started', 'succeeded', 'failed']);

interface ActivityMessage {
  version: number;
  token: string;
  type: string;
  name: string;
  phase: string;
  target?: string;
  code?: string;
  context?: unknown;
}

test('embedded screen reports bounded relay.activity notes only while recording is enabled', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), id = '55555555-5555-4555-8555-555555555555';
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id,
    pid: process.pid, cwd: root, status: 'idle', state: 'done' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));

  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));

  const screenOrigin = 'https://coding.example.test';
  let failSend = false;
  await page.route(`${screenOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (failSend && url.pathname.endsWith('/messages') && route.request().method() === 'POST') {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Stand-in refused send.' }) });
    }
    await route.fulfill({ response: await route.fetch({ url: origin + url.pathname + url.search }) });
  });
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>
      window.activities = [];
      addEventListener('message', event => {
        if (event.data?.type === 'relay.activity') window.activities.push(event.data);
        if (event.data?.type === 'relay.presented') window.lastPresented = event.data;
        if (event.data?.context) window.appContext = event.data.context;
      });
    </script>
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));

  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  const activities = () => page.evaluate(() => (window as unknown as { activities: ActivityMessage[] }).activities);
  const setRecording = (recording: boolean, overrides: Record<string, unknown> = {}) => page.evaluate(
    ({ origin, recording, overrides }) => {
      window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.recording', recording, ...overrides }, origin);
    },
    { origin: screenOrigin, recording, overrides },
  );

  // Actions before recording starts produce no activity notes, even after an unauthenticated recording message.
  await chooseWorkspace(frame, 'Repo');
  await setRecording(true, { token: 'wrong-token' });
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  assert.deepEqual(await activities(), []);

  // Enable recording and perform one success, one controlled failure, and a rejected presentation.
  await setRecording(true);
  await frame.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
  const message = frame.getByRole('textbox', { name: 'Message', exact: true });
  await message.waitFor();

  failSend = true;
  const secretPrompt = 'Secret user prompt with /home/user/private/path';
  await message.fill(secretPrompt);
  await frame.getByRole('button', { name: 'Send', exact: true }).click();
  await frame.getByText('Stand-in refused send.', { exact: true }).waitFor();

  // Switch layout to Code only and back to Chat.
  await frame.getByRole('button', { name: 'Code only', exact: true }).click();
  await frame.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities
    .some((item) => item.name === 'layout.select' && item.target === 'focus'));

  // Reject an unknown presentation view, then apply a valid home presentation from Relay.
  const present = (commandId: string, intent: Record<string, unknown>) => page.evaluate(({ origin, commandId, intent }) => {
    window.frames[0].postMessage({
      version: 2, token: 'test', type: 'relay.present', commandId,
      expectedGeneration: (window as unknown as { appContext: { generation: number } }).appContext.generation,
      intent,
    }, origin);
  }, { origin: screenOrigin, commandId, intent });

  await present('bad-view', { viewId: 'unknown' });
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities
    .some((item) => item.name === 'view.present' && item.phase === 'failed'));
  await page.waitForFunction(() => (window as unknown as { lastPresented?: { commandId: string } }).lastPresented?.commandId === 'bad-view');

  await present('go-home', { viewId: 'home' });
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities
    .some((item) => item.name === 'view.present' && item.phase === 'succeeded'));

  // Start a new session through + to exercise an async started -> succeeded pair.
  await frame.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  await frame.getByRole('textbox', { name: 'Request', exact: true }).fill('Another private prompt');
  await frame.getByRole('button', { name: 'Start', exact: true }).click();
  // The stand-in writes no transcript, so the opened conversation reports a single conversation.load failure.
  await frame.getByText('This conversation has no transcript here.', { exact: true }).waitFor();
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities
    .some((item) => item.name === 'conversation.load' && item.phase === 'failed'));

  const recorded = await activities();
  for (const item of recorded) {
    assert.equal(item.version, 2);
    assert.equal(item.token, 'test');
    assert.equal(item.type, 'relay.activity');
    assert.equal('context' in item, false);
    const serialized = JSON.stringify(item);
    assert.ok(serialized.length <= 1024);
    assert.match(item.name, ACTIVITY_ID);
    assert.ok(PHASES.has(item.phase));
    if ('target' in item) assert.match(item.target!, ACTIVITY_ID);
    if ('code' in item) {
      assert.equal(item.phase, 'failed');
      assert.match(item.code!, ACTIVITY_ID);
    }
    assert.doesNotMatch(serialized, /55555555|Secret user prompt|Another private prompt|Stand-in refused|\/home\/user|Login fix/);
  }

  assert.deepEqual(
    recorded.map(({ name, phase, target, code }) => ({ name, phase, ...(target ? { target } : {}), ...(code ? { code } : {}) })),
    [
      { name: 'conversation.open', phase: 'succeeded', target: 'claude' },
      { name: 'message.send', phase: 'started', target: 'claude' },
      { name: 'message.send', phase: 'failed', target: 'claude', code: 'send-failed' },
      { name: 'layout.select', phase: 'succeeded', target: 'code' },
      { name: 'layout.select', phase: 'succeeded', target: 'focus' },
      { name: 'view.present', phase: 'failed', code: 'unknown-view' },
      { name: 'view.present', phase: 'succeeded', target: 'home' },
      { name: 'session.new', phase: 'succeeded' },
      { name: 'session.start', phase: 'started', target: 'claude' },
      { name: 'session.start', phase: 'succeeded', target: 'claude' },
      { name: 'conversation.open', phase: 'succeeded', target: 'claude' },
      { name: 'conversation.load', phase: 'failed', code: 'load-failed' },
    ],
  );

  // Stopping recording suppresses subsequent activity notes. The screen is cross-origin and notes arrive by
  // asynchronous postMessage, so a count taken at once proves nothing: re-enable recording and do one action, and
  // its note must be the very next one received. Messages are delivered in order, so any note the earlier clicks
  // leaked would have come first.
  await setRecording(false);
  await frame.getByRole('button', { name: 'Code only', exact: true }).click();
  await frame.getByRole('button', { name: 'Chat', exact: true }).click();
  await setRecording(true);
  await frame.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.waitForFunction((expected) => (window as unknown as { activities: ActivityMessage[] }).activities.length > expected, recorded.length);
  const afterwards = await activities();
  assert.equal(afterwards.length, recorded.length + 1);
  const resumed = afterwards.at(-1)!;
  assert.deepEqual({ name: resumed.name, phase: resumed.phase, target: resumed.target },
    { name: 'layout.select', phase: 'succeeded', target: 'code' });
  assert.deepEqual(failures, []);
});

test('a failure that began before recording is reported when it is next seen while recording', { timeout: 30_000 }, async (t) => {
  const { app } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const screenOrigin = 'https://coding.example.test';
  let usageAsked = 0;
  await page.route(`${screenOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (url.pathname === '/api/usage') { usageAsked++; return route.fulfill({ status: 503, json: { error: 'Stand-in usage failure.' } }); }
    await route.fulfill({ response: await route.fetch({ url: origin + url.pathname + url.search }) });
  });
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>
      window.activities = [];
      addEventListener('message', event => { if (event.data?.type === 'relay.activity') window.activities.push(event.data); });
    </script>
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  const names = () => page.evaluate(() => (window as unknown as { activities: ActivityMessage[] }).activities
    .map(({ name, phase, code }) => `${name}:${phase}${code ? `:${code}` : ''}`));
  const askAgain = async () => {
    const before = usageAsked;
    // A screen that becomes visible reads again.
    await frame.locator('body').evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expectAsked(before + 1);
  };
  const expectAsked = async (count: number) => {
    for (let i = 0; i < 100 && usageAsked < count; i++) await page.waitForTimeout(50);
    assert.ok(usageAsked >= count, 'the screen read usage again');
  };

  await chooseWorkspace(frame, 'Repo');

  // Open Weekly usage while recording is off: the read fails and nothing is reported.
  await frame.getByRole('button', { name: /Weekly usage/ }).click();
  await expectAsked(1);
  await frame.getByText('Unavailable').first().waitFor();
  assert.deepEqual(await names(), []);

  // Recording starts during the same failure streak: the next failed read is reported, once.
  await page.evaluate((origin) => window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.recording', recording: true }, origin), screenOrigin);
  await askAgain();
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities.length > 0);
  await askAgain();
  // The proof that a repeat would have arrived: a later action's note is the very next one.
  await frame.getByRole('button', { name: /Weekly usage/ }).click();
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities.length > 1);
  assert.deepEqual(await names(), ['usage.load:failed:load-failed', 'usage.toggle:succeeded']);
  assert.deepEqual(failures, []);
});

test('opening a root file named like an Object property reports no inherited value and does not break the click', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const names = ['constructor', 'toString', '__proto__'];
  for (const name of names) writeFileSync(join(dir, 'repo', name), 'text\n');
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const screenOrigin = 'https://coding.example.test';
  await page.route(`${screenOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: origin + url.pathname + url.search }) });
  });
  await page.route(`${parent}/activity-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>
      window.activities = [];
      addEventListener('message', event => { if (event.data?.type === 'relay.activity') window.activities.push(event.data); });
    </script>
    <iframe style="width:100%;height:750px" sandbox="allow-scripts allow-same-origin allow-forms"
      src="${screenOrigin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/activity-test`);
  const frame = page.frameLocator('iframe');
  await chooseWorkspace(frame, 'Repo');
  await frame.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.evaluate((origin) => window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.recording', recording: true }, origin), screenOrigin);
  for (const name of names) await frame.locator('.file-entry').filter({ has: frame.locator('.filename', { hasText: new RegExp(`^${name}$`) }) }).click();
  // A later note proves the earlier ones have arrived.
  await frame.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.waitForFunction(() => (window as unknown as { activities: ActivityMessage[] }).activities.some((item) => item.name === 'layout.select'));
  const notes = await page.evaluate(() => (window as unknown as { activities: ActivityMessage[] }).activities);
  const opened = notes.filter((item) => item.name === 'file.open');
  assert.equal(opened.length, names.length);
  for (const item of notes) {
    assert.match(item.name, ACTIVITY_ID);
    if ('target' in item) assert.match(item.target!, ACTIVITY_ID);
  }
  assert.deepEqual(opened.map((item) => item.target), ['code', 'code', 'code']);
  assert.deepEqual(failures, []);
});
