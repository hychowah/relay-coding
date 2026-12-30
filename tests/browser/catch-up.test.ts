import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { claudeAgents } from '../fixture.ts';
import { PHONE, decide, graphScene, overlay } from './graph-scene.ts';

// The catch-up when the user is back. The states are in catch-up.test.ts, and the recap without the assistant in away.test.ts.
const viewport = { width: 1440, height: 900 }, LONG = `Read AGENTS.md first, then the plan, and ${'move every reader into one place without a change for the user '.repeat(6)}`;
const reply = JSON.stringify({ check: '{check}', summary: 'Dates are <b>half done</b>, and one question waits for you.', projects: [{ project: 'P1', what: 'A tool for exports' }],
  accounts: [{ session: '{session:Clean up the date helpers}', source: '{source:Found the copies}', what: 'Dates look the same everywhere.', now: 'It stopped halfway.', next: 'The callers move over.', gets: 'Same dates everywhere', says: 'is half done.' }] });

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`the catch-up opens by itself on ${device}, with a line for each session, and leads to the decisions`, { timeout: 90_000 }, async (t) => {
    t.mock.method(console, 'info', () => {});
    const s = await graphScene(t, options, true, { awayFor: 60 }), { page, sealed } = s, panel = overlay(page), phone = device === 'a phone';
    s.session(LONG, `${s.dir}/repo-fix-x`, 3, 'busy', 'All readers are found.');
    sealed.set({ reply });
    assert.equal((await s.post('/api/assistant/settings', { agent: 'codex', minutes: 5 })).status, 200);
    assert.equal((await s.post('/api/assistant/on', {})).status, 200);
    await s.check();
    await s.check();
    await s.open();
    const account = phone ? panel : panel.getByRole('region', { name: 'Catch up' }), line = (text: string) => account.locator('li button').filter({ hasText: text });
    await account.getByText('Dates are <b>half done</b>, and one question waits for you.').waitFor();
    await account.getByText(/^Since you last looked, /).waitFor();
    await account.getByRole('heading', { name: 'Repo A tool for exports' }).waitFor();
    assert.deepEqual((await line('Same dates everywhere').innerText()).split(/\s*\n\s*/), ['Same dates everywhere is half done.', 'Stopped']);
    assert.match(await line('Read the new export format').innerText(), /Needs you$/, 'without an account it has its title and what the app knows');
    assert.match(await line('Fix the time zone').innerText(), /Done$/);
    const long = await line('Read AGENTS.md first').innerText();
    assert.ok(long.length < 220 && /Moving$/.test(long), long);
    assert.ok(await account.locator('li button.old').count() > 0 && await account.locator('li button:not(.old)').count() > 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await account.evaluate((element) => element.scrollWidth <= element.clientWidth), true);

    // Once open it stays as it is, also when the assistant is paused meanwhile.
    const read = async (change: 'pause' | 'on') => {
      const next = page.waitForResponse(async (response) => response.url().endsWith('/api/graph') && !!(await response.json()).catchUp?.current === (change === 'on'), { timeout: 20_000 });
      assert.equal((await s.post(`/api/assistant/${change}`, {})).status, 200);
      await next;
      await page.waitForTimeout(200);
    };
    await read('pause');
    assert.equal(await line('Same dates everywhere').count(), 1);
    await read('on');

    if (phone) {
      assert.equal(await panel.locator('.waiting-card').count(), 0);
      await panel.getByRole('button', { name: /^Go through \d+ decisions$/ }).click();
      await decide(page, 'Should a file without a version');
    } else {
      await decide(page, 'Should a file without a version');
      await account.getByRole('button', { name: 'Show the graph' }).click();
      await account.waitFor({ state: 'detached' });
      assert.equal(Math.round((await panel.boundingBox())!.width), 420);
    }
    await panel.getByRole('button', { name: /^Catch up/ }).click();
    await line('Same dates everywhere').click();

    // The Summary of a session starts with the plain facts, and keeps its details.
    await panel.getByRole('heading', { name: 'Clean up the date helpers', level: 2 }).waitFor();
    assert.equal(await panel.locator('.purpose').innerText(), 'Dates look the same everywhere.');
    assert.deepEqual(await panel.locator('.facts > div').allInnerTexts().then((all) => all.map((text) => text.split(/\s*\n\s*/))), [['Now', 'It stopped halfway.'], ['Next', 'The callers move over.'], ['Needs you', 'Yes, see below']]);
    await panel.getByText('One place for date helpers.').waitFor();
    assert.equal(await panel.getByText('Dates look the same everywhere.').count(), 1, 'said once');
    await panel.locator('.waiting-card').getByRole('button', { name: 'Continue' }).waitFor();
    // Read once, it opens by itself nowhere.
    await page.reload();
    await page.getByRole('group', { name: 'View', exact: true }).first().waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.catch-up, .catch-page').count(), 0);
    assert.deepEqual(s.failures, []);
  });

test('an assistant that cannot run leaves the recap without it, and a Summary the session’s own words', { timeout: 60_000 }, async (t) => {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, { viewport }, true, { awayFor: 60 }), { page } = s, panel = overlay(page);
  writeFileSync(`${claudeAgents.list}.version`, '9.9.9 (Claude Code)');
  t.after(() => rmSync(`${claudeAgents.list}.version`, { force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60_000 }); // past an earlier read of the version
  await s.post('/api/assistant/on', {});
  await s.open();
  await panel.getByRole('heading', { name: 'While you were away' }).waitFor();
  await decide(page, 'Should a file without a version');
  await panel.getByRole('button', { name: 'Speed up the import' }).click();
  assert.deepEqual(await panel.locator('.facts > div').allInnerTexts().then((all) => all.map((text) => text.split(/\s*\n\s*/))), [['Now', 'Measuring the import'], ['Next', 'Fix the slow step'], ['Needs you', 'No']]);
  assert.equal(await panel.locator('.purpose').innerText(), 'The import takes minutes.');
  assert.deepEqual(s.failures, []);
});
