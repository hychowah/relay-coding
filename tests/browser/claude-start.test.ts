import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, codexLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('a new Claude Code conversation opens when its transcript arrives after the session starts', { timeout: 20_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const initialMessage = 'Fix the login check.';
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill(initialMessage);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('orchestrator-a');
  const started = page.waitForResponse((response) => response.url() === `${origin}/api/sessions` && response.request().method() === 'POST');
  const followed = page.waitForRequest((request) => /\/api\/events\/[^/]+\/follow$/.test(request.url()) && !!request.postDataJSON()?.id);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const { agent, id } = await (await started).json();
  assert.equal(agent, 'claude');
  assert.deepEqual((await followed).postDataJSON(), { agent: 'claude', id });
  const missing = page.getByText('This conversation has no transcript here.', { exact: true });
  await missing.waitFor();
  // The page's update stream follows the conversation before its transcript exists. The new file then sits idle
  // until somebody reads it, so only the watch, which looks for the transcript again, refreshes the pane.
  transcript(dir, 'claude', id, [said('u1', 1, 'user', initialMessage, { cwd: join(dir, 'repo') })]);

  await page.locator('.user').getByText(initialMessage, { exact: true }).waitFor();
  await missing.waitFor({ state: 'hidden' });
  const starts = claudeAgents.ran().filter(({ args }) => args[0] === '--bg');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args[starts[0].args.indexOf('--name') + 1], 'orchestrator-a'); // the Name field's value
});

test('the + form keeps its unstarted request while the user visits another view, until Start', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t, (dir) => [gitTarget(dir)]);
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const openRepo = async () => {
    await chooseWorkspace(page, 'Repo');
  };
  const newSession = () => page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const request = page.getByRole('textbox', { name: 'Request', exact: true });
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  await openRepo();
  await newSession();
  await request.fill('Check the cache.');
  await name.fill('cache-check');
  const permission = page.getByRole('combobox', { name: 'Permission', exact: true });
  const otherMode = await permission.locator('option').evaluateAll((options, current) =>
    options.map((option) => (option as HTMLOptionElement).value).find((value) => value && value !== current), await permission.inputValue());
  assert.ok(otherMode);
  await permission.selectOption(otherMode);
  await openRepo(); // leaves the form for the workspace's home view
  await request.waitFor({ state: 'detached' });
  await newSession();
  assert.equal(await request.inputValue(), 'Check the cache.');
  assert.equal(await name.inputValue(), 'cache-check');
  assert.equal(await permission.inputValue(), otherMode);

  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await request.waitFor({ state: 'detached' }); // the started conversation opens
  await newSession();
  assert.equal(await request.inputValue(), '');
  assert.equal(await name.inputValue(), '');
});

test('the + form opens with the model and effort last started, in another workspace and another browser, and sends a choice of Default', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t, (dir) => {
    const repo = gitTarget(dir);
    return [repo, { ...repo, id: 'other', name: 'Other' }];
  });
  const { browser, page: first, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  const open = async (page: typeof first, workspace: string) => {
    page.setDefaultTimeout(7_000);
    await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    await chooseWorkspace(page, workspace);
    await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
    await page.locator('option[value="opus"]').waitFor({ state: 'attached' }); // the choices have loaded
    return { model: page.getByRole('combobox', { name: 'Model', exact: true }), effort: page.getByRole('combobox', { name: 'Effort', exact: true }) };
  };
  const start = async (page: typeof first) => {
    await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Fix x.');
    const answered = page.waitForResponse((response) => response.url() === `${origin}/api/sessions` && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const response = await answered;
    assert.equal(response.status(), 200);
    return response.request().postDataJSON();
  };
  const here = await open(first, 'Repo');
  await here.model.selectOption('opus');
  await here.effort.selectOption('high');
  await start(first);

  const second = await browser.newPage({ viewport: { width: 1000, height: 800 } }); // its own storage, as another device
  const there = await open(second, 'Other');
  assert.deepEqual([await there.model.inputValue(), await there.effort.inputValue()], ['opus', 'high']);
  await there.model.selectOption('');
  assert.deepEqual([await there.model.inputValue(), await there.effort.inputValue()], ['', 'high']);
  const sent = await start(second);
  assert.deepEqual([sent.model, sent.effort], [undefined, 'high']);
});

