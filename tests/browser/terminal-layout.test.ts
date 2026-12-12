import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, gitTarget, parent, setup, shells } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// Optional real-browser suite: npm run test:browser. The shell is the fixture's stand-in, which notes each one it starts.
test('the Terminal layout opens the worktree\'s one shell only when pressed, and offers it otherwise', { timeout: 45_000 }, async (t) => {
  // Fix is a second workspace, over the repository's other worktree.
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir),
    { id: 'fix', name: 'Fix', description: 'The other worktree.', directory: join(dir, 'repo-fix-x'), agents: ['claude'], permissionMode: 'default' }]);
  const repo = join(dir, 'repo'), fix = join(dir, 'repo-fix-x');
  writeFileSync(join(repo, 'notes.txt'), 'Terminal layout notes\n');
  const { page, local } = await servedPage(t, app, { viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const shellsAre = async (expected: { opened: number; live: number }) => {
    for (let tries = 0; tries < 100 && JSON.stringify(shells(dir)) !== JSON.stringify(expected); tries++) await page.waitForTimeout(20);
    assert.deepEqual(shells(dir), expected);
  };
  // Nothing more starts while the screen settles.
  const stillAre = async (expected: { opened: number; live: number }) => { await page.waitForTimeout(300); await shellsAre(expected); };
  const layout = (name: string) => page.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name, exact: true });
  const terminalShown = async () => assert.equal(await layout('Terminal').getAttribute('aria-pressed'), 'true');
  const box = page.locator('.terminal-box');
  const offer = (branch: string) => page.getByRole('button', { name: `Open the terminal in ${branch}`, exact: true });
  // The shell on screen runs in `folder`.
  let said = 0;
  const runsIn = async (folder: string) => {
    const mark = `here-${++said}`;
    await box.locator('textarea').focus();
    await page.keyboard.type(`echo ${mark}:$PWD\n`);
    await box.getByText(`${mark}:${folder}`).waitFor();
  };
  const deploy = async (version: string) => {
    await page.waitForTimeout(1_100); // a deployment reload waits a second after the last input
    await page.route('**/api/version', (route) => route.fulfill({ json: { version: version.repeat(64) } }), { times: 1 });
    await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
  };

  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await layout('Terminal').and(page.locator(':enabled')).waitFor(); // once the workspace's worktree is known
  await shellsAre({ opened: 0, live: 0 });

  // Pressing Terminal opens the shell in the code pane's worktree, filling the workbench.
  await layout('Terminal').click();
  await terminalShown();
  await runsIn(repo);
  await shellsAre({ opened: 1, live: 1 });
  assert.equal(await page.locator('.code-pane').isVisible(), false);
  assert.equal(await page.getByRole('region', { name: 'Agent conversation' }).isVisible(), false);
  assert.ok((await page.locator('.terminal-dock').boundingBox())!.height > 600);
  assert.equal(await page.getByRole('button', { name: 'Files', exact: true }).getAttribute('aria-pressed'), 'true');

  // It is the dock's shell: Code only keeps it, and pressing Terminal again starts no other.
  await layout('Code only').click();
  await page.locator('.code-pane').waitFor();
  await layout('Terminal').click();
  await runsIn(repo);
  await shellsAre({ opened: 1, live: 1 });

  // All projects has no worktree: Terminal is unavailable and Code only shows. Coming back offers the shell.
  await chooseWorkspace(page, 'Recent sessions in all projects');
  await page.locator('.workbench.mode-code').waitFor();
  assert.equal(await layout('Terminal').isDisabled(), true);
  await shellsAre({ opened: 1, live: 0 });
  await chooseWorkspace(page, 'Repo');
  await offer('main').waitFor();
  await terminalShown();
  await stillAre({ opened: 1, live: 0 });

  // The sidebar keeps the layout: Files, and choosing another worktree, which offers its own shell.
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await terminalShown();
  await page.getByRole('button', { name: 'Browse fix-x', exact: true }).click();
  await offer('fix-x').waitFor();
  await terminalShown();
  await stillAre({ opened: 1, live: 0 });
  await offer('fix-x').click();
  await runsIn(fix);
  await shellsAre({ opened: 2, live: 1 });

  // Another workspace through the picker offers its shell too; so does coming back, though this page pressed before.
  // (Fix's first worktree, as git lists them from there, is the repository's main one.)
  await chooseWorkspace(page, 'Fix');
  await page.getByRole('button', { name: /^Open the terminal in / }).waitFor();
  await stillAre({ opened: 2, live: 0 });
  await chooseWorkspace(page, 'Repo');
  await offer('main').waitFor();
  await stillAre({ opened: 2, live: 0 });
  await offer('main').click();
  await runsIn(repo);
  await shellsAre({ opened: 3, live: 1 });

  // A shell that ends there offers a new one.
  await box.locator('textarea').focus();
  await page.keyboard.type('exit\n');
  await shellsAre({ opened: 3, live: 0 });
  await page.getByRole('button', { name: 'Open a new shell', exact: true }).click();
  await runsIn(repo);
  await shellsAre({ opened: 4, live: 1 });

  // Once the shell has ended, a deployment reload may bring the layout back. It offers the shell and opens none.
  await box.locator('textarea').focus();
  await page.keyboard.type('exit\n');
  await shellsAre({ opened: 4, live: 0 });
  await deploy('c');
  await offer('main').waitFor();
  await terminalShown();
  await stillAre({ opened: 4, live: 0 });
  await offer('main').click();
  await runsIn(repo);
  await shellsAre({ opened: 5, live: 1 });

  // A file opened from the sidebar, by the explorer or by search, shows in Code only.
  await page.getByRole('button', { name: /notes\.txt/ }).first().click();
  await page.locator('.workbench.mode-code').waitFor();
  await page.locator('.code-pane').getByText('Terminal layout notes').waitFor();
  await layout('Terminal').click();
  await page.locator('.workbench.mode-terminal').waitFor();
  await page.getByRole('textbox', { name: 'Search worktree', exact: true }).fill('notes');
  await page.locator('.search-result').filter({ hasText: 'notes.txt' }).click();
  await page.locator('.workbench.mode-code').waitFor();
  await page.locator('.code-pane').getByText('Terminal layout notes').waitFor();
  await shellsAre({ opened: 5, live: 1 });
  assert.deepEqual(failures, []);
});
