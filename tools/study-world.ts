// The made-up world for Relay's model checks: `node tools/study-world.ts [study.json]`, after `npm run build`. It serves
// this app's own manifest, operations and calls over invented sessions (study-sessions.ts) on the tests' stand-ins, at the
// address in the study file, until it is stopped. Its clock stands still, so that two equal questions get equal answers.
// It never touches a real agent, session or home folder, nor the running app.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock } from 'node:test';
import { serve } from '@hono/node-server';

// One temporary folder for all that the stand-ins make, some of it as they load, so that nothing stays behind.
const temp = mkdtempSync(join(tmpdir(), 'coding-study-'));
process.env.TMPDIR = temp;
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
// From here on, because the imports below take a while. What can be ended in order is ended so once it is there.
let end = (code: number): unknown => process.exit(code);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void end(0));
process.on('uncaughtException', (error) => { console.error(error); process.exit(1); });
const { base } = await import('../tests/fixture.ts'), { studySessions } = await import('./study-sessions.ts');

const PATHS = ['/_relay/manifest', '/_relay/operations', '/_relay/call'];
const stop = (why: string): never => { console.error(why); process.exit(1); };
const file = process.argv[2] ?? fileURLToPath(new URL('study.json', import.meta.url));
const { hostname, port } = new URL(JSON.parse(readFileSync(file, 'utf8')).source.app.serverUrl);
if (hostname !== '127.0.0.1' || !port || port === new URL(base).port) stop('The study file needs a serverUrl on 127.0.0.1 with a port of its own, not the running app’s.');

const cleanup: (() => unknown)[] = [];
let ending: Promise<void> | undefined;
end = (code) => ending ??= (async () => { for (const fn of cleanup.reverse()) await fn(); process.exit(code); })();
// Only `Date` stands still: what waits or gives up after a time does so as ever.
mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 });
try {
  const { app } = await studySessions({ after: (fn) => { cleanup.push(fn); } });
  const server = serve({ hostname, port: Number(port), fetch: (request) => {
    const { pathname } = new URL(request.url);
    return PATHS.includes(pathname) ? app.fetch(new Request(base + pathname, request)) : new Response('Not found', { status: 404 });
  } });
  cleanup.push(() => server.close());
  server.once('error', (error: NodeJS.ErrnoException) => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is taken. Stop what uses it, or change serverUrl in the study file.` : error.message); void end(1); });
  server.once('listening', () => console.log(`The made-up sessions answer at http://${hostname}:${port}. Ctrl+C stops them.`));
} catch (error) {
  console.error(error);
  await end(1);
}
