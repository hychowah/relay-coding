import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { graphScene, overlay, PHONE, wentOut } from './graph-scene.ts';

// What the user asks the page assistant: the conversation, the numbers on the graph, and the message it offers. The
// answers come from a stand-in for its private Codex. When a question goes is in tests/assistant.test.ts.
const viewport = { width: 1440, height: 900 }, YOU = /^You, /;
const ASKS = 'Read the new export format', SLOW = 'Speed up the import';
const answer = (parts: object) => JSON.stringify({ check: '{check}', lead: 'Two sessions wait, and <b>one</b> of them waits for you.', points: [
  { text: 'It asks what to do with files that name no version.', source: '{decision:Should a file without}', about: [] },
  { text: 'It measures the import before it changes anything.', source: '{source:Measuring the import}', about: [`{session:${SLOW}}`] }], ...parts });

async function scene(t: TestContext, options: object, before: (s: Awaited<ReturnType<typeof graphScene>>) => unknown = () => {}) {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, options, true);
  await before(s);
  const { page } = s, panel = overlay(page), part = panel.locator('.assistant');
  s.sealed.set({ reply: JSON.stringify({ check: '{check}', summary: 'One session asks.' }), talk: answer({}) });
  await s.openGraph();
  await page.getByRole('button', { name: YOU }).click();
  assert.equal(await panel.getByRole('textbox', { name: 'Question' }).count(), 0, 'nobody to ask yet');
  await part.getByRole('button', { name: 'Codex' }).click();
  await part.getByRole('button', { name: 'Turn on' }).click();
  await part.getByText('Its first check comes within a minute.').waitFor();
  await s.check();
  await s.check();
  await part.getByText(/^Checked just now\./).waitFor();
  const box = panel.getByRole('textbox', { name: 'Question' });
  return { ...s, panel, box, ask: async (question: string) => { await box.fill(question); await panel.getByRole('button', { name: 'Ask', exact: true }).click(); } };
}
const marks = (page: any) => page.locator('.graph :is(.node, .hub):has(.point-number)').evaluateAll((nodes: Element[]) => nodes.map((node) => [node.querySelector('strong')!.textContent, node.querySelector('.point-number')!.textContent]).sort());

test('on a computer an answer has numbers on the graph, stays after a reload, and leads to its sessions', { timeout: 90_000 }, async (t) => {
  const s = await scene(t, { viewport }), { page, panel } = s;
  await s.ask('Who waits?');
  await panel.getByRole('heading', { name: 'Ask the assistant' }).waitFor();
  await panel.getByText('Two sessions wait, and <b>one</b> of them waits for you.').waitFor({ timeout: 15_000 });
  const turn = panel.getByRole('article', { name: 'Who waits?' });
  assert.equal(await turn.locator('.points li').count(), 2);
  assert.equal(await turn.locator('b').count(), 0, 'only as text');
  assert.equal(await panel.getByText('"check"').count(), 0, 'nothing of its JSON');
  const [point] = await turn.locator('.points li').all(), number = (await point!.locator('.point-number').boundingBox())!, words = (await point!.locator('p').boundingBox())!;
  assert.ok(number.x + number.width <= words.x && number.y < words.y + words.height, 'the number stands before its words');
  const numbered = await marks(page);
  assert.ok(numbered.some(([name, mark]: string[]) => name === ASKS && mark === '1') && numbered.some(([name, mark]: string[]) => name === SLOW && mark!.includes('2')), JSON.stringify(numbered));
  assert.equal(await page.locator('.graph .node.dim').filter({ hasText: ASKS }).count(), 0);
  assert.ok(await page.locator('.graph .node.dim').count() > 0, 'the rest is dim');
  await page.reload();
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
  await panel.getByText('Two sessions wait').waitFor();
  assert.deepEqual(await marks(page), numbered);
  await panel.getByRole('button', { name: /decisions? for you/ }).click();
  await panel.locator('.assistant').waitFor();
  assert.deepEqual(await marks(page), []);
  await panel.locator('.assistant').getByRole('button', { name: 'Earlier answers' }).click();
  await turn.getByRole('button', { name: new RegExp(`^${ASKS}, `) }).click();
  // Its own panel leads back, about that session alone.
  await panel.getByRole('heading', { name: ASKS }).waitFor();
  await panel.getByRole('button', { name: 'Ask the assistant' }).click();
  await panel.getByText(`About ${ASKS}`).waitFor();
  await panel.getByRole('button', { name: 'What is left to do?' }).click();
  await panel.getByRole('article', { name: 'What is left to do?' }).getByText('Two sessions wait').waitFor({ timeout: 15_000 });
  await panel.getByRole('button', { name: 'Ask about all' }).click();
  await panel.getByRole('button', { name: 'What should I do first?' }).waitFor();
  assert.deepEqual(s.failures, []);
});

