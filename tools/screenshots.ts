// Remakes the README's pictures in docs/images: `node tools/screenshots.ts`. It starts the app on the test stand-ins and
// invented projects (screenshot-scene.ts) in a temporary folder, and never touches a real agent, session or home folder.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContextOptions, Page } from 'playwright';
import { chooseWorkspace, parent } from '../tests/fixture.ts';
import { answerFrom, servedPage } from '../tests/browser/served-page.ts';
import { screenshotScene } from './screenshot-scene.ts';

const out = fileURLToPath(new URL('../docs/images/', import.meta.url)), origin = 'https://coding.example.test';
const cleanup: (() => unknown)[] = [];
const t = { after: (fn: () => unknown) => { cleanup.push(fn); } };
// Weekly usage comes from the agents' own CLIs, which the stand-ins do not report, so the pictures get a canned reading.
const day = 24 * 60 * 60_000, now = Date.now();
const usage = {
  claude: { usedPercent: 34, resetsAt: now + 3 * day },
  codex: { usedPercent: 12, resetsAt: now + 5 * day },
  antigravity: { groups: [{ name: 'Gemini Models', windows: [{ window: 'weekly', usedPercent: 58, resetsAt: now + 2 * day }] }] },
};

try {
  mkdirSync(out, { recursive: true });
  const scene = await screenshotScene(t);
  /** The screen in a browser of its own, as far from this computer's time zone and language as from its folders. */
  const screen = async (options: BrowserContextOptions) => {
    const { page, local } = await servedPage(t, scene.app, { colorScheme: 'dark', deviceScaleFactor: 2, timezoneId: 'UTC', locale: 'en-GB', ...options });
    page.setDefaultTimeout(15_000);
    await page.route(`${origin}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: '' });
      if (pathname === '/api/usage') return route.fulfill({ json: usage });
      await route.fulfill({ response: await answerFrom(local, route) });
    });
    return page;
  };
  const open = async (page: Page) => {
    await page.goto(`${origin}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
    // The sidebar and the conversation's date line show the workspace's folder, which here is a temporary one.
    await page.addStyleTag({ content: '.workspace-name small { visibility: hidden; } .day { display: none; }' });
  };
  const view = (page: Page, name: 'Graph' | 'Workspace') => page.getByRole('group', { name: 'View', exact: true }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  const graph = async (page: Page) => {
    await open(page);
    await page.locator('.show-bar:visible, .view-switch:visible').first().waitFor();
    if (await page.locator('.show-bar').isVisible()) await page.locator('.show-bar').click(); // a phone keeps the switch in its sidebar
    await view(page, 'Graph');
    await page.locator('.graph .node', { hasText: 'Print a page of notes' }).waitFor();
  };
  const shot = async (page: Page, name: string) => {
    await page.waitForTimeout(2_500); // the graph comes to rest
    await page.screenshot({ path: join(out, name) });
  };

  // Wide enough for the graph's second lines. Each height ends where the text does, so that no line is cut.
  const desktop = await screen({ viewport: { width: 1300, height: 620 } });
  const panel = desktop.getByRole('dialog');

  // A session needs another project, beside a question and a session that stopped.
  const phone = await screen({ viewport: { width: 390, height: 920 }, isMobile: true, hasTouch: true });
  await graph(phone);
  await phone.getByRole('button', { name: /^You, |waiting for you/ }).first().click();
  await shot(phone, 'waiting.png');

  await scene.askedTrailApi();
  await graph(desktop);
  await shot(desktop, 'graph.png');
  await desktop.setViewportSize({ width: 1300, height: 705 });
  await desktop.locator('.graph .node', { hasText: 'Show when a hut is open' }).click();
  await panel.getByRole('button', { name: /^Part of a shared feature/ }).click();
  await shot(desktop, 'shared-feature.png');

  await desktop.keyboard.press('Escape');
  await view(desktop, 'Workspace');
  await desktop.setViewportSize({ width: 1300, height: 800 });
  await chooseWorkspace(desktop, 'trail-map');
  await desktop.getByRole('button', { name: /^Sessions/ }).click();
  await desktop.locator('.session-row .session').filter({ hasText: 'Keep map tiles offline' }).click();
  await desktop.locator('.conversation').getByText('42 tests').first().waitFor();
  await shot(desktop, 'workspace.png');
  await desktop.getByRole('button', { name: 'Code only', exact: true }).click();
  await desktop.locator('.folder-entry', { hasText: 'src' }).click();
  await desktop.locator('.file-entry', { hasText: 'tiles.ts' }).click();
  await desktop.locator('.cm-content').getByText('removeTiles').waitFor();
  await shot(desktop, 'code.png');

  await graph(phone);
  await shot(phone, 'phone.png');
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
process.exit(0);
