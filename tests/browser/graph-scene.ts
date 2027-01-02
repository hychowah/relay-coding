import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { Undelivered, delivered, openLog, postStatus, record, type Address } from '../../packages/coding-mailbox/src/message-log.ts';
import { askUser } from '../../packages/coding-mailbox/src/user-questions.ts';
import { chooseWorkspace, claudeAgents, gitTarget, parent, said, setup, standInDaemon, transcript } from '../fixture.ts';
import type { Target } from '../../src/config.ts';
import { quietText } from '../../src/quiet-sessions.ts';
import { answerFrom, servedPage } from './served-page.ts';

const minute = 60_000;
export const ORIGIN = 'https://coding.example.test';
export const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
export const overlay = (page: Page) => page.getByRole('dialog');
export const tab = (page: Page, name: string) => page.getByRole('group', { name: 'Session view' }).getByRole('button', { name });
/** The header's button for the hidden workspaces, and on a phone also for the hours. */
export const settings = (page: Page) => page.locator('.shown-workspaces-label');
/** The open decision with `text` in it, opened from its line if another is open. Every list of the panel has one open. */
export async function decide(page: Page, text: string) {
  const card = overlay(page).locator('.waiting-card').filter({ hasText: text }), row = overlay(page).locator('.decision-lines button').filter({ hasText: text });
  await card.or(row).first().waitFor();
  if (!await card.count()) await row.first().click();
  await card.waitFor();
  return card;
}
/** Waits until what the user pressed is no longer held, so it was sent and answered. */
export const wentOut = (page: Page) => page.locator('.held-note:not(.failed)').first().waitFor({ state: 'detached', timeout: 20_000 });
export const closed = (page: Page) => overlay(page).waitFor({ state: 'detached' });
export const message = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });

/**
 * The screen over three synthetic projects: Repo, a configured workspace, with an orchestrator, a session that asks
 * the user, one that waits for its orchestrator, one that went quiet and about which its orchestrator gave no answer, one that works and one merged; Ledger, whose
 * orchestrator owes Repo's a reply; and Atlas, with no orchestrator. Its mailbox and agents are stand-ins.
 * `direct` opens the listener itself, for a test that needs a stream, such as a terminal's output. `awayFor`: the user
 * was last here that many minutes ago, at the session called `at`. `agents`: those that Repo's workspace offers.
 * `quiet`: the sessions the app has asked Repo's orchestrator about, or `project`'s, `ago` minutes ago, half an hour after they went quiet; with `asked` false nobody was there to ask.
 */
