import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAgents, gitTarget, setup } from './fixture.ts';

const route = (root: string, what: string, params = {}, target = 'repo') => `/api/workspaces/${target}/browser/${what}?` + new URLSearchParams({ worktree: root, ...params });

test('code browsing and both search scopes read one selected worktree without any agent calls', async (t) => {
  const { request, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo-fix-x');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'auth.ts'), 'export const token = "<script>not HTML</script>";\nTOKEN();\n');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  writeFileSync(join(root, 'ignored.txt'), 'token hidden from search');
  claudeAgents.ran();
  const list = await (await request(route(root, 'directory'))).json();
  assert.ok(list.entries.some((entry: any) => entry.name === 'src' && entry.kind === 'directory'));
  assert.ok(!list.entries.some((entry: any) => entry.name === '.git'));
  const file = await (await request(route(root, 'text', { path: 'src/auth.ts' }))).json();
  assert.equal(file.text, 'export const token = "<script>not HTML</script>";\nTOKEN();\n');
  assert.equal((await request(route(join(dir, 'repo'), 'text', { path: 'src/auth.ts' }))).status, 404);
  const names = await (await request(route(root, 'search', { mode: 'names', q: 'AUTH' }))).json();
  assert.deepEqual(names.results, [{ file: 'src/auth.ts' }]);
  const text = await (await request(route(root, 'search', { mode: 'text', q: 'token' }))).json();
  assert.deepEqual(text.results.map((match: any) => [match.file, match.line]), [['src/auth.ts', 1], ['src/auth.ts', 2]]);
  assert.equal(text.truncated, false);
  // Ignored files remain explicitly browsable, but do not enter the worktree search universe.
  assert.match((await (await request(route(root, 'text', { path: 'ignored.txt' }))).json()).text, /token/);
  assert.equal(hapi.calls.length, 0);
  assert.deepEqual(claudeAgents.ran(), []);
  writeFileSync(join(root, 'src', 'auth.ts'), 'changed externally');
  assert.equal((await (await request(route(root, 'text', { path: 'src/auth.ts' }))).json()).text, 'changed externally');
  rmSync(join(root, 'src', 'auth.ts'));
  assert.equal((await request(route(root, 'text', { path: 'src/auth.ts' }))).status, 404);
});

test('browser rejects other roots, traversal, Git metadata, links and cross-origin reads', async (t) => {
  const { request, dir, hapi } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  writeFileSync(join(dir, 'secret.txt'), 'outside-secret');
  symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(dir, join(root, 'linked-directory'));
  symlinkSync(join(root, '.git'), join(root, 'metadata'));
  for (const path of ['../secret.txt', join(dir, 'secret.txt'), '.git/config', 'src/../../secret.txt', 'a//b', './a', 'a\\b', '\0'])
    assert.equal((await request(route(root, 'text', { path }))).status, 400);
  for (const path of ['link.txt', 'linked-directory/secret.txt', 'metadata/config']) {
    const reply = await request(route(root, 'text', { path }));
    assert.equal(reply.status, 404); assert.doesNotMatch(await reply.text(), /outside-secret/);
  }
  assert.equal((await request(route(root, 'directory', { path: 'linked-directory' }))).status, 404);
  assert.equal((await request(route(dir, 'directory'))).status, 400);
  assert.equal((await request(route(root, 'directory', {}, 'missing'))).status, 404);
  for (const site of ['cross-site', 'same-site', 'none']) assert.equal((await request(route(root, 'directory'), { headers: { 'Sec-Fetch-Site': site } })).status, 403);
  const found = await (await request(route(root, 'search', { q: 'outside-secret', mode: 'text' }))).json();
  assert.deepEqual(found.results, []);
  assert.equal(hapi.calls.length, 0);
  // A removed worktree fails a fresh membership check even if the screen retains its old selection.
  const fix = join(dir, 'repo-fix-x');
  execFileSync('git', ['-C', root, 'worktree', 'remove', fix]);
  assert.equal((await request(route(fix, 'directory'))).status, 400);
});

test('large and binary files are placeholders; search validates queries and reports bounded results', async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  writeFileSync(join(root, 'binary'), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, 'invalid'), Buffer.from([255, 254, 123]));
  writeFileSync(join(root, 'large'), 'x'.repeat(512 * 1024 + 1));
  for (const file of ['binary', 'invalid', 'large']) {
    const result = await (await request(route(root, 'text', { path: file }))).json();
    assert.equal(result.text, undefined); assert.ok(result.unavailable);
  }
  writeFileSync(join(root, 'many'), 'match\n'.repeat(250));
  const result = await (await request(route(root, 'search', { q: 'match', mode: 'text' }))).json();
  assert.equal(result.results.length, 200); assert.equal(result.truncated, true);
  for (const q of ['', ' ', 'x'.repeat(201), 'a\nb']) assert.equal((await request(route(root, 'search', { q, mode: 'text' }))).status, 400);
  assert.equal((await request(route(root, 'search', { q: 'x', mode: 'regex' }))).status, 400);
});

test('an added non-git folder can be browsed and searched without a session', async (t) => {
  const { request, post, dir } = await setup(t);
  const root = join(dir, 'plain'); mkdirSync(root);
  writeFileSync(join(root, 'hello.txt'), 'hello from a plain folder');
  const { workspace } = await (await post('/api/workspaces', { folder: root })).json();
  assert.equal((await (await request(route(root, 'text', { path: 'hello.txt' }, workspace.id))).json()).text, 'hello from a plain folder');
  assert.equal((await (await request(route(root, 'search', { q: 'hello', mode: 'text' }, workspace.id))).json()).results.length, 1);
});

test('the hapi settings file and hard links to it never enter code text or search results', async (t) => {
  const { request, dir, settingsFile } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  linkSync(settingsFile, join(root, 'config.json'));
  const file = await (await request(route(root, 'text', { path: 'config.json' }))).json();
  assert.equal(file.text, undefined);
  assert.ok(file.unavailable);
  const diff = await request('/api/workspaces/repo/worktrees/file?' + new URLSearchParams({ worktree: root, file: 'config.json' }));
  assert.equal(diff.status, 403);
  const matches = await (await request(route(root, 'search', { mode: 'text', q: 'synthetic' }))).json();
  assert.deepEqual(matches.results, []);
});

test('replacing an added root with a symlink cannot authorize its new destination', async (t) => {
  const { request, post, dir } = await setup(t);
  const root = join(dir, 'plain'), outside = join(dir, 'outside'); mkdirSync(root); mkdirSync(outside);
  writeFileSync(join(outside, 'private.txt'), 'outside-secret');
  const { workspace } = await (await post('/api/workspaces', { folder: root })).json();
  renameSync(root, join(dir, 'previous')); symlinkSync(outside, root);
  for (const [what, params] of [['directory', {}], ['text', { path: 'private.txt' }], ['search', { mode: 'text', q: 'outside-secret' }]] as const) {
    const response = await request(route(root, what, params, workspace.id));
    assert.equal(response.status, 404); assert.doesNotMatch(await response.text(), /outside-secret/);
  }
});
