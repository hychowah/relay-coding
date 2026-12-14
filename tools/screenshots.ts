// Remakes docs/images/desktop.png and phone.png: `node tools/screenshots.ts`. It starts the app on the test stand-ins and
// synthetic data (tests/fixture.ts) in a temporary folder, and never touches a real agent, session or home folder.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import { agyStep, antigravityStore, chooseWorkspace, claudeAgents, codexItem, said, setup, transcript } from '../tests/fixture.ts';
import { servedPage } from '../tests/browser/served-page.ts';

const out = fileURLToPath(new URL('../docs/images/', import.meta.url));
const cleanup: (() => unknown)[] = [];
const t = { after: (fn: () => unknown) => { cleanup.push(fn); } };
const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const agyTime = (minutesAgo: number) => iso(minutesAgo).replace(/\.\d+Z$/, 'Z');

const claudeId = '11111111-1111-4111-8111-111111111111', claudeOther = '22222222-2222-4222-8222-222222222222';
const codexId = '33333333-3333-4333-8333-333333333333', agyId = '44444444-4444-4444-8444-444444444444';

// A small git repository for the workspace, with a branch, in the temporary folder.
let repo = '';
const { app, dir } = await setup(t, (dir) => {
  repo = join(dir, 'notes-app');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# Notes app\n');
  git('add', '.');
  git('-c', 'user.name=Example', '-c', 'user.email=example@example.test', 'commit', '-q', '-m', 'Start');
  return [{ id: 'notes-app', name: 'Notes app', description: 'Synthetic repository.', directory: repo, agents: ['claude', 'codex', 'antigravity'], permissionMode: 'acceptEdits' }];
});
const at = (line: Record<string, any>, minutesAgo: number) => ({ ...line, timestamp: iso(minutesAgo) });

// Claude Code: a small feature request, a tool step and a Markdown reply.
const reply = [
  'Done. Notes can now be pinned to the top of the list:',
  '',
  '- `pinned` is a new optional field on `Note`, saved with the note.',
  '- `sortNotes` puts pinned notes first and keeps the newest-first order inside each group.',
  '- A pin button on each row calls `togglePin`.',
  '',
  'The new test in `src/notes.test.ts` passes, and so does the rest of the suite (**14 tests**).',
].join('\n');
transcript(dir, 'claude', claudeId, [
  { type: 'ai-title', aiTitle: 'Pin notes to the top', sessionId: 'x' },
  at(said('u1', 0, 'user', 'Let me pin a note so it stays at the top of the list. Add a test too.'), 12),
  at(said('a1', 0, 'assistant', [{ type: 'text', text: 'I will start with how the list is sorted.' },
    { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'src/notes.ts' } }]), 11),
  at(said('r1', 0, 'user', [{ type: 'tool_result', tool_use_id: 'c1', content: 'export function sortNotes(notes: Note[]) { ... }' }]), 11),
  at(said('a2', 0, 'assistant', [{ type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'npm test' } }]), 9),
  at(said('r2', 0, 'user', [{ type: 'tool_result', tool_use_id: 'c2', content: '# tests 14\n# pass 14\n# fail 0' }]), 8),
  at(said('a3', 0, 'assistant', [{ type: 'text', text: reply }]), 7),
].map((line) => ({ ...line, cwd: repo })), now - 7 * 60_000);
transcript(dir, 'claude', claudeOther, [
  { type: 'ai-title', aiTitle: 'Fix the date format in exports', sessionId: 'x' },
  at(said('u1', 0, 'user', 'Exported notes show the date in US format. Use ISO dates.'), 95),
  at(said('a1', 0, 'assistant', [{ type: 'text', text: 'Exports now use ISO dates.' }]), 90),
].map((line) => ({ ...line, cwd: repo })), now - 90 * 60_000);
writeFileSync(claudeAgents.list, JSON.stringify([{ kind: 'background', id: claudeId.slice(0, 8), sessionId: claudeId, pid: process.pid, status: 'idle', state: 'done' }]));

