import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, gitTarget, parent, setup, shells } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// Optional real-browser suite: npm run test:browser. The shell is the fixture's stand-in, which notes each one it starts.
test('the Terminal layout opens the worktree\'s one shell when chosen, and never by itself after a reload', { timeout: 30_000 }, async (t) => {
  // Fix is a second workspace, over the repository's other worktree.
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir),
    { id: 'fix', name: 'Fix', description: 'The other worktree.', directory: join(dir, 'repo-fix-x'), agents: ['claude'], permissionMode: 'default' }]);
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const shellsAre = async (expected: { opened: number; live: number }) => {
    for (let tries = 0; tries < 100 && JSON.stringify(shells(dir)) !== JSON.stringify(expected); tries++) await page.waitForTimeout(20);
    assert.deepEqual(shells(dir), expected);
  };
  const layout = (name: string) => page.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name, exact: true });
  const box = page.locator('.terminal-box');
  const open = page.getByRole('button', { name: /^Open the terminal in/ });

  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await layout('Terminal').and(page.locator(':enabled')).waitFor(); // once the workspace's worktree is known
  await shellsAre({ opened: 0, live: 0 });

  // Choosing the layout opens the shell, in the code pane's worktree, and it fills the workbench.
  await layout('Terminal').click();
  assert.equal(await layout('Terminal').getAttribute('aria-pressed'), 'true');
  await box.locator('textarea').focus();
  await page.keyboard.type('echo layout-$((40 + 2)) in $PWD\n');
  await box.getByText(`layout-42 in ${join(dir, 'repo')}`).waitFor();
  await shellsAre({ opened: 1, live: 1 });
  assert.equal(await page.locator('.code-pane').isVisible(), false);
  assert.equal(await page.getByRole('region', { name: 'Agent conversation' }).isVisible(), false);
  assert.ok((await page.locator('.terminal-dock').boundingBox())!.height > 600);
  assert.equal(await page.getByRole('button', { name: 'Files', exact: true }).getAttribute('aria-pressed'), 'true');

  // It is the dock's shell: Code only keeps it, and choosing Terminal again starts no other.
  await layout('Code only').click();
  await page.locator('.code-pane').waitFor();
  await layout('Terminal').click();
  await box.getByText('layout-42', { exact: false }).waitFor();
  await shellsAre({ opened: 1, live: 1 });

  // Another worktree, shown while the layout is, offers its shell instead of opening one; so does coming back.
  await chooseWorkspace(page, 'Fix');
  await open.waitFor();
  await shellsAre({ opened: 1, live: 0 });
  await chooseWorkspace(page, 'Repo');
  await open.waitFor();
  await page.waitForTimeout(300);
  await shellsAre({ opened: 1, live: 0 });
  await open.click();
  await box.locator('textarea').waitFor();
  await shellsAre({ opened: 2, live: 1 });

  // Once the shell has ended, a deployment reload may bring the layout back. It offers the shell and opens none.
  await box.locator('textarea').focus();
  await page.keyboard.type('exit\n');
  await shellsAre({ opened: 2, live: 0 });
  await page.waitForTimeout(1_100); // a deployment reload waits a second after the last input
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'c'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
  await open.waitFor();
  assert.equal(await layout('Terminal').getAttribute('aria-pressed'), 'true');
  await page.waitForTimeout(300);
  await shellsAre({ opened: 2, live: 0 });
  await open.click();
  await box.locator('textarea').waitFor();
  await shellsAre({ opened: 3, live: 1 });

  // With no worktree shown, Terminal is unavailable and the layout shows Code only.
  await chooseWorkspace(page, 'Recent sessions in all projects');
  await page.locator('.workbench.mode-code').waitFor();
  assert.equal(await layout('Terminal').isDisabled(), true);
  await shellsAre({ opened: 3, live: 0 });
  assert.deepEqual(failures, []);
});
