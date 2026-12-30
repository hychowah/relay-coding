import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { graphScene, PHONE } from './graph-scene.ts';

const day = 24 * 3_600_000;
const reading = () => ({
  claude: { usedPercent: 38, resetsAt: Date.now() + 3 * day + 4.5 * 3_600_000, readAt: Date.now(), dayPercent: 9, daySince: Date.now() - day },
  codex: { usedPercent: 60, resetsAt: Date.now() + 5 * day, readAt: Date.now() },
  antigravity: { readAt: Date.now(), groups: [
    { name: 'Gemini models', windows: [{ window: 'weekly', usedPercent: 82, resetsAt: Date.now() + day, dayPercent: 21, daySince: Date.now() - day }, { window: '5h', usedPercent: 40, resetsAt: null }] },
    { name: 'Other models', windows: [] }] },
});
/** Answers the screen's usage reads and counts them. */
async function usage(page: Page, answer: () => object, status = 200) {
  const asked = { count: 0 };
  await page.route('**/api/usage', (route) => { asked.count++; return route.fulfill({ status, json: answer() }); });
  return asked;
}
const button = (page: Page) => page.locator('.graph-view > header').getByRole('button', { name: /^Weekly usage/ });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Weekly usage' });

test('the header says what each account has left, by color, and opens the figures', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport: { width: 1440, height: 920 } }), { page } = s, asked = await usage(page, reading);
  await s.openGraph();
  await button(page).getByText('62%').waitFor();
  assert.deepEqual(await button(page).locator('.account:visible').allInnerTexts().then((all) => all.map((text) => text.replace(/\s+/g, ' '))), ['Claude 62%', 'Codex 40%', 'Antigravity 18%']);
  assert.deepEqual(await button(page).locator('.account').evaluateAll((all) => all.map(({ classList }) => classList[1])), ['plenty', 'low', 'least']);
  assert.equal(await button(page).getAttribute('aria-label'), 'Weekly usage: Claude Code 62% left, Codex 40% left, Antigravity Gemini models 18% left');
  assert.equal(asked.count, 1, 'the sidebar and the header share one read');
  const top = async () => (await page.locator('.graph').boundingBox())!.y, before = await top();
  await button(page).click();
  assert.deepEqual((await panel(page).getByRole('listitem').allInnerTexts()).map((text) => text.split(/\n+/)), [
    ['Claude Code', '62% left', 'Resets in 3d 4h', '9% used in 24 h'], ['Codex', '40% left', 'Resets in 5d 0h'],
    ['Antigravity, Gemini models', '18% left', 'Resets in 1d 0h · 5-hour: 60% left', '21% used in 24 h'], ['Antigravity, Other models', 'Unavailable']]);
  assert.equal(await top(), before, 'the panel moves nothing');
  // Escape closes it and nothing under it, a press outside closes it and does its own job, and so does the button.
  await page.keyboard.press('Escape');
  await panel(page).waitFor({ state: 'detached' });
  assert.equal(await button(page).evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  await panel(page).waitFor();
  assert.equal(await panel(page).evaluate((element) => element === document.activeElement), true, 'so that Escape reaches it in every browser');
  await button(page).click();
  await panel(page).waitFor({ state: 'detached' });
  await button(page).click();
  await page.locator('.you').click();
  await panel(page).waitFor({ state: 'detached' });
  await page.getByRole('dialog', { name: 'For you', exact: true }).waitFor();
  await button(page).click();
  await page.keyboard.press('Escape');
  await panel(page).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('dialog', { name: 'For you', exact: true }).count(), 1);
  assert.equal(asked.count, 1, 'opening it reads nothing');
  assert.deepEqual(s.failures, []);
});

test('on a phone the header has the account with the least left, and reads also while the sidebar is closed', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s, asked = await usage(page, reading);
  await s.openGraph();
  await button(page).getByText('18%').waitFor();
  assert.deepEqual(await button(page).locator('.account:visible').allInnerTexts(), ['18%']);
  assert.ok(asked.count >= 1);
  const row = await Promise.all(['.view-switch', '.usage-menu > button', '.shown-workspaces-label'].map((part) => page.locator(`.graph-view > header ${part}`).boundingBox()));
  assert.ok(row.every((box) => box!.y < row[0]!.y + row[0]!.height && box!.height >= 44), 'one row, each big enough for a finger');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button(page).tap();
  const box = (await panel(page).boundingBox())!;
  assert.ok(box.x >= 0 && box.x + box.width <= 390);
  assert.deepEqual(s.failures, []);
});

test('the header shows accounts it cannot tell of, and a first read that fails', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport: { width: 1440, height: 920 } }), { page } = s;
  await usage(page, () => ({ claude: { usedPercent: 0, resetsAt: null, readAt: Date.now() - day }, codex: null, antigravity: { pending: true } }));
  await s.openGraph();
  await button(page).getByText('100%').waitFor();
  assert.equal(await button(page).getAttribute('aria-label'), 'Weekly usage: Claude Code 100% left, Codex Unavailable, Antigravity Checking…');
  await button(page).click();
  assert.match(await panel(page).getByRole('listitem').first().innerText(), /100% left\s+Read /);
  await page.unroute('**/api/usage');
  await usage(page, () => ({ error: 'Stand-in failure.' }), 503);
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await page.locator('.graph-view > header').getByRole('button', { name: 'Weekly usage: Claude Code Unavailable, Codex Unavailable, Antigravity Unavailable' }).waitFor();
  assert.deepEqual(s.failures, []);
});
