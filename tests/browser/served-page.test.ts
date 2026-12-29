import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';
import { answerFrom, servedPage } from './served-page.ts';

test('a GET that meets a closing connection is sent again, and a POST never', { timeout: 30_000 }, async (t) => {
  const { page } = await servedPage(t, { fetch: () => new Response('') }), seen: string[] = [], used = new Set<Socket>();
  let resets = 0;
  // Answers the first request on a connection and keeps it, then resets it as the next one arrives, while `resets` lasts.
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (used.has(request.socket) && resets) { resets--; return void request.socket.resetAndDestroy(); }
    used.add(request.socket);
    response.end('answered');
  });
  t.after(() => server.close());
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, failed: string[] = [];
  await page.route('https://scene.example.test/**', async (route) => {
    const answer = await answerFrom(local, route).catch((error: Error) => error);
    if (!(answer instanceof Error)) return route.fulfill({ response: answer });
    failed.push(answer.message);
    await route.abort();
  });
  await page.goto('https://scene.example.test/first');
  const ask = (method: string) => page.evaluate((method) => fetch('/next?a=1', { method }).then((response) => response.text(), () => 'failed'), method);
  resets = 1;
  assert.deepEqual([await ask('GET'), resets], ['answered', 0]);
  resets = 1;
  assert.deepEqual([await ask('POST'), resets], ['failed', 0]);
  assert.deepEqual(seen.filter((one) => one.includes('/next')), ['GET /next?a=1', 'GET /next?a=1', 'POST /next?a=1']);
  assert.match(failed.join(), /ECONNRESET/);
});
