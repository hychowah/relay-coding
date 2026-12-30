import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('the header shows a Claude Code session\'s model and thinking effort, the last used model, or Unavailable', {
  timeout: 20_000,
}, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  const conversation = (id: string, title: string, extra: object[] = []) => transcript(dir, 'claude', id,
    [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, ...claudeLines.slice(1), ...extra].map((line) => ({ ...line, cwd: root })));
  const reply = said('modeled', 6, 'assistant', [], { message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Done.' }] } });
  conversation('88888888-8888-4888-8888-888888888881', 'Replied', [reply]);
  conversation('88888888-8888-4888-8888-888888888882', 'Nothing known');
  // Background jobs saved with and without model and effort flags (format read on Linux).
  const saved = (id: string, title: string, respawnFlags: string[], extra: object[] = []) => {
    conversation(id, title, extra);
    const job = join(dir, 'claude', 'jobs', id.slice(0, 8));
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: id, template: 'bg', respawnFlags }));
  };
  saved('88888888-8888-4888-8888-888888888883', 'Saved job', []);
  saved('99999999-9999-4999-8999-999999999994', 'Saved settings', ['--model', 'opus', '--effort', 'high']);
  saved('77777777-7777-4777-8777-777777777775', 'Saved model', ['--model', 'sonnet'], [{ ...reply, effort: 'medium' }]);

  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 5', exact: true }).click();
  // The model and effort rows of the session's details card, as one line.
  const settings = () => page.locator('.session-heading .details-card dl').evaluate((list) => [...list.querySelectorAll('dt')]
    .filter((term) => /model|effort/i.test(term.textContent!)).map((term) => `${term.textContent}: ${term.nextElementSibling!.textContent}`).join(' · '));
  const shown = async (title: string, expected: string) => {
    await page.locator('.session-row .session').filter({ hasText: title }).click();
    await page.locator('.session-heading h1').getByText(title, { exact: true }).waitFor();
    for (let i = 0; i < 100 && await settings() !== expected; i++) await page.waitForTimeout(50);
    assert.equal(await settings(), expected);
  };
  await shown('Replied', 'Last used model: claude-sonnet-4-6 · Thinking effort: Unavailable');
  await shown('Nothing known', 'Model: Unavailable · Thinking effort: Unavailable');
  if (process.platform === 'linux') {
    await shown('Saved settings', 'Model: opus · Thinking effort: high');
    await shown('Saved job', 'Model: Default · Thinking effort: Default');
    await shown('Saved model', 'Model: sonnet · Thinking effort: Default, last used medium');
  }
});
