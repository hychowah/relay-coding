import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseWorkspace, parent, shells } from '../fixture.ts';
import { closed, graphScene, overlay } from './graph-scene.ts';

// Going between Workspace and the graph: by the user, with the keyboard, and when Relay presents something.
test('what Relay presents from the graph opens in its own workspace, past the graph’s session, and keeps the terminal', { timeout: 90_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page, dir } = s;
  const { draftId } = (await s.call('sessions.draft', { targetId: 'repo', agent: 'claude', request: 'Build the totals.' })).result.data;
  await page.route(`${parent}/graph-test`, (route) => route.fulfill({ contentType: 'text/html', body: `<script>
    addEventListener('message', ({ data }) => { if (data?.context) window.appContext = data.context; if (data?.type === 'relay.presented') window.presented = data; });</script>
    <iframe style="width:1300px;height:800px" src="${s.local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.context().grantPermissions(['local-network-access'], { origin: parent }); // the frame is on this computer
  await page.goto(`${parent}/graph-test`);
  const frame = page.frameLocator('iframe'), heading = (title: string) => frame.locator('.session-heading').getByText(title).waitFor();
  const present = async (intent: object) => {
    await page.evaluate(({ origin, intent }) => {
      (window as any).presented = null;
      window.frames[0]!.postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: String(Math.random()), expectedGeneration: (window as any).appContext.generation, intent }, origin);
    }, { origin: s.local, intent });
    const answer = await (await page.waitForFunction(() => (window as any).presented)).jsonValue();
    assert.equal(answer.status, 'applied');
    return { viewId: answer.context.viewId, state: answer.context.state };
  };
  // The graph, with a session of the linked worktree open, over Workspace with a terminal in the main one.
  const fromGraph = async () => {
    await frame.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
    await frame.locator('.graph .node', { hasText: 'Speed up the import' }).click();
    await frame.getByRole('dialog').getByText('The import takes minutes.').waitFor();
  };
  await chooseWorkspace(frame, 'Repo');
  await frame.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name: 'Terminal', exact: true }).click();
  const box = frame.locator('.terminal-box'), ran = box.getByText('before:/', { exact: false });
  await box.locator('textarea').focus();
  await page.keyboard.type('echo before:$PWD\n');
  await ran.waitFor();
  assert.deepEqual(shells(dir), { opened: 1, live: 1 });

  await fromGraph();
  assert.deepEqual(await present({ viewId: 'draft', state: { draftId } }), { viewId: 'draft', state: { draftId } });
  await frame.getByRole('textbox', { name: 'Request' }).waitFor();
  assert.deepEqual(shells(dir), { opened: 1, live: 1 }, 'a draft');

  const id = s.sides.lead.slice('claude:'.length), conversation = { viewId: 'conversation', state: { agent: 'claude', id } };
  await fromGraph();
  assert.deepEqual(await present(conversation), conversation);
  await heading('Repo orchestrator');
  assert.deepEqual(shells(dir), { opened: 1, live: 1 }, 'a conversation of the terminal’s own worktree');

  // Workspace reads its list again, also when Relay leads there.
  await fromGraph();
  // Relay's workspace is read twice, on entering and then in full. Both must have ended: while one runs, going back
  // to Workspace starts no other.
  let read = 0;
  const listed = page.waitForResponse((response) => /\/api\/workspaces\/notes/.test(response.url()) && ++read === 2).then((response) => response.finished());
  assert.deepEqual(await present({ viewId: 'home', state: { targetId: 'notes' } }), { viewId: 'home', state: { targetId: 'notes' } });
  await listed;
  await fromGraph();
  const again = page.waitForRequest((request) => /\/api\/workspaces\/notes/.test(request.url()));
  assert.deepEqual(await present({ viewId: 'draft', state: { draftId } }), { viewId: 'draft', state: { draftId } });
  await again;
  assert.deepEqual(s.failures, []);
});

test('the keyboard goes on from the switch of the view that opens', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  const focused = () => page.evaluate(() => [document.activeElement?.closest('.graph-view, .workspace-view')?.className, document.activeElement?.textContent?.replace(/\d+/, '').trim()]);
  await s.open();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).focus();
  await page.keyboard.press('Enter');
  await page.locator('.graph-canvas').waitFor();
  assert.deepEqual(await focused(), ['graph-view', 'Graph']);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert.deepEqual(await focused(), ['workspace-view', 'Workspace']);
  await s.show('Graph');
  await s.node('Speed up the import').click();
  await overlay(page).getByRole('button', { name: 'Open in Workspace' }).press('Enter');
  await closed(page);
  assert.deepEqual(await focused(), ['workspace-view', 'Workspace']);
  assert.deepEqual(s.failures, []);
});

test('the graph and its style sheet change to the phone’s layout at the same width', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport: { width: 775, height: 560 } }), { page } = s;
  await s.openGraph();
  const phone = () => page.evaluate(() => [!!document.querySelector('.graph.phone'), matchMedia('(max-width: 760px)').matches]);
  // A scrollbar that takes room makes the space narrower than the condition's width.
  await page.addStyleTag({ content: '.graph-view { padding-right: 20px; }' });
  await page.waitForTimeout(200);
  assert.deepEqual(await phone(), [false, false]);
  await page.setViewportSize({ width: 760, height: 560 });
  await page.locator('.graph.phone').waitFor();
  assert.deepEqual(await phone(), [true, true]);
  assert.deepEqual(s.failures, []);
});

test('a reload over a started request that can no longer be read brings the graph back without its panel', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t), { page } = s;
  await s.openGraph();
  await page.evaluate(() => history.replaceState({ 'coding-sessions:reload': { view: 'graph', panel: { kind: 'session', tab: 'summary' }, space: 'repo', filter: '',
    barOpen: true, text: '', notice: '', route: { view: 'draft', draftId: '3b241101-e2bb-4255-8caf-4136c566a962' }, fields: {} } }, ''));
  await page.reload();
  await s.node('Speed up the import').click();
  await overlay(page).getByText('The import takes minutes.').waitFor();
});
