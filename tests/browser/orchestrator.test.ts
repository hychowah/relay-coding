import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { releaseRole } from '../../packages/coding-mailbox/src/roles.ts';
import type { Target } from '../../src/config.ts';
import { TEXTS } from '../../src/orchestrator.ts';
import { chooseWorkspace, claudeAgents, opencodeId, opencodeStore, said, transcript } from '../fixture.ts';
import { PHONE, closed, graphScene, overlay, tab } from './graph-scene.ts';

const minute = 60_000;

let scenes = 0;
/** The graph's scene with Repo's orchestrator, 62% full, and what moves its handover on. */
async function scene(t: TestContext, options?: BrowserContextOptions, agents?: Target['agents']) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 * ++scenes }); // past what the app keeps of Claude Code's list, also from the test before
  const s = await graphScene(t, options, false, { agents }), { page, dir, db, sides } = s, repo = join(dir, 'repo');
  const wrote = (side: string, title: string, used: number, reply = 'The merge order is written down.') => {
    const last: any = said('a1', 2, 'assistant', [{ type: 'text', text: reply }]);
    Object.assign(last.message, { model: 'claude-test', usage: { input_tokens: used * 100_000, output_tokens: 0, context_window: 100_000 } });
    transcript(dir, 'claude', side.slice('claude:'.length), [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, said('u1', 1, 'user', 'Lead.'), last].map((line) => ({ ...line, cwd: repo, timestamp: new Date(Date.now() - minute).toISOString() })), Date.now() - minute);
  };
  wrote(sides.lead, 'Repo orchestrator', .62);
  claudeAgents.ran();
  const listed = () => JSON.parse(readFileSync(claudeAgents.list, 'utf8'));
  const section = overlay(page).locator('.orchestrator'), hub = page.locator('.hub', { hasText: 'Repo' }), menu = (label: string) => section.getByRole('button', { name: new RegExp(`^${label}: `) });
  return { ...s, repo, wrote, section, hub, button: (name: string) => section.getByRole('button', { name, exact: true }), menu,
    /** What the block says that a new session starts with. */
    choices: () => section.locator('.next').evaluate((next) => [next.querySelector('[aria-pressed=true]')?.textContent, ...[...next.querySelectorAll('.menu-button')].map((one) => one.getAttribute('aria-label'))]),
    /** Picks `option` in the menu called `label`, and waits until it is saved where the app saves it at once. */
    async choose(label: string, option: string) {
      await menu(label).click();
      await section.getByRole('option', { name: option, exact: true }).click();
      await section.getByRole('button', { name: `${label}: ${option}`, exact: true }).waitFor();
      await section.getByRole('button', { name: 'Saving your choice…' }).waitFor({ state: 'detached' });
    },
    /** The new sessions started since the last look, by their arguments, and how many were stopped. */
    ran() { const calls = claudeAgents.ran().map(({ args }) => args); return { started: calls.filter((args) => args[0] === '--bg'), stopped: calls.filter((args) => args[0] === 'stop').length }; },
    /** Every running session ends its turn. */
    rest() { writeFileSync(claudeAgents.list, JSON.stringify(listed().map((agent: object) => ({ ...agent, status: 'idle', state: 'done' })))); },
    later: (ms: number) => t.mock.timers.tick(ms),
    async takeover() { return (await (await s.request(`/api/orchestrators?${new URLSearchParams({ project: repo })}`)).json()).takeover; },
    hold(side: string) { db.prepare('UPDATE orchestrators SET session = ?, changed_at = ? WHERE project = ?').run(side, Date.now(), repo); },
    /** The timer's turn, then the page's next reading. */
    async on() { await s.check(); await page.evaluate(() => window.dispatchEvent(new Event('online'))); await page.keyboard.press('Escape'); await closed(page); },
    settled: () => page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.waiting-list')].every((list) => !list.style.pointerEvents)) };
}