test('on a phone the answer is stepped through on the graph', { timeout: 90_000 }, async (t) => {
  const s = await scene(t, PHONE), { page, panel } = s, steps = page.getByRole('region', { name: 'The answer on the graph' });
  await s.ask('Who waits?');
  await panel.getByRole('button', { name: 'Show on the graph' }).click({ timeout: 15_000 });
  await steps.getByText('It asks what to do with files that name no version.').waitFor();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.graph .node.dim').filter({ hasText: ASKS }).count(), 0);
  assert.equal(await page.locator('.graph .node.dim').filter({ hasText: SLOW }).count(), 1, 'only the sessions of this point are bright');
  assert.equal(await steps.getByRole('button', { name: 'Previous point' }).isDisabled(), true);
  await steps.getByRole('button', { name: 'Next point' }).click();
  await steps.getByText('2 of 2').waitFor();
  assert.equal(await page.locator('.graph .node.dim').filter({ hasText: SLOW }).count(), 0);
  assert.equal(await steps.getByRole('button', { name: 'Next point' }).isDisabled(), true);
  const place = (await page.locator('.graph .node', { hasText: SLOW }).boundingBox())!, sheet = (await steps.boundingBox())!;
  assert.ok(place.y >= 0 && place.y + place.height <= sheet.y, 'the session is above the sheet');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await steps.getByRole('button', { name: 'Back to the answer' }).click();
  await panel.getByText('Two sessions wait').waitFor();
  await panel.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Ask the assistant' }).click();
  await panel.getByRole('button', { name: 'Show on the graph' }).click();
  await steps.waitFor();
  // Once the answer may not show any more, the graph shows nothing of it either.
  await page.route('**/api/assistant', async (route) => { const response = await route.fetch(); await route.fulfill({ json: { ...await response.json(), talk: [] } }); });
  s.say(s.sides.works, s.sides.lead, 'question', 'May I drop the old index?');
  await steps.waitFor({ state: 'detached', timeout: 20_000 });
  assert.deepEqual(await marks(page), []);
  assert.deepEqual(s.failures, []);
});

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`on ${device} a message it wrote goes only on Send, as the user left it, and once`, { timeout: 90_000 }, async (t) => {
    const s = await scene(t, options), { page, panel } = s, offer = panel.getByRole('group', { name: `Message to ${SLOW}` });
    const message = { session: `{session:${SLOW}}`, text: 'Start with the slow step.\n\nThen measure again.' };
    s.sealed.set({ reply: '{}', talk: answer({ points: [], message }) });
    await s.ask('Get the import going.');
    const field = offer.getByRole('textbox');
    await field.waitFor({ timeout: 15_000 });
    assert.equal(await field.inputValue(), message.text);
    await field.fill('Start with the slow step, please.');
    await offer.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('button', { name: 'Undo' }).click();
    assert.equal(await field.inputValue(), 'Start with the slow step, please.', 'what the user wrote stays');
    await page.waitForTimeout(5_500);
    assert.deepEqual(s.daemon.requests, []);
    await offer.getByRole('button', { name: 'Send' }).click();
    assert.deepEqual(s.daemon.requests, []);
    await wentOut(page);
    await panel.getByText(`Sent to ${SLOW}.`).waitFor();
    assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text, short]), [['Start with the slow step, please.', s.sides.works.split(':')[1]!.slice(0, 8)]]);
    assert.equal(await offer.count(), 0);
    // Who got it stays, also once that session can get nothing more.
    if (options !== PHONE) {
      const cut = (graph: any) => { for (const { sessions } of graph.projects) for (const one of sessions) if (one.key === s.sides.works) one.instead = { why: 'folder-gone', to: { conversation: { agent: 'claude', id: s.sides.lead.split(':')[1] }, title: 'Repo orchestrator', status: 'running' } }; return graph; };
      await page.route('**/api/graph', async (route) => route.fulfill({ json: cut(await (await s.request('/api/graph')).json()) }));
      await page.reload();
      await page.getByRole('button', { name: 'Ask', exact: true }).click();
      await panel.getByText(`Sent to ${SLOW}.`).waitFor();
      await page.unroute('**/api/graph');
    }
    // The next one is not wanted.
    await s.ask('Write it again.');
    await offer.getByRole('button', { name: 'Discard' }).click({ timeout: 15_000 });
    await panel.getByText('You discarded the message it wrote.').waitFor();
    assert.equal(s.daemon.requests.length, 1);
    assert.deepEqual(s.failures, []);
  });

