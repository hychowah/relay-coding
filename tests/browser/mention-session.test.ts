import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const sender = '66666666-6666-4666-8666-666666666666', receiver = '77777777-7777-4777-8777-777777777777';
const elsewhere = '88888888-8888-4888-8888-888888888888', longer = '99999999-9999-4999-8999-999999999999';
const line = (token: string, id: string, workspace: string, branch?: string) =>
  [`${token} = claude:${id}`, workspace, branch].filter(Boolean).join(' · ');
const MAILBOX = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";

test('@ names a session of this workspace or another, and the send carries its reference under the text', { timeout: 60_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => {
    const journal = join(dir, 'journal');
    execFileSync('git', ['init', '-q', '-b', 'main', journal]);
    execFileSync('git', ['-C', journal, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'Start']);
    return [gitTarget(dir), { id: 'journal', name: 'Journal', description: 'Another workspace.', directory: join(dir, 'journal'), agents: ['claude'], permissionMode: 'default' as const }];
  });
  const root = join(dir, 'repo');
  for (const [id, title, cwd] of [[sender, 'Sender session', root], [receiver, 'Orchestrator', root], [elsewhere, 'Notes index', join(dir, 'journal')],
    [longer, 'Notes index rebuild', join(dir, 'journal')]])
    transcript(dir, 'claude', id, [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, said('u1', 1, 'user', 'Look at this.'),
      said('a1', 2, 'assistant', [{ type: 'text', text: 'Looked.' }])].map((entry) => ({ ...entry, cwd })));
  const config = join(dir, 'claude');
  writeFileSync(claudeAgents.list, JSON.stringify([sender, receiver, elsewhere, longer].map((id) => ({ kind: 'background', id: id.slice(0, 8), sessionId: id,
    pid: process.pid, cwd: root, status: 'idle', state: 'done' }))));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });
  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Sender session' }).click();
  await page.locator('.session-heading').getByText('Sender session').waitFor();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  const picker = page.getByRole('dialog', { name: 'Mention a session' });
  const options = picker.getByRole('option');

  // An address is not a mention; @ at the start of a word lists this workspace's other sessions, without this one.
  await message.pressSequentially('Write to me@example.test');
  assert.equal(await picker.count(), 0);
  await message.fill('');
  await message.pressSequentially('Ready for review, please take it @');
  await options.first().waitFor();
  assert.deepEqual(await options.locator('.title').allTextContents(), ['Orchestrator']);
  assert.equal(await picker.getByRole('button', { name: /This workspace/ }).getAttribute('aria-pressed'), 'true');

  // Esc closes the list and keeps the typed text; typing on opens it again for a new @.
  await message.press('Escape');
  assert.equal(await picker.count(), 0);
  assert.equal(await message.inputValue(), 'Ready for review, please take it @');

  // A query lists this workspace's matches, then other workspaces' under their name; Enter takes the highlighted one.
  await message.fill('Ready for review, please take it ');
  await message.pressSequentially('@index');
  await picker.locator('.mention-group', { hasText: /^Other workspaces$/ }).waitFor();
  assert.deepEqual((await options.locator('.title').allTextContents()).sort(), ['Notes index', 'Notes index rebuild']);
  assert.deepEqual(await options.first().locator('.sub > span').first().textContent(), 'Journal');
  await message.fill('Ready for review, please take it ');
  await message.pressSequentially('@orc');
  await options.first().waitFor();
  await message.press('Enter');
  assert.equal(await message.inputValue(), 'Ready for review, please take it @Orchestrator ');
  const added = page.getByRole('group', { name: 'Added to your message' });
  assert.deepEqual(await added.locator('li .ref').allTextContents(), [line('@Orchestrator', receiver, 'Repo', 'main')]);

  // Tab widens the list to every workspace, grouped under their names; clicks mention two from another workspace, one
  // named like the start of the other.
  const pick = async (title: string, widen: boolean) => {
    await message.pressSequentially('@');
    await options.first().waitFor();
    if (widen) await message.press('Tab');
    await options.filter({ has: page.locator('.title', { hasText: new RegExp(`^${title}$`) }) }).click();
  };
  await message.pressSequentially('and tell ');
  await message.pressSequentially('@');
  await options.first().waitFor();
  await message.press('Tab');
  assert.equal(await picker.getByRole('button', { name: /All workspaces/ }).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await picker.locator('.mention-group').allTextContents(), ['Repo', 'Journal']);
  await options.filter({ has: page.locator('.title', { hasText: /^Notes index$/ }) }).click();
  await message.pressSequentially('and ');
  await pick('Notes index rebuild', true);
  assert.equal(await message.inputValue(), 'Ready for review, please take it @Orchestrator and tell @Notes index and @Notes index rebuild ');
  assert.equal(await added.locator('li').count(), 3);

  // × takes only that mention's name out of the text, not a longer name it starts; deleting a name removes its mention.
  await added.getByRole('button', { name: 'Remove mention of Notes index', exact: true }).click();
  assert.equal(await message.inputValue(), 'Ready for review, please take it @Orchestrator and tell and @Notes index rebuild ');
  assert.equal(await added.locator('li').count(), 2);
  await message.fill('Ready for review, please take it @Orchestrator and tell ');
  assert.equal(await added.locator('li').count(), 1);
  await pick('Notes index', true);

  // A draft keeps its mentions when the user opens another session and comes back.
  await page.locator('.session-row .session').filter({ hasText: 'Orchestrator' }).click();
  await page.locator('.session-heading').getByText('Orchestrator').waitFor();
  await page.locator('.session-row .session').filter({ hasText: 'Sender session' }).click();
  await page.locator('.session-heading').getByText('Sender session').waitFor();
  assert.equal(await added.locator('li').count(), 2);

  // The send carries exactly the text and the block shown, each with its workspace's name in the menu and its branch.
  // The draft and its mentions go.
  await message.press('Enter');
  await page.waitForFunction(() => (document.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(daemon.requests.map((request) => [request.short, request.text]), [[sender.slice(0, 8),
    `Ready for review, please take it @Orchestrator and tell @Notes index\n\n${line('@Orchestrator', receiver, 'Repo', 'main')}\n`
    + `${line('@Notes index', elsewhere, 'Journal', 'main')}\n${MAILBOX}`]]);
  assert.equal(await added.count(), 0);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), `coding.mentions:/api/conversations/claude/${sender}`), null);

  // A conversation on another device has no coding mailbox (Codex runs there with every MCP server off): @ lists
  // nothing and a send carries only the typed text. The snapshot here is the stand-in's, marked as on a device.
  await page.route(`${origin}/api/conversations/claude/${sender}`, async (route) => {
    const body = await (await route.fetch({ url: `${local}/api/conversations/claude/${sender}` })).json();
    await route.fulfill({ json: { ...body, session: { ...body.session, device: { id: 'arm', name: 'Arm', state: 'connected' } } } });
  });
  await page.reload();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Sender session' }).click();
  await page.locator('.session-heading').getByText('Sender session').waitFor();
  assert.equal(await message.getAttribute('placeholder'), 'Give Claude Code a follow-up task, or steer the current run…');
  await message.pressSequentially('Ask @Orch');
  await page.waitForTimeout(300);
  assert.equal(await picker.count(), 0);
  await message.press('Enter');
  await page.waitForFunction(() => (document.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(daemon.requests.map((request) => request.text).at(-1), 'Ask @Orch');
  assert.deepEqual(failures, []);
});