test('the + form picks its agent from cards, and only Claude Code takes a name', { timeout: 20_000 }, async (t) => {
  const { app, dir, codex: daemon } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ['claude', 'codex'] }]);
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const agents = page.getByRole('group', { name: 'Agent', exact: true });
  const claude = agents.getByRole('button', { name: 'Claude Code', exact: true });
  const codex = agents.getByRole('button', { name: 'Codex', exact: true });
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  assert.deepEqual([await claude.getAttribute('aria-pressed'), await codex.getAttribute('aria-pressed')], ['true', 'false']);
  await name.waitFor();

  await codex.click();
  assert.deepEqual([await claude.getAttribute('aria-pressed'), await codex.getAttribute('aria-pressed')], ['false', 'true']);
  await name.waitFor({ state: 'detached' });
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Add a test.');
  const prompt = await page.locator('.start-form q').innerText();
  daemon.answers['thread/sample'] = () => ({ sourceTurnId: 'turn-1', text: 'Add regression coverage' });
  const started = page.waitForResponse((response) => response.url() === origin + '/api/sessions');
  const sent = page.waitForRequest((request) => request.url() === `${origin}/api/sessions` && request.method() === 'POST');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const body = (await sent).postDataJSON();
  assert.deepEqual([body.agent, body.titlePrompt], ['codex', prompt]);
  const { id } = await (await started).json();
  const records = codexLines(id);
  records[0].payload.cwd = join(dir, 'repo');
  transcript(dir, 'codex', id, records);
  await page.getByRole('button', { name: 'Rename Add a test.' }).waitFor();
  daemon.notify('item/completed', { threadId: id, turnId: 'turn-1', item: { type: 'userMessage' } });
  await page.getByRole('button', { name: 'Rename Add regression coverage' }).waitFor();
  await page.locator('#session-sidebar').getByText('Add regression coverage', { exact: true }).waitFor();
});

test('the + form keeps attached files when the agent changes and sends them with the request', { timeout: 20_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ['claude', 'codex', 'antigravity'] }]);
  const { page, local: origin } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  writeFileSync(join(dir, 'notes.txt'), 'hello');
  writeFileSync(join(dir, 'plan.md'), '# Plan');

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const agents = page.getByRole('group', { name: 'Agent', exact: true });
  const attach = page.getByRole('button', { name: 'Attach', exact: true });
  const picker = page.locator('.start-form input[type=file]');
  const tray = page.getByLabel('Attachments');
  await attach.waitFor();
  await picker.setInputFiles([join(dir, 'notes.txt'), join(dir, 'plan.md')]);
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['notes.txt', 'plan.md']);
  await tray.getByRole('button', { name: 'Remove plan.md', exact: true }).click();
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['notes.txt']);

  // The same files stay visible when switching agents.
  await agents.getByRole('button', { name: 'Antigravity', exact: true }).click();
  await attach.waitFor();
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['notes.txt']);
  await agents.getByRole('button', { name: 'Codex', exact: true }).click();
  await attach.waitFor();
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['notes.txt']);

  // Start sends the request with the file, encoded, and the conversation opens.
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Read the notes.');
  // Chromium exposes the Blob's contents to Playwright on interception.
  await page.route(origin + '/api/sessions', (route) => route.continue());
  const sent = page.waitForRequest((request) => request.url() === `${origin}/api/sessions` && request.method() === 'POST');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const body = (await sent).postDataJSON();
  assert.deepEqual([body.agent, body.text, body.files], ['codex', 'Read the notes.',
    [{ filename: 'notes.txt', mimeType: 'text/plain', content: Buffer.from('hello').toString('base64') }]]);
  await page.locator('.start-form').waitFor({ state: 'detached' });
  assert.deepEqual(failures, []);
});

test('Start preserves a full 100 MiB selection and refuses even one extra byte', { timeout: 40_000 }, async (t) => {
  const { app, dir, codex } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ['codex'] }]);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Read the documents.');
  const MiB = 1024 * 1024;
  const sizes = [32, 32, 32, 4];
  const paths = sizes.map((size, i) => {
    const path = join(dir, `paper-${i}.pdf`);
    const bytes = Buffer.alloc(size * MiB, i);
    bytes.write('boundary', 3 * MiB - 4);
    writeFileSync(path, bytes);
    return path;
  });
  const picker = page.locator('.start-form input[type=file]');
  await picker.setInputFiles(paths);
  const extra = join(dir, 'extra.txt');
  writeFileSync(extra, 'x');
  await picker.setInputFiles(extra);
  await page.getByText(/100 MiB in all/).waitFor();
  assert.equal(await page.locator('.attached-name').count(), 4);

  // Bypass the picker's limit once to exercise the server's decoded total inside the JSON wire limit.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (url, init) => {
      if (url === '/api/sessions' && init?.body instanceof Blob) {
        window.fetch = original;
        init.body = new Blob([init.body.slice(0, -2), ',{"filename":"extra.txt","mimeType":"text/plain","content":"eA=="}]}']);
      }
      return original(url, init);
    };
  });
  const start = async () => {
    const response = page.waitForResponse(local + '/api/sessions');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    return (await response).status();
  };
  assert.equal(await start(), 413);
  assert.equal(codex.calls.some((call) => call.method === 'thread/start'), false);
  assert.equal(await start(), 200);
  const prompt = codex.calls.find((call) => call.method === 'turn/start')!.params.input[0].text as string;
  const staged = [...prompt.matchAll(/ at (".*")/g)].map((match) => JSON.parse(match[1]!));
  assert.deepEqual(staged.map((path) => statSync(path).size / MiB), sizes);
  assert.ok(readFileSync(staged[0]).equals(readFileSync(paths[0]!)));
});