test('Hand over goes step by step in the panel, and a button that comes under the pointer takes no click for a second', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub } = s;
  await s.openGraph();
  await hub.click();
  await section.getByText('Context is 62% full. This session has had the role since').waitFor();
  // What a handover starts stands above its button, each choice by name, also on Default.
  assert.deepEqual(await s.choices(), ['Claude Code', 'Model: Default', 'Thinking effort: Default', 'Permission: Accept Edits']);
  const places = await Promise.all([section.locator('.context-bar'), section.getByRole('group', { name: 'Agent' }), s.menu('Model'), s.menu('Permission'), button('Hand over to a new session'), section.getByRole('checkbox')].map(async (part) => (await part.boundingBox())!.y));
  assert.deepEqual(places, [...places].sort((a, b) => a - b));
  await section.getByText('What the app sends').click();
  await section.getByText(TEXTS.request).waitFor();

  // A choice is saved for this project at once, the start message with its own button. Its form comes where the link was, so it settles too.
  await s.settled();
  await s.choose('Thinking effort', 'high');
  await s.settled();
  await button('Edit start message').click();
  assert.equal(await page.locator('.waiting-list').evaluate((list: HTMLElement) => list.style.pointerEvents), 'none');
  assert.equal(await button('Hand over to a new session').isDisabled(), true);
  assert.equal(await section.getByRole('textbox', { name: 'Start message' }).evaluate((field) => field === document.activeElement), true);
  await section.getByRole('textbox', { name: 'Start message' }).fill('/lead this repository');
  await s.settled();
  await button('Save message').click();
  await section.getByText('Starts with “/lead this repository”').waitFor();
  assert.deepEqual(await s.choices(), ['Claude Code', 'Model: Default', 'Thinking effort: high', 'Permission: Accept Edits']);

  await s.settled();
  await button('Hand over to a new session').click();
  await section.getByText('It finishes its turn first.').waitFor();
  const cancel = (await button('Cancel handover').boundingBox())!;
  await page.mouse.click(cancel.x + 5, cancel.y + 5);
  assert.equal((await s.takeover()).step, 'waiting', 'the click meant for the button before it');
  await s.settled();
  s.rest();
  await s.on();
  await hub.click();
  await section.getByText('It finishes the review in hand first.').waitFor();
  assert.equal(s.daemon.requests.length, 0);
  await s.settled();
  await button('Ask now').click();
  await section.getByText('It is writing the handover.').waitFor();
  assert.deepEqual(s.daemon.requests.map(({ text }: any) => text), [TEXTS.request]);
  await page.keyboard.press('Escape');
  await hub.getByText('Handing over').waitFor();

  releaseRole(s.db, s.sides.lead, 'Merge the totals first.');
  await s.on();
  const [args] = s.ran().started, next = (await s.takeover()).session;
  assert.equal(args!.at(-1), `/lead this repository\n\n${TEXTS.claim}`);
  s.wrote(next, 'The next orchestrator', .1);
  // Nobody has the role: the project's own panel shows how it goes, and the old session's still does.
  await page.waitForFunction(() => document.querySelector('.graph-canvas'));
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await hub.click();
  await section.getByText('The new session is starting and takes the role next.').waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  await page.locator('.graph .node', { hasText: /^Repo orchestrator/ }).click();
  await section.getByText('The new session is starting and takes the role next.').waitFor();
  s.hold(next);
  s.rest();
  await s.on();
  assert.deepEqual([s.ran(), await s.takeover()], [{ started: [], stopped: 1 }, undefined]);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await hub.click();
  await section.getByText('Context is 10% full.').waitFor();
  await button('the session before').waitFor();
  assert.deepEqual(s.failures, []);
});

test('Initialize Git confirms the workspace in the project panel and leaves Start orchestrator to the user', { skip: process.platform !== 'linux', timeout: 30_000 }, async (t) => {
  const s = await scene(t), { page, button, section } = s;
  const folder = join(s.dir, 'sketches');
  mkdirSync(folder);
  writeFileSync(join(folder, 'drawing.txt'), 'A drawing');
  await s.post('/api/workspaces', { folder });
  s.session('Draw a part', folder, 1, 'busy');
  await s.open();
  await chooseWorkspace(page, 'sketches');
  await page.locator('.session-row .session', { hasText: 'Draw a part' }).click();
  await page.locator('.session-heading').getByText('Draw a part').waitFor();
  await s.show('Graph');
  await page.locator('.hub', { hasText: 'sketches' }).click();
  await button('Initialize Git').click();
  await section.getByText(folder, { exact: true }).waitFor();
  await button('Cancel').click();
  assert.equal(existsSync(join(folder, '.git')), false);
  await button('Initialize Git').click();
  await button('Create repository').click();
  await button('Start orchestrator').waitFor();
  assert.equal(existsSync(join(folder, '.git', 'HEAD')), true);
  assert.deepEqual(s.ran().started, []);
  await s.show('Workspace');
  await page.getByRole('button', { name: 'Browse main' }).waitFor();
  await page.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.locator('.review-changes .count', { hasText: /^1$/ }).waitFor();
  assert.deepEqual(s.failures, []);
});