export async function graphScene(t: TestContext, options: BrowserContextOptions = { viewport: { width: 1440, height: 900 } }, direct = false, { awayFor, at, agents: offered = ['claude'], quiet = {} }: { awayFor?: number; at?: string; agents?: Target['agents']; quiet?: { project?: string; titles?: string[]; ago?: number; asked?: boolean } } = {}) {
  // One id per title: the app keeps Claude Code's list for 5 s, also from the scene before this one.
  const idOf = (title: string) => {
    const hash = createHash('sha256').update(title).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  const app = await setup(t, (dir) => {
    if (awayFor) {
      mkdirSync(join(dir, 'data'), { recursive: true });
      writeFileSync(join(dir, 'data', 'visits.json'), JSON.stringify({ seenAt: Date.now() - awayFor * minute, ...(at ? { last: { conversation: { agent: 'claude', id: idOf(at) }, was: 'working' } } : {}) }));
    }
    const { project = join(dir, 'repo'), titles = ['Clean up the date helpers'], ago = 150, asked = true } = quiet, named = titles.map((title) => `claude:${idOf(title)}`), sent = Date.now() - ago * minute;
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'quiet-sessions.json'), JSON.stringify({ from: 1, projects: { [project]: { named: Object.fromEntries(named.map((side) => [side, sent])),
      question: { id: randomUUID(), at: sent, ...(asked ? { asked: quietText(named.map((key) => ({ key, since: sent - 30 * minute }))) } : {}), sessions: named } } } }));
    return [{ ...gitTarget(dir), agents: offered }];
  }), { dir } = app;
  const repo = join(dir, 'repo'), linked = join(dir, 'repo-fix-x'), config = join(dir, 'claude');
  const db = openLog(join(dir, 'mailbox'));
  t.after(() => db.close());
  const agents: object[] = [];
  const session = (title: string, folder: string, age: number, run?: 'busy' | 'idle' | 'asks', reply = 'The parser reads the new format.') => {
    const id = idOf(title);
    transcript(dir, 'claude', id, [{ type: 'ai-title', aiTitle: title, sessionId: 'x' }, said('u1', 1, 'user', 'Look at this.'),
      said('a1', 2, 'assistant', [{ type: 'text', text: reply }])].map((line) => ({ ...line, ...('timestamp' in line ? { timestamp: new Date(Date.now() - age * minute).toISOString() } : {}), cwd: folder })), Date.now() - age * minute);
    if (run) agents.push({ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid, cwd: folder, status: run === 'busy' ? 'busy' : 'idle', state: { busy: 'working', idle: 'done', asks: 'blocked' }[run] });
    writeFileSync(claudeAgents.list, JSON.stringify(agents));
    return `claude:${id}` as Address;
  };
  const role = (project: string, side: Address) => {
    db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(project, side);
    return side;
  };
  const say = async (from: Address, to: Address, kind: any, body: string, failure?: string) => {
    const id = randomUUID();
    record(db, { id, from, to, kind, body });
    await delivered(db, id, async () => { if (failure) throw new Undelivered('failed', failure); return {}; }).catch(() => {});
  };
  const lead = role(repo, session('Repo orchestrator', repo, 3, 'busy'));
  const asks = session('Read the new export format', linked, 6, 'idle'), waits = session('Show totals per month', linked, 9, 'idle');
  const stopped = session('Clean up the date helpers', linked, 185), works = session('Speed up the import', linked, 1, 'busy'), merged = session('Fix the time zone', linked, 40);
  const ledger = '/srv/example/ledger', other = role(ledger, session('Ledger orchestrator', ledger, 2, 'busy'));
  const ledgerWorks = session('Publish the export schema', `${ledger}/.claude/worktrees/schema`, 2, 'busy'), undelivered = session('Retire the old endpoint', `${ledger}/.claude/worktrees/old`, 30, 'busy');
  const atlas = session('Draw the coast lines', '/srv/example/atlas', 4, 'busy');
  for (const side of [asks, waits, stopped, works, merged]) await say(lead, side, 'brief', 'Build this change as the plan says.');
  await say(waits, lead, 'hand-back', 'Branch totals, one commit. Totals show per month.');
  await say(lead, merged, 'merged', 'Merged at 1a2b3c4.');
  await say(lead, other, 'request', 'Repo needs the export schema published before its import can change.');
  await say(other, ledgerWorks, 'brief', 'Publish the schema.');
  await say(undelivered, other, 'question', 'May the endpoint go this week?', 'The session could not be reached.');
  postStatus(db, lead, { purpose: 'Orchestrates Repo', now: 'Reviewing the totals', reviewing: [waits] });
  postStatus(db, asks, { purpose: 'Repo reads the export format that Ledger publishes.', done: ['Read both formats'], now: 'Waiting for the choice', next: ['Write the reader', 'Test it'], decided: ['Old files stay readable'] });
  postStatus(db, waits, { purpose: 'Totals per month on the first page.', done: ['Built the totals', 'Handed it back'] });
  postStatus(db, stopped, { purpose: 'One place for date helpers.', done: ['Found the copies'], next: ['Move the callers', 'Delete the copies'] });
  postStatus(db, works, { purpose: 'The import takes minutes.', now: 'Measuring the import', next: ['Fix the slow step'] });
  postStatus(db, ledgerWorks, { purpose: 'Other projects read the schema.', now: 'Writing the schema' });
  db.prepare('UPDATE session_messages SET sent_at = sent_at - ? WHERE recipient = ?').run(185 * minute, stopped);
  db.prepare('UPDATE session_statuses SET updated_at = updated_at - ? WHERE session = ?').run(185 * minute, stopped);
  app.askAboutQuiet();
  const question = askUser(db, asks, { question: 'Should a file without a version count as the old format?', choices: ['Yes, as the old format', 'No, refuse it'] });
  t.after(() => writeFileSync(claudeAgents.list, '[]'));
  mkdirSync(join(config, 'daemon'), { recursive: true });
  writeFileSync(join(config, 'daemon', 'control.key'), 'synthetic-control-key');
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: 'reply' });

  const { page, local } = await servedPage(t, app.app, options);
  page.setDefaultTimeout(5_000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
    await route.fulfill({ response: await answerFrom(local, route) });
  });
  return { ...app, page, local, failures, db, daemon, question, session, say, sides: { lead, asks, waits, stopped, works, merged, other, ledgerWorks, undelivered, atlas },
    open: () => page.goto(`${direct ? local : ORIGIN}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`),
    /** Opens the screen in Workspace, on a phone in its first workspace, then the graph. */
    async openGraph() {
      await this.open();
      if (options.isMobile) await page.locator('.show-bar').click();
      else await chooseWorkspace(page, 'Repo');
      await this.show('Graph');
      await page.locator('.graph-canvas').waitFor();
    },
    show: (view: 'Graph' | 'Workspace') => page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: new RegExp(`^${view}`) }).click(),
    node: (title: string) => page.locator('.graph .node', { hasText: title }) };
}

/** Adds workspaces to a scene: each a folder with or without Git, with a session of `age` minutes ago if given, which for `led` holds the role. */
export async function addWorkspaces(s: Awaited<ReturnType<typeof graphScene>>, ...all: [name: string, kind: 'led' | 'free' | 'folder', age?: number][]) {
  const keys = new Map<string, string>();
  for (const [name, kind, age] of all) {
    const folder = join(s.dir, 'work', name);
    mkdirSync(folder, { recursive: true });
    if (kind !== 'folder') execFileSync('git', ['init', '-q', '-b', 'main', folder]);
    const added = await s.post('/api/workspaces', { folder });
    if (added.status !== 200) throw new Error(`${name}: ${await added.text()}`);
    if (age !== undefined) {
      const side = s.session(kind === 'led' ? `${name} lead` : `Work on ${name}`, folder, age);
      if (kind === 'led') s.db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)').run(folder, side);
    }
    keys.set(name, folder);
  }
  return keys;
}
