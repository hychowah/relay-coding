import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, claudeAgents, claudeLines, gitTarget, parent, setup, standInDaemon, transcript } from '../fixture.ts';
import { servedPage } from './served-page.ts';

test('An attached picture can be drawn on and noted, and the marked-up PNG is what is sent', { timeout: 30_000 }, async (t) => {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = '44444444-4444-4444-8444-444444444444', short = id.slice(0, 8);
  transcript(dir, 'claude', id, claudeLines.map((line) => ({ ...line, cwd: join(dir, 'repo') })));
  const config = join(dir, 'claude');
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: short, sessionId: id, pid: process.pid, status: 'busy' }]));
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });

  const { page, local } = await servedPage(t, app, { viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(5_000);
  const origin = 'https://coding.example.test', path = `/api/conversations/claude/${id}/messages`;
  const submitted: { files: { filename: string; mimeType: string; content: string }[] }[] = [];
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === path) submitted.push(route.request().postDataJSON());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await chooseWorkspace(page, 'Repo');
  await page.getByRole('button', { name: 'Sessions 1', exact: true }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Login fix' }).click();
  const message = page.getByRole('textbox', { name: 'Message' }), tray = page.locator('.attachment-tray');

  // A 200 by 120 grey screenshot, pasted, and a text file, which has nothing to annotate.
  await message.evaluate(async (element) => {
    const canvas = new OffscreenCanvas(200, 120), context = canvas.getContext('2d')!;
    context.fillStyle = '#808080';
    context.fillRect(0, 0, 200, 120);
    const transfer = new DataTransfer();
    transfer.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'shot.png', { type: 'image/png' }));
    transfer.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  await tray.getByText('notes.txt').waitFor();
  await tray.getByRole('button', { name: 'Annotate shot.png' }).waitFor();
  assert.equal(await tray.getByRole('button', { name: 'Annotate notes.txt' }).count(), 0);

  const editor = page.getByRole('dialog', { name: 'Annotate shot.png' }), area = editor.locator('canvas');
  const open = async () => {
    await tray.getByRole('button', { name: /^Annotate shot/ }).click();
    await editor.or(page.getByRole('dialog', { name: 'Annotate shot-annotated.png' })).waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLElement>('.annotate-sheet')?.style.width);
  };
  // Cancel leaves the picture as it was.
  await open();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['shot.png', 'notes.txt']);

  // A red line across the middle, then a blue note near the top left.
  await open();
  const box = (await area.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 5 });
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await editor.getByRole('button', { name: 'Text' }).click();
  await editor.getByRole('button', { name: 'Blue' }).click();
  await page.mouse.click(box.x + box.width * 0.05, box.y + box.height * 0.05);
  await editor.getByRole('textbox', { name: 'Note' }).fill('Fix');
  await editor.getByRole('button', { name: 'Done' }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.deepEqual(await tray.locator('.attached-name').allTextContents(), ['shot-annotated.png', 'notes.txt']);

  // Opening it again shows the marks over the original: two undos give back the plain picture, Cancel keeps the marks.
  const reopened = page.getByRole('dialog', { name: 'Annotate shot-annotated.png' });
  await open();
  const undo = reopened.getByRole('button', { name: 'Undo' });
  await undo.click();
  await undo.click();
  assert.equal(await undo.isDisabled(), true);
  await reopened.getByRole('button', { name: 'Cancel' }).click();
  await reopened.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: 'Queue', exact: true }).click();
  await tray.waitFor({ state: 'hidden' });
  const [sent] = submitted;
  assert.deepEqual(sent.files.map((file) => [file.filename, file.mimeType]), [['shot-annotated.png', 'image/png'], ['notes.txt', 'text/plain']]);
  // The sent PNG keeps the picture's size, has the red line through its middle and the blue note at its top left,
  // and is grey elsewhere.
  const pixels = await page.evaluate(async (content) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(content), (char) => char.charCodeAt(0))], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const at = (x: number, y: number) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
    return { size: [bitmap.width, bitmap.height], line: at(100, 60), note: at(12, 8), plain: at(100, 110) };
  }, sent.files[0].content);
  assert.deepEqual(pixels.size, [200, 120]);
  assert.deepEqual(pixels.line, [0xe5, 0x48, 0x4d]);
  assert.deepEqual(pixels.note, [0x3b, 0x82, 0xf6]);
  assert.deepEqual(pixels.plain, [0x80, 0x80, 0x80]);
});