test('a project without an orchestrator gets one from its ring, and a quiet one from You, where one with an orchestrator opens it; the + form keeps its own choices', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, repo, dir } = s;
  for (const name of ['quiet-one', 'led-one']) {
    execFileSync('git', ['init', '-q', '-b', 'main', join(dir, name)]);
    assert.equal((await s.post('/api/workspaces', { folder: join(dir, name) })).status, 200);
  }
  const rests = s.session('Led one orchestrator', join(dir, 'led-one'), 25 * 60);
  s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(join(dir, 'led-one'), rests);
  s.db.prepare('DELETE FROM orchestrators WHERE project = ?').run(repo);
  await s.openGraph();
  // The app saves which sessions work at a moment of its own, so that is left out.
  const stored = () => page.evaluate(() => JSON.stringify({ ...localStorage, 'coding.workspace-activity': undefined }));
  const kept = await stored();
  await page.locator('.hub', { hasText: 'atlas' }).click();
  await section.getByText('No workspace here lists this project').waitFor();
  await page.keyboard.press('Escape');
  await hub.click();
  assert.equal(await section.getByRole('textbox', { name: 'Start message' }).inputValue(), TEXTS.message);
  await s.choose('Permission', 'Yolo');
  await button('Start orchestrator in Yolo').waitFor();
  await s.choose('Permission', 'Auto');
  await s.choose('Thinking effort', 'high');
  const last = async () => (await (await s.request('/api/choices/claude')).json()).last, before = await last();
  // The folder is not trusted yet: the user says so here.
  writeFileSync(join(repo, 'untrusted'), repo);
  s.ran();
  await button('Start orchestrator').click();
  // It appears where a click may be on its way to something else.
  const trust = (await button('Trust folder and start').boundingBox())!;
  await page.mouse.click(trust.x + 5, trust.y + 5);
  assert.deepEqual([s.ran().started.length, await s.takeover()], [1, undefined], 'only the press before it, refused for the folder');
  await s.settled();
  await button('Trust folder and start').click();
  await section.getByText('The new session is starting and takes the role next.').waitFor();
  const { started } = s.ran();
  assert.deepEqual(started.at(-1), ['--bg', '--permission-mode', 'auto', '--effort', 'high', `${TEXTS.message}\n\n${TEXTS.claim}`]);
  assert.deepEqual(await last(), before);
  assert.equal(await stored(), kept);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^You, / }).click();
  await overlay(page).getByRole('button', { name: 'quiet-one' }).waitFor();
  // One whose orchestrator is at rest for longer than the graph shows it opens that orchestrator, with all its panel has.
  await overlay(page).getByRole('button', { name: 'led-one Has an orchestrator' }).click();
  await button('Hand over to a new session').waitFor();
  assert.match(await overlay(page).locator('.overlay-head').innerText(), /^Led one orchestrator[^]*\nOrchestrator · Claude Code/);
  // A reading without the mailbox knows no quiet projects, and what is typed here stays.
  await button('Edit start message').click();
  await section.getByRole('textbox', { name: 'Start message' }).fill('Lead it.');
  await page.route('**/api/graph', async (route) => route.fulfill({ json: { ...await (await s.request('/api/graph')).json(), incomplete: true, quiet: [], forYou: { decisions: [] } } }), { times: 1 });
  await page.waitForResponse('**/api/graph', { timeout: 20_000 }); // the graph's next reading
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await section.getByRole('textbox', { name: 'Start message' }).inputValue(), 'Lead it.');
  await tab(page, 'Chat').click();
  await overlay(page).getByText('The parser reads the new format.').waitFor();
  await page.keyboard.press('Escape');
  await closed(page);
  await page.getByRole('button', { name: /^You, / }).click();
  await overlay(page).getByRole('button', { name: 'quiet-one No orchestrator' }).click({ timeout: 20_000 }); // with the next reading
  await button('Start orchestrator').waitFor();
  assert.equal(await overlay(page).locator('h2').innerText(), 'quiet-one');
  assert.deepEqual(s.failures, []);
});

