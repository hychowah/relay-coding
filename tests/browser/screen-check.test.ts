import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseWorkspace, parent } from '../fixture.ts';
import { graphScene } from './graph-scene.ts';

// Relay asks before and after it takes a picture of this screen for its agent. A page stands in for Relay.
// A pending presentation and the refused senders are tested in tests/relay-activity.test.ts.
test('Relay may take a picture of ordinary pages and an open Terminal, not of a password field or a frame it cannot check', { timeout: 90_000 }, async (t) => {
  const s = await graphScene(t, undefined, true), { page } = s;
  writeFileSync(join(s.dir, 'repo', 'sample.html'), '<h1>Welcome</h1>');
  await page.route(`${parent}/screen-check`, (route) => route.fulfill({ contentType: 'text/html', body: `<script>
    window.answers = []; addEventListener('message', ({ data }) => { if (data?.type === 'relay.screenChecked') window.answers.push(data); });</script>
    <iframe style="width:1300px;height:800px" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      src="${s.local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.context().grantPermissions(['local-network-access'], { origin: parent }); // the frame is on this computer
  await page.goto(`${parent}/screen-check`);
  const frame = page.frameLocator('iframe'), body = frame.locator('body');
  const button = (name: string) => frame.getByRole('button', { name, exact: true });
  let asked = 0;
  /** Whether Relay may take a picture now. Exactly one answer comes, with the id of the question. */
  const allowed = async () => {
    const id = `check-${++asked}`;
    await page.evaluate(({ origin, id }) => {
      (window as any).answers = [];
      window.frames[0]!.postMessage({ version: 2, token: 'wrong', type: 'relay.checkScreen', id: 'wrong-token' }, origin);
      window.frames[0]!.postMessage({ version: 2, token: 'test', type: 'relay.checkScreen', id }, origin);
    }, { origin: s.local, id });
    const answers = await (await page.waitForFunction(() => (window as any).answers.length && (window as any).answers)).jsonValue();
    assert.deepEqual(answers, [{ version: 2, token: 'test', type: 'relay.screenChecked', id, allowed: answers[0].allowed }]);
    return answers[0].allowed;
  };

  await chooseWorkspace(frame, 'Repo');
  assert.equal(await allowed(), true, 'Workspace');

  const holds = async (what: string, add: (body: HTMLElement) => void, expected: boolean) => {
    await body.evaluate(add);
    assert.equal(await allowed(), expected, what);
    await body.evaluate((body) => body.querySelector('#probe')!.remove());
    assert.equal(await allowed(), true, `without ${what}`);
  };
  await holds('a password field', (body) => { body.insertAdjacentHTML('beforeend', '<div id="probe"><input type="password"></div>'); }, false);
  await holds('one in a shadow root', (body) => {
    body.insertAdjacentHTML('beforeend', '<div id="probe"></div>');
    body.querySelector('#probe')!.attachShadow({ mode: 'open' }).innerHTML = '<p><input type="password"></p>';
  }, false);
  await holds('a frame that can be read', (body) => { body.insertAdjacentHTML('beforeend', '<iframe id="probe"></iframe>'); }, true);
  await holds('a password field in such a frame', (body) => {
    body.insertAdjacentHTML('beforeend', '<iframe id="probe"></iframe>');
    body.querySelector<HTMLIFrameElement>('#probe')!.contentDocument!.body.innerHTML = '<input type="password">';
  }, false);
  await holds('a frame that cannot be read', (body) => { body.insertAdjacentHTML('beforeend', '<iframe id="probe" sandbox></iframe>'); }, false);
  await holds('an object', (body) => { body.insertAdjacentHTML('beforeend', '<object id="probe"></object>'); }, false);
  await holds('an embed', (body) => { body.insertAdjacentHTML('beforeend', '<embed id="probe">'); }, false);

  await button('Terminal').click();
  const box = frame.locator('.terminal-box');
  await box.locator('textarea').focus();
  await page.keyboard.type('echo open:$PWD\n');
  await box.getByText('open:/').waitFor();
  assert.equal(await allowed(), true, 'the Terminal');

  await frame.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: /^Graph/ }).click();
  await frame.locator('.graph .node', { hasText: 'Speed up the import' }).click();
  await frame.getByRole('group', { name: 'Session view' }).getByRole('button', { name: 'Chat' }).click();
  await frame.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
  assert.equal(await allowed(), true, 'the Graph with a Chat panel');

  await frame.getByRole('dialog').getByRole('button', { name: 'Open in Workspace' }).click();
  await button('Code only').waitFor();
  assert.equal(await allowed(), true, 'a conversation');

  // The app's own sandboxed preview of an HTML file is such a frame.
  await chooseWorkspace(frame, 'Repo');
  await button('Files').click();
  await frame.getByRole('button', { name: /sample\.html/ }).first().click();
  await button('Preview').click();
  await frame.frameLocator('iframe[title="Design preview"]').getByText('Welcome').waitFor();
  assert.equal(await allowed(), false, 'a design preview');
  assert.deepEqual(s.failures, []);
});
