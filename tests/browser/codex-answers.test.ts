import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { at, chooseWorkspace, codexLines, gitTarget, setup, transcript } from '../fixture.ts';
import { servedFrame } from './served-page.ts';

test('Send reply answers a question once while Codex works in the sandboxed Relay frame', async (t) => {
  const { app, dir, codex } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = randomUUID(), lines = codexLines(id);
  lines[0].payload.cwd = join(dir, 'repo');
  const question = 'Which test?', answer = 'Browser test';
  transcript(dir, 'codex', id, [...lines, { timestamp: at(4), type: 'event_msg', payload: { type: 'item_completed',
    turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'q1', delivery: 'async', questions: [{ title: question, options: [answer, 'Unit test'] }] } } }]);

  const { frame } = await servedFrame(t, app);
  await chooseWorkspace(frame, 'Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').click();
  await frame.getByText('Codex is working', { exact: true }).waitFor();
  const send = frame.getByRole('button', { name: 'Send reply' });
  assert.equal(await send.isDisabled(), true);
  await frame.getByRole('radio', { name: answer }).check();
  assert.equal(await frame.getByRole('textbox', { name: 'Your answer' }).inputValue(), answer);
  const sends = () => codex.calls.filter((call) => call.method === 'turn/start');
  assert.equal(sends().length, 0);
  await send.click();
  await frame.getByText('Reply submitted.', { exact: true }).waitFor();
  const questionItemId = JSON.stringify(['request_user_input_async', 'q1', 0]);
  assert.deepEqual(sends().map(({ params }) => [params.threadId, params.input[0].text]), [
    [id, `<send_user_message_question_reply>\n${JSON.stringify([{ answer, question, questionItemId }])}\n</send_user_message_question_reply>`],
  ]);
});