// The saved model and effort of the Claude Code job, as the header shows them (a Claude Code version whose format was read).
mkdirSync(join(dir, 'claude', 'jobs', claudeId.slice(0, 8)), { recursive: true });
writeFileSync(join(dir, 'claude', 'jobs', claudeId.slice(0, 8), 'state.json'),
  JSON.stringify({ sessionId: claudeId, template: 'bg', respawnFlags: ['--model', 'opus', '--effort', 'high'] }));

// Codex
transcript(dir, 'codex', codexId, [
  { timestamp: iso(40), type: 'session_meta', payload: { id: codexId, cwd: repo, timestamp: iso(40), source: 'cli' } },
  { timestamp: iso(40), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
  { timestamp: iso(40), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add search to the notes list.' }] } },
  at(codexItem(2, 'UserMessage', 'Add search to the notes list.'), 40),
  at(codexItem(3, 'AgentMessage', 'Search is in: the list filters as you type.'), 36),
], now - 36 * 60_000);

// Antigravity
const agy = antigravityStore(join(dir, 'antigravity'));
agy.conversation(agyId, { title: 'Dark theme for the notes page', preview: 'Add a dark theme.', modified: now - 3 * 60 * 60_000, workspace: repo });
agy.steps(agyId, [
  { ...agyStep(0, 1, 'USER_INPUT', { content: '<USER_REQUEST>\nAdd a dark theme.\n</USER_REQUEST>' }), created_at: agyTime(185) },
  { ...agyStep(1, 2, 'PLANNER_RESPONSE', { model: 'gemini-model', content: 'The page now follows the system theme.' }), created_at: agyTime(180) },
], now - 3 * 60 * 60_000);

const shot = async (page: Page, name: string) => { await page.screenshot({ path: join(out, name) }); };
const origin = 'https://coding.example.test';
// Weekly usage comes from the agents' own CLIs, which the stand-ins do not report, so the pictures get a canned reading.
const day = 24 * 60 * 60_000;
const usage = {
  claude: { usedPercent: 34, resetsAt: now + 3 * day },
  codex: { usedPercent: 12, resetsAt: now + 5 * day },
  antigravity: { groups: [{ name: 'Gemini Models', windows: [{ window: 'weekly', usedPercent: 58, resetsAt: now + 2 * day }] }] },
};
const open = async (page: Page, local: string) => {
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (url.pathname === '/api/usage') return route.fulfill({ json: usage });
    await route.fulfill({ response: await route.fetch({ url: local + url.pathname + url.search }) });
  });
  await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent('https://relay.test')}`);
};

// The sidebar and the conversation's date line show the workspace's folder, which here is a temporary one; the pictures leave them out.
const hideFolder = (page: Page) => page.addStyleTag({ content: '.workspace-name small { visibility: hidden; } .day { display: none; }' });
const openConversation = async (page: Page, local: string) => {
  await open(page, local);
  await hideFolder(page);
  await chooseWorkspace(page, 'Notes app');
  await page.getByRole('button', { name: /^Sessions/ }).click();
  await page.locator('.session-row .session').filter({ hasText: 'Pin notes to the top' }).click();
  await page.locator('.conversation').getByText('14 tests', { exact: false }).waitFor();
};

try {
  mkdirSync(out, { recursive: true });
  const desktop = await servedPage(t, app, { viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  await openConversation(desktop.page, desktop.local);
  await desktop.page.getByRole('button', { name: 'Chat', exact: true }).click();
  await desktop.page.waitForTimeout(800);
  await shot(desktop.page, 'desktop.png');
  const phone = await servedPage(t, app, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  await open(phone.page, phone.local);
  await hideFolder(phone.page);
  await phone.page.locator('.show-bar').click();
  await chooseWorkspace(phone.page, 'Notes app');
  await phone.page.locator('.show-bar').click();
  await phone.page.getByRole('button', { name: /^Sessions/ }).click();
  await phone.page.locator('.session-row .session').filter({ hasText: 'Pin notes to the top' }).click();
  await phone.page.locator('.conversation').getByText('14 tests', { exact: false }).waitFor();
  await phone.page.waitForTimeout(800);
  await shot(phone.page, 'phone.png');
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
process.exit(0);
