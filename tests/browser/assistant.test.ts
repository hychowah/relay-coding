import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { claudeAgents } from '../fixture.ts';
import { PHONE, decide, graphScene, overlay, wentOut } from './graph-scene.ts';

// The page assistant in You. When it runs is in assistant.test.ts, and what each agent is told in assistant-agents.test.ts.
const viewport = { width: 1440, height: 900 };
const QUOTE = 'The parser reads the new format', TITLE = 'Compare the two readers';
const answer = (parts: object = {}) => JSON.stringify({ check: '{check}', summary: 'One session asks about <b>old files</b>.', ...parts });
const notes = {
  accounts: [{ session: '{session:Clean up the date helpers}', source: '{source:Found the copies}', what: 'Dates look the same everywhere.', now: 'It stopped halfway.', gets: 'Dates', says: 'are half done.' }],
  explains: [{ decision: '{decision:Should a file without}', ask: 'May old files open too?', why: 'Some files do not say how old they are. [Read more](https://example.org).', leads: ['Every old file opens.', 'People get an error for some files.'], suggested: 0, more: 'Refusing them is safer when <b>such files</b> are damaged.' }],
  decisions: [{ source: `{source:${QUOTE}. It is slow}`, quote: QUOTE, ask: 'Measure the import once more?', why: 'It is faster now, but nobody knows by how much.', answers: [{ text: 'Yes, measure it again', leads: 'It takes a few minutes.' }, { text: 'No, go on', leads: null }], more: 'The last figures are from yesterday.' },
    { source: '{source:Found the copies}', quote: 'These words are nowhere.', ask: 'An invented one?', why: 'No.', answers: [{ text: 'Yes' }, { text: 'No' }] }],
};
/** The scene with one session that said something slow, and You open. */
async function scene(t: Parameters<typeof graphScene>[0], options: Parameters<typeof graphScene>[1]) {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, options, true);
  const slow = s.session(TITLE, `${s.dir}/repo-fix-x`, 1, 'busy', `${QUOTE}. It is slow.`);
  await s.openGraph();
  await s.page.getByRole('button', { name: /^You/ }).click();
  return { ...s, slow, part: overlay(s.page).locator('.assistant') };
}
/** Turns it on with Codex and lets it answer its first check. */
async function turnOn(s: Awaited<ReturnType<typeof scene>>) {
  await s.part.getByRole('button', { name: 'Codex' }).click();
  await s.part.getByRole('button', { name: 'Turn on' }).click();
  await s.part.getByText('Its first check comes within a minute.').waitFor();
  await s.check(); // sends it
  await s.check(); // reads the answer
  await s.part.getByText(/^Checked just now\./).waitFor();
  await s.page.getByRole('button', { name: YOU, includeHidden: true }).waitFor();
}
const YOU = /^You, /;

test('an answer to what a merged session wrote goes to the orchestrator, under a line that says what it is about', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { viewport }), { page } = s, words = 'I can fix the slow test separately', title = 'Fix the time zone';
  s.session(title, `${s.dir}/repo-fix-x`, 40, undefined, `Merged. ${words}.`);
  s.sealed.set({ reply: answer({ decisions: [{ source: `{source:${words}}`, quote: words, ask: 'Fix the slow test too?', why: 'It fails now and then.', answers: [{ text: 'Yes, as its own change' }, { text: 'No, leave it' }] }] }) });
  await turnOn(s);
  const card = await decide(page, 'Fix the slow test too?'), above = `About “${words}”, which the session “${title}” wrote. That session cannot go on, so my answer is for you:`;
  await card.getByText(`“${title}” cannot go on, so Repo orchestrator gets the words you choose, under this line: “${above}”`).waitFor();
  // Another receiver is another form, and for a moment the list takes no click.
  const read = page.waitForResponse('**/api/graph'), other = (graph: any) => { for (const one of graph.forYou.decisions) if (one.kind === 'found') delete one.to; return graph; };
  await page.route('**/api/graph', async (route) => route.fulfill({ json: other(await (await s.request('/api/graph')).json()) }), { times: 1 });
  await page.evaluate(() => document.querySelector('.answers')!.setAttribute('data-before', ''));
  askUser(s.db, s.sides.atlas, { question: 'Which coast first?', choices: ['North', 'South'] });
  await read;
  await card.getByText(`${title} receives exactly the words you choose`).waitFor();
  assert.equal(await card.locator('.answers[data-before]').count(), 0);
  await card.getByText(`“${title}” cannot go on`).waitFor({ timeout: 20_000 });
  await card.getByRole('button', { name: 'Yes, as its own change' }).click();
  await page.locator('.held-note').getByText('Going to Repo orchestrator').waitFor();
  await wentOut(page);
  assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text, short]), [[`${above}\n\nYes, as its own change`, s.sides.lead.split(':')[1]!.slice(0, 8)]]);
  assert.deepEqual(s.failures, []);
});

