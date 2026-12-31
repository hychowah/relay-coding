import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeLines, gitTarget, parent, setup, transcript } from '../fixture.ts';
import { PHONE } from './graph-scene.ts';
import { servedPage } from './served-page.ts';

const NOTE = 'This app could not read conversation-names.json. Repair or remove it in this app’s data folder.';

for (const [size, options] of [['computer', { viewport: { width: 1280, height: 800 } }], ['phone', PHONE]] as const)
  test(`on a ${size} the sidebar names a damaged file until it is repaired, and still lists the sessions`, { timeout: 60_000 }, async (t) => {
    const { app, dir } = await setup(t, (dir) => {
      mkdirSync(join(dir, 'data'), { recursive: true });
      writeFileSync(join(dir, 'data', 'conversation-names.json'), '{');
      return [gitTarget(dir)];
    });
    const id = randomUUID();
    transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
    const { page, local } = await servedPage(t, app, options);
    page.setDefaultTimeout(5_000);
    const origin = 'https://coding.example.test';
    await page.route(`${origin}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
      await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
    });
    await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    const openBar = async () => { if (size === 'phone') await page.locator('.show-bar').click(); };
    await openBar();
    await chooseWorkspace(page, 'Repo');
    await openBar(); // a phone's closes with the choice
    await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
    const note = page.locator('#session-sidebar').getByRole('status').getByText(NOTE, { exact: true }), row = page.locator('.session-row .session');
    await note.waitFor();
    await row.waitFor();
    const box = (await note.boundingBox())!, { width, height } = page.viewportSize()!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height, 'all of it is in sight');
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `damaged-file-${size}.png`) });
    // A listing that only refreshes the rows takes it away, without a reload or a restart.
    writeFileSync(join(dir, 'data', 'conversation-names.json'), JSON.stringify({ [`claude:${id}`]: 'My own name' }));
    await note.waitFor({ state: 'detached', timeout: 20_000 });
    await row.getByText('My own name').waitFor();
  });
