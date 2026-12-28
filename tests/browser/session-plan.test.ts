import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, said, setup, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

const id = '66666666-6666-4666-8666-666666666666';
const PLAN = '# Fix the login\n\n<img src=x onerror=alert(1)>\n\n' + Array.from({ length: 40 }, (_, i) => `${i + 1}. Step ${i + 1}`).join('\n');

for (const [name, viewport] of Object.entries({ desktop: { width: 1200, height: 860 }, phone: { width: 412, height: 860 } })) {
  test(`the plan opens above the conversation, updates in place and leaves the composer usable (${name})`, { timeout: 30_000 }, async (t) => {
    const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
    writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid, status: 'idle', state: 'done' }]));
    t.after(() => writeFileSync(claudeAgents.list, '[]'));
    const lines = [...claudeLines,
      ...['First', 'Second'].flatMap((title, i) => [
        said(`p${i}`, 5 + i, 'assistant', [{ type: 'tool_use', id: `exit-${i}`, name: 'ExitPlanMode', input: { plan: `# ${title} proposal\n\nAdd **a test**.` } }]),
        said(`q${i}`, 5 + i, 'user', [{ type: 'tool_result', tool_use_id: `exit-${i}`, content: 'Approved.' }])]),
      said('long', 8, 'assistant', [{ type: 'text', text: 'A long reply.\n\n'.repeat(60) + 'The plan in the sidebar is ready.' }]),
    ].map((line) => ({ ...line, cwd: join(dir, 'repo') }));
    transcript(dir, 'claude', id, lines);

    const phone = name === 'phone';
    const { page, local } = await servedPage(t, app, { viewport, isMobile: phone, hasTouch: phone, colorScheme: 'dark' });
    page.setDefaultTimeout(5_000);
    const failures: string[] = [];
    page.on('pageerror', (error) => failures.push(error.message));
    await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    if (phone) await page.locator('.show-bar').click();
    await chooseWorkspace(page, 'Repo');
    // Choosing a workspace folds the sidebar on a phone.
    if (phone) await page.locator('.show-bar').click();
    await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
    const chat = page.locator('.conversation'), bar = page.locator('.plan-line'), plan = page.locator('.plan-text');
    await chat.getByText('The plan in the sidebar is ready.').waitFor();
    assert.equal(await bar.count(), 0, 'no bar without a plan');

    // Each proposal is a step of its own, open, with its text.
    assert.deepEqual(await chat.locator('.proposal h1').allTextContents(), ['First proposal', 'Second proposal']);

    const folder = join(dir, 'claude', 'plans', `${id}-drafts`), file = join(folder, 'plan-for-review.md');
    mkdirSync(folder, { recursive: true });
    const settled = () => page.waitForFunction(() => document.querySelector('.session-plan .fold')!.getAnimations().length === 0);
    const write = (text: string | null, reply: string) => {
      if (text === null) rmSync(file);
      else writeFileSync(file, text);
      lines.push({ ...said(reply, 9, 'assistant', [{ type: 'text', text: reply }]), cwd: join(dir, 'repo') });
      transcript(dir, 'claude', id, lines);
    };
    write(PLAN, 'Written.');
    await bar.waitFor();
    assert.equal(await bar.getAttribute('aria-expanded'), 'false');
    assert.equal(await plan.count(), 0);
    await bar.click();
    await plan.getByRole('heading', { name: 'Fix the login' }).waitFor();
    assert.equal(await plan.locator('img').count(), 0);
    assert.match(await plan.innerText(), /<img src=x onerror=alert\(1\)>/);

    // The plan scrolls by itself. A new version and a new reply move neither the reader's place in it nor the
    // conversation off its newest message.
    await settled();
    await plan.evaluate((el) => { el.scrollTop = 100; });
    write(PLAN + '\n41. Step 41', 'Changed.');
    await plan.getByText('Step 41').waitFor();
    assert.equal(await plan.evaluate((el) => el.scrollTop), 100);
    await chat.getByText('Changed.').waitFor();
    assert.ok(await chat.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 3));

    // An agent that rewrites the file can leave it gone or empty for a moment. The plan comes back open.
    for (const [gap, name] of [[null, 'Gone'], ['', 'Empty']] as const) {
      write(gap, `${name}.`);
      await bar.waitFor({ state: 'detached' });
      write(PLAN + '\n41. Step 41', `${name} no more.`);
      await plan.getByText('Step 41').waitFor();
    }

    // A reader who scrolled up keeps their place while the plan closes and opens and messages arrive.
    await settled();
    const place = await chat.evaluate((el) => { el.scrollTop -= 600; return el.scrollTop; });
    const keepsPlace = async (when: string) => assert.equal(await chat.evaluate((el) => Math.round(el.scrollTop)), Math.round(place), when);
    await bar.click();
    await plan.waitFor({ state: 'detached' });
    write(PLAN + '\n41. Step 41', 'While closed.');
    await chat.getByText('While closed.').waitFor({ state: 'attached' });
    await keepsPlace('after closing');
    await bar.click();
    await plan.waitFor();
    await settled();
    write(PLAN + '\n41. Step 41', 'While open.');
    await chat.getByText('While open.').waitFor({ state: 'attached' });
    await keepsPlace('after opening');

    if (phone) await page.getByRole('button', { name: 'Message' }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('start');
    const box = await chat.boundingBox(), send = await page.getByRole('button', { name: 'Send', exact: true }).boundingBox();
    assert.ok(box && box.height > 80, `the conversation keeps ${box?.height} px`);
    assert.ok(send && send.y + send.height <= viewport.height);

    // A reload for a new build, which waits a second after the last input, keeps the plan open.
    await page.waitForTimeout(1_100);
    await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
    await Promise.all([page.waitForEvent('load'), page.evaluate(() => { window.dispatchEvent(new Event('online')); })]);
    await plan.getByText('Step 41').waitFor();
    await bar.click();
    await plan.waitFor({ state: 'detached' });
    assert.deepEqual(failures, []);
  });
}