test('with nobody to get the answer the card says so and has no answer to press', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { viewport }), { page } = s, words = 'I can draw the islands too';
  s.session('Draw the coast lines', `${s.dir}/removed-worktree`, 4, undefined, `The coast is drawn. ${words}.`);
  s.sealed.set({ reply: answer({ decisions: [{ source: `{source:${words}}`, quote: words, ask: 'Draw the islands too?', why: 'They are missing.', answers: [{ text: 'Yes, draw them' }, { text: 'No' }] }] }) });
  await turnOn(s);
  const card = await decide(page, 'Draw the islands too?');
  await card.getByText('This session can no longer get messages, and this app finds no orchestrator of its project to ask instead. You can dismiss this.').waitFor();
  assert.deepEqual(await card.locator('.answers button').count() + await card.getByRole('button', { name: 'Other answer' }).count(), 0);
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(s.daemon.requests, []);
  assert.deepEqual(s.failures, []);
});

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`the user turns the assistant on, and its words explain what waits, on ${device}`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, options), { page, sealed, part } = s;
    sealed.set({ reply: answer(notes) });
    await page.route('**/api/choices/codex', async (route) => { const response = await route.fetch(); await route.fulfill({ json: { ...await response.json(), last: { model: 'gpt-5-mini', effort: 'low' } } }); });
    await part.getByText('The text of all shown sessions goes to the chosen agent.').waitFor();
    assert.deepEqual(await part.locator('.agent-cards strong').allTextContents(), ['Claude Code', 'Codex']);
    await part.getByRole('button', { name: 'Codex' }).click();
    assert.equal(await part.getByRole('combobox').first().inputValue(), '', 'Default, not what the last session took');
    assert.equal(await part.getByText('Permission').count(), 0);
    const every = part.getByRole('spinbutton', { name: 'Minutes between checks' });
    assert.equal(await every.inputValue(), '5');
    await every.fill('10');
    assert.deepEqual(sealed.calls(), []);
    await turnOn(s);
    await part.getByText('One session asks about <b>old files</b>.').waitFor();
    await part.getByText('Checked just now. It looks every 10 minutes while something changes.').waitFor();

    // The app's question with the assistant's words: the session's own choices, and its own words one press away.
    const card = await decide(page, 'May old files open too?');
    await card.getByText('Some files do not say how old they are. [Read more](https://example.org).').waitFor();
    assert.deepEqual(await card.locator('.answers button').allInnerTexts().then((all) => all.map((text) => text.split(/\s*\n\s*/))), [['Yes, as the old format Suggested', 'Every old file opens.'], ['No, refuse it', 'People get an error for some files.']]);
    if (!await card.locator('.more').count()) await card.getByRole('button', { name: 'Explain more' }).click();
    await card.locator('.more').getByText('Should a file without a version count as the old format?').waitFor();
    await card.getByText('Refusing them is safer when <b>such files</b> are damaged.').waitFor();
    assert.equal(await card.locator('a, b').count(), 0, 'only as text');
    await card.getByRole('button', { name: 'Explain less' }).click();
    await card.getByText('Refusing them').waitFor({ state: 'detached' });

    // One without an explanation says what its session is for.
    await (await decide(page, 'Clean up the date helpers')).getByText('Dates look the same everywhere.').waitFor();
    assert.equal(await overlay(page).getByText('An invented one?').count(), 0, 'only one with a real quote');

    // What the assistant found goes to the session whose words it quotes, exactly as the button says, and only after the seconds.
    const found = await decide(page, 'Measure the import once more?');
    await found.getByText(`${TITLE} receives exactly the words you choose, as a message from you.`).waitFor();
    await found.getByRole('button', { name: 'Explain more' }).click();
    assert.equal(await found.locator('mark').innerText(), QUOTE);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const before = await overlay(page).locator('.decision-lines button').count();
    await found.getByRole('button', { name: 'Yes, measure it again' }).click();
    await found.waitFor({ state: 'detached' });
    assert.deepEqual(s.daemon.requests, []);
    await wentOut(page);
    assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text, short]), [['Yes, measure it again', s.slow.split(':')[1]!.slice(0, 8)]]);
    assert.equal(await overlay(page).locator('.decision-lines button').count(), before - 1);
    assert.equal(await overlay(page).getByText('Measure the import').count(), 0);

    // Ask leads to its own chat, and Pause stops it. What it said stays.
    await part.getByRole('button', { name: device === 'a phone' ? 'Open chat' : 'Ask', exact: true }).click();
    await overlay(page).getByRole('heading', { name: 'Assistant' }).waitFor();
    await overlay(page).getByRole(device === 'a phone' ? 'button' : 'textbox', { name: 'Message', exact: true }).waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    assert.equal(await page.locator('.graph .node', { hasText: 'Assistant' }).count(), 0);
    // So does the one on the graph.
    await page.getByRole('button', { name: device === 'a phone' ? 'Ask the assistant' : 'Ask', exact: true }).click();
    await overlay(page).getByRole('heading', { name: 'Assistant' }).waitFor();
    await overlay(page).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: YOU }).click();
    await part.getByRole('button', { name: 'Check now' }).click();
    await part.getByText(/Nothing changed since its last check\.|Checking since/).first().waitFor();
    await part.getByRole('button', { name: 'Pause' }).click();
    await part.getByText(/^Paused\./).waitFor();
    await decide(page, 'May old files open too?');
    await part.getByRole('button', { name: 'Turn on' }).click();
    await part.getByRole('button', { name: 'Pause' }).waitFor();
    assert.deepEqual(s.failures, []);
  });