test('while a handover is under way its choices can change and automatic goes off; trusting a folder names a mode that skips approvals', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, repo } = s, automatic = section.getByRole('checkbox', { name: 'Hand over by itself' });
  await s.openGraph();
  // An orchestrator whose project no workspace lists still says how long it leads.
  await page.locator('.hub', { hasText: 'ledger' }).click();
  await section.getByText('This session has had the role since').waitFor();
  await section.getByText('No workspace here lists this project').waitFor();
  await page.keyboard.press('Escape');
  await closed(page);

  s.wrote(s.sides.lead, 'Repo orchestrator', .9);
  assert.equal((await s.post('/api/orchestrators/settings', { project: repo, auto: true })).status, 200);
  await s.on();
  await hub.click();
  await section.getByText('It finishes its turn first.').waitFor();
  await s.settled();
  await s.choose('Permission', 'Yolo');
  await section.getByText('so the app asks you before it hands over').waitFor();
  assert.equal(await automatic.isChecked(), true);
  await s.settled();
  await automatic.click();
  await section.getByRole('button', { name: /^Hand over to a new session in / }).waitFor();
  assert.equal(await s.takeover(), undefined);

  s.rest();
  await s.settled();
  await section.getByRole('button', { name: /^Hand over to a new session in / }).click();
  await section.getByText('It finishes the review in hand first.').waitFor();
  await s.settled();
  await button('Ask now').click();
  await section.getByText('It is writing the handover.').waitFor();
  writeFileSync(join(repo, 'untrusted'), repo);
  releaseRole(s.db, s.sides.lead, 'Go on.');
  await s.on();
  await hub.click();
  await section.getByRole('button', { name: /^Trust folder and start in Yolo$/ }).waitFor();
  assert.deepEqual(await section.locator('.actions button').allInnerTexts(), ['Give the role back']);
  assert.deepEqual(s.failures, []);
});

test('the section settles when it comes under a card of the orchestrator, and a failed first reading leaves no error behind', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub } = s;
  askUser(s.db, s.sides.lead, { question: 'Which one merges first?', choices: ['Totals', 'Import'] });
  let fails = true;
  let open = () => {};
  const gate = new Promise<void>((done) => { open = done; });
  await page.route('**/api/orchestrators?*', async (route) => {
    if (fails) return route.abort();
    await gate;
    await route.fallback();
  });
  await s.openGraph();
  await hub.click();
  await section.locator('.error').waitFor();
  await s.settled();
  fails = false;
  await page.waitForRequest('**/api/orchestrators?*', { timeout: 20_000 }); // with the graph's next reading
  open();
  await button('Hand over to a new session').waitFor();
  assert.equal(await page.locator('.waiting-list').evaluate((list: HTMLElement) => list.style.pointerEvents), 'none');
  assert.equal(await section.locator('.error').count(), 0);
  assert.deepEqual(s.failures, []);
});

test('unsaved changes hold the presses that start a session, and outlast a handover that begins by itself and a new deployment', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, repo } = s, message = section.getByRole('textbox', { name: 'Start message' });
  await page.clock.install();
  await s.openGraph();
  await hub.click();
  await button('Edit start message').click();
  await message.fill('Lead with care.');
  assert.equal(await button('Hand over to a new session').isDisabled(), true);
  await section.getByText('Save or cancel your start message first.').waitFor();

  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  const reloaded = page.waitForEvent('load');
  await page.clock.fastForward(16_000);
  await reloaded;
  await message.waitFor();
  assert.equal(await message.inputValue(), 'Lead with care.', 'the form is open again, with the edits');

  // Its mode skips approvals, so the handover that begins stands at Continue.
  assert.equal((await s.post('/api/orchestrators/settings', { project: repo, agent: 'claude', permissionMode: 'bypassPermissions', message: 'Saved.' })).status, 200);
  assert.equal((await s.post('/api/orchestrators/settings', { project: repo, auto: true })).status, 200);
  s.wrote(s.sides.lead, 'Repo orchestrator', .9);
  await s.check();
  await page.clock.fastForward(16_000);
  await button('Continue in Yolo').waitFor();
  assert.equal(await message.inputValue(), 'Lead with care.');
  assert.deepEqual([await button('Continue in Yolo').isDisabled(), await button('Cancel handover').isDisabled()], [true, false]);
  await s.settled();
  await button('Cancel').click();
  assert.equal(await button('Continue in Yolo').isDisabled(), false);
  assert.deepEqual(s.failures, []);
});

