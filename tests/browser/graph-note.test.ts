import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { permissionRequest, runPermissionHook } from '../fixture.ts';
import { PHONE, closed, graphScene, overlay, wentOut } from './graph-scene.ts';

// The card and the bar on the graph. What a decision says and sends is in for-you.test.ts and graph-answers.test.ts.
const card = (page: Page) => page.getByRole('region', { name: 'New for you' }), bar = (page: Page) => page.locator('.note-bar');
const bright = (page: Page) => page.locator('.graph .node:not(.dim) strong, .graph .hub:not(.dim) strong').allInnerTexts();

for (const [device, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${device} a new decision comes up on the graph once, and an answer there can be undone`, { timeout: 90_000 }, async (t) => {
    const s = await graphScene(t, options, true), { page } = s, phone = !!options;
    await s.openGraph();
    // What was there before is no news.
    const waits = phone ? page.locator('.you-bar') : bar(page);
    await waits.getByText('Repo: “Clean up the date helpers” is quiet, and the orchestrator did not answer').waitFor(); // the one that waits longest
    await waits.getByText('2 for you').waitFor();
    assert.equal(await card(page).count(), 0);

    askUser(s.db, s.sides.works, { question: 'Read the parts in one go?', choices: ['In one go', 'Part by part'] });
    await card(page).getByRole('heading', { name: 'Read the parts in one go?' }).waitFor({ timeout: 25_000 });
    assert.equal(await bar(page).count(), 0);
    await card(page).evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished))); // it opens a little smaller
    assert.equal(await card(page).locator('header span').innerText(), 'Repo · Speed up the import', 'who gets the answer');
    const room = (await card(page).boundingBox())!, rest = (await page.locator(phone ? '.you-bar' : '.graph-space').boundingBox())!;
    assert.ok(room.x >= 0 && room.x + room.width <= page.viewportSize()!.width && room.y + room.height <= (phone ? rest.y : rest.y + rest.height), JSON.stringify([room, rest]));
    if (phone) for (const button of await card(page).getByRole('button').all()) { const { height } = (await button.boundingBox())!; assert.ok(height >= 44, `${await button.innerText()}: ${height}`); }

    await card(page).getByRole('button', { name: 'In one go' }).click();
    await card(page).waitFor({ state: 'detached' });
    await page.locator('.held-note').getByRole('button', { name: 'Undo' }).click();
    await card(page).waitFor(); // open again, and nothing went out
    assert.equal(s.daemon.requests.length, 0);
    await card(page).getByRole('button', { name: 'Part by part' }).click();
    await wentOut(page);
    assert.deepEqual(s.daemon.requests.map(({ text }) => text.split('\n').at(-1)), ['Part by part']);

    // Closed, it stays away, and the bar has it.
    askUser(s.db, s.sides.atlas, { question: 'Which coast first?', choices: ['North', 'South'] });
    await card(page).getByRole('heading', { name: 'Which coast first?' }).waitFor({ timeout: 25_000 });
    await card(page).getByRole('button', { name: 'Close' }).click();
    await waits.getByText('3 for you').waitFor();
    await page.waitForResponse('**/api/graph', { timeout: 20_000 });
    assert.equal(await card(page).count(), 0);
    assert.deepEqual(s.failures, []);
  });

test('a decision that takes more than a press has only Open, which opens that one, and the sessions it is about stay bright', { timeout: 90_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s;
  await s.openGraph();
  await bar(page).waitFor();
  askUser(s.db, s.sides.atlas, { question: `Which of these coasts comes first? ${'Each of them has its own rocks and its own harbours. '.repeat(12)}`, choices: ['North', 'South', 'West'] });
  await card(page).waitFor({ timeout: 25_000 });
  assert.deepEqual(await card(page).getByRole('button').allInnerTexts(), ['See all 3', '✕', 'Open']);
  await card(page).getByRole('button', { name: 'Open' }).click();
  await overlay(page).getByRole('heading', { name: /^Which of these coasts/ }).waitFor();
  assert.deepEqual(await bright(page), ['Draw the coast lines']);
  await overlay(page).locator('.decision-lines button').filter({ hasText: 'Should a file without' }).click();
  await page.waitForTimeout(100);
  assert.deepEqual(await bright(page), ['Read the new export format']);
  await page.keyboard.press('Escape');
  await closed(page);
  assert.ok((await bright(page)).length > 5);
  assert.deepEqual(s.failures, []);
});

test('quiet sessions have their steps in the list, and on the small card only Open', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s, answer = await (await s.request('/api/graph')).json();
  let stopped = false; // the graph is read again when the mailbox changes
  await page.route('**/api/graph', (route) => route.fulfill({ json: { ...answer, forYou: { ...answer.forYou, decisions: answer.forYou.decisions.filter(({ kind }: any) => stopped || kind !== 'stopped') } } }));
  await s.openGraph();
  await bar(page).waitFor();
  stopped = true;
  askUser(s.db, s.sides.atlas, { question: 'Which coast first?', choices: ['North', 'South'] });
  await card(page).getByText('“Clean up the date helpers” is quiet').waitFor({ timeout: 25_000 });
  assert.deepEqual([await card(page).getByText('Move the callers').count(), await card(page).locator('header span').innerText()], [0, 'Repo']);
  await card(page).getByRole('button', { name: 'Open' }).click();
  await overlay(page).locator('.waiting-card').getByText('Left: Move the callers').waitFor();
  assert.deepEqual(s.failures, []);
});

test('an approval shows its buttons on the card only with its whole request', { timeout: 90_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t, undefined, true), { page } = s, id = s.session('Copy the notes', '/srv/example/atlas', 5, 'asks').slice('claude:'.length);
  await s.openGraph();
  await bar(page).waitFor();
  const asks = (command: string) => runPermissionHook(s.permissionSocket, permissionRequest(id, { tool_input: { command } }));
  const long = asks(`echo start\n${'cp notes copy\n'.repeat(60)}rm -r notes`);
  await card(page).getByRole('button', { name: 'Open' }).waitFor({ timeout: 25_000 });
  assert.equal(await card(page).getByRole('button', { name: 'Approve' }).count(), 0);
  await card(page).getByRole('button', { name: 'Open' }).click();
  await overlay(page).getByRole('button', { name: 'Deny', exact: true }).click();
  await wentOut(page);
  assert.equal(JSON.parse((await long.done).stdout).hookSpecificOutput.decision.behavior, 'deny');
  await page.keyboard.press('Escape');
  await closed(page);
  const brief = asks('cp notes copy');
  await card(page).getByText('cp notes copy').waitFor({ timeout: 25_000 });
  await card(page).getByRole('button', { name: 'Approve' }).click();
  await wentOut(page);
  assert.equal(JSON.parse((await brief.done).stdout).hookSpecificOutput.decision.behavior, 'allow');
  assert.deepEqual(s.failures, []);
});

test('turned off, a new decision changes only the number', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s;
  await s.openGraph();
  await bar(page).getByRole('button').click();
  const setting = overlay(page).getByRole('checkbox', { name: /^Show new decisions on the graph/ });
  assert.equal(await setting.isChecked(), true);
  await setting.click();
  await page.waitForFunction(() => { const box = document.querySelector<HTMLInputElement>('.tells input'); return box && !box.checked && !box.disabled; });
  await page.keyboard.press('Escape');
  askUser(s.db, s.sides.atlas, { question: 'Which coast first?', choices: ['North', 'South'] });
  await bar(page).getByText('3 for you').waitFor({ timeout: 25_000 });
  assert.equal(await card(page).count(), 0);
  assert.equal((await (await s.request('/api/graph')).json()).tells, false);
  assert.equal((await s.post('/api/for-you/tell', { on: 'yes' })).status, 400);
  assert.deepEqual(s.failures, []);
});

test('a change whose lines do not show whole has no Approve on the card', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 12_000 });
  const s = await graphScene(t, undefined, true), { page } = s, id = s.session('Copy the notes', '/srv/example/atlas', 5, 'asks').slice('claude:'.length);
  // A session's own reading, with the change as Codex asks it.
  let line = 'short';
  await page.route(`**/api/conversations/claude/${id}`, async (route) => {
    const body = await (await s.request(`/api/conversations/claude/${id}`)).json(), requestId = body.session.permissionRequest?.requestId;
    delete body.session.permissionRequest;
    await route.fulfill({ json: { ...body, blocks: [{ kind: 'step', id: 'change', title: 'Update', detail: 'notes.txt', state: 'running', approval: { requestId, state: 'pending', offers: ['accept', 'decline'] },
      diffs: [{ file: 'notes.txt', added: 1, removed: 0, hunks: [{ lines: [{ kind: 'add', text: line, newLine: 1 }] }] }] }] } });
  });
  await s.openGraph();
  await bar(page).waitFor();
  for (const [text, buttons] of [['short', 1], [`${'keep the notes '.repeat(12)}and delete the rest`, 0]] as const) {
    line = text;
    const ask = runPermissionHook(s.permissionSocket, permissionRequest(id, { tool_input: { command: `cp ${buttons}` } }));
    await card(page).getByRole('button', { name: buttons ? 'Approve' : 'Open' }).waitFor({ timeout: 25_000 });
    assert.equal(await card(page).getByRole('button', { name: 'Approve' }).count(), buttons);
    await card(page).getByRole('button', { name: 'Close' }).click();
    ask.running.kill();
  }
  assert.deepEqual(s.failures, []);
});

test('news is only what is new: not a workspace shown again, not a reading without the mailbox; closing one leaves the next', { timeout: 90_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s;
  let change = (graph: any) => graph, reads = 0;
  await page.route('**/api/graph', async (route) => { await route.fulfill({ json: change(await (await s.request('/api/graph')).json()) }); reads++; });
  const again = async () => { const before = reads; while (reads < before + 1) await page.waitForTimeout(100); await page.waitForTimeout(200); };
  const { projects, forYou } = await (await s.request('/api/graph')).json(), repo = projects.find(({ name }: any) => name === 'Repo');
  change = (graph) => ({ ...graph, projects: graph.projects.filter(({ key }: any) => key !== repo.key), forYou: { decisions: [], count: 0 }, workspaces: graph.workspaces.map((one: any) => one.key === repo.key ? { ...one, hidden: true } : one) });
  await s.openGraph();
  await bar(page).getByText('Nothing needs you').waitFor().catch(() => {});
  change = (graph) => graph;
  await again();
  assert.ok(forYou.decisions.length > 0 && await card(page).count() === 0, 'shown again');
  change = (graph) => ({ ...graph, incomplete: true, forYou: { decisions: graph.forYou.decisions.map((one: any) => ({ ...one, id: `${one.id}:other` })) } });
  await again();
  assert.equal(await card(page).count(), 0, 'other ids without the mailbox');
  change = (graph) => graph;
  for (const question of ['Which coast first?', 'Which island first?']) askUser(s.db, s.sides.atlas, { question, choices: ['North', 'South'] });
  await card(page).waitFor({ timeout: 25_000 });
  const first = await card(page).getByRole('heading').innerText();
  await card(page).getByRole('button', { name: 'Close' }).click();
  await card(page).getByRole('heading', { name: first.includes('coast') ? 'Which island first?' : 'Which coast first?' }).waitFor();
  await card(page).getByRole('button', { name: 'Close' }).click();
  await bar(page).waitFor();
  assert.deepEqual(s.failures, []);
});

test("on a phone the header's settings button takes nothing of the card's looks", { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, PHONE), { page } = s;
  await s.openGraph();
  await page.locator('.you-bar').waitFor();
  assert.deepEqual(await page.locator('.shown-workspaces-label').evaluate((button) => { const { animationName, boxShadow, overflow, borderRadius } = getComputedStyle(button); return { animationName, boxShadow, overflow, borderRadius }; }),
    { animationName: 'none', boxShadow: 'none', overflow: 'visible', borderRadius: '8px' });
  assert.deepEqual(s.failures, []);
});
