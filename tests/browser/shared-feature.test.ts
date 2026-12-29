import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { postStatus } from '../../packages/coding-mailbox/src/message-log.ts';
import { graphScene, overlay, PHONE } from './graph-scene.ts';

const REFUSED = { ok: false, error: 'not now', code: 'EBUSY' };

/** The scene where Repo's import and Ledger's schema are one feature, and with `three` also Atlas's map. */
async function shared(t: TestContext, three = false, options?: BrowserContextOptions) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t, options), { page } = s, { works, ledgerWorks, atlas } = s.sides;
  postStatus(s.db, works, { purpose: 'The import takes minutes.', now: 'Reading the parts', decided: ['One part holds 1,000 rows'], feature: { name: 'Stream the export', sessions: three ? [ledgerWorks, atlas] : [ledgerWorks], mergesFirst: ledgerWorks } });
  postStatus(s.db, ledgerWorks, { purpose: 'Other projects read the schema.', now: 'Writing the schema', feature: { name: 'Stream the export', sessions: [works] } });
  await s.say(works, ledgerWorks, 'question', 'How large is one part?');
  await s.say(ledgerWorks, works, 'answer', 'At most 1,000 rows.');
  await s.openGraph();
  await s.node('Speed up the import').click();
  await overlay(page).getByRole('button', { name: /^Part of a shared feature: Stream the export/ }).click();
  await overlay(page).getByRole('heading', { name: 'Stream the export' }).waitFor();
  const all = overlay(page).locator('.message-all'), row = (name: string) => all.locator('li').filter({ hasText: name });
  return { ...s, all, row, sent: () => s.daemon.requests.map(({ short, text }) => [short, text]), short: (side: string) => side.split(':')[1]!.slice(0, 8) };
}

test('a shared feature shows both halves, what was decided, the merge order and their messages, and sends nothing by itself', { timeout: 60_000 }, async (t) => {
  const s = await shared(t), panel = overlay(s.page);
  await panel.getByText('Shared by', { exact: false }).waitFor();
  assert.deepEqual((await panel.locator('.halves .half strong').allInnerTexts()).sort(), ['Publish the export schema', 'Speed up the import']);
  await panel.getByText('One part holds 1,000 rows').waitFor();
  await panel.getByText('Publish the export schema merges first, then Speed up the import.').waitFor();
  await panel.getByText('At most 1,000 rows.').waitFor();
  assert.deepEqual(await panel.locator('.mail header + p').allInnerTexts(), ['How large is one part?', 'At most 1,000 rows.']);
  assert.equal(await s.all.getByRole('button', { name: 'Send to both sessions' }).isDisabled(), true);
  await panel.locator('.half', { hasText: 'Publish the export schema' }).click();
  await panel.getByRole('button', { name: /^Part of a shared feature/ }).click();
  await panel.getByRole('heading', { name: 'Stream the export' }).waitFor();
  assert.deepEqual([s.sent(), s.failures], [[], []]);
});

