import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';

const ACTIVITY_ID = /^[a-z][a-z0-9._-]{0,63}$/;
const PHASES = new Set(['started', 'succeeded', 'failed']);

// Load src/view/bridge.js in Node with a stand-in for ./refresh.js so the default suite exercises the v2 bridge directly.
async function loadBridge() {
  const result = await build({
    entryPoints: ['src/view/bridge.js'],
    bundle: true,
    write: false,
    format: 'esm',
    plugins: [{
      name: 'stub-refresh',
      setup(plugin) {
        plugin.onResolve({ filter: /^\.\/refresh\.js$/ }, () => ({ path: 'refresh', namespace: 'stub' }));
        plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const holdReload = () => () => {};', loader: 'js' }));
      },
    }],
  });
  const source = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

function assertValidActivity(message: Record<string, unknown>, expectedToken: string) {
  assert.equal(message.version, 2);
  assert.equal(message.token, expectedToken);
  assert.equal(message.type, 'relay.activity');
  assert.equal('context' in message, false);
  assert.ok(JSON.stringify(message).length <= 1024);
  assert.equal(typeof message.name, 'string');
  assert.match(message.name as string, ACTIVITY_ID);
  assert.ok(PHASES.has(message.phase as string), `unexpected phase: ${String(message.phase)}`);
  if ('target' in message) {
    assert.equal(typeof message.target, 'string');
    assert.match(message.target as string, ACTIVITY_ID);
  }
  if ('code' in message) {
    assert.equal(message.phase, 'failed');
    assert.equal(typeof message.code, 'string');
    assert.match(message.code as string, ACTIVITY_ID);
  }
}

test('bridge activity follows authenticated relay.recording without sending context', async (t) => {
  const { connectBridge, recordActivity, agentTarget } = await loadBridge();
  const listeners = new Map<string, Set<(event: unknown) => unknown>>();
  const sent: Array<{ data: Record<string, unknown>; origin: string }> = [];
  const parentWindow = {
    postMessage(data: Record<string, unknown>, origin: string) { sent.push({ data, origin }); },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    parent: parentWindow,
    addEventListener(type: string, fn: (event: unknown) => unknown) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => unknown) {
      listeners.get(type)?.delete(fn);
    },
  };
  t.after(() => { (globalThis as { window?: unknown }).window = prevWindow; });

  const dispatch = async (data: Record<string, unknown>, overrides: { origin?: string; source?: unknown } = {}) => {
    const event = { source: parentWindow, origin: 'https://relay.test', data, ...overrides };
    for (const fn of [...(listeners.get('message') ?? [])]) await fn(event);
  };

  // Safe no-op before any bridge is connected.
  recordActivity('workspace.select', { phase: 'succeeded', target: 'workspace' });
  assert.equal(sent.length, 0);

  const bridge = connectBridge({
    token: 'tok-1',
    parentOrigin: 'https://relay.test',
    getContext: () => ({ viewId: 'home', state: { targetId: 'notes' } }),
    present: async (intent: { viewId: string }) => ({ viewId: intent.viewId }),
  });
  t.after(() => bridge.dispose());

  // Initial relay.ready was sent; recording starts disabled.
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.type, 'relay.ready');
  recordActivity('workspace.select', { phase: 'succeeded', target: 'workspace' });
  assert.equal(sent.length, 1);

  // Unauthenticated relay.recording messages are ignored.
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.recording', recording: true }, { origin: 'https://other.test' });
  await dispatch({ version: 2, token: 'wrong', type: 'relay.recording', recording: true });
  await dispatch({ version: 1, token: 'tok-1', type: 'relay.recording', recording: true });
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.recording', recording: true }, { source: {} });
  recordActivity('workspace.select', { phase: 'succeeded', target: 'workspace' });
  assert.equal(sent.length, 1);

  // Authenticated enable allows recording; undefined fields are omitted and envelope fields cannot be overwritten.
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.recording', recording: true });
  recordActivity('conversation.open', { phase: 'succeeded', target: agentTarget('claude') });
  recordActivity('conversation.open', { phase: 'succeeded', target: agentTarget('unknown-agent') });
  bridge.recordActivity('message.send', { phase: 'failed', target: 'codex', code: 'send-failed', type: 'relay.context', version: 1, token: 'forged' });
  // A key beyond phase, target and code never reaches the note.
  recordActivity('file.open', { phase: 'succeeded', path: '/x' } as never);
  assert.deepEqual(sent.pop()!.data, { version: 2, token: 'tok-1', type: 'relay.activity', name: 'file.open', phase: 'succeeded' });
  assert.equal(sent.length, 4);
  assert.equal(sent[1].origin, 'https://relay.test');
  assertValidActivity(sent[1].data, 'tok-1');
  assert.deepEqual(sent[1].data, { version: 2, token: 'tok-1', type: 'relay.activity', name: 'conversation.open', phase: 'succeeded', target: 'claude' });
  assertValidActivity(sent[2].data, 'tok-1');
  assert.deepEqual(sent[2].data, { version: 2, token: 'tok-1', type: 'relay.activity', name: 'conversation.open', phase: 'succeeded' });
  assertValidActivity(sent[3].data, 'tok-1');
  assert.deepEqual(sent[3].data, { version: 2, token: 'tok-1', type: 'relay.activity', name: 'message.send', phase: 'failed', target: 'codex', code: 'send-failed' });

  // Unsupported explanation on relay.present emits a failed view.present note without touching recording state.
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.present', commandId: 'c1', expectedGeneration: 0,
    intent: { viewId: 'home', explanation: 'Not supported' } });
  const explanationActivity = sent.find((entry) => entry.data.type === 'relay.activity' && entry.data.name === 'view.present');
  assert.ok(explanationActivity);
  assertValidActivity(explanationActivity.data, 'tok-1');
  assert.equal(explanationActivity.data.code, 'explanation-unsupported');

  // Disabling recording stops further activity messages.
  const countBeforeStop = sent.length;
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.recording', recording: false });
  recordActivity('layout.select', { phase: 'succeeded', target: 'code' });
  assert.equal(sent.length, countBeforeStop);

  // Disposing stops emitting even if recording was re-enabled.
  await dispatch({ version: 2, token: 'tok-1', type: 'relay.recording', recording: true });
  bridge.dispose();
  recordActivity('layout.select', { phase: 'succeeded', target: 'code' });
  assert.equal(sent.length, countBeforeStop);
});

