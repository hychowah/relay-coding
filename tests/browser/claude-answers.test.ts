import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { roster } from '../../src/claude/claude.ts';
import { chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, permissionRequest, recentConversation, runPermissionHook, setup, standInDaemon, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// The screen in a sandboxed Relay frame, served by `app`, with the Repo workspace's "Login fix" conversation open.
async function openLoginFix(t: { after: (fn: () => unknown) => void }, app: { fetch: (request: Request) => Response | Promise<Response> }) {
  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 900 } });
  const origin = 'https://coding.example.test';
  page.setDefaultTimeout(5_000);
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.route(`${parent}/answers-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <iframe style="width:100%;height:870px" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      src="${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/answers-test`);
  const frame = page.frameLocator('iframe');
  await chooseWorkspace(frame, 'Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
  return { page, frame, origin };
}

for (const kind of ['background', 'interactive']) {
  test(`a worktree prompt without a held request explains where to answer (${kind})`, { timeout: 20_000 }, async (t) => {
    const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
    const id = '33333333-3333-4333-8333-333333333333', short = id.slice(0, 8);
    transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
    writeFileSync(claudeAgents.list, JSON.stringify([{ kind, id: short, sessionId: id, pid: process.pid,
      status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' }]));
    t.after(() => writeFileSync(claudeAgents.list, '[]'));
    // The stand-in list is cached across tests, including the other kind of worker.
    await roster(claudeAgents.command, true);
    const job = join(dir, 'claude', 'jobs', short);
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: id, tempo: 'blocked', needs: 'approve Entering worktree' }));

    const { frame } = await openLoginFix(t, app);
    const activity = frame.locator('.activity.waiting');
    if (kind === 'background') {
      await frame.getByText('approve Entering worktree', { exact: true }).waitFor();
      assert.match(await activity.innerText(), /with claude agents, then run claude attach ID with its short ID/);
    } else {
      await activity.getByText('Answer in the terminal running Claude Code.').waitFor();
      assert.doesNotMatch(await activity.innerText(), /claude attach|Queue/);
    }
    assert.equal(await frame.getByRole('region', { name: 'Permission request' }).count(), 0);
  });
}

test('a tool permission request held for the screen shows its input as text and Approve answers it', { timeout: 20_000 }, async (t) => {
  const { app, dir, permissionSocket, claudePermissions } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '33333333-3333-4333-8333-333333333333';
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid,
    status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  const command = 'echo "<img src=x onerror=alert(1)>"';
  const hook = runPermissionHook(permissionSocket, permissionRequest(id, { tool_input: { command } }));
  for (let tries = 0; !claudePermissions.held(id) && tries < 250; tries++) await new Promise((done) => setTimeout(done, 20));

  const { frame } = await openLoginFix(t, app);
  const card = frame.getByRole('region', { name: 'Permission request' });
  await card.getByText('Claude Code asks to use Bash.').waitFor();
  assert.doesNotMatch(await frame.locator('.activity.waiting').innerText(), /claude attach/);
  assert.equal(await card.locator('pre').textContent(), JSON.stringify({ command }, null, 2));
  assert.equal(await card.locator('img').count(), 0);
  assert.deepEqual(await card.locator('li').allTextContents(),
    ['Allow access to /srv/example/notes for this session', 'Switch to acceptEdits mode for this session']);
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  assert.deepEqual(JSON.parse((await hook.done).stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  await card.waitFor({ state: 'detached' });
});

test('a second click that lands as the next permission request appears does not answer it', { timeout: 20_000 }, async (t) => {
  const { app, dir, permissionSocket, claudePermissions } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '33333333-3333-4333-8333-333333333333';
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid,
    status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  // Two subagents ask side by side; the screen shows the first, then the second.
  const first = runPermissionHook(permissionSocket, permissionRequest(id, { agent_id: 'a1', tool_input: { command: 'touch first.txt' } }));
  for (let tries = 0; !claudePermissions.held(id) && tries < 250; tries++) await new Promise((done) => setTimeout(done, 20));
  runPermissionHook(permissionSocket, permissionRequest(id, { agent_id: 'b2', tool_input: { command: 'touch second.txt' } }));

  // When set, the shown request is answered elsewhere just before the screen's answer reaches the server, as one
  // answered in Claude Code's own prompt would be.
  let answeredElsewhere = false;
  const { frame } = await openLoginFix(t, { fetch: (request) => {
    if (answeredElsewhere && request.method === 'POST' && new URL(request.url).pathname.includes('/approvals/')) {
      answeredElsewhere = false;
      claudePermissions.answer(id, claudePermissions.held(id)!.requestId, 'deny');
    }
    return app.fetch(request);
  } });
  const card = frame.getByRole('region', { name: 'Permission request' }), approve = card.getByRole('button', { name: 'Approve', exact: true });
  await card.getByText('touch first.txt').waitFor();
  await approve.click();
  await first.done;
  await card.getByText('touch second.txt').waitFor();
  assert.equal(await approve.isDisabled(), true);
  // The click lands on the new request's button before it can answer, as a double click's second would.
  await approve.click({ force: true });
  await new Promise((done) => setTimeout(done, 300));
  assert.match(claudePermissions.held(id)!.input, /touch second\.txt/);

  runPermissionHook(permissionSocket, permissionRequest(id, { agent_id: 'c3', tool_input: { command: 'touch third.txt' } }));
  await frame.locator('.permission-request button.primary:not([disabled])').waitFor();
  answeredElsewhere = true;
  await approve.click();
  await card.getByText('Check the request shown before answering.').waitFor();
  await card.getByText('touch third.txt').waitFor();
});

test('Send answers delivers a Claude question group from the sandboxed Relay frame', { timeout: 20_000 }, async (t) => {
  const { app, dir, request } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '33333333-3333-4333-8333-333333333333', short = id.slice(0, 8);
  const root = join(dir, 'repo'), config = join(dir, 'claude');
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: root })));
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: short, sessionId: id, pid: process.pid, status: 'waiting' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  const job = join(config, 'jobs', short);
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: id, tempo: 'blocked', block: { questions: [
    { question: 'When?', options: [{ label: 'Later' }] },
    { question: 'Where?', options: [{ label: 'Here' }] },
  ] } }));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: false, code: 'ENOREPLY' }, { ok: true, op: 'reply' });
  // The app keeps Claude Code's list for 5 s, across this file's tests too. A read the test before was still making as
  // it ended can hold that test's emptied list, with no worker to ask; the screen opens once the app lists this one.
  for (let tries = 0; tries < 60 && !(await recentConversation(request, id))?.active; tries++) await new Promise((done) => setTimeout(done, 100));

  const { page, frame, origin } = await openLoginFix(t, app);
  await frame.getByRole('radio', { name: 'Later', exact: true }).check();
  const answer = frame.getByRole('textbox', { name: 'Your answer to Where?' });
  await answer.fill('In the worktree.');
  assert.deepEqual(daemon.requests, []);

  const send = frame.getByRole('button', { name: 'Send answers', exact: true });
  const reply = (activate: () => Promise<void>) => Promise.all([
    page.waitForResponse(`${origin}/api/conversations/claude/${id}/messages`), activate(),
  ]).then(([response]) => response.status());
  assert.equal(await reply(() => send.click()), 502);
  await frame.getByText(/Claude Code could not accept the message/).waitFor();
  assert.equal(await answer.inputValue(), 'In the worktree.');
  assert.equal(await frame.getByRole('radio', { name: 'Later', exact: true }).isChecked(), true);
  assert.equal(await reply(() => send.press('Enter')), 200);
  await frame.getByText('Answers sent.', { exact: true }).waitFor();
  assert.equal(daemon.requests.length, 2);
  for (const { text, nextTurn } of daemon.requests) {
    assert.equal(text, '1. When?\nLater\n\n2. Where?\nIn the worktree.');
    assert.equal(nextTurn, undefined);
  }
});
