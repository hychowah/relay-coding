import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('Finish, read, restore and change automatic cleanup on the sidebar', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  transcript(dir, 'claude', randomUUID(), claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })),
    Date.now() - 10 * 86_400_000);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1024, height: 800 } });
  page.setDefaultTimeout(5_000);
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await chooseWorkspace(page, 'Repo');
  await button('Sessions 1').click();
  await button('Session cleanup').click();
  const days = page.getByRole('spinbutton', { name: 'Days without activity' });
  assert.equal(await days.inputValue(), '');
  await days.fill('7');
  await button('Save').click();
  await button('Finished 1').click();
  await page.locator('.session-row .session').click();
  await page.locator('.session-heading').getByText('Login fix').waitFor();
  await button('Restore Login fix').click();
  await button('Mark as finished Login fix').click();
  await button('Finished 1').click();
  await page.setViewportSize({ width: 390, height: 780 });
  await page.locator('.show-bar').click();
  await button('Session cleanup').click();
  assert.equal(await days.inputValue(), '7');
  await days.fill('');
  await button('Save').click();
  await days.waitFor({ state: 'hidden' });
  await button('Restore Login fix').click();
  await button('Mark as finished Login fix').waitFor();
  assert.equal(await page.locator('.session-heading').getByText('Login fix').isVisible(), true);
});
