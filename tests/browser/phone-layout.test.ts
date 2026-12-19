import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Hono } from 'hono';
import { chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

// The server keeps Claude Code's agent list for 5 seconds per process (src/claude/claude.ts), so one list, written before any
// screen in this file reads it, names every test's worker. Each test's sidebar shows only its own transcripts.
const asking = '44444444-4444-4444-8444-444444444444', idle = '55555555-5555-4555-8555-555555555555';
writeFileSync(claudeAgents.list, JSON.stringify([
  { kind: 'background', id: asking.slice(0, 8), sessionId: asking, pid: process.pid, status: 'waiting' },
  { kind: 'background', id: idle.slice(0, 8), sessionId: idle, pid: process.pid, status: 'idle', state: 'done' },
]));

// A phone-sized touch page that has opened the session titled `title` from the sidebar.
async function openOnPhone(t: { after: (fn: () => unknown) => void }, app: Hono, title: string) {
  const { page, local } = await servedPage(t, app, { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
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
  await page.locator('.show-bar').click();
  await chooseWorkspace(page, 'Repo');
  // Choosing a workspace folds the sidebar on a phone.
  await page.locator('.show-bar').click();
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: title }).click();
  return { page, failures };
}

test('a right swipe opens the phone sidebar without taking over scrolling', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const reply = 'A long reply to scroll through.\n\n'.repeat(80) + '    ' + 'wide '.repeat(100);
  transcript(dir, 'claude', idle, [{ type: 'ai-title', aiTitle: 'Swipe', sessionId: 'x' },
    said('t1', 1, 'assistant', [{ type: 'tool_use', name: 'Read', id: 'read', input: { file_path: 'notes.txt' } }]),
    said('t2', 2, 'user', [{ type: 'tool_result', tool_use_id: 'read', content: 'Notes.' }]),
    said('a1', 3, 'assistant', [{ type: 'text', text: reply }])].map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  const { page, failures } = await openOnPhone(t, app, 'Swipe');
  const chat = page.locator('.conversation');
  await chat.locator('p').last().waitFor();
  const client = await page.context().newCDPSession(page);
  async function swipe(x: number, dx: number, dy: number, y = 360) {
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  const code = chat.locator('pre');
  const y = await code.evaluate(el => {
    el.scrollLeft = 300;
    const box = el.getBoundingClientRect();
    return box.y + box.height / 2;
  });
  assert.equal(await code.evaluate(el => el.scrollLeft), 300);
  await swipe(100, 180, 0, y);
  await page.waitForFunction(() => document.querySelector('.conversation pre')!.scrollLeft < 300);
  assert.equal(await page.locator('main').evaluate(el => el.hasAttribute('inert')), false);

  const before = await chat.evaluate(el => el.scrollTop);
  await swipe(100, 80, 200);
  await page.waitForFunction(top => document.querySelector('.conversation')!.scrollTop < top, before);
  await swipe(260, -160, 0);
  await swipe(100, 25, 0);
  assert.equal(await page.locator('main').evaluate(el => el.hasAttribute('inert')), false);
  await swipe(100, 180, 10);
  await page.locator('.bar-open .hide-bar').waitFor();
  assert.equal(await page.locator('main').evaluate(el => el.hasAttribute('inert')), true);

  // Opens from a tool-call row (a button), from a code block a right swipe cannot scroll, and along a thumb's curve.
  async function opens(target: typeof code | null, dx: number, dy: number) {
    await page.locator('.bar-open .hide-bar').click();
    await page.waitForFunction(() => !document.querySelector('main')!.hasAttribute('inert'));
    const y = !target ? 360 : await target.evaluate(el => {
      el.scrollLeft = 0;
      el.scrollIntoView({ block: 'center' });
      const box = el.getBoundingClientRect();
      return box.y + box.height / 2;
    });
    await swipe(100, dx, dy, y);
    await page.locator('.bar-open .hide-bar').waitFor();
  }
  await opens(code, 180, 0);
  await opens(page.locator('.step-line'), 180, 0);
  await opens(null, 180, 100);

  // A drawing or panning surface (touch-action: none) keeps its own gestures.
  await page.locator('.bar-open .hide-bar').click();
  await page.waitForFunction(() => !document.querySelector('main')!.hasAttribute('inert'));
  const pad = await page.locator('.conversation .step').evaluate(el => {
    const surface = Object.assign(document.createElement('div'), { className: 'drawing' });
    surface.style.cssText = 'touch-action: none; height: 200px';
    el.after(surface);
    surface.scrollIntoView({ block: 'center' });
    const box = surface.getBoundingClientRect();
    return box.y + box.height / 2;
  });
  await swipe(100, 180, 0, pad);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('main').evaluate(el => el.hasAttribute('inert')), false);
  assert.deepEqual(failures, []);
});

test('a phone offers Reply for Claude Code\'s questions and opens on their choices', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  transcript(dir, 'claude', asking, claudeLines.map((line) => ({ ...line, cwd: root })));
  const job = join(dir, 'claude', 'jobs', asking.slice(0, 8));
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: asking, tempo: 'blocked', block: { questions: [
    { question: 'When?', options: [{ label: 'Later' }] },
    { question: 'Where?', options: [{ label: 'Here' }] },
  ] } }));
  const { page, failures } = await openOnPhone(t, app, 'Login fix');
  const unfold = page.locator('.composer-unfold');
  await unfold.filter({ hasText: 'Reply' }).waitFor();
  assert.match(await unfold.getAttribute('class') ?? '', /\bprimary\b/);
  const answer = page.getByRole('textbox', { name: 'Your answer to Where?' });
  assert.equal(await answer.isVisible(), false);
  await unfold.tap();
  await answer.waitFor();
  // The choices come first: opening takes the keyboard to no box.
  assert.ok(await page.evaluate(() => !document.activeElement?.matches('textarea')));
  assert.deepEqual(failures, []);
});

