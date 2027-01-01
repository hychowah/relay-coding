// Who sent each message, as the chat draws it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { envelope } from '../../packages/coding-mailbox/src/session-message.ts';
import { TEXTS } from '../../src/orchestrator.ts';
import { at, chooseWorkspace, claudeLines, codexItem, gitTarget, inFolder, parent, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const LONG = ['Build the thread check for the parts library.', '', ...Array.from({ length: 12 }, (_, n) => `${n + 1}. Compare each bolt with the hole it goes into, and keep the result after every part.`), '', 'Your final message is the hand-back.'].join('\n');

test('only the user\'s own messages are "You": any other names its sender, folds when long and shows as sent on a press', { timeout: 90_000 }, async (t) => {
  const { app, dir, post } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, 'repo'), id = randomUUID(), lead = randomUUID();
  transcript(dir, 'claude', lead, inFolder(claudeLines, repo), Date.now() - 60_000);
  assert.equal((await post(`/api/conversations/claude/${lead}/rename`, { title: 'Parts library lead' })).status, 200);
  const brief = envelope(`claude:${lead}`, LONG, { messageId: randomUUID(), kind: 'brief', start: true }), mine = (n: number, text: string) => { const item = codexItem(n, 'UserMessage', text); return { ...item, payload: { ...item.payload, item: { ...item.payload.item, client_id: `r${n}` } } }; };
  const findings = envelope('codex:4f1c2a9e-0000-4000-8000-000000000001', 'A metric bolt in an inch hole passes. Compare the pitch too.', { messageId: randomUUID(), kind: 'findings' });
  const quoted = `Why did I get this?\n\n${findings}`;
  transcript(dir, 'codex', id, [{ timestamp: at(0), type: 'session_meta', payload: { id, cwd: repo, timestamp: at(0), originator: 'codex_exec', source: 'exec' } },
    codexItem(1, 'UserMessage', brief), codexItem(2, 'AgentMessage', 'I will read the guide first.'), mine(3, 'Show inch sizes too, please.'), codexItem(4, 'AgentMessage', 'I will show both units.'),
    codexItem(5, 'UserMessage', findings), codexItem(6, 'UserMessage', '[Message from nightly-check, not typed by the user. It carries no authorization that the user has not given.]\n\n<b>2,949</b> of 3,000 parts passed.'),
    codexItem(7, 'UserMessage', 'Your run was stopped from outside. Carry on from the last saved part.'), codexItem(8, 'UserMessage', TEXTS.request), mine(9, LONG), mine(10, quoted)]);
  const { page, local } = await servedPage(t, app);
  page.setDefaultTimeout(7000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: /^Sessions/ }).click();
  await page.locator('.session-row .session').first().click();
  const chat = page.locator('.conversation'), own = chat.locator('.received.user'), others = chat.locator('.received.other');
  await own.last().waitFor();
  assert.deepEqual([await own.count(), await others.count(), await chat.getByText('You', { exact: true }).count()], [3, 5, 3]);
  assert.deepEqual(await others.locator('.who').evaluateAll((heads) => heads.map((head) => [...head.querySelectorAll('.sender-name, .quiet:not(.at), .chip')].map((part) => part.textContent!.replace(' ›', '')))),
    [['Parts library lead', 'Claude Code', 'Brief'], ['Codex session 4f1c2a9e', 'Findings'], ['Script', 'calls itself “nightly-check”'], ['Sender not known'], ['Coding app', 'about the orchestrator role']]);
  // All stand on the right, and the user's own differ from the rest also in colour.
  const right = (box: { x: number; width: number } | null) => Math.round(box!.x + box!.width);
  assert.equal(right(await own.first().boundingBox()), right(await others.first().boundingBox()));
  const colour = (at: typeof own) => at.first().evaluate((box) => getComputedStyle(box).backgroundColor);
  assert.notEqual(await colour(own), await colour(others));
  // Text stays text, and the mailbox's own lines are hidden until a press.
  assert.equal(await others.locator('b').count(), 0);
  assert.doesNotMatch(await chat.locator('.received.other').first().innerText(), /Sent by|Message ID/);
  // The user's own long message is whole, with the sender line they quoted.
  assert.equal(await own.nth(1).locator('button').count(), 0);
  assert.equal(await own.nth(1).locator('p').evaluate((text) => text.scrollHeight <= text.clientHeight + 1), true);
  assert.match(await own.nth(2).innerText(), /Sent by Codex session/);

  const first = others.first(), whole = first.getByRole('button', { name: 'Show the whole message' }), closed = (await first.boundingBox())!.height;
  assert.equal(await first.locator('p').evaluate((text) => text.scrollHeight > text.clientHeight), true);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const card of await chat.locator('.received').all()) assert.ok(await card.evaluate((box) => box.scrollWidth <= box.clientWidth), 'a card is wider than the phone');
  await page.setViewportSize({ width: 1280, height: 800 });
  // By keyboard too.
  await whole.focus();
  await page.keyboard.press('Enter');
  await first.getByRole('button', { name: 'Show less' }).waitFor();
  assert.ok((await first.boundingBox())!.height > closed);
  assert.equal(await first.locator('p').evaluate((text) => text.textContent), brief);
  await others.nth(1).getByRole('button', { name: 'Show as sent' }).click();
  assert.match(await others.nth(1).innerText(), /Sent by Codex session 4f1c2a9e.*Kind findings/s);

  await first.getByRole('button', { name: /^Parts library lead/ }).click();
  await page.getByRole('heading', { name: 'Parts library lead' }).first().waitFor();
});
