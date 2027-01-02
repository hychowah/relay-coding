import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitTarget, parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('standalone opens Workspace and Graph even with Relay report parameters', async (t) => {
  const { app } = await setup(t);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(6_000);
  await page.goto(local + '/');
  await page.getByRole('button', { name: 'Graph' }).click();
  const graph = page.getByRole('group', { name: 'Workspaces', exact: true });
  await graph.waitFor();
  await page.reload();
  await graph.waitFor();
  // A bridge started by mistake would post relay.ready to this window at its own origin.
  await page.addInitScript(() => {
    window.addEventListener('message', ({ data }) => {
      if (data?.type === 'relay.ready') sessionStorage.setItem('relay.ready', 'received');
    });
  });
  await page.goto(`${local}/?reportForm=1&token=test&parentOrigin=${encodeURIComponent(local)}`);
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Workspace', exact: true, pressed: true }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('relay.ready')), null);
});

test('a click consumes one saved report in the mapped project with the selected settings', async (t) => {
  const { app, dir } = await setup(t, (dir) => {
    const repo = gitTarget(dir);
    return [{ ...repo, directory: repo.directory + '/', agents: ['claude', 'codex', 'antigravity', 'opencode'], permissionMode: 'yolo', reportApps: ['example', 'shared'] },
      { ...repo, id: 'second', name: 'Second', reportApps: ['shared'] },
      { ...repo, id: 'third', name: 'Third' },
      { ...repo, id: 'fourth', name: 'Documentation and reference guides for customer support' }];
  });
  const { page, local } = await servedPage(t, app, { permissions: ['local-network-access'] });
  page.setDefaultTimeout(6000);
  const starts: any[] = [];
  page.on('request', (request) => {
    if (request.url() === local + '/api/sessions' && request.method() === 'POST') starts.push(request.postDataJSON());
  });
  await page.route(parent + '/', (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>
      window.events = [];
      window.send = fields => frames[0].postMessage({ version: 2, token: 'test', type: 'relay.report', ...fields }, '${local}');
      onmessage = ({data}) => {
        if (data.type === 'relay.ready' && !data.context.preview) {
          const id = '2026-12-17T01-02-03-456Z-1234abcd';
          const details = { id, category: location.hash ? 'request' : 'bug', description: 'Missing button' };
          const recording = screenshot => ({filename:id+'.json', mimeType:'application/json',
            content:btoa(JSON.stringify({...details, events:[], screenshot}))});
          window.withoutPicture = recording(null);
          const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          window.report = { ...details,
            files: [recording(id+'.png'),
              {filename:id+'.png', mimeType:'image/png', content:png}] };
          send({appId: location.hash.slice(1) || 'example', saved: !!location.hash});
        }
        if (data.context?.state.requestId) events.push(data.context.state);
      };
    </script>
    <iframe width="520" height="280" src="${local}/_relay/view?token=test&reportForm=1&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  const otherTree = join(dir, 'repo-fix-x');
  await page.addInitScript((tree) => {
    localStorage.setItem('coding-sessions:report-app:example', 'removed');
    const key = 'coding-sessions:new-session:repo';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ worktree: tree, agent: 'claude', permissionMode: 'bypassPermissions', model: 'haiku', effort: 'max' }));
  }, otherTree);
  await page.goto(parent);
  const form = page.frameLocator('iframe');
  const setting = (name: string) => form.locator('.pills summary').filter({ hasText: name });
  const choose = async (name: string, value: string) => {
    await setting(name).click();
    await form.locator(`details[open] button[value="${value}"]`).click();
  };
  const permission = setting('Permission');
  const selected = form.getByRole('button', { name: /Repo .*Change/ });
  assert.equal(await permission.locator('span').innerText(), 'manual');
  // Only the server's last model and effort count, not those an earlier build kept in this browser.
  assert.equal(await setting('Model').locator('span').innerText(), 'Default');
  assert.equal(await setting('Effort').locator('span').innerText(), 'Default');
  await form.getByRole('button', { name: 'Antigravity' }).click();
  await permission.getByText('Default').waitFor();
  await choose('Permission', 'always-proceed');
  // OpenCode takes no files here, so it cannot get the report.
  await form.getByRole('button', { name: 'OpenCode' }).click();
  await form.getByText('one cannot get this report. Choose another agent.').waitFor();
  assert.deepEqual([await form.locator('.pills').count(), await form.getByRole('button', { name: 'Save & start' }).isDisabled()], [0, true]);
  await form.getByRole('button', { name: 'Codex' }).click();
  await selected.waitFor();
  await choose('Model', 'gpt-5-mini');
  await choose('Effort', 'low');
  assert.equal(await permission.locator('span').innerText(), 'Default');
  assert.equal(await permission.locator('..').locator('button[value=""]').count(), 0);
  await choose('Permission', 'yolo');
  const save = form.getByRole('button', { name: 'Save & start' });
  const start = form.getByRole('button', { name: 'Start session' });
  const prompt = (await form.locator('pre').textContent())!;
  assert.match(prompt, /\[report ID\].*\[description\]/s);
  await form.getByText(/saved recording .*screenshot .*8 MiB each/).waitFor();
  await save.evaluate((button: HTMLButtonElement) => button.click());
  assert.equal(await page.evaluate('events.length'), 0);
  await save.click();
  await page.waitForFunction('events.length === 1');
  assert.equal(starts.length, 0);
  for (const control of [selected, form.getByRole('button', { name: 'Codex' }), form.getByRole('checkbox'), save]) assert.ok(await control.isDisabled());
  await page.evaluate(`send({requestId: 'wrong'}); send({...events[0], token:'wrong'});`);
  await page.evaluate('for (let i = 0; i < 2; i++) send({...events[0], ...report})');
  await page.waitForFunction('events.length === 2');
  const outcome = await page.evaluate('events[1]') as any;
  assert.equal(outcome.outcome, 'started');
  assert.equal(outcome.intent.viewId, 'conversation');
  assert.equal(outcome.intent.state.agent, 'codex');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].titlePrompt, undefined);
  assert.equal(starts[0].permissionMode, 'yolo');
  assert.equal(starts[0].model, 'gpt-5-mini');
  assert.equal(starts[0].effort, 'low');
  assert.equal(starts[0].worktree, join(dir, 'repo'));
  const stored = await setting('Model').evaluate(() => JSON.parse(localStorage.getItem('coding-sessions:new-session:repo')!));
  assert.equal(stored.worktree, otherTree);
  assert.notEqual(stored.permissionMode, 'yolo');
  assert.equal(starts[0].targetId, 'repo');
  assert.deepEqual(starts[0].files, await page.evaluate('report.files'));
  assert.equal(starts[0].text, prompt.replace('[Investigate and fix this bug / Implement this feature request]', 'Investigate and fix this bug')
    .replace('[report ID]', '2026-12-17T01-02-03-456Z-1234abcd').replace('[description]', 'Missing button'));
  assert.match(starts[0].text, /^\$deliver-change.*1234abcd.*Missing button/s);
  assert.match(starts[0].text, /Tell the user what is missing and suggest how to improve the logging/);
  await page.reload();
  assert.equal(await setting('Effort').locator('span').innerText(), 'low');
  assert.equal(await permission.locator('span').innerText(), 'Default');
  for (const appId of ['shared', 'unknown']) {
    await page.goto(parent + '/#' + appId);
    await page.reload();
    await form.getByText('Choose a workspace').waitFor();
    assert.ok(await start.isDisabled());
  }
  await page.locator('iframe').evaluate((frame) => frame.setAttribute('width', '305'));
  // The page's root scrolls, returns to the top and takes the focus when a workspace is chosen.
  const box = form.locator('#root');
  const scrolled = () => box.evaluate((el) => el.scrollTop);
  await form.getByText('More workspaces').click();
  await form.locator('details[open]').waitFor();
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  assert.ok(await scrolled() > 0);
  await form.getByRole('button', { name: /Documentation/ }).press('Enter');
  const longRow = form.getByRole('button', { name: /Documentation .*Change/ });
  await longRow.waitFor();
  assert.equal(await scrolled(), 0);
  assert.ok(await box.evaluate((el) => el === document.activeElement));
  assert.ok(await longRow.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth));
  await longRow.click();
  await form.getByRole('button', { name: /^Repo / }).click();
  await selected.waitFor();
  assert.equal(await page.evaluate('events.length'), 0);
  await form.getByRole('checkbox').check();
  await start.click();
  await page.waitForFunction('events.length === 1');
  await page.evaluate('send({...events[0], ...report, files:[withoutPicture]})');
  await page.waitForFunction('events.length === 2');
  assert.equal(starts.length, 2);
  assert.match(starts[1].text, /feature request/);
  assert.equal(starts[1].permissionMode, 'default');
  assert.deepEqual(starts[1].files, await page.evaluate('[withoutPicture]'));
  await page.reload();
  await start.waitFor();
  await selected.waitFor();

  await choose('Permission', 'yolo');
  for (const change of ['description:undefined', "id:'r1'", "category:'other'", 'files:null',
    "description:'changed'", "files:[{...report.files[0],filename:'different.json'}]",
    'files:[report.files[0]]', 'files:[withoutPicture,report.files[1]]',
    "files:[report.files[0],{...report.files[1],content:'AQID'}]",
    "files:[{...report.files[0],content:'AAAA'+report.files[0].content.slice(4)},report.files[1]]"]) {
    await start.click();
    await page.waitForFunction('events.length === 1');
    await page.evaluate(`send({...events[0], ...report, ${change}})`);
    await page.waitForFunction('events[1]?.outcome === "failed"');
    assert.equal(await permission.locator('span').innerText(), 'Default');
    await page.evaluate('events.length = 0');
  }
  await page.clock.install();
  await start.click();
  await page.waitForFunction('events.length === 1');
  await page.clock.fastForward(31_000);
  await page.waitForFunction('events[1]?.outcome === "failed"');
  await page.evaluate('send({...events[0], ...report})');
  await form.getByText(/Relay did not answer/).waitFor();

  await page.goto(parent);
  await page.reload();
  await save.click();
  await page.waitForFunction('events.length === 1');
  await page.evaluate(`send({...events[0], ...report, files:[{...report.files[0],content:'AAAA'.repeat(2800000)}]})`);
  await page.waitForFunction('events[1]?.outcome === "failed"');
  await form.getByText(/exceeds the 8 MiB/).waitFor();
  await start.waitFor();
  assert.equal(starts.length, 2);

  await page.route(local + '/api/report-workspaces', route => route.fulfill({ json: { workspaces: [] } }));
  await page.reload();
  await form.getByText(/No local workspaces/).waitFor();
  assert.ok(await save.isDisabled());
});
