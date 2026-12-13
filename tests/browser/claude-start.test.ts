import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, gitTarget, parent, said, setup, transcript } from '../fixture.ts';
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

test('the + form picks its agent from cards, and only Claude Code takes a name', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t, (dir) => [{ ...gitTarget(dir), agents: ['claude', 'codex'] }]);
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
  const sent = page.waitForRequest((request) => request.url() === `${origin}/api/sessions` && request.method() === 'POST');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  assert.equal((await sent).postDataJSON().agent, 'codex');
});

test('the + form attaches files for Claude Code and Codex and sends them with the request; Antigravity has no Attach', { timeout: 20_000 }, async (t) => {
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

  // Antigravity takes no files: no Attach and no tray; the files stay for the other agents.
  await agents.getByRole('button', { name: 'Antigravity', exact: true }).click();
  await attach.waitFor({ state: 'detached' });
  assert.equal(await tray.count(), 0);
  await agents.getByRole('button', { name: 'Codex', exact: true }).click();
  await attach.waitFor();
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['notes.txt']);

  // Start sends the request with the file, encoded, and the conversation opens.
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill('Read the notes.');
  const sent = page.waitForRequest((request) => request.url() === `${origin}/api/sessions` && request.method() === 'POST');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const body = (await sent).postDataJSON();
  assert.deepEqual([body.agent, body.text, body.files], ['codex', 'Read the notes.',
    [{ filename: 'notes.txt', mimeType: 'text/plain', content: Buffer.from('hello').toString('base64') }]]);
  await page.locator('.start-form').waitFor({ state: 'detached' });
  assert.deepEqual(failures, []);
});