test('the first-start form stays while the mailbox cannot be read, and trusts a folder only with its choices loaded', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, repo } = s, message = section.getByRole('textbox', { name: 'Start message' });
  s.db.prepare('DELETE FROM orchestrators WHERE project = ?').run(repo);
  await page.clock.install();
  await s.openGraph();
  await hub.click();
  await message.fill('Lead with care.');
  await s.choose('Permission', 'Auto');
  await page.route('**/api/orchestrators?*', async (route) => {
    const response = await route.fetch({ url: s.local + new URL(route.request().url()).pathname + new URL(route.request().url()).search });
    await route.fulfill({ json: { ...await response.json(), role: { kind: 'unreadable' } } });
  }, { times: 1 });
  await page.clock.fastForward(16_000);
  await section.getByText('The coding mailbox could not be read just now').waitFor();
  assert.deepEqual([await message.inputValue(), await s.menu('Permission').getAttribute('aria-label'), await button('Start orchestrator').isDisabled()], ['Lead with care.', 'Permission: Auto', true]);
  await page.clock.fastForward(16_000);
  await section.getByText('The coding mailbox could not be read just now').waitFor({ state: 'detached' });

  writeFileSync(join(repo, 'untrusted'), repo);
  await button('Start orchestrator').click();
  await button('Trust folder and start').waitFor();
  // The form comes anew when a reading fell into the start, and then loads its choices again.
  let open = () => {};
  const gate = new Promise<void>((done) => { open = done; });
  await page.route('**/api/choices/claude', async (route) => { await gate; await route.fallback(); });
  const state = async (takeover?: object) => {
    await page.route('**/api/orchestrators?*', async (route) => {
      const url = new URL(route.request().url()), body = await (await route.fetch({ url: s.local + url.pathname + url.search })).json();
      await route.fulfill({ json: { ...body, takeover } });
    }, { times: 1 });
    await page.clock.fastForward(16_000);
  };
  await state({ id: 'x', rev: 1, step: 'claiming', by: 'user', at: 1, late: false, reviewing: false, oldBusy: null, offers: [], needsUser: false });
  await section.getByText('The new session is starting').waitFor();
  await page.clock.fastForward(16_000);
  await button('Trust folder and start').waitFor();
  assert.equal(await button('Trust folder and start').isDisabled(), true);
  open();
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.orchestrator .trust button')!.disabled);
  assert.deepEqual(s.failures, []);
});

test('a press in a mode that was changed elsewhere starts nothing, and its error goes once things moved on', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, repo } = s, error = section.locator('.error');
  await page.clock.install();
  await s.openGraph();
  await hub.click();
  await button('Hand over to a new session').waitFor();
  await s.settled();
  assert.equal((await s.post('/api/orchestrators/settings', { project: repo, agent: 'claude', permissionMode: 'bypassPermissions', message: 'Lead.' })).status, 200);
  await button('Hand over to a new session').click();
  await error.getByText('The saved permission mode has changed meanwhile.').waitFor();
  await button('Hand over to a new session in Yolo').waitFor();
  assert.equal(await s.takeover(), undefined);
  const reading = async () => { const read = page.waitForResponse('**/api/orchestrators?*'); await page.clock.fastForward(16_000); await read; };
  await reading();
  // One without the mailbox is no change either.
  await page.route('**/api/orchestrators?*', async (route) => {
    const url = new URL(route.request().url()), body = await (await route.fetch({ url: s.local + url.pathname + url.search })).json();
    await route.fulfill({ json: { ...body, role: { kind: 'unreadable' } } });
  }, { times: 1 });
  await reading();
  await section.getByText('The coding mailbox could not be read just now').waitFor();
  await reading();
  await button('Hand over to a new session in Yolo').waitFor();
  assert.equal(await error.count(), 1, 'nothing changed since');
  assert.equal((await s.post('/api/orchestrators/handover', { project: repo, session: s.sides.lead, permissionMode: 'bypassPermissions' })).status, 200);
  await reading();
  await section.getByText('It finishes its turn first.').waitFor();
  assert.equal(await error.count(), 0);
  // Where no workspace lists the project any more, only what starts nothing can be pressed.
  await page.route('**/api/orchestrators?*', async (route) => {
    const url = new URL(route.request().url()), { workspace: _, choices: _c, skipsApprovals: _s, permissionLabel: _p, takeover, ...body } = await (await route.fetch({ url: s.local + url.pathname + url.search })).json();
    await route.fulfill({ json: { ...body, takeover: { ...takeover, offers: ['fresh', 'cancel'] } } });
  }, { times: 1 });
  await reading();
  await section.getByText('No workspace here lists this project').waitFor();
  assert.deepEqual([await button('Start fresh').isDisabled(), await button('Cancel handover').isDisabled()], [true, false]);
  assert.deepEqual(s.failures, []);
});

