// A question agy asks this app's process, answered on the screen, against the stand-in `agy` and the synthetic agy
// store only: the shape of agy's question is assumed from hapi's 1.5.3 recording (src/antigravity/antigravity-acp.ts).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOLD } from '../agy-stand-in.ts';
import { antigravityStore, chooseWorkspace, gitTarget, parent, setup } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((done) => setTimeout(done, 25));
  assert.ok(check(), `timed out waiting for ${what}`);
};
const LONG = '(Recommended) Fast-forward the shared copy and update the skills folder (shared with Codex; Antigravity already loads it)';

/** A conversation this app started, in `mode`, with a turn running and the stand-in asking one question. */
async function asked(t: { after: (fn: () => unknown) => void }, mode: string, other: boolean) {
  const fixture = await setup(t, (dir) => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    return [{ ...gitTarget(dir), agents: ['antigravity'], permissionMode: 'default' }];
  });
  const store = antigravityStore(join(fixture.dir, 'antigravity'));
  fixture.agy.answers['session/new'] = (params) => {
    const id = randomUUID();
    store.conversation(id, { workspace: params.cwd, title: 'Asks a question' });
    return { sessionId: id };
  };
  const started = await fixture.post('/api/sessions', { targetId: 'repo', agent: 'antigravity', worktree: join(fixture.dir, 'repo'),
    text: 'Install it.', permissionMode: mode });
  const { id } = await started.json();
  fixture.agy.answers['session/prompt'] = (params) => { store.typed(id, params.prompt[0].text); return HOLD; };
  assert.equal((await fixture.post(`/api/conversations/antigravity/${id}/messages`, { text: 'Go on.', requestId: randomUUID() })).status, 200);
  fixture.agy.ask('elicitation/create', { sessionId: id, mode: 'form', message: 'The agent has a question.', requestedSchema: {
    type: 'object', properties: {
      q1: { type: 'string', title: 'How should the skills be installed?', oneOf: [{ const: '1', title: LONG }, { const: '2', title: 'Install a copy' }] },
      ...(other ? { q1_other: { type: 'string', title: 'Other' } } : {}) } } });
  const { page, local } = await servedPage(t, fixture.app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7_000);
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Asks a question' }).click();
  await page.locator('.activity.waiting').filter({ hasText: 'Waiting for your reply' }).waitFor();
  return { fixture, page };
}

test('an agy question is answered from its card with a chosen option, in Default and Always proceed, and the card leaves', { timeout: 40_000 }, async (t) => {
  for (const mode of ['default', 'always-proceed']) {
    const { fixture, page } = await asked(t, mode, true);
    await page.getByRole('radio', { name: LONG }).check();
    await page.getByRole('button', { name: 'Send reply' }).click();
    await until(() => fixture.agy.responses.length === 1, 'agy to get the answer');
    assert.deepEqual(fixture.agy.responses[0].result, { action: 'accept', content: { q1: '1' } });
    await page.getByRole('textbox', { name: 'Your answer' }).waitFor({ state: 'detached' });
  }
});

test('an agy question that takes only its options shows why a typed answer is refused, and Dismiss declines it', { timeout: 30_000 }, async (t) => {
  const { fixture, page } = await asked(t, 'default', false);
  await page.getByRole('textbox', { name: 'Your answer' }).fill('Something else');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.getByText("Choose one of the question's options: it takes no other answer.").waitFor();
  assert.equal(fixture.agy.responses.length, 0);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await until(() => fixture.agy.responses.length === 1, 'agy to get the decline');
  assert.deepEqual(fixture.agy.responses[0].result, { action: 'decline' });
});

test('Queue keeps follow-ups through reload, separate from a pending question', { timeout: 30_000 }, async (t) => {
  const { fixture, page } = await asked(t, 'default', true);
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('Check <b>before</b> sending');
  await page.getByRole('button', { name: 'Queue', exact: true }).click();
  const queue = page.locator('.message-queue');
  await queue.getByText('Check <b>before</b> sending').waitFor();
  assert.equal(await message.inputValue(), '');
  await page.reload();
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Asks a question' }).click();
  await queue.getByText('Check <b>before</b> sending').waitFor();
  await message.fill('Discard');
  await message.press('Enter');
  await queue.getByText('Discard').waitFor();
  await message.fill('/command');
  await message.press('Enter');
  const warning = page.getByText("Type Antigravity's commands in agy itself.");
  await warning.waitFor();
  await queue.locator('li').filter({ hasText: 'Discard' }).getByRole('button', { name: 'Remove' }).click();
  await queue.getByText('Discard').waitFor({ state: 'detached' });
  assert.ok(await warning.isVisible());
  assert.equal(await message.inputValue(), '/command');
  assert.equal(fixture.agy.responses.length, 0);
  assert.equal(fixture.agy.sent('session/prompt').length, 2);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await until(() => fixture.agy.responses.length === 1, 'the answer');
  fixture.agy.finish();
  await queue.waitFor({ state: 'detached' });
  assert.equal(fixture.agy.sent('session/prompt').at(-1).prompt[0].text, 'Check <b>before</b> sending');
});

test('Stop is available before a direct prompt is written and leaves the draft', { timeout: 30_000 }, async (t) => {
  const { fixture, page } = await asked(t, 'default', true);
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await until(() => fixture.agy.responses.length === 1, 'the answer');
  fixture.agy.finish();
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await send.waitFor();
  let release!: () => void;
  const preparing = new Promise<void>((done) => { release = done; });
  fixture.agy.answers['session/set_mode'] = async () => { await preparing; return {}; };
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await message.fill('Keep this draft');
  await send.click();
  try {
    await until(() => fixture.agy.sent('session/set_mode').length === 3, 'direct send preparation');
    await page.locator('.header-stop').click();
    await Promise.all([page.waitForResponse('**/stop'),
      page.getByRole('dialog').getByRole('button', { name: 'Stop run', exact: true }).click()]);
  } finally { release(); }
  await page.getByText(/The send was stopped/).waitFor();
  assert.equal(await message.inputValue(), 'Keep this draft');
  assert.equal(fixture.agy.sent('session/prompt').length, 2);
});
