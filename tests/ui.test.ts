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
const { oneAtATime, api, lastActive, modelAndEffort, time } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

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
    assert.deepEqual(await api('/api/sessions'), { ok: false, status, body: {} });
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

test('a project at rest was last active by the days of the calendar, then by weeks', () => {
  const now = new Date(2026, 11, 29, 9).getTime(), at = (days: number, hour: number) => new Date(2026, 11, 29 - days, hour).getTime();
  assert.deepEqual([at(1, 23), at(1, 1), at(2, 23), at(13, 9), at(14, 9), at(27, 9)].map((time) => lastActive(time, now)),
    ['yesterday', 'yesterday', '2 days ago', '13 days ago', '2 weeks ago', '3 weeks ago']);
  assert.doesNotMatch(lastActive(Date.now() - 1000), /day/);
});

test('a session’s model and effort have the same values in its details and in one line, and say what is not known', () => {
  const words = (session: object) => { const { known, line, rows } = modelAndEffort(session); return [known, line, rows.map((row: string[]) => row.join(': ')).join(', ')]; };
  const claude = (claudeSettings?: object) => words({ agent: 'claude', model: null, effort: null, claudeSettings });
  const used = (model: string, effort?: string) => ({ lastUsed: { model, effort } });
  // An explicit choice counts, also one made after the latest reply.
  assert.deepEqual(claude({ model: 'opus', effort: 'high' }), [true, 'opus · high effort', 'Model: opus, Thinking effort: high']);
  assert.deepEqual(claude({ model: 'fable', effort: 'high', ...used('claude-opus-5-6', 'medium') }), [true, 'fable · high effort', 'Model: fable, Thinking effort: high']);
  // Default is what the latest reply used, and the details say that it is Default.
  assert.deepEqual(claude({ model: 'opus', effort: 'default', ...used('claude-opus-5-6', 'medium') }), [true, 'opus · medium effort', 'Model: opus, Thinking effort: Default, last used medium']);
  assert.deepEqual(claude({ model: 'opus[1m]', effort: 'default', ...used('claude-opus-5-6', 'medium') })[1], 'opus[1m] · medium effort');
  assert.deepEqual(claude({ model: 'default', effort: 'default', ...used('claude-opus-5-6', 'medium') }),
    [true, 'claude-opus-5-6 · medium effort', 'Model: Default, last used claude-opus-5-6, Thinking effort: Default, last used medium']);
  // The default effort of a model chosen after the latest reply is not what the model before it used.
  assert.deepEqual(claude({ model: 'fable', effort: 'default', ...used('claude-opus-5-6', 'medium') }), [true, 'fable · default effort', 'Model: fable, Thinking effort: Default, last used medium']);
  assert.deepEqual(claude({ model: 'fable', effort: null, ...used('claude-opus-5-6', 'medium') })[1], 'fable · effort unavailable');
  for (const [model, reply, expected] of [['claude-opus-5', 'claude-opus-5-5', 'default'], ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'medium'], ['claude-opus-5-6[1m]', 'claude-opus-5-6', 'medium']])
    assert.equal(claude({ model, effort: 'default', ...used(reply, 'medium') })[1], `${model} · ${expected} effort`);
  // Before a reply, or when it names no effort.
  assert.deepEqual(claude({ model: 'default', effort: 'default' }), [true, 'default model · default effort', 'Model: Default, Thinking effort: Default']);
  assert.deepEqual(claude({ model: 'opus', effort: 'default', ...used('claude-opus-5-6') }), [true, 'opus · default effort', 'Model: opus, Thinking effort: Default']);
  // No saved choice is known.
  assert.deepEqual(claude({ model: null, effort: null, ...used('claude-a', 'low') }), [true, 'claude-a · low effort', 'Last used model: claude-a, Last used thinking effort: low']);
  assert.deepEqual(claude({ model: null, effort: null, ...used('claude-a') }), [true, 'claude-a · effort unavailable', 'Last used model: claude-a, Thinking effort: Unavailable']);
  assert.deepEqual(claude({ model: null, effort: 'high' }), [true, 'model unavailable · high effort', 'Model: Unavailable, Thinking effort: high']);
  assert.deepEqual(claude({ model: null, effort: 'default' }), [true, 'model unavailable · default effort', 'Model: Unavailable, Thinking effort: Default']);
  for (const none of [undefined, { model: null, effort: null }]) assert.deepEqual(claude(none), [false, 'model and effort unavailable', 'Model: Unavailable, Thinking effort: Unavailable']);
  assert.deepEqual(words({ agent: 'codex', model: 'gpt-a', effort: null }), [true, 'gpt-a · effort unavailable', 'Model: gpt-a']);
  assert.deepEqual(words({ agent: 'antigravity', model: 'gemini-a', effort: null }), [true, 'gemini-a', 'Model: gemini-a'], 'its model has no efforts');
  assert.deepEqual(words({ agent: 'opencode', model: 'labs/pro', effort: null })[1], 'labs/pro');
  assert.deepEqual(words({ agent: 'antigravity', model: null, effort: null }), [false, 'model and effort unavailable', '']);
});
