// The line of a session's panel that says which model and thinking effort it runs with. The agents are stand-ins: Claude
// Code's saved jobs, Codex's rollouts and agy's store are synthetic.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyLines, antigravityStore, codexLines, said, transcript } from '../fixture.ts';
import { PHONE, graphScene, overlay, tab } from './graph-scene.ts';

const LONG = 'gemini-experimental-long-context-preview-with-custom-tools-1000000-tokens';

for (const [size, options, prefix] of [['a computer', undefined, 'c1'], ['a narrow phone', { ...PHONE, viewport: { width: 320, height: 700 } }, 'f1']] as const)
  test(`on ${size} a session's panel says its model and thinking effort on Summary and Chat, for each agent and when they are not known`, { timeout: 90_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, repo = join(s.dir, 'repo'), now = new Date().toISOString();
    const claude = (title: string, flags?: string[], model?: string, effort?: string) => {
      const named = `${title} on ${size}`, id = s.session(named, repo, 1).slice('claude:'.length);
      if (model) transcript(s.dir, 'claude', id, [{ type: 'ai-title', aiTitle: named, sessionId: 'x' }, said('u1', 1, 'user', 'Look at this.'),
        said('a1', 2, 'assistant', [], { effort, message: { role: 'assistant', model, content: [{ type: 'text', text: 'Done.' }] } })].map((line) => ({ ...line, ...('timestamp' in line ? { timestamp: now } : {}), cwd: repo })));
      if (flags) {
        const job = join(s.dir, 'claude', 'jobs', id.slice(0, 8));
        mkdirSync(job, { recursive: true });
        writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: id, template: 'bg', respawnFlags: flags }));
      }
      return `claude/${id}`;
    };
    const uuid = (n: number) => `${prefix}000000-0000-4000-8000-00000000000${n}`;
    const codex = (n: number, context: object) => {
      transcript(s.dir, 'codex', uuid(n), [...codexLines(uuid(n)), { type: 'turn_context', payload: { ...context, approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_policy: { type: 'workspace-write' } } }]
        .map((line: any) => ({ ...line, timestamp: now, payload: line.type === 'session_meta' ? { ...line.payload, cwd: repo, timestamp: now } : line.payload })));
      return `codex/${uuid(n)}`;
    };
    const store = antigravityStore(join(s.dir, 'antigravity'));
    const antigravity = (n: number) => {
      store.conversation(uuid(n), { title: `Agy ${n}`, workspace: repo });
      store.steps(uuid(n), agyLines().map((step) => ({ ...step, created_at: now })));
      return `antigravity/${uuid(n)}`;
    };
    const chosen = antigravity(4);
    const cases: [conversation: string, line: string, known: boolean][] = [
      ...(process.platform === 'linux' ? [[claude('Saved choice', ['--model', 'opus', '--effort', 'high']), 'opus · high effort', true], // the saved choice is read only there
        [claude('Saved defaults', []), 'default model · default effort', true],
        [claude('Saved model', ['--model', 'opus'], 'claude-opus-5-6', 'medium'), 'opus · medium effort', true]] as [string, string, boolean][] : []),
      [claude('Last used', undefined, 'claude-sonnet-4-6', 'low'), 'claude-sonnet-4-6 · low effort', true],
      [claude('No effort', undefined, 'claude-sonnet-4-6'), 'claude-sonnet-4-6 · effort unavailable', true],
      [claude('Nothing known'), 'model and effort unavailable', false],
      [codex(1, { model: 'gpt-5-codex', effort: 'low' }), 'gpt-5-codex · low effort', true],
      [codex(2, { model: 'gpt-5-codex' }), 'gpt-5-codex · effort unavailable', true],
      [antigravity(3), 'model and effort unavailable', false],
      [chosen, 'gemini-3.7-flash · medium effort', true],
    ];
    await s.request('/api/choices/antigravity'); // waits for agy's list
    for (const change of [{ model: 'gemini-3.7-flash' }, { effort: 'medium' }]) assert.equal((await s.post(`/api/conversations/${chosen}/settings`, change)).status, 200);
    for (const [conversation] of cases) await s.say(s.sides.lead, conversation.replace('/', ':') as typeof s.sides.lead, 'brief', 'Build this.');

    await s.openGraph();
    const line = overlay(page).locator('.runs-with');
    for (const [conversation, expected, known] of cases) {
      const title = (await (await s.request(`/api/conversations/${conversation}`)).json()).session.title;
      await page.locator(`.graph .node[data-place="${conversation.replace('/', ':')}"]`).evaluate((node: HTMLElement) => node.click());
      await overlay(page).getByRole('heading', { name: title }).waitFor();
      for (const name of ['Summary', 'Chat']) {
        await tab(page, name).click();
        await line.getByText(expected, { exact: true }).waitFor();
        assert.equal(await line.evaluate((one) => one.classList.contains('unknown')), !known, expected);
      }
      await tab(page, 'Summary').click();
    }

    // A name longer than the panel goes on under itself, and stays inside.
    await page.route(`**/api/conversations/${chosen}`, async (route) => {
      const body = await (await s.request(`/api/conversations/${chosen}`)).json();
      await route.fulfill({ json: { ...body, session: { ...body.session, model: LONG } } });
    });
    await s.node('Draw the coast lines').evaluate((node: HTMLElement) => node.click());
    await overlay(page).getByRole('heading', { name: 'Draw the coast lines' }).waitFor();
    await s.node('Agy 4').evaluate((node: HTMLElement) => node.click());
    await line.getByText(`${LONG} · medium effort`, { exact: true }).waitFor();
    assert.ok(await line.evaluate((one) => {
      const panel = one.closest('.overlay')!, { left, right } = one.getBoundingClientRect(), edge = panel.getBoundingClientRect();
      return left >= edge.left && right <= edge.right && one.scrollWidth <= one.clientWidth && panel.scrollWidth <= panel.clientWidth;
    }));
    assert.deepEqual(s.failures, []);
  });