test('a handover waits for the answer to a sleeping orchestrator, whose question Summary shows once', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, section, button, hub, db, sides } = s, question = overlay(page).getByText('Shall I merge the first?');
  s.wrote(sides.lead, 'Repo orchestrator', .62, 'Both branches are ready.\n\nShall I merge the first?');
  writeFileSync(claudeAgents.list, JSON.stringify(JSON.parse(readFileSync(claudeAgents.list, 'utf8')).filter(({ sessionId }: any) => `claude:${sessionId}` !== sides.lead)));
  db.prepare('DELETE FROM session_statuses WHERE session = ?').run(sides.lead);
  await s.openGraph();
  await hub.click();
  await overlay(page).locator('.waiting-card').getByRole('heading', { name: 'Shall I merge the first?' }).waitFor();
  await button('Hand over to a new session').waitFor();
  await question.nth(1).waitFor(); // the reply it is from, which the card reads by itself after its heading
  assert.equal(await question.count(), 2, 'its heading, and the reply it is from');
  await s.settled();
  await button('Hand over to a new session').click();
  await section.getByText('It waits for your answer first. Then the app asks for the handover.').waitFor();
  await question.nth(1).waitFor();
  assert.deepEqual([await question.count(), await button('Ask now').count(), s.daemon.requests.length], [2, 1, 0]);

  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.hub')].some((hub) => hub.textContent!.includes('Asks you'))), true);

  // Dismissed, it holds the handover no longer.
  await s.settled();
  await overlay(page).getByRole('button', { name: 'Dismiss' }).click();
  await overlay(page).locator('.waiting-card').waitFor({ state: 'detached' });
  for (let tries = 0; tries < 100 && !s.daemon.requests.length; tries++) await page.waitForTimeout(50);
  assert.deepEqual(s.daemon.requests.map(({ text }: any) => text), [TEXTS.request]);
  assert.deepEqual(s.failures, []);
});

test('the section takes no click for a second when the answered card above it leaves', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page, button, hub, sides } = s, card = overlay(page).locator('.waiting-card');
  s.wrote(sides.lead, 'Repo orchestrator', .62, 'Shall I merge the first?');
  s.rest();
  await page.clock.install();
  await s.openGraph();
  await hub.click();
  await card.getByRole('textbox').fill('Yes.');
  await button('Hand over to a new session').waitFor();
  await card.getByRole('button', { name: 'Send answer' }).click();
  await page.locator('.held-note').waitFor();
  await page.waitForFunction(() => !document.querySelector('.waiting-card') && document.querySelector<HTMLElement>('.waiting-list')!.style.pointerEvents === 'none', undefined, { timeout: 5_000 });
  await page.clock.fastForward(2_000);
  await s.settled();
  assert.deepEqual(s.failures, []);
});