test('the bridge drops a note whose fields are not fixed identifiers, and never throws into its caller', async (t) => {
  const { connectBridge, recordActivity } = await loadBridge();
  const listeners = new Map<string, Set<(event: unknown) => unknown>>();
  const sent: Array<Record<string, unknown>> = [];
  let refuse = false;
  const parentWindow = {
    postMessage(data: Record<string, unknown>) {
      if (refuse) throw new Error('DataCloneError');
      sent.push(data);
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    parent: parentWindow,
    addEventListener(type: string, fn: (event: unknown) => unknown) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => unknown) { listeners.get(type)?.delete(fn); },
  };
  const bridge = connectBridge({ token: 'tok', parentOrigin: 'https://relay.test', getContext: () => ({ viewId: 'home' }),
    present: async (intent: { viewId: string }) => ({ viewId: intent.viewId }) });
  t.after(() => bridge.dispose());
  t.after(() => { (globalThis as { window?: unknown }).window = prevWindow; });
  for (const fn of listeners.get('message')!) {
    await fn({ source: parentWindow, origin: 'https://relay.test', data: { version: 2, token: 'tok', type: 'relay.recording', recording: true } });
  }
  sent.length = 0;

  // A runtime value that is not an identifier (a function, an object, a path, a long string) drops the note.
  const odd = [Object.prototype.constructor, ({}).toString, Object.prototype, { a: 1 }, '/home/user/x', 'Upper', 'x'.repeat(65), 7];
  for (const value of odd) {
    assert.equal(recordActivity('file.open', { phase: 'succeeded', target: value }), false);
    assert.equal(recordActivity('file.open', { phase: 'failed', code: value }), false);
    assert.equal(recordActivity(value as string, { phase: 'succeeded' }), false);
  }
  assert.equal(recordActivity('file.open', { phase: 'bogus' }), false);
  assert.deepEqual(sent, []);

  // A post that throws drops the note instead of throwing into the handler.
  refuse = true;
  assert.doesNotThrow(() => assert.equal(recordActivity('file.open', { phase: 'succeeded', target: 'code' }), false));
  refuse = false;
  assert.equal(recordActivity('file.open', { phase: 'succeeded', target: 'code' }), true);
  assert.equal(sent.length, 1);
});

test('recordActivity reports whether a note was posted, so a failure that began before recording is reported once recording is on', async (t) => {
  const { connectBridge, recordActivity } = await loadBridge();
  const listeners = new Set<(event: unknown) => unknown>();
  const sent: Array<Record<string, unknown>> = [];
  const parentWindow = { postMessage(data: Record<string, unknown>) { sent.push(data); } };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    parent: parentWindow,
    addEventListener(type: string, fn: (event: unknown) => unknown) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type: string, fn: (event: unknown) => unknown) { if (type === 'message') listeners.delete(fn); },
  };
  // The same once-per-streak rule the screen's loaders use (src/view/main.js, src/view/bar.js).
  let failed = false;
  const fail = () => { if (!failed) failed = recordActivity('usage.load', { phase: 'failed', code: 'load-failed' }); };

  fail(); // before any bridge exists
  const bridge = connectBridge({ token: 'tok', parentOrigin: 'https://relay.test', getContext: () => ({ viewId: 'home' }),
    present: async (intent: { viewId: string }) => ({ viewId: intent.viewId }) });
  t.after(() => bridge.dispose());
  t.after(() => { (globalThis as { window?: unknown }).window = prevWindow; });
  fail(); // bridge connected, recording off
  assert.equal(failed, false);
  assert.equal(sent.filter((note) => note.type === 'relay.activity').length, 0);
  for (const fn of listeners) {
    await fn({ source: parentWindow, origin: 'https://relay.test', data: { version: 2, token: 'tok', type: 'relay.recording', recording: true } });
  }
  fail(); // the same streak, first failure seen while recording
  fail(); // not repeated
  const notes = sent.filter((note) => note.type === 'relay.activity');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].name, 'usage.load');
  assert.equal(failed, true);
});

