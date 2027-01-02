import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parent, updateStream } from '../fixture.ts';
import { decide, graphScene, ORIGIN, overlay, PHONE } from './graph-scene.ts';

// The recap of the user's absence. What counts as one is in visits.test.ts, and what counts as a change in session-graph.test.ts.
const minute = 60_000, viewport = { width: 1440, height: 900 };

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`the recap opens by itself on one screen of ${device}, and You keeps the way back`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options, true, { awayFor: 60, at: 'Speed up the import' }), { page } = s, panel = overlay(page);
    await s.open();
    await panel.getByRole('heading', { name: 'While you were away' }).waitFor();
    assert.deepEqual(await panel.getByRole('heading', { level: 3 }).allTextContents().then((all) => all.slice(0, 3)), ['Where you left off', 'Still for you', 'What changed']);
    await panel.getByText('You were at Speed up the import in Repo. It was working.').waitFor();
    await decide(page, 'Should a file without a version');
    const changed = await panel.locator('.away-changes li > span').allTextContents();
    assert.ok(changed.includes('Fix the time zone was merged.') && changed.includes('Show totals per month was handed back for review.'), changed.join(' '));
    assert.ok(changed.indexOf('Read the new export format asked you something.') < changed.indexOf('Fix the time zone was merged.'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // A second screen opens as ever.
    const other = await page.context().browser()!.newPage(options);
    other.setDefaultTimeout(5_000);
    await other.goto(page.url());
    await other.getByRole('group', { name: 'View', exact: true }).first().waitFor();
    await other.waitForTimeout(500);
    assert.equal(await overlay(other).count(), 0);
    await other.close();

    await panel.getByRole('button', { name: 'Fix the time zone' }).click();
    await overlay(page).getByRole('heading', { name: 'Fix the time zone' }).waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: /^You/ }).click();
    await panel.getByRole('heading', { name: 'For you', exact: true }).waitFor();
    await panel.getByRole('button', { name: /^While you were away/ }).click();
    await panel.getByRole('heading', { name: 'What changed' }).waitFor();
    assert.deepEqual(s.failures, []);
  });

test('a page that stayed open over the absence keeps its session or form, and the recap waits in You', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await graphScene(t, { viewport }, true), { page } = s, asked: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/api/graph/away')) asked.push(request.url()); });
  await s.openGraph();
  await s.show('Workspace');
  const absence = async () => {
    await s.check();
    t.mock.timers.tick(10 * minute);
    await s.say(s.sides.lead, s.sides.works, 'findings', 'Two tests are missing.');
    t.mock.timers.tick(10 * minute);
    await s.check();
    await page.waitForTimeout(400);
  };
  await page.getByRole('button', { name: 'New session' }).first().click();
  const words = page.getByRole('textbox', { name: 'Request' });
  await words.fill('Not sent yet');
  await absence();
  assert.deepEqual([await words.inputValue(), await overlay(page).count(), asked], ['Not sent yet', 0, []]);
  await page.getByRole('button', { name: /^Sessions \d/ }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Repo orchestrator' }).click();
  const heading = page.locator('.session-heading').getByText('Repo orchestrator');
  await heading.waitFor();
  await absence();
  assert.deepEqual([await heading.isVisible(), await overlay(page).count(), asked], [true, 0, []]);
  await s.show('Graph');
  await page.getByRole('button', { name: /^You/ }).click();
  await overlay(page).getByRole('button', { name: /^While you were away/ }).click();
  await overlay(page).getByText('Speed up the import got review findings to fix.').waitFor();
  assert.equal(asked.length, 1, 'read there, it opens by itself nowhere');
  assert.deepEqual(s.failures, []);
});

test('what Relay presents wins over the recap, except the workspace the screen already shows', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport }, false, { awayFor: 60 }), { page } = s;
  // The stream of the scene is a stub, so the absence comes from the app's own stream first.
  const { ready, next } = await updateStream(s.app, t), away = await next();
  await page.route(`${ORIGIN}/api/events`, (route) => route.fulfill({ contentType: 'text/event-stream', body: [ready, away].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') }));
  await page.route(`${parent}/away-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>addEventListener('message', ({ data }) => { if (data?.context) window.appContext = data.context; if (data?.type === 'relay.presented') window.presented = data; });</script>
    <iframe style="width:1400px;height:860px" src="${ORIGIN}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/away-test`);
  const frame = page.frameLocator('iframe'), recap = frame.getByRole('heading', { name: 'While you were away' });
  await recap.waitFor();
  const present = async (state: object) => {
    await page.evaluate(({ origin, state }) => window.frames[0]!.postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: JSON.stringify(state),
      expectedGeneration: (window as any).appContext.generation, intent: { viewId: 'home', state } }, origin), { origin: ORIGIN, state });
    await page.waitForFunction((id) => (window as any).presented?.commandId === id, JSON.stringify(state));
  };
  await present({});
  assert.equal(await recap.count(), 1);
  await present({ targetId: 'repo' });
  assert.equal(await recap.count(), 0);
  assert.deepEqual(s.failures, []);
});

