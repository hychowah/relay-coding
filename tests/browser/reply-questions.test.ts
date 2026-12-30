import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { said, transcript } from '../fixture.ts';
import { PHONE, closed, decide, graphScene, overlay } from './graph-scene.ts';

const DAYS = 3 * 24 * 60; // minutes, as the scene's ages: past the graph's hours

for (const [size, options] of [['a computer', undefined], ['a phone', PHONE]] as const)
  test(`on ${size} a sleeping session's question is answered from its card, and another stops waiting`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s;
    // Titles of its own per size: the app keeps Claude Code's list, by the id a title makes, for some seconds.
    const answered = `Pick a map on ${size}`, marked = `Pick a scale on ${size}`;
    for (const title of [answered, marked]) s.session(title, join(s.dir, 'repo'), DAYS, undefined, 'I drew both versions.\n\n**Which one do you want?**');
    s.session(`Pick a frame on ${size}`, join(s.dir, 'repo-fix-x'), DAYS, undefined, '**Which frame?**');
    // Claude Code says that it asks after an API error too, which the card does not show.
    // Under one title for both sizes, because it needs that list.
    const failed = 'Pick a scale bar', id = s.session(failed, join(s.dir, 'repo'), DAYS, 'asks').slice('claude:'.length);
    transcript(s.dir, 'claude', id, [{ type: 'ai-title', aiTitle: failed, sessionId: 'x' }, said('u1', 1, 'user', 'Draw it.'),
      { ...said('a1', 2, 'assistant', [{ type: 'text', text: 'API Error: Overloaded' }]), error: 'overloaded' }].map((line) => ({ ...line, cwd: join(s.dir, 'repo') })), Date.now() - DAYS * 60_000);
    await s.openGraph();
    const press = (target: ReturnType<typeof page.locator>) => options ? target.tap() : target.click();
    const card = (title: string) => overlay(page).locator('.waiting-card').filter({ hasText: title });
    // Progress leaves out the reply the card shows, and goes when nothing else stands in it.
    const close = async () => { await press(overlay(page).getByRole('button', { name: 'Close', exact: true }).first()); await closed(page); };
    for (const [title, text, sections] of [[marked, 'Which one do you want?', 0], [`Pick a frame on ${size}`, 'Which frame?', 1]] as const) {
      await press(s.node(title));
      await overlay(page).locator('.waiting-card').getByRole('heading', { name: text }).waitFor();
      await overlay(page).locator('.waiting-card .asks').waitFor();
      assert.deepEqual([await overlay(page).getByText(text).count(), await overlay(page).getByRole('heading', { name: 'Progress' }).count(), await overlay(page).locator('.stages').count()], [2, sections, sections]);
      await close();
    }
    await press(s.node(failed));
    // A phone answers it in the message box under the cards.
    await overlay(page).locator(options ? '.in-panel' : '.waiting-card').getByRole('textbox').waitFor();
    await overlay(page).locator('section', { hasText: 'Progress' }).getByText('API Error: Overloaded').waitFor();
    await close();
    await press(page.getByRole('button', { name: 'You, 6 for you' }));
    await decide(page, marked);
    await press(card(marked).getByRole('button', { name: 'Dismiss' }));
    await card(marked).waitFor({ state: 'detached' });
    assert.equal(s.daemon.requests.length, 0);
    await decide(page, answered);
    await card(answered).getByRole('textbox').fill('The second one.');
    await press(card(answered).getByRole('button', { name: 'Send answer' }));
    // Resumed first, it then gets the answer once.
    for (let tries = 0; tries < 300 && !s.daemon.requests.length; tries++) await page.waitForTimeout(50);
    await page.waitForTimeout(200);
    assert.deepEqual(s.daemon.requests.map(({ text }: any) => text), ['The second one.']);
    // Marked, the other one leaves by the hours.
    await close();
    await s.node(marked).waitFor({ state: 'detached' });
    assert.deepEqual(s.failures, []);
  });