test('on a phone a late handover needs the user, and Start fresh names a mode that skips approvals', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, PHONE), { page, section, button, hub } = s;
  assert.equal((await s.post('/api/orchestrators/settings', { project: s.repo, agent: 'claude', permissionMode: 'bypassPermissions', message: 'Lead.' })).status, 200);
  s.rest();
  await s.openGraph();
  await hub.click();
  await section.getByText('so the app asks you each time').waitFor();
  await section.getByRole('button', { name: /^Hand over to a new session in / }).tap();
  await section.getByText('It finishes the review in hand first.').waitFor();
  await s.settled();
  await button('Ask now').tap();
  await section.getByText('It is writing the handover.').waitFor();
  s.later(10 * minute);
  await page.reload();
  await page.locator('.graph-canvas').waitFor();
  await hub.getByText('Handover needs you').waitFor();
  await page.locator('.you-bar').tap();
  const card = overlay(page).locator('.waiting-card', { hasText: 'A handover needs you' });
  await card.getByText('No handover after 10 minutes.').waitFor();
  await card.getByRole('button', { name: 'See what it needs' }).tap();
  const fresh = section.getByRole('button', { name: /^Start fresh in / });
  await fresh.waitFor();
  for (const item of await section.locator('.actions button, .trust button').all()) assert.ok((await item.boundingBox())!.height >= 40);
  assert.equal(await page.evaluate(() => { const body = document.querySelector('.overlay-body')!; return body.scrollWidth <= body.clientWidth; }), true);
  await s.settled();
  await fresh.tap();
  await section.getByText('The new session is starting').waitFor();
  assert.deepEqual(s.ran().started.map((args) => [args[2], args.at(-1)]), [['bypassPermissions', `Lead.\n\n${TEXTS.replace}`]]);
  assert.deepEqual(s.failures, []);
});

test('a choice is saved at once, the button waits for it, and a refused one gives the old choice back', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, undefined, ['claude', 'codex', 'antigravity', 'opencode']), { page, section, button, hub, repo } = s, hand = section.locator('.actions .primary');
  const saved = async () => (await (await s.request(`/api/orchestrators?${new URLSearchParams({ project: repo })}`)).json()).choices;
  await s.openGraph();
  await hub.click();
  await button('Hand over to a new session').waitFor();
  assert.deepEqual(await section.getByRole('group', { name: 'Agent' }).getByRole('button').allInnerTexts(), ['Claude Code', 'Codex', 'Antigravity', 'OpenCode']);

  // By the keyboard: the menu opens, moves and chooses, and the focus stays on its button while the choice is saved.
  let open = () => {};
  const gate = new Promise<void>((done) => { open = done; });
  await page.route('**/api/orchestrators/settings', async (route) => { await gate; await route.fallback(); }, { times: 1 });
  await s.settled();
  await s.menu('Model').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await button('Saving your choice…').waitFor();
  assert.equal(await hand.isDisabled(), true);
  assert.equal(await s.menu('Model').evaluate((menu) => menu === document.activeElement), true);
  const model = (await s.menu('Model').getAttribute('aria-label'))!.slice('Model: '.length);
  assert.notEqual(model, 'Default');
  // One picked meanwhile is saved after it.
  await s.menu('Thinking effort').click();
  await section.getByRole('option', { name: 'high', exact: true }).click();
  open();
  await button('Hand over to a new session').waitFor();
  assert.deepEqual([(await saved()).model, (await saved()).effort], [model, 'high']);
  assert.deepEqual(await s.choices(), ['Claude Code', `Model: ${model}`, 'Thinking effort: high', 'Permission: Accept Edits']);

  await page.route('**/api/orchestrators/settings', (route) => route.fulfill({ status: 500, json: { error: 'The choices could not be saved.' } }), { times: 1 });
  await s.menu('Permission').click();
  await section.getByRole('option', { name: 'Yolo', exact: true }).click();
  await section.locator('.error').getByText('Your choice was not saved. The choices could not be saved.').waitFor();
  await button('Hand over to a new session').waitFor();
  assert.deepEqual([(await s.choices()).at(-1), (await saved()).permissionMode], ['Permission: Accept Edits', 'acceptEdits']);

  // A start message that was refused stays in its field.
  await s.settled();
  await button('Edit start message').click();
  await section.getByRole('textbox', { name: 'Start message' }).fill('Lead with care.');
  await s.settled();
  await page.route('**/api/orchestrators/settings', (route) => route.fulfill({ status: 500, json: { error: 'The choices could not be saved.' } }), { times: 1 });
  await button('Save message').click();
  await section.locator('.error').waitFor();
  assert.equal(await section.getByRole('textbox', { name: 'Start message' }).inputValue(), 'Lead with care.');
  await button('Cancel').click();
  await section.getByText('Starts with “You are the orchestrator').waitFor();

  // Another agent brings its own choices, and the handover starts what the block shows.
  await s.settled();
  await section.getByRole('group', { name: 'Agent' }).getByRole('button', { name: 'Codex' }).click();
  await hand.getByText(/^Hand over to a new session/).waitFor();
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.orchestrator .actions .primary')!.disabled);
  assert.deepEqual([(await saved()).agent, (await s.choices())[0]], ['codex', 'Codex']);
  assert.equal(await section.locator('.error').count(), 0);
  await s.settled();
  const sent = page.waitForRequest('**/api/orchestrators/handover');
  await hand.click();
  assert.equal((await sent).postDataJSON().permissionMode, (await saved()).permissionMode);
  await section.getByText('It finishes its turn first.').waitFor();
  assert.deepEqual([(await s.choices())[0], await section.getByText('Starts with').count()], ['Codex', 1], 'they can still change');
  assert.deepEqual(s.failures, []);
});

