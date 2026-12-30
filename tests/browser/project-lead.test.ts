import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { BrowserContextOptions } from 'playwright';
import { postStatus } from '../../packages/coding-mailbox/src/message-log.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { decide, graphScene, message, overlay, PHONE, wentOut } from './graph-scene.ts';

// Words for a session that cannot get them, because its folder was removed and nothing runs it, go to its project's
// orchestrator, named before the press; with none, nothing can be sent.
const TITLE = 'Sort the old photos', LEAD = 'Repo orchestrator', GENERAL = `This is for the session “${TITLE}”. That session cannot go on, so it goes to you:`;
const NOBODY = 'This session can no longer get messages, and this app finds no orchestrator of its project to ask instead.';

async function scene(t: TestContext, { reply = 'Sorted by year.', alone = false }: { reply?: string; alone?: boolean } = {}, options?: BrowserContextOptions) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6_000 }); // past what the app keeps of Claude Code's list
  const s = await graphScene(t, options), side = s.session(TITLE, `${s.dir}/removed`, 5, undefined, reply), short = (one: string) => one.split(':')[1]!.slice(0, 8);
  await s.say(s.sides.lead, side, 'brief', 'Build this change as the plan says.');
  if (alone) s.db.prepare('DELETE FROM orchestrators WHERE session = ?').run(s.sides.lead);
  return { ...s, side, lead: short(s.sides.lead), sent: () => s.daemon.requests.map(({ short, text }) => [short, text]),
    you: async () => { await s.openGraph(); await s.page.getByRole('button', { name: /^You, / }).click(); } };
}

for (const [device, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${device} an answer to a mailbox question goes to the orchestrator, which its card names first`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, {}, options), { page } = s, text = 'Which album first?', line = `About “${text}”, which the session “${TITLE}” wrote. That session cannot go on, so my answer is for you:`;
    askUser(s.db, s.side, { question: text, choices: ['Summer', 'Winter'] });
    await s.you();
    const card = await decide(page, text);
    await card.getByText(`“${TITLE}” cannot go on, so ${LEAD} gets the words you choose, under this line: “${line}”`).waitFor();
    await card.getByRole('button', { name: 'Summer' }).click();
    await page.locator('.held-note').getByText(`Going to ${LEAD}`).waitFor();
    await wentOut(page);
    await card.waitFor({ state: 'detached' });
    assert.deepEqual([s.sent(), s.failures], [[[s.lead, `${line}\n\nSummer`]], []]);
  });

test('an answer to a reply that asks goes to the orchestrator, and the reply no longer asks', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { reply: 'Shall I sort by month too?' }), { page } = s;
  await s.you();
  const card = await decide(page, 'Shall I sort by month too?');
  await card.getByText(`${LEAD} gets the words you choose`).waitFor();
  await card.getByRole('textbox', { name: 'Your answer' }).fill('Yes, by month.');
  const whole = await card.locator('.receives pre').innerText();
  assert.match(whole, /^About “Shall I sort by month too\?”, which the session “Sort the old photos” wrote\. .*:\n\nYes, by month\.$/);
  await card.getByRole('button', { name: 'Send answer' }).click();
  await wentOut(page);
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([s.sent(), s.failures], [[[s.lead, whole]], []]);
});

test('without an orchestrator the cards say so, and nothing on them sends', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { alone: true, reply: 'Shall I sort by month too?' }), { page } = s;
  askUser(s.db, s.side, { question: 'Which album first?', choices: ['Summer', 'Winter'] });
  postStatus(s.db, s.side, { purpose: 'Photos by year.', needsProject: { project: 'ledger', why: 'Its album list must change.' } });
  await s.you();
  for (const says of ['Which album first?', 'Its album list must change.']) {
    const card = await decide(page, says);
    await card.getByText(NOBODY).waitFor();
    assert.deepEqual((await card.getByRole('button').allInnerTexts()).filter((name) => !['See session', 'Later', 'Dismiss'].includes(name)), []);
    assert.equal(await card.getByRole('textbox').count(), 0);
  }
  assert.deepEqual([s.sent(), s.failures], [[], []]);
});

test('Keep it in the project tells the orchestrator what the session would have got', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  postStatus(s.db, s.side, { purpose: 'Photos by year.', needsProject: { project: 'atlas', why: 'Its album list must change.' } });
  await s.you();
  const card = await decide(page, 'Its album list must change.');
  await card.getByText(`“${TITLE}” cannot go on, so ${LEAD} gets the messages for it.`).waitFor();
  await card.getByText(`Keep it in Repo sends ${LEAD}:`).waitFor();
  const words = await card.locator('.receives pre').last().innerText();
  assert.ok(words.startsWith(`${GENERAL}\n\nKeep this change in Repo.`), words);
  await card.getByRole('button', { name: 'Keep it in Repo' }).click();
  await wentOut(page);
  await card.waitFor({ state: 'detached' });
  assert.deepEqual([s.sent(), s.failures], [[[s.lead, words]], []]);
});

test('a message in doubt is looked for where it went, not where the next one would go', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  postStatus(s.db, s.sides.works, { purpose: 'The import takes minutes.', needsProject: { project: 'atlas', why: 'Its export must stream.' } });
  await s.you();
  const card = await decide(page, 'Its export must stream.');
  s.daemon.answer(null); // it takes the message and says nothing
  await card.getByRole('button', { name: 'Keep it in Repo' }).click();
  await wentOut(page);
  const cut = (graph: any) => { for (const { sessions } of graph.projects) for (const one of sessions) if (one.key === s.sides.works) one.instead = { why: 'folder-gone', to: { conversation: { agent: 'claude', id: s.sides.lead.split(':')[1] }, title: LEAD, status: 'running' } }; return graph; };
  await page.route('**/api/graph', async (route) => route.fulfill({ json: cut(await (await s.request('/api/graph')).json()) }));
  await page.reload();
  await page.getByRole('button', { name: /^You, / }).click();
  await decide(page, 'Its export must stream.');
  await card.getByText('Nobody can say whether the message to Speed up the import arrived.').waitFor();
  assert.deepEqual(s.failures, []);
});

for (const [device, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${device} a message to a shared feature names who gets it for the session that cannot`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, {}, options), { page } = s, { works } = s.sides, name = 'Photos in the import';
    postStatus(s.db, works, { purpose: 'The import takes minutes.', now: 'Reading', feature: { name, sessions: [s.side] } });
    postStatus(s.db, s.side, { purpose: 'Photos by year.', feature: { name, sessions: [works] } });
    await s.openGraph();
    await s.node('Speed up the import').click();
    await overlay(page).getByRole('button', { name: new RegExp(`^Part of a shared feature: ${name}`) }).click();
    const all = overlay(page).locator('.message-all');
    await all.getByText(`Cannot go on, so ${LEAD} gets it, under this line: “${GENERAL}”`).waitFor();
    await all.getByRole('textbox').fill('Use names.');
    await all.getByRole('button', { name: /^Send to / }).click();
    await all.getByText(/^(Sent|Queued)$/).nth(1).waitFor();
    assert.deepEqual([s.sent().sort(), s.failures], [[[s.lead, `${GENERAL}\n\nUse names.`], [works.split(':')[1]!.slice(0, 8), 'Use names.']].sort(), []]);
  });