test('the Summary that the recap leads to says in the session’s own words where it stands', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport }, true, { awayFor: 60 }), { page } = s, panel = overlay(page);
  await s.open();
  await panel.getByRole('heading', { name: 'While you were away' }).waitFor();
  await panel.getByRole('button', { name: 'Speed up the import' }).click();
  assert.deepEqual(await panel.locator('.facts > div').allInnerTexts().then((all) => all.map((text) => text.split(/\s*\n\s*/))), [['Now', 'Measuring the import'], ['Next', 'Fix the slow step'], ['Needs you', 'No']]);
  assert.equal(await panel.locator('.purpose').innerText(), 'The import takes minutes.');
  assert.deepEqual(s.failures, []);
});

// A link to Coding while it is closed: Relay opens the page and presents once, as soon as the page can be asked.
test('a link that opens Coding shows its session or decision at once, and no recap comes over it', { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport }, false, { awayFor: 60 }), { page } = s, { ready, next } = await updateStream(s.app, t), away = await next();
  await page.route(`${ORIGIN}/api/events`, (route) => route.fulfill({ contentType: 'text/event-stream', body: [ready, away].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') }));
  let intent: object | undefined;
  await page.route(`${parent}/link-test`, (route) => route.fulfill({ contentType: 'text/html', body: `
    <script>const intent = ${JSON.stringify(intent ?? null)}; window.answers = [];
      addEventListener('message', ({ data, source }) => {
        if (data?.type === 'relay.ready' && intent) source.postMessage({ version: 2, token: 'test', type: 'relay.present', commandId: 'link', expectedGeneration: data.context.generation, intent }, '${ORIGIN}');
        if (data?.type === 'relay.presented') answers.push([data.status, data.error ?? data.context.viewId]);
      });</script>
    <iframe style="width:1400px;height:860px" src="${ORIGIN}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  const frame = page.frameLocator('iframe'), recap = frame.getByRole('heading', { name: 'While you were away' });
  const press = async (view?: object) => { intent = view; await page.goto(`${parent}/link-test`); };
  const answered = async () => { await page.waitForFunction(() => (window as any).answers.length); await page.waitForTimeout(1_000); return page.evaluate(() => (window as any).answers); };
  const { links, data } = (await s.call('sessions.overview', {})).result, of = (id: string) => links.find((link: any) => link.id === id).view;
  const { decisionId, sessionId, title } = data.decisions[0];
  // The recap may be asked for before the link comes and answered after it.
  await page.route(`${ORIGIN}/api/graph/away`, async (route) => { await new Promise((done) => setTimeout(done, 300)); await route.continue(); });

  const forYou = frame.getByRole('dialog', { name: 'For you', exact: true });
  await press(of(decisionId));
  assert.deepEqual(await answered(), [['applied', 'decision']]);
  await forYou.locator('.waiting-card').waitFor();
  await forYou.getByRole('button', { name: /^While you were away/ }).waitFor(); // the recap waits in You
  await press(of(sessionId));
  assert.deepEqual(await answered(), [['applied', 'conversation']]);
  await frame.locator('.session-heading').getByText(title).waitFor();
  assert.equal(await recap.count(), 0);
  // What is gone says so in Relay too.
  await press({ viewId: 'decision', state: { decisionId: '0123456789abcdef' } });
  assert.deepEqual(await answered(), [['failed', 'This decision is no longer open.']]);
  await press({ viewId: 'conversation', state: { agent: 'claude', id: '00000000-0000-4000-8000-000000000000' } });
  assert.deepEqual(await answered(), [['failed', 'This session is no longer there.']]);
  assert.deepEqual(s.failures.filter((failure: unknown) => !/404/.test(String(failure))), []);
});