test('OpenCode can take the role: its mode is named, a missing plugin shows, and automatic cannot count for it', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, undefined, ['claude', 'opencode']), { page, dir, repo, section, button, hub, opencode } = s, id = opencodeId('ses', 1), store = opencodeStore(join(dir, 'opencode'));
  store.session(id, { title: 'OpenCode lead', folder: repo, at: Date.now() - minute });
  store.prompt(id, 1, Date.now() - minute, 'Lead.');
  store.answer(id, 2, Date.now() - minute, [{ type: 'text', text: 'I lead.' }]);
  s.rest();
  s.later(6_000);
  await s.openGraph();
  await hub.click();
  await button('Hand over to a new session').waitFor();
  await s.settled();
  await section.getByRole('group', { name: 'Agent' }).getByRole('button', { name: 'OpenCode' }).click();
  await button('Hand over to a new session in OpenCode\'s own rules').waitFor();
  await s.choose('Permission', 'Ask first');
  await s.settled();
  await button('Hand over to a new session').click();
  await s.settled();
  await button('Ask now').click();
  await section.getByText('The app has not asked for the handover.').waitFor();
  await section.getByText('OpenCode does not have the coding mailbox’s plugin in this project').waitFor();
  assert.deepEqual([await section.locator('.actions button').allInnerTexts(), opencode.requests().filter(({ method }) => method === 'POST')], [['Try again', 'Cancel handover'], []]);
  await s.settled();
  await button('Cancel handover').click();
  await button('Hand over to a new session').waitFor();

  s.hold(`opencode:${id}`);
  await s.on();
  await hub.click();
  await section.getByText('The app cannot tell how full an OpenCode session’s context is, so this cannot work for it.').waitFor();
  assert.equal(await section.getByRole('checkbox').isDisabled(), true);
  assert.deepEqual(s.failures, []);
});

test('a saved model that the agent no longer lists shows by its name', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, undefined, ['claude', 'opencode']), { page, section, button, hub } = s;
  let agent = 'claude';
  await page.route('**/api/orchestrators?*', async (route) => {
    const url = new URL(route.request().url()), body = await (await route.fetch({ url: s.local + url.pathname + url.search })).json();
    await route.fulfill({ json: { ...body, choices: { ...body.choices, agent, model: agent === 'claude' ? 'retired-model' : 'example/retired' } } });
  });
  await s.openGraph();
  await hub.click();
  await button('Hand over to a new session').waitFor();
  assert.equal((await s.choices())[1], 'Model: retired-model');
  agent = 'opencode';
  await page.reload();
  await hub.click();
  await section.getByRole('button', { name: 'OpenCode', pressed: true }).waitFor();
  assert.equal((await s.choices())[1], 'Model: example/retired');
  assert.deepEqual(s.failures, []);
});

test('on a phone the choices fit, and every control is large enough to tap', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, PHONE), { page, section, button, hub } = s;
  await s.openGraph();
  await hub.click();
  await button('Hand over to a new session').waitFor();
  for (const item of await section.locator('.next button, .actions button').all()) assert.ok((await item.boundingBox())!.height >= 38, await item.innerText());
  assert.equal(await page.evaluate(() => { const body = document.querySelector('.overlay-body')!; return body.scrollWidth <= body.clientWidth; }), true);
  assert.deepEqual(s.failures, []);
});
