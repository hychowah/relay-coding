import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { at, chooseWorkspace, claudeAgents, codexLines, gitTarget, parent, setup, shells, transcript } from '../fixture.ts';
import { servedFrame, servedPage } from './served-page.ts';

// Optional real-browser suite: npm run test:browser. Every session and shell is a local stand-in.
test('read-only browsing, draft insertion, reload and terminal lifetime stay independent', { timeout: 45_000 }, async (t) => {
  const { app, codex, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), fix = join(dir, 'repo-fix-x');
  mkdirSync(join(root, 'src'));
  const code = 'export const token = "<script>plain text</script>";\nexport const revoked = false;\n';
  writeFileSync(join(root, 'src', 'token.ts'), code);
  writeFileSync(join(fix, 'long.ts'), Array.from({ length: 400 }, (_, i) => `export const line${i} = ${i};`).join('\n'));
  writeFileSync(join(root, 'plain.ts'), 'export const unchanged = true;');
  execFileSync('git', ['-C', root, 'add', 'plain.ts']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Unchanged file fixture']);
  const readme = '# Sample project\n\nA **readable** guide.\n\n## Getting started\n\n- Install dependencies\n- Run the tests\n\n```js\nconst safe = true; // wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-wide-code-\n```\n\n| Mode | Purpose |\n| --- | --- |\n| Focus | wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table-wide-table- |\n\n'
    + '<script>window.readmeExecuted = true</script>\n\n[External](https://example.test/docs) [Relative](src/token.ts) [Unsafe](javascript:alert(1))\n\n'
    + '![Badge](https://readme-image.test/badge.png) ![Local image](/api/private-image)\n\n'
    + Array.from({ length: 80 }, (_, i) => `## Section ${i}\n\nLong documentation paragraph ${i}.\n`).join('\n');
  writeFileSync(join(root, 'README.md'), readme);
  const conversationId = '88888888-8888-4888-8888-888888888888';
  const lines = codexLines(conversationId);
  if (lines[0].payload.cwd !== undefined) lines[0].payload.cwd = root;
  const nativeTranscript = transcript(dir, 'codex', conversationId, lines, Date.now());
  const addedFolder = join(dir, 'added-folder'); mkdirSync(addedFolder);
  writeFileSync(join(addedFolder, 'added.txt'), 'An independent folder');
  // A second Codex conversation, titled by its first prompt. Its rollout says whether its turn is done.
  const nativeId = '77777777-7777-4777-8777-777777777777';
  const browserSession = (folder: string, done: boolean) => {
    const own = codexLines(nativeId).map((line, index) => index === 0 ? { ...line, payload: { ...line.payload, cwd: folder } } : line);
    own[2] = { ...own[2], payload: { ...own[2].payload, content: [{ type: 'input_text', text: 'Browser session' }] } };
    own[3].payload.item.content[0].text = 'Browser session';
    const complete = { timestamp: at(4), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } };
    transcript(dir, 'codex', nativeId, done ? [...own, complete] : own, Date.now());
  };
  browserSession(root, true);
  // The fixture app keeps its checked origin while the browser uses an ephemeral local listener.
  const { browser, page, local } = await servedPage(t, app, { viewport: { width: 1500, height: 950 } });
  page.setDefaultTimeout(5_000);
  // The stand-in shells the screen opened, and how many still run, once both settle.
  const shellsAre = async (expected: { opened: number; live: number }) => {
    for (let tries = 0; tries < 100 && JSON.stringify(shells(dir)) !== JSON.stringify(expected); tries++) await page.waitForTimeout(20);
    assert.deepEqual(shells(dir), expected);
  };
  const openTerminal = async () => {
    await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
    await page.getByText('Opening the terminal…', { exact: true }).waitFor({ state: 'hidden' });
  };
  const failures: string[] = [], imageRequests: string[] = [];
  page.on('request', (request) => { if (/readme-image|private-image/.test(request.url())) imageRequests.push(request.url()); });
  page.on('pageerror', (error) => failures.push(error.message));
  // CodeMirror and xterm, in the code view's and the terminal's chunks, load only when one is first shown.
  // A deployment reload asks for them again.
  const lazyParts: string[] = [];
  page.on('request', (request) => {
    const part = /\/view\/(code-view|terminal)-[A-Z0-9]+\.js$/.exec(new URL(request.url()).pathname)?.[1];
    if (part && !lazyParts.includes(part)) lazyParts.push(part);
  });
  await page.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  // The screen opens in Chat, which shows Sessions; the Files tab switches to Code only.
  assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Code only', exact: true }).getAttribute('aria-pressed'), 'true');
  await t.test('Markdown preview formats README safely and keeps source navigation and scroll', async () => {
    await page.getByRole('button', { name: /README.md/ }).first().click();
    const preview = page.getByRole('article', { name: 'Markdown preview' });
    await preview.getByRole('heading', { name: 'Sample project', exact: true }).waitFor();
    assert.equal(await preview.locator('strong').innerText(), 'readable');
    assert.equal(await preview.locator('li').count(), 2);
    assert.match(await preview.locator('pre code').innerText(), /const safe = true/);
    assert.equal(await preview.locator('table').count(), 1);
    assert.equal(await preview.locator('script, img').count(), 0);
    assert.match(await preview.innerText(), /<script>window.readmeExecuted = true<\/script>/);
    assert.equal(await preview.locator('a').count(), 1);
    assert.equal(await preview.getByRole('link', { name: 'External', exact: true }).getAttribute('rel'), 'noopener noreferrer');
    assert.deepEqual(imageRequests, []);
    // Wide document content scrolls inside the preview, including on a phone-sized layout.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.workbench-header .show-bar').waitFor();
    for (const name of ['Chat', 'Code only', 'Terminal']) {
      const box = (await page.getByRole('button', { name, exact: true }).boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 390);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await preview.locator('pre').evaluate((element) => element.scrollWidth > element.clientWidth));
    assert.ok((await preview.locator('table').boundingBox())!.width <= (await preview.boundingBox())!.width);
    await page.setViewportSize({ width: 1500, height: 950 });
    await preview.evaluate((element) => { element.scrollTop = 900; });
    assert.deepEqual(lazyParts, []);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await page.locator('.cm-content').waitFor();
    assert.deepEqual(lazyParts, ['code-view']);
    assert.match(await page.locator('.cm-content').innerText(), /# Sample project/);
    await page.locator('.cm-scroller').evaluate((element) => { element.scrollTop = 500; });
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    assert.ok(await preview.evaluate((element) => element.scrollTop) >= 890);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.ok(await page.locator('.cm-scroller').evaluate((element) => element.scrollTop) >= 490);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search worktree' }).fill('Long documentation paragraph 40');
    await page.getByRole('combobox', { name: 'Search scope' }).selectOption('text');
    await page.getByRole('button', { name: /README.md:/ }).click();
    await page.locator('.cm-content').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Source', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.match(await page.locator('.cm-content').innerText(), /Long documentation paragraph 40/);
    await page.getByRole('textbox', { name: 'Search worktree' }).fill('');
    await page.getByRole('combobox', { name: 'Search scope' }).selectOption('names');
  });
  await page.getByRole('button', { name: /src/ }).first().click();
  await page.getByRole('button', { name: /token.ts/ }).first().click();
  await page.locator('.cm-content').waitFor();
  assert.equal(await page.locator('.cm-content').getAttribute('contenteditable'), 'false');
  await shellsAre({ opened: 0, live: 0 });
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await page.getByRole('button', { name: /Browser session/ }).first().click();
  await t.test('sidebar navigation opens native conversations and sessions in Chat', async () => {
    await page.getByRole('button', { name: 'Code only', exact: true }).click();
    await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Add a test.' }).click();
    await page.locator('.details-card dd').filter({ hasText: conversationId }).waitFor({ state: 'attached' });
    assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
    await page.locator('.details-card dd').filter({ hasText: nativeId }).waitFor({ state: 'attached' });
    assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
  });
  // A plain unroute while a canned conversation's handler still awaits route.fetch() lets that read through to the
  // server at once, and the handler's own fulfill then fails with "Route is already handled!". This stops new reads
  // reaching the handler, waits for those it is answering, and only then lets reads through. Where it is called, the
  // conversation's route is the only one: each one-time version route is spent by its reload.
  const unrouteWhenDone = () => page.unrouteAll({ behavior: 'wait' });
  await t.test('an approval card shows what it asks whole, its changes open, or only Deny when it cannot show it', async () => {
    const endpoint = `**/api/conversations/codex/${conversationId}`;
    const hunk = { lines: Array.from({ length: 40 }, (_, i) => ({ kind: 'add', text: `line ${i}` })) };
    await page.route(endpoint, async (route) => {
      const body = await (await route.fetch()).json();
      body.blocks = [
        { kind: 'step', id: 'run', at: 1, title: 'Run', detail: 'npm test', state: 'pending', approval: { requestId: 'a', state: 'pending', asks: 'npm test\n\nin /work' } },
        { kind: 'step', id: 'edit', at: 2, title: 'Update', detail: 'a.ts', state: 'pending', diffs: [{ file: 'a.ts', added: 40, removed: 0, hunks: [hunk] }],
          approval: { requestId: 'b', state: 'pending' } },
        { kind: 'step', id: 'patch', at: 3, title: 'apply_patch', detail: '', state: 'pending',
          approval: { requestId: 'c', state: 'pending', unreadable: 'The changes it asks to make cannot be shown here in full.' } },
      ];
      await route.fulfill({ json: body });
    });
    await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Add a test.' }).click();
    const conversation = page.locator('.conversation'), cards = conversation.locator('.approval');
    await cards.first().waitFor();
    assert.equal(await cards.nth(0).locator('pre.request').textContent(), 'npm test\n\nin /work');
    assert.equal(await cards.nth(0).getByRole('button', { name: 'Approve', exact: true }).count(), 1);
    assert.ok(await conversation.getByText('line 39', { exact: true }).isVisible(), 'a pending change of 40 lines shows open');
    assert.equal(await cards.nth(1).getByRole('button', { name: 'Approve', exact: true }).count(), 1);
    assert.match(await cards.nth(2).textContent() ?? '', /cannot be shown here in full/);
    assert.deepEqual(await cards.nth(2).getByRole('button').allTextContents(), ['Deny']);
    await unrouteWhenDone();
  });
  await t.test('long conversations follow the tail, reveal history in place and restore the reading position', async () => {
    const endpoint = `**/api/conversations/codex/${conversationId}`;
    let length = 55, pending = false, readState = 'running', replaceGroup = false;
    await page.route(endpoint, async (route) => {
      const response = await route.fetch(), body = await response.json();
      body.blocks = Array.from({ length }, (_, i) => ({ kind: 'agent', id: String(i), at: i,
        text: `Message ${i}\n\nA paragraph for the reader.\n\nAnother paragraph.` }));
      if (length >= 200 && !replaceGroup) {
        for (const i of [179, 180]) body.blocks[i] = { kind: 'step', id: String(i), title: 'Read',
          detail: `file-${i}`, state: i === 180 ? readState : 'completed' };
      }
      if (replaceGroup) {
        body.blocks[179].id = 'replacement-179';
        body.blocks[180].id = 'replacement-180';
        body.blocks[185].text += '\n\nAdditional detail above the reader.'.repeat(5);
      }
      if (pending) body.blocks[2] = { kind: 'step', id: 'approval', at: 2, title: 'Read', state: 'pending',
        approval: { requestId: 'test', state: 'pending' } };
      await route.fulfill({ json: body });
    });
    const native = page.locator('.session-row .session').filter({ hasText: 'Add a test.' });
    const regular = page.locator('.session-row .session').filter({ hasText: 'Browser session' });
    const conversation = page.locator('.conversation');
    const reveal = page.getByRole('button', { name: 'Show earlier messages' });
    const revision = () => appendFileSync(nativeTranscript, '{"type":"ignored"}\n');
    const bottom = () => conversation.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    const firstVisible = () => conversation.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const entry = Array.from(el.querySelectorAll('.agent')).find((row) => row.getBoundingClientRect().bottom > top)!;
      return { text: entry.querySelector('.markdown p')!.textContent, offset: Math.round(entry.getBoundingClientRect().top - top) };
    });
    await native.click();
    await conversation.getByText('Message 54', { exact: true }).waitFor();
    assert.equal(await conversation.locator('.agent').count(), 20);
    assert.ok(await bottom() <= 2);
    length++; revision();
    await conversation.getByText('Message 55', { exact: true }).waitFor();
    assert.equal(await conversation.locator('.agent').count(), 20);
    assert.ok(await bottom() <= 2);

    // Bring the button into view without reaching the automatic reveal threshold.
    await reveal.evaluate((button) => {
      const el = button.closest<HTMLElement>('.conversation')!;
      el.scrollTop += button.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
    });
    const before = await firstVisible();
    const offset = () => conversation.evaluate((el, label) => {
      const entry = Array.from(el.querySelectorAll('.agent')).find((row) => row.querySelector('.markdown p')?.textContent === label)!;
      return Math.round(entry.getBoundingClientRect().top - el.getBoundingClientRect().top);
    }, before.text);
    await reveal.dispatchEvent('click', { detail: 1 });
    assert.equal(await conversation.locator('.agent').count(), 40);
    assert.ok(Math.abs(await offset() - before.offset) <= 1);
    length++; revision();
    await conversation.getByText('Message 56', { exact: true }).waitFor();
    assert.ok(Math.abs(await offset() - before.offset) <= 1);
    const place = await firstVisible();
    await page.getByRole('button', { name: 'Code only', exact: true }).click();
    // A deployment reload waits one second after the last input, here the search scope chosen above.
    await page.waitForTimeout(1000);
    await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
    await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await conversation.getByText('Message 56', { exact: true }).waitFor();
    assert.deepEqual(await firstVisible(), place);
    await reveal.evaluate((button) => (button as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    assert.equal(await conversation.getByText('Message 0', { exact: true }).count(), 1);
    assert.equal(await reveal.count(), 0);

    await regular.click();
    pending = true;
    await native.click();
    await conversation.getByRole('button', { name: 'Approve', exact: true }).waitFor();
    assert.equal(await conversation.locator('.agent').count(), 20);
    await reveal.evaluate((button) => (button as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Enter');
    assert.equal(await page.locator(':focus .markdown p').first().textContent(), 'Message 17');
    await regular.click();
    length = 200; pending = false;
    await native.click();
    const rows = conversation.locator('[data-id]');
    await conversation.locator('[data-id="180"] .step.running').waitFor();
    assert.equal(await rows.count(), 20);
    await conversation.locator('[data-id="190"]').evaluate((row) => {
      const el = row.closest<HTMLElement>('.conversation')!;
      el.style.overflowAnchor = 'none'; // Exercise the app's scroll restoration independently of Chromium's.
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 12;
    });
    const reading = await firstVisible();
    assert.equal(reading.text, 'Message 190');
    readState = 'completed'; revision();
    await conversation.locator('[data-id="180"]').waitFor({ state: 'detached' });
    assert.equal(await rows.count(), 20);
    assert.deepEqual(await firstVisible(), reading);

    replaceGroup = true; revision();
    await conversation.locator('[data-id="replacement-180"]').waitFor();
    assert.equal(await rows.count(), 20);
    assert.deepEqual(await firstVisible(), reading);
    await regular.click();
    replaceGroup = false; readState = 'running';
    await native.click();
    const runningRead = conversation.locator('[data-id="180"]');
    await runningRead.waitFor();
    const rowOffset = (row: typeof runningRead) => row.evaluate((el) =>
      Math.round(el.getBoundingClientRect().top - el.closest('.conversation')!.getBoundingClientRect().top));
    await runningRead.evaluate((row) => {
      const el = row.closest<HTMLElement>('.conversation')!;
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 4;
    });
    const readOffset = await rowOffset(runningRead);
    readState = 'completed'; length += 20; revision();
    await conversation.getByText('Message 219', { exact: true }).waitFor();
    assert.equal(await rows.count(), 21);
    assert.equal(await rowOffset(conversation.locator('[data-id="179"]')), readOffset);
    await regular.click();
    await unrouteWhenDone();
  });
  // Code only hides the conversation, composer included; its draft is still read there.
  const message = page.getByRole('textbox', { name: 'Message', exact: true, includeHidden: true });
  // The session's details open in a card below the title while the pointer rests on it, the ID first and selectable.
  const sessionId = page.locator('.workbench-header .details-card dd').first();
  await sessionId.waitFor({ state: 'attached' });
  assert.equal(await sessionId.isVisible(), false);
  await page.locator('.workbench-header h1').hover();
  await sessionId.waitFor();
  assert.equal(await sessionId.innerText(), nativeId);
  assert.equal(await sessionId.evaluate((element) => getComputedStyle(element).userSelect), 'text');
  assert.ok((await sessionId.boundingBox())!.y > (await page.locator('.workbench-header h1').boundingBox())!.y);
  await page.mouse.move(0, 0);
  await sessionId.waitFor({ state: 'hidden' });
  // The copy button copies the title and the details as labelled lines.
  await page.evaluate(() => { navigator.clipboard.writeText = async (text) => { (window as unknown as { copied: string }).copied = text; }; });
  await page.getByRole('button', { name: 'Copy session details', exact: true }).click();
  await page.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  const copied = (await page.evaluate(() => (window as unknown as { copied: string }).copied)).split('\n');
  assert.equal(copied[0], 'Browser session');
  assert.ok(copied.includes(`Codex session ID: ${nativeId}`), JSON.stringify(copied));
  assert.ok(copied.some((line) => /^Branch: \S/.test(line)) && copied.some((line) => /^Directory: \//.test(line)));
  await page.getByRole('button', { name: 'Copy session details', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
  await t.test('one compact header retains identity and controls through all layouts', async () => {
    const header = page.locator('.workbench-header');
    for (const mode of ['Chat', 'Code only']) {
      await page.getByRole('button', { name: mode, exact: true }).click();
      assert.equal(await page.locator('.main header').count(), 1);
      assert.equal(await header.locator('h1').innerText(), 'Browser session');
      assert.equal(await header.locator('.details-card dd').first().textContent(), nativeId);
      assert.ok(await header.getByRole('button', { name: 'Rename Browser session', exact: true }).isVisible());
      assert.ok(await header.getByRole('button', { name: 'Copy session details', exact: true }).isVisible());
      const control = header.getByRole('button', { name: mode, exact: true });
      const description = ({ Chat: 'Conversation', 'Code only': 'Files + terminal' } as Record<string, string>)[mode];
      assert.equal(await control.getAttribute('title'), description);
      assert.equal(await control.evaluate((element) => document.getElementById(element.getAttribute('aria-describedby')!)!.textContent), description);
      assert.ok((await control.boundingBox())!.height >= 32);
      assert.ok((await header.boundingBox())!.height <= 64);
    }
  });
  // Type in Chat, select code in Code only; Ask agent returns to Chat with both in the composer.
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await message.fill('Explain this code:');
  await page.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home'); await page.keyboard.press('Control+Shift+End');
  await page.getByRole('button', { name: 'Ask agent', exact: true }).click();
  const draft = 'Explain this code:\n\nCode from src/token.ts:1-2\n\n' + code;
  assert.equal(await message.inputValue(), draft);
  assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.ok(await message.isVisible());
  assert.deepEqual(codex.calls.filter((call) => call.method === 'turn/start'), []);
  await t.test('Chat preserves preview and source reading positions across deployment reloads', async () => {
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    await page.locator('.file-tabs').getByRole('button', { name: 'README.md', exact: true }).click();
    for (const mode of ['Preview', 'Source']) {
      await page.getByRole('button', { name: mode, exact: true }).click();
      const scroller = page.locator(mode === 'Preview' ? '.markdown-preview' : '.cm-scroller');
      await scroller.waitFor();
      await scroller.evaluate(async (element) => {
        element.scrollTop = 1000;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
      await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
      await page.locator('.workbench.mode-focus').waitFor();
      await page.waitForTimeout(1100);
      await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'b'.repeat(64) } }), { times: 1 });
      await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
      await page.locator('.details-card dd').first().waitFor({ state: 'attached' });
      assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await message.inputValue(), draft);
      assert.equal(await page.getByRole('button', { name: 'Sessions 2', exact: true }).getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: 'Code only', exact: true }).click();
      assert.equal(await page.getByRole('button', { name: 'Files', exact: true }).getAttribute('aria-pressed'), 'true');
      await scroller.waitFor();
      await page.waitForFunction((selector) => document.querySelector(selector)!.scrollTop >= 990,
        mode === 'Preview' ? '.markdown-preview' : '.cm-scroller');
      await page.getByRole('button', { name: 'Files', exact: true }).click();
    }
    await page.locator('.file-tabs').getByRole('button', { name: 'token.ts', exact: true }).click();
    await shellsAre({ opened: 0, live: 0 });
  });
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.getByRole('button', { name: 'Code only', exact: true }).click();
  assert.equal(await message.inputValue(), draft);
  await page.locator('.cm-content').click(); await page.keyboard.type('never written');
  assert.ok(!(await page.locator('.cm-content').innerText()).includes('never written'));
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search worktree' }).fill('revoked');
  await page.getByRole('combobox', { name: 'Search scope' }).selectOption('text');
  await page.getByRole('button', { name: /src\/token.ts:2/ }).click();
  await page.getByRole('button', { name: 'Find in file', exact: true }).click();
  assert.equal(await page.locator('.cm-search').count(), 1);
  await page.getByRole('separator', { name: 'Sidebar width' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(Math.round((await page.locator('.bar').boundingBox())!.width), 300);
  await t.test('closing a changed Diff tab restores the unchanged file in Code mode', async () => {
    await page.getByRole('textbox', { name: 'Search worktree' }).fill('');
    await page.getByRole('button', { name: /plain.ts/ }).first().click();
    await page.locator('.file-tabs').getByRole('button', { name: 'token.ts', exact: true }).click();
    await page.getByRole('button', { name: 'Diff', exact: true }).click();
    await page.locator('.code-diff').waitFor();
    await page.getByRole('button', { name: 'Close src/token.ts', exact: true }).click();
    await page.locator('.cm-content').waitFor();
    assert.match(await page.locator('.cm-content').innerText(), /unchanged = true/);
    assert.equal(await page.locator('.code-diff').count(), 0);
  });
  await page.getByRole('button', { name: 'Browse fix-x', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search worktree' }).fill('line10 = 10');
  await page.getByRole('button', { name: /long.ts:11/ }).click();
  await page.locator('.cm-content').waitFor();
  await page.locator('.cm-scroller').evaluate((element) => { element.scrollTop = 1200; });
  // A search jump is consumed: later scroll wins when deployment restores this document.
  await page.waitForTimeout(1200);
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: 'a'.repeat(64) } }), { times: 1 });
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
  await page.locator('.cm-content').waitFor();
  assert.match(await page.locator('.code-context').innerText(), /Code:\s*fix-x/);
  assert.equal(await page.locator('.details-card dt').filter({ hasText: /^Branch$/ }).locator('+ dd').textContent(), 'main');
  assert.ok((await page.locator('.code-context').innerText()).includes(fix));
  assert.equal(await message.inputValue(), draft);
  assert.ok(await page.locator('.cm-scroller').evaluate((element) => element.scrollTop) > 1000);
  await shellsAre({ opened: 0, live: 0 });
  // Explicit Terminal opens one stand-in shell in the code pane's worktree, fix-x here; it takes keys and shows output.
  // Collapsing it, layouts and choosing the same worktree again keep it.
  assert.deepEqual(lazyParts, ['code-view']);
  await openTerminal();
  assert.deepEqual(lazyParts, ['code-view', 'terminal']);
  await page.locator('.terminal-box textarea').focus();
  await page.keyboard.type('echo shell-$((20 + 22)) in $PWD\n');
  await page.locator('.terminal-box').getByText(`shell-42 in ${fix}`).waitFor();
  await shellsAre({ opened: 1, live: 1 });
  await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
  await t.test('layout and sidebar navigation stay in sync without disturbing draft or shell', async () => {
    const files = page.getByRole('button', { name: 'Files', exact: true });
    const sessions = page.getByRole('button', { name: 'Sessions 2', exact: true });
    const selectedMode = async (mode: string) => assert.equal(await page.getByRole('button', { name: mode, exact: true }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    assert.equal(await sessions.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Code only', exact: true }).click();
    assert.equal(await files.getAttribute('aria-pressed'), 'true');
    await sessions.click(); await selectedMode('Chat');
    await files.click(); await selectedMode('Code only');
    await sessions.click();
    await page.getByRole('button', { name: 'Browse fix-x', exact: true }).click();
    await selectedMode('Code only');
    assert.equal(await files.getAttribute('aria-pressed'), 'true');
    assert.equal(await message.inputValue(), draft);
    await shellsAre({ opened: 1, live: 1 });
  });
  await t.test("reselecting the session reveals Chat and its worktree, closing the other worktree's shell", async () => {
    await page.getByRole('button', { name: 'Code only', exact: true }).click();
    await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
    await page.locator('.workbench.mode-focus').waitFor();
    assert.equal(await message.inputValue(), draft);
    await shellsAre({ opened: 1, live: 0 });
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    await openTerminal();
    await shellsAre({ opened: 2, live: 1 });
  });
  await t.test('folder picker cancellation and adding a workspace preserve draft and live shell', async () => {
    const chooseFolder = async () => {
      await chooseWorkspace(page, 'Choose a folder…');
      await page.getByRole('dialog', { name: 'Choose a folder', exact: true }).waitFor();
    };
    await chooseFolder(); await page.keyboard.press('Escape');
    assert.equal(await message.inputValue(), draft);
    await shellsAre({ opened: 2, live: 1 });
    await chooseFolder();
    await page.getByRole('textbox', { name: 'Folder path', exact: true }).fill(addedFolder);
    await page.getByRole('button', { name: 'Go', exact: true }).click();
    await page.getByText(addedFolder, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Use this folder', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: /added.txt/ }).waitFor();
    assert.equal(await message.inputValue(), draft);
    // The code pane moved to the added folder, outside git: its shell replaces main's.
    await shellsAre({ opened: 2, live: 0 });
    await openTerminal();
    await page.locator('.terminal-box textarea').focus();
    await page.keyboard.type('pwd\n');
    // Typed ahead of the prompt, the output can share the prompt's line.
    await page.locator('.terminal-box').getByText(addedFolder).waitFor();
    await shellsAre({ opened: 3, live: 1 });
  });
  await t.test('a failed listing leaves local code browsable and its warning visible', async () => {
    // A `claude agents --json` that fails, once the server's last answer is over 5 s old.
    writeFileSync(claudeAgents.list, 'not JSON');
    await page.waitForTimeout(5_100);
    await chooseWorkspace(page, 'Repo');
    await page.locator('.bar-note').filter({ hasText: 'Claude Code could not say which of its conversations are running' }).waitFor();
    // The rows it could read stay listed.
    assert.equal(await page.getByRole('button', { name: 'Sessions 2', exact: true }).count(), 1);
    await page.getByRole('button', { name: /plain.ts/ }).first().click();
    await page.locator('.cm-content').waitFor();
    assert.match(await page.locator('.cm-content').innerText(), /unchanged = true/);
    assert.equal(await message.inputValue(), draft);
    await shellsAre({ opened: 3, live: 0 });
  });
  assert.equal(await message.inputValue(), draft);
  await t.test('combined header keeps rename and shared Stop actions, rejecting late responses', async () => {
    writeFileSync(claudeAgents.list, '[]');
    // Its turn starts again.
    browserSession(root, false);
    const header = page.locator('.workbench-header');
    // The title is the rename control: an unchanged name sends nothing, Escape keeps the old name, Enter saves the new one.
    const renames: string[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/rename')) renames.push(request.url()); });
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).click();
    const field = page.getByRole('textbox', { name: 'Session name', exact: true });
    await field.press('Enter');
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).waitFor();
    assert.deepEqual(renames, []);
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).click();
    await field.fill('Not kept');
    await field.press('Escape');
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).waitFor();
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).click();
    const title = 'A long session title about readable documentation and a compact conversation header';
    await field.fill(title);
    await field.press('Enter');
    await header.getByRole('button', { name: `Rename ${title}`, exact: true }).waitFor();
    await page.locator('.session-row .session').filter({ hasText: title }).waitFor({ state: 'attached' });
    assert.equal(await message.inputValue(), draft);
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.workbench-header .show-bar').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    // A phone shows one row: the sidebar button, the title, Stop and the details toggle.
    const details = header.getByRole('button', { name: 'Session details', exact: true });
    const heading = (await header.locator('h1').boundingBox())!;
    const sidebarButton = (await header.locator('.show-bar').boundingBox())!;
    const stop = (await header.getByRole('button', { name: 'Stop', exact: true }).boundingBox())!;
    for (const box of [sidebarButton, stop, (await details.boundingBox())!])
      assert.ok(Math.abs(box.y + box.height / 2 - heading.y - heading.height / 2) < 8);
    assert.ok(sidebarButton.x + sidebarButton.width <= heading.x);
    assert.ok(heading.x + heading.width <= stop.x);
    assert.ok((await header.boundingBox())!.height <= 50);
    assert.equal(await header.locator('.session-details').isVisible(), false);
    assert.equal(await header.getByRole('button', { name: 'Copy session details', exact: true }).isVisible(), false);
    // Ask agent opened the composer, so a phone still shows the draft rather than its folded button.
    assert.ok(await message.isVisible());
    // The toggle opens the session's details and the layout controls.
    await details.click();
    assert.equal(await header.locator('.details-card dd').first().innerText(), nativeId);
    assert.equal(await header.locator('.details-card dd').first().evaluate((element) => getComputedStyle(element).userSelect), 'text');
    assert.ok(await header.getByRole('button', { name: 'Copy session details', exact: true }).isVisible());
    await header.getByRole('button', { name: /Review changes/ }).waitFor();
    assert.ok((await header.boundingBox())!.height <= 200);
    for (const label of ['Chat', 'Code only', 'Terminal']) {
      const control = header.getByRole('button', { name: label, exact: true });
      assert.ok(await control.isVisible());
      await control.focus();
      assert.ok(await control.evaluate((element) => element === document.activeElement));
    }
    await details.click();
    await page.setViewportSize({ width: 1500, height: 950 });
    // Leaving the field saves too.
    await header.getByRole('button', { name: `Rename ${title}`, exact: true }).click();
    await field.fill('Browser session');
    await header.getByRole('button', { name: 'Chat', exact: true }).focus();
    await header.getByRole('button', { name: 'Rename Browser session', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    const stopDialog = page.getByRole('dialog', { name: 'Stop the current run?' });
    const stopRequests: string[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/stop')) stopRequests.push(request.url()); });
    for (const trigger of [
      () => header.getByRole('button', { name: 'Stop', exact: true }).click(),
      () => page.getByTitle('Stop (Esc)', { exact: true }).click(),
      () => message.press('Escape'),
    ]) {
      await trigger();
      await stopDialog.waitFor();
      assert.ok(await stopDialog.getByRole('button', { name: 'Cancel', exact: true }).evaluate((element) => element === document.activeElement));
      await stopDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await stopDialog.waitFor({ state: 'hidden' });
      assert.deepEqual(stopRequests, []);
      assert.equal(await message.inputValue(), draft);
    }
    await message.press('Escape');
    await stopDialog.waitFor();
    await page.keyboard.press('Escape');
    await stopDialog.waitFor({ state: 'hidden' });
    assert.deepEqual(stopRequests, []);
    const confirmStop = () => stopDialog.getByRole('button', { name: 'Stop run', exact: true }).click();
    codex.answers['thread/loaded/list'] = () => ({ data: [nativeId], nextCursor: null });
    codex.answers['thread/turns/list'] = () => ({ data: [{ id: 'turn-1', status: 'inProgress' }] });
    codex.answers['turn/interrupt'] = () => ({});
    const stopPath = `**/api/conversations/codex/${nativeId}/stop`;
    await page.getByRole('button', { name: 'Code only', exact: true }).click();
    await page.route(stopPath, (route) => route.fulfill({ status: 503, json: { error: 'Synthetic Stop refused' } }), { times: 1 });
    await header.getByRole('button', { name: 'Stop', exact: true }).click();
    await confirmStop();
    await header.getByRole('status').filter({ hasText: 'Synthetic Stop refused' }).waitFor();
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await message.press('Escape');
    await Promise.all([page.waitForResponse(stopPath), confirmStop()]);
    await header.getByText('Synthetic Stop refused', { exact: true }).waitFor({ state: 'hidden' });
    await header.getByRole('button', { name: 'Stop', exact: true }).click();
    await Promise.all([page.waitForResponse(stopPath), confirmStop()]);
    assert.equal(codex.calls.filter((call) => call.method === 'turn/interrupt').length, 2);
    assert.equal(await message.inputValue(), draft);
    await shellsAre({ opened: 3, live: 0 });
    let releaseLate!: () => Promise<void>;
    await page.route(stopPath, (route) => { releaseLate = () => route.fulfill({ status: 503, json: { error: 'Stale Stop response' } }); }, { times: 1 });
    await header.getByRole('button', { name: 'Stop', exact: true }).click();
    await Promise.all([page.waitForRequest(stopPath), confirmStop()]);
    await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
    await page.locator('.session-row .session').filter({ hasText: 'Add a test.' }).click();
    await page.locator('.details-card dd').filter({ hasText: conversationId }).waitFor({ state: 'attached' });
    await Promise.all([page.waitForResponse(stopPath), releaseLate()]);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.getByText('Stale Stop response', { exact: true }).count(), 0);
  });
  // Each conversation gets the shell. It belongs to the worktree, so switching to another conversation in that same
  // worktree keeps it, also in a worktree other than the first, and so does going to +.
  browserSession(fix, true);
  transcript(dir, 'codex', conversationId, lines.map((line, index) => index ? line : { ...line, payload: { ...line.payload, cwd: fix } }), Date.now());
  await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
  await page.locator('.details-card dd').filter({ hasText: nativeId }).waitFor({ state: 'attached' });
  await page.locator('.session-row .session').filter({ hasText: 'Add a test.' }).click();
  await page.locator('.details-card dd').filter({ hasText: conversationId }).waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Code only', exact: true }).click();
  await page.locator('.terminal-dock-bar code').filter({ hasText: 'fix-x' }).waitFor();
  await openTerminal();
  await shellsAre({ opened: 4, live: 1 });
  await page.getByRole('button', { name: 'Sessions 2', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Browser session' }).click();
  await page.locator('.details-card dd').filter({ hasText: nativeId }).waitFor({ state: 'attached' });
  await shellsAre({ opened: 4, live: 1 });
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('textbox', { name: 'Request', exact: true }).waitFor();
  await shellsAre({ opened: 4, live: 1 });
  await t.test('sidebar navigation keeps an unstarted form and its request visible', async () => {
    const request = page.getByRole('textbox', { name: 'Request', exact: true });
    await request.fill('Keep this unstarted request.');
    for (const name of ['Sessions 2', 'Files']) {
      await page.getByRole('button', { name, exact: true }).click();
      assert.ok(await request.isVisible());
      assert.equal(await request.inputValue(), 'Keep this unstarted request.');
      assert.equal(await page.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed'), 'true');
    }
  });
  await t.test('a part of the screen that cannot load, as after a deployment, asks for a reload', async () => {
    const late = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    late.setDefaultTimeout(5_000);
    await late.route(/\/view\/code-view-[A-Z0-9]+\.js$/, (route) => route.fulfill({ status: 404 }));
    await late.goto(`${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    await chooseWorkspace(late, 'Repo');
    await late.getByRole('button', { name: 'Files', exact: true }).click();
    await late.getByRole('button', { name: /README.md/ }).first().click();
    await late.getByRole('button', { name: 'Source', exact: true }).click();
    await late.getByText('This part of the screen could not be loaded. Reload the screen to try again.', { exact: true }).waitFor();
    await late.close();
  });
  assert.deepEqual(failures, []);
});

test('Enter in Relay saves the session name once, after input method composition', async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '88888888-8888-4888-8888-888888888888', lines = codexLines(id);
  lines[0].payload.cwd = join(dir, 'repo');
  transcript(dir, 'codex', id, lines);
  const { page, frame } = await servedFrame(t, app);
  const renames: unknown[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/rename')) renames.push(request.postDataJSON());
  });
  await chooseWorkspace(frame, 'Repo');
  await frame.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await frame.locator('.session-row .session').click();
  await frame.getByRole('button', { name: /^Rename / }).click();
  const field = frame.getByRole('textbox', { name: 'Session name' });
  await field.fill('Composing');
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await field.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  assert.deepEqual(renames, []);
  await field.fill('Ready');
  await field.press('Enter');
  await frame.getByRole('button', { name: 'Rename Ready' }).waitFor();
  assert.deepEqual(renames, [{ title: 'Ready' }]);
});
