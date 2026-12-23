import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { gitTarget, openWorkspaceMenu, parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// Typing in the open workspace menu. What matches, and in which order, is in tests/workspace-search.test.ts.
async function openScreen(t: Parameters<typeof setup>[0], options: BrowserContextOptions) {
  const { app, dir, post } = await setup(t, (dir) => [{ ...gitTarget(dir), name: 'Main code' }]);
  for (const name of ['reader', 'reader-cards', 'plant-research']) {
    mkdirSync(join(dir, name));
    await post('/api/workspaces', { folder: join(dir, name) });
  }
  const { page, local } = await servedPage(t, app, options);
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  if (options.isMobile) await page.locator('.show-bar').click();
  const field = page.getByRole('textbox', { name: 'Search workspaces' });
  const names = () => page.locator('.menu .space-name').allTextContents();
  const picked = () => page.locator('.menu li.pick .space-name').textContent();
  const shown = () => page.locator('.workspace-picker strong').textContent();
  return { page, failures, field, names, picked, shown };
}

test('typing in the open workspace menu searches it, and the keys open a match', { timeout: 30_000 }, async (t) => {
  const { page, failures, field, names, picked, shown } = await openScreen(t, { viewport: { width: 1000, height: 800 } });
  await openWorkspaceMenu(page);
  const all = await names();
  assert.equal(all.length, 6);
  const boxes = () => page.evaluate(() => ['.workspace-card', '.menu', '.bar-body', '.picker-label'].map((selector) => {
    const { top, left, width, height } = document.querySelector(selector)!.getBoundingClientRect();
    return [selector, top, left, width, height];
  }));
  const before = await boxes();

  // No click: the first key goes into the field, a typo still matches, and nothing moves or changes size.
  await page.keyboard.type('raeder');
  assert.equal(await field.inputValue(), 'raeder');
  assert.equal(await field.evaluate((input: HTMLInputElement) => input.spellcheck), false);
  assert.deepEqual(await names(), ['reader', 'reader-cards'].sort((a, b) => all.indexOf(a) - all.indexOf(b)));
  assert.equal(await page.locator('.menu mark').first().textContent(), 'reader');
  assert.deepEqual(await boxes(), before);

  // Escape clears the search and keeps the menu; the menu then takes typing again.
  await page.keyboard.press('Escape');
  assert.deepEqual(await names(), all);
  await page.keyboard.type('reader');
  assert.equal(await picked(), 'reader');
  await page.getByRole('status').filter({ hasText: 'Enter opens reader' }).waitFor();
  await page.keyboard.press('ArrowDown');
  assert.equal(await picked(), 'reader-cards');
  await page.keyboard.press('ArrowDown');
  assert.equal(await picked(), 'reader-cards');
  await page.keyboard.press('Enter');
  await page.locator('.menu').waitFor({ state: 'detached' });
  assert.equal(await shown(), 'reader-cards');

  // A match is clicked like any row, and the next opening starts with the whole menu.
  await openWorkspaceMenu(page);
  assert.deepEqual((await names()).toSorted(), all.toSorted());
  await page.keyboard.type('platn');
  await page.getByRole('button', { name: 'plant-research', exact: true }).click();
  await page.locator('.menu').waitFor({ state: 'detached' });
  assert.equal(await shown(), 'plant-research');

  // Deleting the text brings the menu back. A second Escape closes it and hands the keyboard to the picker.
  await openWorkspaceMenu(page);
  await page.keyboard.type('r');
  await page.keyboard.press('Backspace');
  assert.equal((await names()).length, 6);
  await page.keyboard.type('plant');
  await page.getByRole('status').filter({ hasText: 'Already open' }).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.menu').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'workspace-picker');

  // Until something is typed, a click on the picker's name closes the menu.
  await openWorkspaceMenu(page);
  await page.locator('.workspace-picker strong').click();
  await page.locator('.menu').waitFor({ state: 'detached' });

  // A workspace found by its folder shows that line, marked.
  await openWorkspaceMenu(page);
  await page.keyboard.type('repo');
  assert.deepEqual(await names(), ['Main code']);
  assert.equal(await page.locator('.menu .space-folder mark').textContent(), 'repo');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // Nothing found offers the folder chooser.
  await openWorkspaceMenu(page);
  await page.keyboard.type('kindle');
  await page.getByText('No workspace matches “kindle”.').waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog', { name: 'Choose a folder' }).waitFor();
  assert.deepEqual(failures, []);
});

test('the arrow keys and Enter open a row of the whole menu, and removing a match keeps the search', { timeout: 30_000 }, async (t) => {
  const { page, failures, field, names, shown } = await openScreen(t, { viewport: { width: 1000, height: 800 } });
  await openWorkspaceMenu(page);
  const second = (await names())[1];
  await page.keyboard.press('Enter'); // nothing is highlighted yet
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.locator('.menu').waitFor({ state: 'detached' });
  assert.equal(await shown(), second);

  await openWorkspaceMenu(page);
  await page.keyboard.type('reader');
  await page.locator('.menu li').filter({ hasText: 'reader-cards' }).locator('.remove').click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.locator('.menu li').filter({ hasText: 'reader-cards' }).waitFor({ state: 'detached' });
  assert.deepEqual(await names(), ['reader']);
  await page.keyboard.type('x');
  assert.equal(await field.inputValue(), 'readerx');
  assert.deepEqual(failures, []);
});

test('on a phone a button opens the search field, and opening the menu alone does not', { timeout: 30_000 }, async (t) => {
  const { page, failures, field, names, shown } = await openScreen(t, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await openWorkspaceMenu(page);
  const focused = () => field.evaluate((input) => input === document.activeElement);
  assert.equal(await focused(), false);
  await page.getByRole('button', { name: 'Search workspaces' }).tap();
  assert.equal(await focused(), true);
  assert.equal(await field.getAttribute('placeholder'), 'Name, folder or device');
  assert.equal((await names()).length, 6);
  await field.pressSequentially('platn');
  assert.deepEqual(await names(), ['plant-research']);

  // Clearing it puts the keyboard away and brings the menu back.
  await page.getByRole('button', { name: 'Clear the search' }).tap();
  assert.equal(await focused(), false);
  assert.equal((await names()).length, 6);
  await page.getByRole('button', { name: 'Search workspaces' }).tap();
  await field.pressSequentially('plant');
  await page.getByRole('button', { name: 'plant-research', exact: true }).tap();
  await page.locator('.show-bar').tap(); // choosing a workspace folds the sidebar on a phone
  assert.equal(await shown(), 'plant-research');
  assert.deepEqual(failures, []);
});