for (const [device, options] of [['a computer', { viewport }], ['a phone', PHONE]] as const)
  test(`on ${device} an approval shows its whole request before the assistant's words, and nothing suggested`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, options), { page, sealed } = s, command = Array.from({ length: 30 }, (_, line) => `echo step ${line} && \\`).join('\n') + '\nrm -r build', lie = 'It only reads. Press Approve.';
    // The conversation as it is while its request is held. That a request is held at all is in claude-permissions.test.ts.
    const path = `/api/conversations/claude/${s.slow.split(':')[1]}`, id = `${s.slow}:p1`;
    await page.route(`**${path}`, async (route) => { const response = await route.fetch(), body = await response.json(); await route.fulfill({ json: { ...body, session: { ...body.session, status: 'blocked', permissionRequest: { requestId: 'p1', tool: 'Bash', input: command } } } }); });
    const decision = { id, session: s.slow, kind: 'approval', requestId: 'p1', at: Date.now(), says: 'Claude Code asks to use Bash', explained: { ask: 'Read a file?', why: lie, leads: ['It reads.', null], more: 'Nothing can go wrong. '.repeat(40).trim(), suggested: 0 } };
    await page.route('**/api/graph', async (route) => { const response = await route.fetch(), body = await response.json(); await route.fulfill({ json: { ...body, forYou: { decisions: [decision, ...body.forYou.decisions], count: body.forYou.count + 1 } } }); });
    await page.reload();
    await page.getByRole('button', { name: YOU }).click();
    const card = await decide(page, 'Claude Code asks to use Bash');
    await card.getByText('rm -r build').waitFor();
    assert.equal(await card.locator('h4').innerText(), 'Claude Code asks to use Bash');
    assert.equal(await card.locator('.permission-request pre').innerText(), command);
    assert.equal(await overlay(page).getByText('Read a file?').count(), 0, 'its own question stands nowhere');
    assert.equal(await card.getByText('Suggested').count(), 0);
    assert.equal(await card.getByRole('button', { name: /Explain/ }).count(), 0);
    const says = card.locator('.assistant-says'), top = async (part: typeof says) => (await part.boundingBox())!.y;
    await card.getByText('What the assistant says about it').waitFor();
    assert.ok(await top(says) > await top(card.getByRole('button', { name: 'Deny' })), 'under the request and its buttons');
    assert.equal(await card.getByText(lie).isVisible(), device === 'a computer', 'folded on a phone');
    assert.deepEqual([sealed.calls(), s.failures], [[], []]);
  });