test('a question during a check waits for it and says so', { timeout: 90_000 }, async (t) => {
  const s = await scene(t, { viewport }), { panel } = s;
  s.sealed.set({ talk: answer({}) }); // the check stays open
  s.say(s.sides.works, s.sides.lead, 'question', 'May I drop the old index?');
  await panel.getByRole('button', { name: 'Check now' }).click();
  await panel.getByText(/Checking since/).first().waitFor({ timeout: 15_000 });
  await s.ask('Who waits?');
  await panel.getByText('It finishes a check first. Your question goes right after it.').waitFor();
  assert.equal(await s.panel.getByRole('button', { name: 'What should I do first?' }).isDisabled(), true);
  assert.deepEqual(s.failures, []);
});

test("the agents' marks take nothing of the numbers' looks", { timeout: 60_000 }, async (t) => {
  const s = await graphScene(t, { viewport }), { page } = s;
  await s.open();
  const marks = page.locator('.mark:is(.claude, .codex, .antigravity)');
  await marks.first().waitFor();
  const looks = await marks.evaluateAll((all) => [...new Set(all.map((mark) => { const { backgroundColor, borderRadius, minWidth, padding } = getComputedStyle(mark); return JSON.stringify({ backgroundColor, borderRadius, minWidth, padding, low: mark.getBoundingClientRect().height < 24 }); }))]);
  assert.deepEqual(looks.map((look) => JSON.parse(look)), [{ backgroundColor: 'rgba(0, 0, 0, 0)', borderRadius: '0px', minWidth: 'auto', padding: '0px', low: true }]);
  assert.deepEqual(s.failures, []);
});

test('a message for a session whose folder was removed names the orchestrator before Send and after, and with none can only be discarded', { timeout: 90_000 }, async (t) => {
  const title = 'Sort the old photos', line = `This is for the session “${title}”. That session cannot go on, so it goes to you:`;
  const s = await scene(t, { viewport }, async (s) => { await s.say(s.sides.lead, s.session(title, `${s.dir}/removed`, 5), 'brief', 'Build this change as the plan says.'); }), { panel, page } = s;
  s.sealed.set({ reply: '{}', talk: answer({ points: [], message: { session: `{session:${title}}`, text: 'Sort by month.' } }) });
  await s.ask('Get the photos going.');
  const offer = panel.getByRole('group', { name: 'Message to Repo orchestrator' });
  await offer.getByText(`“${title}” cannot go on, so Repo orchestrator gets this message, under this line: “${line}”`).waitFor({ timeout: 15_000 });
  await offer.getByRole('button', { name: 'Send' }).click();
  await wentOut(page);
  await panel.getByText('Sent to Repo orchestrator.').waitFor();
  assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text, short]), [[`${line}\n\nSort by month.`, s.sides.lead.split(':')[1]!.slice(0, 8)]]);

  s.db.prepare('DELETE FROM orchestrators WHERE session = ?').run(s.sides.lead);
  await s.ask('Write it again.');
  const lost = panel.getByRole('group', { name: `Message to ${title}` });
  await lost.getByText('This session can no longer get messages, and this app finds no orchestrator of its project to ask instead.').waitFor({ timeout: 15_000 });
  assert.deepEqual(await lost.getByRole('button').allInnerTexts(), ['Discard']);
  await panel.getByText('Sent to Repo orchestrator.').waitFor();
  assert.deepEqual([s.daemon.requests.length, s.failures], [1, []]);
});
