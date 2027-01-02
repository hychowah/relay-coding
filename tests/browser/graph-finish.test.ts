import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { graphScene, overlay, PHONE } from './graph-scene.ts';

const note = (page: Page) => page.locator('.finished-note');
const ASKS = 'Read the new export format', MERGED = 'Fix the time zone', WAITS = 'Show totals per month';

for (const [size, options] of [['a computer', { viewport: { width: 1440, height: 920 } }], ['a phone', PHONE]] as const)
  test(`on ${size} a session that asks is finished only after a second press, leaves at once and comes back with its question`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, sent: any[] = [];
    let answer = () => {};
    const held = new Promise<void>((done) => { answer = done; });
    await page.route('**/finish', async (route) => { sent.push(route.request().postDataJSON()); if (sent.length === 1) await held; await route.fallback(); });
    await s.openGraph();
    await s.node(ASKS).click();
    const finish = overlay(page).getByRole('button', { name: 'Mark as finished' });
    await finish.click();
    await overlay(page).getByRole('alert').getByText('It still asks you something. Finish without an answer?').waitFor();
    assert.equal(await finish.count(), 0);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter'); // Cancel, after Finish
    await finish.click();
    assert.deepEqual(sent, []);
    await overlay(page).getByRole('button', { name: 'Finish', exact: true }).click();
    // Before the server answered.
    await s.node(ASKS).waitFor({ state: 'detached' });
    await note(page).getByText(`${ASKS} is finished`).waitFor();
    assert.equal(await overlay(page).count(), 0);
    assert.equal(await note(page).getByRole('button', { name: 'Undo' }).isDisabled(), true);
    answer();
    const bar = (await note(page).boundingBox())!;
    assert.ok(bar.x >= 0 && bar.x + bar.width <= page.viewportSize()!.width);
    await note(page).getByRole('button', { name: 'Undo', disabled: false }).click();
    await s.node(ASKS).waitFor();
    await note(page).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'You, 2 for you' }).waitFor();
    assert.deepEqual(sent.map(({ finished, questions }) => [finished, questions]), [[true, [s.question]], [false, [s.question]]]);
    assert.deepEqual(s.failures, []);
  });

test('what Finish asks does not wait for the next visit', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, finish = overlay(page).getByRole('button', { name: 'Mark as finished' });
  await s.openGraph();
  await s.node(ASKS).click();
  await finish.click();
  await overlay(page).getByRole('alert').waitFor();
  await s.node(MERGED).click();
  await overlay(page).getByRole('heading', { name: MERGED }).waitFor();
  await s.node(ASKS).click();
  await finish.waitFor();
  assert.equal(await overlay(page).getByRole('alert').count(), 0);
});

test('Mark as finished is there only for a session at rest that is no orchestrator, and a merged one goes with one press', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, finish = overlay(page).getByRole('button', { name: 'Mark as finished' });
  await s.openGraph();
  for (const [place, there] of [[s.node('Speed up the import'), 0], [page.locator('.hub', { hasText: 'Repo' }), 0], [s.node(MERGED), 1]] as const) {
    await place.click();
    await overlay(page).getByRole('button', { name: 'Open in Workspace' }).waitFor();
    assert.equal(await finish.count(), there);
  }
  await finish.click();
  await s.node(MERGED).waitFor({ state: 'detached' });
  await note(page).getByText(`${MERGED} is finished`).waitFor();
  // What opens next closes the bar.
  await s.node(WAITS).click();
  await note(page).waitFor({ state: 'detached' });
  await finish.waitFor();
  await page.waitForTimeout(200); // Escape is heard only after the panel was drawn
  await page.keyboard.press('Escape');
  await overlay(page).waitFor({ state: 'detached' });
  assert.equal(await note(page).count(), 0);
  assert.deepEqual(s.failures, []);
});

test('a refused finish brings the session back with the reason', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await page.route('**/finish', (route) => route.fulfill({ status: 409, json: { error: 'The session changed or is busy. Check the session and try again.' } }));
  await s.openGraph();
  await s.node(WAITS).click();
  await overlay(page).getByRole('button', { name: 'Mark as finished' }).click();
  await note(page).getByText(`${WAITS}: The session changed or is busy. Check the session and try again.`).waitFor();
  await s.node(WAITS).waitFor();
  assert.equal(await note(page).getAttribute('role'), 'alert');
  await note(page).getByRole('button', { name: 'Close' }).click();
  await note(page).waitFor({ state: 'detached' });
  assert.deepEqual(s.failures, []);
});

test('a finish refused after the next one was made says so and leaves the next one its Undo', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  let refuse = () => {}, first = true;
  const held = new Promise<void>((done) => { refuse = done; });
  await page.route('**/finish', async (route) => {
    if (!first) return route.fallback();
    first = false;
    await held;
    await route.fulfill({ status: 409, json: { error: 'The session changed or is busy.' } });
  });
  await s.openGraph();
  for (const title of [WAITS, MERGED]) {
    await s.node(title).click();
    await overlay(page).getByRole('button', { name: 'Mark as finished' }).click();
    await s.node(title).waitFor({ state: 'detached' });
  }
  refuse();
  await note(page).getByText(`${WAITS}: The session changed or is busy.`).waitFor();
  await s.node(WAITS).waitFor();
  await note(page).filter({ hasText: `${MERGED} is finished` }).getByRole('button', { name: 'Undo' }).click();
  await s.node(MERGED).waitFor();
  await note(page).getByRole('button', { name: 'Close' }).click();
  await note(page).waitFor({ state: 'detached' });
  assert.deepEqual(s.failures, []);
});

test('a session that needs another project says what comes first', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await page.route('**/api/graph', async (route) => {
    const graph = await (await s.request('/api/graph')).json(), session = s.sides.waits;
    graph.forYou.decisions.push({ kind: 'project', id: 'x:0', says: 'Totals', session, about: [session], at: Date.now(), ask: { id: 'x', rev: 0, step: 'ask', how: 'open', named: 'ledger', why: 'Totals', at: Date.now(), offers: ['keep', 'dismiss'], from: 'Repo' } });
    await route.fulfill({ json: graph });
  });
  await s.openGraph();
  await s.node(WAITS).click();
  await overlay(page).getByRole('button', { name: 'Mark as finished' }).click();
  await overlay(page).getByRole('alert').getByText('It still needs ledger to change too. Answer or dismiss that first.').waitFor();
  assert.equal(await overlay(page).getByRole('button', { name: 'Finish', exact: true }).count(), 0);
  assert.deepEqual(s.failures, []);
});