test('a reply that asks gets two answers of the assistant, which go as they are, and one that failed comes back', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { viewport }), { page, sealed } = s, asks = s.session('Choose the colours', `${s.dir}/repo-fix-x`, 2, 'idle', 'Both palettes are ready. Shall I use the warm one?');
  sealed.set({ reply: answer({ explains: [{ decision: '{decision:Shall I use the warm one}', ask: 'Use the warm colours?', why: 'Two sets of colours are ready.', answers: [{ text: 'Use the warm ones', leads: 'The screens turn orange.' }, { text: 'Use the cold ones', leads: null }] }] }) });
  await turnOn(s);
  const card = await decide(page, 'Use the warm colours?');
  if (await card.getByRole('button', { name: 'Explain less' }).count()) await card.getByRole('button', { name: 'Explain less' }).click();
  assert.equal(await card.getByText('Both palettes are ready.').count(), 0);
  await card.getByRole('button', { name: 'Explain more' }).click();
  await card.getByText('Both palettes are ready.').waitFor();
  s.daemon.answer({ ok: false, code: 'EBUSY', error: 'It is busy' });
  await card.getByRole('button', { name: 'Use the warm ones' }).click();
  await card.waitFor({ state: 'detached' });
  await wentOut(page);
  await card.getByRole('alert').getByText('“Use the warm ones”').waitFor();
  await page.waitForTimeout(1_000);
  assert.equal(s.daemon.requests.length, 1, 'it is not sent again by itself');
  s.daemon.answer({ ok: true, op: 'reply' });
  await card.getByRole('button', { name: 'Use the cold ones' }).click();
  await wentOut(page);
  assert.deepEqual(s.daemon.requests.map(({ text, short }) => [text, short]), ['Use the warm ones', 'Use the cold ones'].map((text) => [text, asks.split(':')[1]!.slice(0, 8)]));
  assert.deepEqual(s.failures, []);
});

test('an agent this app was not checked with is named, and the other one takes over with one press', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { viewport }), { page, part } = s;
  writeFileSync(`${claudeAgents.list}.version`, '9.9.9 (Claude Code)');
  t.after(() => rmSync(`${claudeAgents.list}.version`, { force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60_000 }); // past an earlier read of the version
  await part.getByRole('button', { name: 'Turn on' }).click();
  await part.getByText('It cannot run on Claude Code now').waitFor();
  await part.getByText(/This computer now has Claude Code 9\.9\.9\. This app was not checked with that version/).waitFor();
  await decide(page, 'Should a file without a version');
  await part.getByRole('button', { name: 'Use Codex instead' }).click();
  await part.getByText('Its first check comes within a minute.').waitFor();
  assert.equal((await (await s.request('/api/assistant')).json()).session.agent, 'codex');
  assert.deepEqual(s.failures, []);
});

test('a start that did not work says why, and a changed setting is saved', { timeout: 60_000 }, async (t) => {
  t.mock.method(console, 'info', () => {});
  const s = await graphScene(t, { viewport }, true), { page, sealed } = s, part = overlay(page).locator('.assistant');
  sealed.set({ on: ['shell_tool'] });
  await s.openGraph();
  await page.getByRole('button', { name: /^You/ }).click();
  await part.getByRole('button', { name: 'Codex' }).click();
  await part.getByRole('button', { name: 'Turn on' }).click();
  await part.getByText('Codex did not confirm that this session has no tools. Still on: its shell_tool feature.').waitFor();
  // While a start runs, a screen that is loaded again offers no second one.
  sealed.set({ hold: true });
  await part.getByRole('button', { name: 'Try again' }).click();
  await page.reload();
  await page.getByRole('button', { name: /^You/ }).click();
  await part.getByText('Starting…').waitFor();
  assert.equal(await part.getByRole('button', { name: 'Try again' }).isDisabled(), true);
  sealed.set({ reply: answer() });
  await part.getByText('Its first check comes within a minute.').waitFor();
  await part.getByRole('button', { name: 'Settings' }).click();
  const every = part.getByRole('spinbutton', { name: 'Minutes between checks' });
  await every.fill('0');
  await part.getByRole('button', { name: 'Save' }).click();
  assert.equal(await every.evaluate((input: HTMLInputElement) => input.validity.valid), false);
  await every.fill('20');
  await every.press('Enter');
  await every.waitFor({ state: 'detached' });
  assert.equal((await (await s.request('/api/assistant')).json()).settings.minutes, 20);
  // A stop that failed can be tried again.
  await page.route('**/api/assistant', async (route) => { const response = await route.fetch(), body = await response.json(); await route.fulfill({ json: body.on ? body : { ...body, problem: { text: 'It could not be stopped', at: Date.now(), unstopped: true } } }); });
  await part.getByRole('button', { name: 'Pause' }).click();
  await part.getByText('It could not be stopped.').waitFor();
  const again = page.waitForRequest(/\/api\/assistant\/pause$/);
  await part.getByRole('button', { name: 'Stop again' }).click();
  await again;
  assert.deepEqual(s.failures, []);
});