test('every static recordActivity call in src/view uses valid identifier constants', () => {
  const viewDir = join(process.cwd(), 'src/view');
  const files = readdirSync(viewDir).filter((name) => name.endsWith('.js') && name !== 'bridge.js');
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(join(viewDir, file), 'utf8');
    for (const match of text.matchAll(/recordActivity\(\s*'([^']+)'\s*,\s*\{([^}]*)\}/g)) {
      checked++;
      const [, name, body] = match;
      assert.match(name, ACTIVITY_ID, `${file}: invalid activity name ${name}`);
      const phase = body.match(/phase:\s*'([^']+)'/)?.[1];
      assert.ok(phase && PHASES.has(phase), `${file}: invalid phase in ${match[0]}`);
      for (const codeMatch of body.matchAll(/code:\s*(?:'([^']+)'|[^,}]*?'([^']+)'[^,}]*)/g)) {
        assert.equal(phase, 'failed', `${file}: code used with non-failed phase in ${match[0]}`);
        if (codeMatch[1]) assert.match(codeMatch[1], ACTIVITY_ID, `${file}: invalid code ${codeMatch[1]}`);
      }
      for (const literal of body.matchAll(/'([^']+)'/g)) {
        assert.match(literal[1], ACTIVITY_ID, `${file}: invalid identifier literal '${literal[1]}' in ${match[0]}`);
      }
    }
  }
  assert.ok(checked >= 30, `expected instrumented recordActivity calls across src/view, found ${checked}`);
});

test('the bridge answers relay.checkScreen only to its own parent, and with no while a presentation is pending', async (t) => {
  const { connectBridge } = await loadBridge();
  const page = globalThis as { window?: unknown; document?: unknown }, before = { window: page.window, document: page.document };
  t.after(() => { Object.assign(page, before); });
  let receive!: (event: unknown) => unknown;
  const sent: Array<{ data: Record<string, unknown>; origin: string }> = [];
  const parentWindow = { postMessage(data: Record<string, unknown>, origin: string) { sent.push({ data, origin }); } };
  page.window = { parent: parentWindow, removeEventListener() {},
    addEventListener(type: string, fn: (event: unknown) => unknown) { if (type === 'message') receive = fn; } };
  // An empty page. What on a page refuses the picture is tested in a browser (tests/browser/screen-check.test.ts).
  page.document = { querySelector: () => null, querySelectorAll: () => [] };
  let settle!: () => void;
  const bridge = connectBridge({ token: 'tok', parentOrigin: 'https://relay.test', getContext: () => ({ viewId: 'home' }),
    present: (intent: { viewId: string }) => new Promise((done) => { settle = () => done({ viewId: intent.viewId }); }) });
  const send = (data: Record<string, unknown>, from: { origin?: string; source?: unknown } = {}) =>
    receive({ source: parentWindow, origin: 'https://relay.test', data: { version: 2, token: 'tok', ...data }, ...from });
  const answer = (id: string, allowed: boolean) => ({ origin: 'https://relay.test', data: { version: 2, token: 'tok', type: 'relay.screenChecked', id, allowed } });
  const check = { type: 'relay.checkScreen', id: 'refused' };
  sent.length = 0;

  await send({ ...check, token: 'wrong' });
  await send({ ...check, version: 1 });
  await send(check, { origin: 'https://other.test' });
  await send(check, { source: {} });
  assert.equal(sent.length, 0);

  await send({ ...check, id: 'before' });
  assert.deepEqual(sent.splice(0), [answer('before', true)]);
  const presented = send({ type: 'relay.present', commandId: 'c1', expectedGeneration: 0, intent: { viewId: 'home' } });
  await send({ ...check, id: 'during' });
  assert.deepEqual(sent.splice(0), [answer('during', false)]);
  settle();
  await presented;
  assert.deepEqual(sent.splice(0).map(({ data }) => data.type), ['relay.presented']);
  await send({ ...check, id: 'after' });
  assert.deepEqual(sent.splice(0), [answer('after', true)]);

  bridge.dispose();
  await send(check);
  assert.equal(sent.length, 0);
});
