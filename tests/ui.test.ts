import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';

// Exercise the screen helpers with the same local library names as build.ts and no reload checkpoint.
const bundle = await build({
  entryPoints: ['src/view/ui.js'], bundle: true, write: false, format: 'esm',
  define: { 'history.state': 'null' },
  plugins: [{ name: 'screen-libraries', setup(plugin) {
    plugin.onResolve({ filter: /^\.\/(preact|markdown-it)\.js$/ }, ({ path }) => ({
      path: resolve('node_modules', path === './preact.js' ? 'htm/preact/standalone.module.js' : 'markdown-it/index.mjs'),
    }));
  } }],
});
const { oneAtATime, api, time } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('a queued read runs even if the previous load throws', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  let calls = 0;
  const read = oneAtATime(() => {
    if (++calls === 1) throw new Error('failed read');
  });
  const first = read();
  assert.equal(read(), first);
  await first;
  assert.equal(calls, 2);
  assert.equal(errors.mock.callCount(), 1);
  await read();
  assert.equal(calls, 3);
});

test('a non-JSON GET is a failed response even with HTTP 200, distinct from a network failure', async (t) => {
  for (const status of [200, 421, 500]) {
    const request = t.mock.method(globalThis, 'fetch', async () => new Response('Unexpected response', { status }));
    assert.deepEqual(await api('/api/sessions'), { ok: false, body: {} });
    request.mock.restore();
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
  assert.equal((await api('/api/sessions')).unanswered, true);
});

test('a message time carries its date, and its year only outside the current year', () => {
  const at = new Date(2026, 11, 3, 11, 35).getTime();
  const shown = time(at, new Date(2026, 11, 17).getTime());
  assert.equal(shown, new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  assert.match(shown, /\b3\b/);
  assert.doesNotMatch(shown, /2026/);
  assert.match(time(at, new Date(2027, 0, 2).getTime()), /2026/);
});