test('Message both sessions sends to each once and says how each went; only the one without it gets it again, also after a reload', { timeout: 60_000 }, async (t) => {
  const s = await shared(t), { page } = s, { works, ledgerWorks } = s.sides;
  await page.route(new RegExp(`${ledgerWorks.split(':')[1]}/messages`), (route) => route.fulfill({ status: 502, json: { error: 'The session is closing.' } }), { times: 2 });
  await s.all.getByRole('textbox', { name: 'Message both sessions' }).fill('Use names, not numbers.');
  await s.all.getByRole('button', { name: 'Send to both sessions' }).click();
  await s.row('Speed up the import').getByText(/^(Sent|Queued)$/).waitFor();
  await s.row('Publish the export schema').getByText('The session is closing.').waitFor();
  assert.deepEqual(s.sent(), [[s.short(works), 'Use names, not numbers.']]);
  assert.equal(await s.row('Speed up the import').getByRole('button').count(), 0);
  const back = async () => {
    await s.node('Speed up the import').click();
    await overlay(page).getByRole('button', { name: /^Part of a shared feature/ }).click();
    await s.row('Speed up the import').getByText(/^(Sent|Queued)$/).waitFor();
  };
  await page.keyboard.press('Escape');
  await back();
  // A session that joins meanwhile changes nothing for those that have it; it only did not get this one.
  postStatus(s.db, works, { feature: { name: 'Stream the export', sessions: [ledgerWorks, s.sides.atlas] } });
  await s.row('Publish the export schema').getByRole('button', { name: 'Send again' }).click();
  await s.row('Draw the coast lines').getByText('Not sent').waitFor();
  await s.row('Speed up the import').getByText(/^(Sent|Queued)$/).waitFor();
  await s.row('Publish the export schema').getByText('The session is closing.').waitFor();
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await back();
  assert.equal(s.sent().length, 1);
  await s.row('Publish the export schema').getByRole('button', { name: 'Send again' }).click();
  await s.row('Publish the export schema').getByText(/^(Sent|Queued)$/).waitFor();
  assert.deepEqual(s.sent(), [[s.short(works), 'Use names, not numbers.'], [s.short(ledgerWorks), 'Use names, not numbers.']]);
  await s.all.getByRole('button', { name: 'Write another message' }).click();
  assert.equal(await s.all.getByRole('textbox').inputValue(), '');
  assert.deepEqual(s.failures, []);
});

test('three halves on a phone fit the screen, and a hidden one gives only its name and gets no message', { timeout: 60_000 }, async (t) => {
  const s = await shared(t, true, PHONE), { page } = s, panel = overlay(page);
  assert.equal(await panel.locator('.halves .half').count(), 3);
  for (const half of await panel.locator('.halves .half').all()) { const box = (await half.boundingBox())!; assert.ok(box.x >= 0 && box.x + box.width <= 390); }
  await s.all.getByRole('button', { name: 'Send to all 3 sessions' }).waitFor();
  await s.request('/api/graph/hidden', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: '/srv/example/atlas', hidden: true }) });
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await s.node('Speed up the import').click();
  await panel.getByRole('button', { name: /^Part of a shared feature/ }).click();
  await panel.locator('.halves .half', { hasText: 'Draw the coast lines' }).getByText('In a hidden workspace').waitFor();
  await s.all.getByRole('textbox').fill('Stop at the first error.');
  await s.all.getByRole('button', { name: 'Send to the 2 sessions that show' }).click();
  await s.row('Publish the export schema').getByText(/^(Sent|Queued)$/).waitFor();
  await s.row('Speed up the import').getByText(/^(Sent|Queued)$/).waitFor();
  assert.deepEqual(s.sent().map(([short]) => short).sort(), [s.sides.works, s.sides.ledgerWorks].map(s.short).sort());
  assert.deepEqual(s.failures, []);
});

test('a panel closed and opened again while a message goes shows how it went', { timeout: 60_000 }, async (t) => {
  const s = await shared(t), { page } = s;
  let go = () => {};
  const held = new Promise<void>((done) => { go = done; });
  await page.route(new RegExp(`${s.sides.ledgerWorks.split(':')[1]}/messages`), async (route) => { await held; await route.fallback(); });
  await s.all.getByRole('textbox').fill('Use names.');
  await s.all.getByRole('button', { name: 'Send to both sessions' }).click();
  await s.row('Speed up the import').getByText(/^(Sent|Queued)$/).waitFor();
  await page.keyboard.press('Escape');
  await s.node('Speed up the import').click();
  await overlay(page).getByRole('button', { name: /^Part of a shared feature/ }).click();
  await s.row('Publish the export schema').getByText('Sending…').waitFor();
  go();
  await s.row('Publish the export schema').getByText(/^(Sent|Queued)$/).waitFor();
  assert.equal(await s.row('Publish the export schema').getByRole('button').count(), 0);
  assert.deepEqual([s.sent().length, s.failures], [2, []]);
});
