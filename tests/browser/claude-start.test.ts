import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { base, claudeAgents, gitTarget, parent, said, setup, transcript } from '../fixture.ts';

test('a new Claude Code conversation opens when its transcript arrives after the session starts', { timeout: 20_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  // Disable hapi's global stream so only the conversation's stream can refresh the pane.
  await page.route(`${origin}/api/events`, (route) => route.fulfill({ status: 204 }));

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole('button', { name: /Open workspace/ }).click();
  await page.getByRole('button', { name: 'Repo', exact: true }).click();
  await page.locator('#session-sidebar').getByRole('button', { name: 'New session', exact: true }).click();
  const initialMessage = 'Fix the login check.';
  await page.getByRole('textbox', { name: 'Request', exact: true }).fill(initialMessage);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('orchestrator-a');
  const started = page.waitForResponse((response) => response.url() === `${origin}/api/sessions` && response.request().method() === 'POST');
  const events = page.waitForResponse(`${origin}/api/conversations/claude/*/events`);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const { agent, id } = await (await started).json();
  assert.equal(agent, 'claude');
  const missing = page.getByText('This conversation has no transcript here.', { exact: true });
  await missing.waitFor();
  // The first stream ends without a watch. The new file then sits idle until somebody reads it.
  assert.equal(await (await events).finished(), null);
  transcript(dir, 'claude', id, [said('u1', 1, 'user', initialMessage, { cwd: join(dir, 'repo') })]);

  await page.locator('.user').getByText(initialMessage, { exact: true }).waitFor();
  await missing.waitFor({ state: 'hidden' });
  const starts = claudeAgents.ran().filter(({ args }) => args[0] === '--bg');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args[starts[0].args.indexOf('--name') + 1], 'orchestrator-a'); // the Name field's value
});

test('the + form keeps its unstarted request while the user visits another view, until Start', { timeout: 20_000 }, async (t) => {
  const { app } = await setup(t, (dir) => [gitTarget(dir)]);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once('listening', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);

  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const openRepo = async () => {
    await page.getByRole('button', { name: /Open workspace/ }).click();
    await page.getByRole('button', { name: 'Repo', exact: true }).click();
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