// The session's own message box: in the graph's Chat, in Workspace, and at the bottom of a phone's Summary.
type Scene = Awaited<ReturnType<typeof scene>>;
const box = (s: Scene) => s.page.locator('.composer-area'), says = (s: Scene, line: string) => box(s).getByText(`“${TITLE}” cannot go on, so ${LEAD} gets your message, under this line: “${line}”`);
const PLACES = {
  'the graph’s Chat': [undefined, async (s: Scene) => { await s.node(TITLE).click(); await overlay(s.page).getByRole('button', { name: 'Chat', exact: true }).click(); }],
  Workspace: [undefined, async (s: Scene) => { await s.node(TITLE).click(); await overlay(s.page).getByRole('button', { name: 'Open in Workspace' }).click(); }],
  'a phone’s Summary': [PHONE, async (s: Scene) => { await s.node(TITLE).click(); }],
} as const;

for (const [place, [options, go]] of Object.entries(PLACES))
  test(`the message box in ${place} names the orchestrator, sends it the words, and says where they went`, { timeout: 60_000 }, async (t) => {
    const s = await scene(t, {}, options), { page } = s, went = box(s).getByText(`Sent to ${LEAD}. It does not show in this chat.`);
    await s.openGraph();
    await go(s);
    await says(s, GENERAL).waitFor();
    assert.equal(await box(s).getByRole('button', { name: /Resume|Ask a project|^Send$/ }).count(), 0);
    await message(page).fill('Use the album names.');
    await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
    await went.waitFor();
    assert.equal(await box(s).getByText('Follow-up queued').count(), 0, 'nothing waits in this chat');
    assert.equal(await message(page).inputValue(), '');
    assert.deepEqual(s.sent(), [[s.lead, `${GENERAL}\n\nUse the album names.`]]);
    await page.reload();
    if (place === 'Workspace') await s.show('Graph');
    await go(s);
    await went.waitFor();
    await box(s).getByRole('button', { name: 'Open its chat' }).click();
    await says(s, GENERAL).waitFor({ state: 'detached' });
    assert.equal(await went.count(), 0, 'it is about the other chat');
    assert.deepEqual(s.failures, []);
  });