test('a phone shows the session title row and a message button until the user opens them', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), config = join(dir, 'claude');
  const paragraphs = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} of a long reply to read on a phone.`);
  transcript(dir, 'claude', idle, [{ type: 'ai-title', aiTitle: 'Phone session', sessionId: 'x' }, said('u1', 1, 'user', 'Explain the change.'),
    said('a1', 2, 'assistant', [{ type: 'text', text: paragraphs.join('\n\n') }])].map((line) => ({ ...line, cwd: root })));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });
  const { page, failures } = await openOnPhone(t, app, 'Phone session');
  await page.locator('.conversation').getByText('Paragraph 30 of a long reply', { exact: false }).waitFor();

  // The heading is one row: the title, its status and the details toggle.
  const header = page.locator('.workbench-header');
  const toggle = header.getByRole('button', { name: 'Session details', exact: true });
  const hiddenUntilOpen = [header.locator('.session-details'), header.getByRole('group', { name: 'Layout' }),
    header.getByRole('button', { name: /Review changes/ }), header.getByRole('button', { name: 'Copy session details' })];
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  for (const hidden of hiddenUntilOpen) assert.equal(await hidden.isVisible(), false);
  const folded = (await header.boundingBox())!.height;
  assert.ok(folded < 50, `the folded heading is ${folded}px tall`);
  // The toggle opens the rest and closes it again.
  await toggle.tap();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  for (const shown of hiddenUntilOpen) await shown.waitFor();
  // The sidebar opened over the open heading covers it: nothing of the details shows through.
  await header.locator('.show-bar').tap();
  await page.locator('.bar-open .hide-bar').waitFor();
  const details = (await header.locator('.session-details').boundingBox())!;
  // Hit testing passes through the inert main pane, so it is taken out of the check for a moment.
  assert.equal(await page.evaluate(([x, y]) => {
    const main = document.querySelector('main')!;
    main.removeAttribute('inert');
    const top = document.elementFromPoint(x, y);
    main.setAttribute('inert', '');
    return !!top?.closest('.bar');
  }, [details.x + 20, details.y + details.height / 2]), true);
  await page.locator('.hide-bar').tap();
  await page.locator('.bar-open').waitFor({ state: 'detached' });
  await toggle.tap();
  for (const hidden of hiddenUntilOpen) await hidden.waitFor({ state: 'hidden' });
  // A tap on the title renames the session; Escape keeps its name and the heading stays folded.
  await header.getByRole('button', { name: 'Rename Phone session', exact: true }).tap();
  const field = page.getByRole('textbox', { name: 'Session name', exact: true });
  await field.waitFor();
  await field.press('Escape');
  await header.getByRole('button', { name: 'Rename Phone session', exact: true }).waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

  // The composer folds behind a button. Opening it focuses the message box; Hide folds it with the draft kept.
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  const unfold = page.locator('.composer-unfold');
  const label = async () => (await unfold.textContent())!.replace('✎', '').trim();
  assert.equal(await message.isVisible(), false);
  assert.equal(await label(), 'Message');
  const conversation = page.locator('.conversation');
  const reading = (await conversation.boundingBox())!.height;
  await unfold.tap();
  await message.waitFor();
  // It takes the keyboard on the next frame.
  await page.waitForFunction(() => document.activeElement?.matches('textarea[aria-label="Message"]'));
  // A reader at the end of the conversation stays there as the composer takes its space.
  await page.waitForFunction(() => {
    const el = document.querySelector('.conversation')!;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  });
  assert.ok((await conversation.boundingBox())!.height < reading - 100);
  await message.fill('Keep this draft.');
  await page.getByRole('button', { name: 'Hide', exact: true }).tap();
  await message.waitFor({ state: 'hidden' });
  assert.equal(await label(), 'Draft');

  // A confirmed send folds the composer again.
  await unfold.tap();
  assert.equal(await message.inputValue(), 'Keep this draft.');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await message.waitFor({ state: 'hidden' });
  assert.equal(await label(), 'Message');
  assert.deepEqual(daemon.requests.map((request) => [request.short, request.text]), [[idle.slice(0, 8), 'Keep this draft.']]);

  // A wider screen shows the whole heading and composer, without either toggle.
  await page.setViewportSize({ width: 1000, height: 800 });
  await message.waitFor();
  assert.equal(await header.locator('.session-details').isVisible(), false);
  await header.locator('h1').hover();
  await header.locator('.session-details').waitFor();
  assert.equal(await toggle.isVisible(), false);
  assert.equal(await unfold.isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Hide', exact: true }).isVisible(), false);
  // The card there is not the phone's fold: the heading is still folded at phone width again.
  await page.setViewportSize({ width: 412, height: 860 });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await header.locator('.session-details').waitFor({ state: 'hidden' });
  assert.deepEqual(failures, []);
});

test('a vertical swipe the browser does not scroll moves the conversation and notes why in a recording', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const reply = 'A long reply to scroll through.\n\n'.repeat(80);
  transcript(dir, 'claude', idle, [{ type: 'ai-title', aiTitle: 'Stuck', sessionId: 'x' },
    said('a1', 1, 'assistant', [{ type: 'text', text: reply }])].map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  // Framed in a parent page styled like Relay's Android host page, which hears the screen's activity notes.
  const { page, local } = await servedPage(t, app, { viewport: { width: 411, height: 891 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const origin = 'https://coding.example.test';
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.route(`${parent}/host`, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <meta name="viewport" content="width=device-width"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;overflow:hidden}iframe{display:block}</style>
    <script>window.notes = []; addEventListener('message', (event) => { if (event.data?.type === 'relay.activity') window.notes.push(event.data); });</script>
    <iframe src="${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/host`);
  const frame = page.frameLocator('iframe');
  await frame.locator('.show-bar').click();
  await chooseWorkspace(frame, 'Repo');
  await frame.locator('.show-bar').click();
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').filter({ hasText: 'Stuck' }).click();
  const chat = frame.locator('.conversation');
  await chat.locator('p').last().waitFor();
  await page.evaluate((origin) => window.frames[0].postMessage({ version: 2, token: 'test', type: 'relay.recording', recording: true }, origin), origin);
  const notes = () => page.evaluate(() => (window as unknown as { notes: { name: string; phase: string; target?: string; code?: string }[] }).notes
    .filter((note) => note.name === 'conversation.swipe'));
  const client = await page.context().newCDPSession(page);
  async function swipe(dy: number, dx = 0) {
    const box = (await chat.boundingBox())!;
    const x = 300, y = box.y + box.height / 2 - dy / 2;
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - dx * i / 10, y: y + dy * i / 10 }] });
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(400);
  }
  const top = () => chat.evaluate(el => el.scrollTop);
  // Wait out a fling: the screen leaves a swipe alone while the conversation is still moving.
  async function settled() {
    for (let last = -1, now = await top(); now !== last; last = now, now = await top()) await page.waitForTimeout(250);
    return top();
  }

  // The browser scrolls a swipe itself: nothing more happens.
  let before = await top();
  await swipe(200);
  assert.ok(await top() < before);
  assert.deepEqual(await notes(), []);

  // A browser that no longer pans the conversation (here forced by touch-action) leaves it to the screen.
  await chat.evaluate(el => { el.style.touchAction = 'pan-x'; });
  before = await settled();
  await swipe(200);
  assert.equal(before - await top(), 200);
  await swipe(-150);
  assert.equal(before - await top(), 50);
  const recorded = await notes();
  assert.deepEqual(recorded.map(({ phase, target }) => [phase, target]), [['failed', 'up'], ['failed', 'down']]);
  assert.equal(recorded[0].code, 'native0.scroll-none.hit1.modal0.inert0.zoom0.pan1');

  // A short drag, a sideways swipe and a swipe past the conversation's end are left alone.
  before = await top();
  await swipe(40);
  await swipe(100, 200);
  assert.equal(await top(), before);
  await chat.evaluate(el => { el.scrollTop = 0; });
  await swipe(200);
  assert.equal(await top(), 0);
  assert.equal((await notes()).length, 2);

  // A box inside the conversation that scrolls the same way keeps the swipe.
  const box = await chat.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    const inner = Object.assign(document.createElement('div'), { className: 'tall-box', innerHTML: '<p>Inner.</p>'.repeat(120) });
    inner.style.cssText = 'height: 700px; overflow-y: auto';
    el.querySelector('.column')!.append(inner);
    inner.scrollTop = 200;
    el.scrollTop = el.scrollHeight;
    return inner.scrollTop;
  });
  before = await top();
  await swipe(150);
  assert.equal(await top(), before);
  assert.ok(await chat.locator('.tall-box').evaluate(el => el.scrollTop) < box);
  assert.equal((await notes()).length, 2);
  assert.deepEqual(failures, []);
});