test('in the message box an answer to a reply that asks quotes it, and files go along', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { reply: 'Sorted by year. Shall I sort by month too?' }), { page } = s, line = `About “Shall I sort by month too?”, which the session “${TITLE}” wrote. That session cannot go on, so my answer is for you:`;
  await s.openGraph();
  await PLACES['the graph’s Chat'][1](s);
  await says(s, line).waitFor();
  await box(s).locator('input[type="file"]').setInputFiles({ name: 'months.txt', mimeType: 'text/plain', buffer: Buffer.from('May, June') });
  await message(page).fill('Yes, these.');
  await message(page).press('Enter');
  await box(s).getByText(`Sent to ${LEAD}.`).waitFor();
  const [[to, text]] = s.sent() as [[string, string]];
  assert.equal(to, s.lead);
  assert.ok(text.includes(`${line}\n\nYes, these.`) && text.includes('months.txt'), text);
  await says(s, GENERAL).waitFor(); // nothing is asked any more
  assert.deepEqual([s.sent().length, s.failures], [1, []]);
});

test('without an orchestrator the message box keeps the draft and sends nothing, and it sends again once there is one', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  await s.openGraph();
  await PLACES['the graph’s Chat'][1](s);
  await message(page).fill('Use the album names.');
  const role = s.db.prepare('SELECT project FROM orchestrators WHERE session = ?').get(s.sides.lead) as { project: string };
  s.db.prepare('DELETE FROM orchestrators WHERE session = ?').run(s.sides.lead);
  // The page still names the one that led.
  await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
  await box(s).getByText('Who can get this message has changed. Nothing was sent.').waitFor();
  await box(s).getByText(`${NOBODY} Your draft stays here.`).waitFor();
  assert.equal(await box(s).getByRole('button', { name: /^Send|Resume/ }).count(), 0);
  assert.equal(await message(page).inputValue(), 'Use the album names.');
  await message(page).press('Enter');
  assert.deepEqual(s.sent(), []);
  s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(role.project, s.sides.lead);
  await page.reload();
  await PLACES['the graph’s Chat'][1](s);
  await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
  await box(s).getByText(`Sent to ${LEAD}.`).waitFor();
  assert.deepEqual([s.sent(), s.failures], [[[s.lead, `${GENERAL}\n\nUse the album names.`]], []]);
});

test('a message box send in doubt keeps the draft and does not go to the next orchestrator too', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  await s.openGraph();
  await PLACES['the graph’s Chat'][1](s);
  await message(page).fill('Use the album names.');
  s.daemon.answer(null);
  await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
  await box(s).getByText('Claude Code did not confirm it; check the conversation before sending again.').waitFor({ timeout: 20_000 });
  assert.equal(await message(page).inputValue(), 'Use the album names.');
  assert.equal(await box(s).getByText('Sent to').count(), 0);
  s.daemon.answer({ ok: true, op: 'reply' });
  s.db.prepare('UPDATE orchestrators SET session = ? WHERE session = ?').run(s.sides.works, s.sides.lead);
  await page.reload();
  await PLACES['the graph’s Chat'][1](s);
  await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
  await box(s).getByText(/may have reached another session/).waitFor();
  assert.deepEqual([s.sent().map(([to]) => to), s.failures], [[s.lead], []]);
});

test('a stale record of the orchestrator is an error in the message box, which offers no clearing of it', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s, posts: any[] = [];
  await s.openGraph();
  await PLACES['the graph’s Chat'][1](s);
  await page.route('**/messages', async (route) => { posts.push(route.request().postDataJSON()); await route.fulfill({ status: 409, json: { error: 'Claude Code keeps a stale record.', staleClaim: true } }); });
  await message(page).fill('Use the album names.');
  await box(s).getByRole('button', { name: `Send to ${LEAD}` }).click();
  await box(s).getByText('Claude Code keeps a stale record.').waitFor();
  assert.equal(await box(s).getByRole('button', { name: /Clear stale/ }).count(), 0);
  assert.equal(await message(page).inputValue(), 'Use the album names.');
  assert.deepEqual([posts.length, posts[0].clearStaleClaim, s.failures], [1, undefined, []]);
});

test('an answer pressed on the card says where it went in the chat that is open when it goes', { timeout: 60_000 }, async (t) => {
  const s = await scene(t, { reply: 'Shall I sort by month too?' }), { page } = s;
  await s.openGraph();
  await s.node(TITLE).click();
  await overlay(page).getByRole('textbox', { name: 'Your answer' }).fill('Yes, by month.');
  await overlay(page).getByRole('button', { name: 'Send answer' }).click();
  await overlay(page).getByRole('button', { name: 'Chat', exact: true }).click();
  await box(s).getByText(`Sent to ${LEAD}. It does not show in this chat.`).waitFor({ timeout: 15_000 });
  assert.equal(await box(s).getByText('Follow-up queued').count(), 0);
  assert.deepEqual([s.sent().length, s.failures], [1, []]);
});

test('a stopped session whose folder is there keeps Resume in its message box', { timeout: 60_000 }, async (t) => {
  const s = await scene(t), { page } = s;
  await s.openGraph();
  await s.node('Clean up the date helpers').click();
  await overlay(page).getByRole('button', { name: 'Chat', exact: true }).click();
  await box(s).getByRole('button', { name: 'Resume', exact: true }).waitFor();
  assert.equal(await box(s).getByRole('button', { name: 'Resume and send' }).count(), 1);
  assert.deepEqual([s.sent(), s.failures], [[], []]);
});
