import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileBytes, localFiles } from '../src/code-browser.ts';
import { claudeAgents, gitTarget, setup } from './fixture.ts';

const route = (root: string, what: string, params = {}, target = 'repo') => `/api/workspaces/${target}/browser/${what}?` + new URLSearchParams({ worktree: root, ...params });

test('code browsing and both search scopes read one selected worktree without any agent calls', async (t) => {
  const { request, dir, codex } = await setup(t, (dir) => [gitTarget(dir)]);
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
  assert.deepEqual(codex.calls, []);
  assert.deepEqual(claudeAgents.ran(), []);
  writeFileSync(join(root, 'src', 'auth.ts'), 'changed externally');
  assert.equal((await (await request(route(root, 'text', { path: 'src/auth.ts' }))).json()).text, 'changed externally');
  rmSync(join(root, 'src', 'auth.ts'));
  assert.equal((await request(route(root, 'text', { path: 'src/auth.ts' }))).status, 404);
});

test('browser rejects other roots, traversal, Git metadata, links and cross-origin reads', async (t) => {
  const { request, dir, codex } = await setup(t, (dir) => [gitTarget(dir)]);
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
  assert.deepEqual(codex.calls, []);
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

test('only working HTML previews can read up to 8 MiB on this computer', async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), path = 'large.HTM';
  const read = (path: string) => request(route(root, 'text', { path, preview: '1' }));
  const full = '<h1>Document</h1>'.padEnd(8 * 1024 * 1024);
  writeFileSync(join(root, path), full);
  const preview = await (await read(path)).json();
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.text.length, full.length);
  assert.match((await (await request(route(root, 'text', { path }))).json()).unavailable, /512 KiB/);
  assert.deepEqual((await (await request(route(root, 'search', { mode: 'text', q: 'Document' }))).json()).results, []);
  writeFileSync(join(root, path), full + 'x');
  assert.match((await (await read(path)).json()).unavailable, /8 MiB/);
  for (const invalid of ['large.txt', '.design/.versions/1.html', '../page.html'])
    assert.equal((await read(invalid)).status, 400);
  mkdirSync(join(root, '.design'));
  writeFileSync(join(root, '.design', 'ok.html'), 'OK');
  const invalidTab = await (await request(route(root, 'designs', { watch: 'bad\\name.html' }))).json();
  assert.deepEqual(invalidTab.files, ['.design/ok.html']);
  assert.deepEqual(Object.keys(invalidTab.revisions), invalidTab.files);
  symlinkSync(path, join(root, 'link.html'));
  assert.equal((await read('link.html')).status, 404);
});

test('an added non-git folder can be browsed and searched without a session', async (t) => {
  const { request, post, dir } = await setup(t);
  const root = join(dir, 'plain'); mkdirSync(root);
  writeFileSync(join(root, 'hello.txt'), 'hello from a plain folder');
  const { workspace } = await (await post('/api/workspaces', { folder: root })).json();
  assert.equal((await (await request(route(root, 'text', { path: 'hello.txt' }, workspace.id))).json()).text, 'hello from a plain folder');
  assert.equal((await (await request(route(root, 'search', { q: 'hello', mode: 'text' }, workspace.id))).json()).results.length, 1);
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

test('Claude daemon keys are excluded by configured path and hard-link identity from text, search and diffs', async (t) => {
  const { request, dir, codex } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), config = join(root, 'local-claude');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => { process.env.CLAUDE_CONFIG_DIR = previous; });
  mkdirSync(join(config, 'daemon'), { recursive: true });
  const key = 'synthetic-browser-daemon-key';
  const keyFile = 'local-claude/daemon/control.key';
  writeFileSync(join(root, keyFile), key);
  linkSync(join(root, keyFile), join(root, 'linked-key.txt'));
  linkSync(join(root, keyFile), join(root, 'hidden.html'));
  const watched = await (await request(route(root, 'designs', { watch: 'hidden.html' }))).json();
  assert.equal(watched.revisions?.['hidden.html'], undefined);
  const diff = (file: string) => request('/api/workspaces/repo/worktrees/file?' + new URLSearchParams({ worktree: root, file }));
  claudeAgents.ran();
  for (const path of [keyFile, 'linked-key.txt']) {
    const body = await (await request(route(root, 'text', { path }))).json();
    assert.equal(body.text, undefined); assert.ok(body.unavailable);
    const response = await diff(path);
    assert.equal(response.status, 403); assert.ok(!(await response.text()).includes(key));
  }
  assert.deepEqual((await (await request(route(root, 'search', { mode: 'text', q: key }))).json()).results, []);
  // A deleted tracked key has no current inode: the configured path must still block its HEAD diff.
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args]);
  git('add', keyFile); git('commit', '-q', '-m', 'Synthetic credential fixture');
  rmSync(join(root, keyFile));
  const deleted = await diff(keyFile);
  assert.equal(deleted.status, 403); assert.ok(!(await deleted.text()).includes(key));
  assert.deepEqual(codex.calls, []);
  assert.deepEqual(claudeAgents.ran(), []);
});

test('a missing Claude daemon key leaves ordinary directory, text, search and diff reads usable', async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo');
  // setup points CLAUDE_CONFIG_DIR to an absent synthetic directory.
  writeFileSync(join(root, 'ordinary.txt'), 'ordinary code');
  assert.equal((await request(route(root, 'directory'))).status, 200);
  assert.equal((await (await request(route(root, 'text', { path: 'ordinary.txt' }))).json()).text, 'ordinary code');
  assert.equal((await (await request(route(root, 'search', { mode: 'text', q: 'ordinary' }))).json()).results.length, 1);
  const diff = await request('/api/workspaces/repo/worktrees/file?' + new URLSearchParams({ worktree: root, file: 'ordinary.txt' }));
  assert.equal(diff.status, 200);
  assert.match(JSON.stringify(await diff.json()), /ordinary code/);
});

test('a deleted daemon key stays excluded when its configured directory uses a symlink', async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), config = join(root, 'local-claude'), alias = join(dir, 'config-alias');
  mkdirSync(join(config, 'daemon'), { recursive: true }); symlinkSync(config, alias);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = alias;
  t.after(() => { process.env.CLAUDE_CONFIG_DIR = previous; });
  const file = 'local-claude/daemon/control.key';
  writeFileSync(join(root, file), 'synthetic-deleted-alias-key');
  execFileSync('git', ['-C', root, 'add', file]);
  execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Synthetic aliased key']);
  rmSync(join(config, 'daemon'), { recursive: true });
  const response = await request('/api/workspaces/repo/worktrees/file?' + new URLSearchParams({ worktree: root, file }));
  assert.equal(response.status, 403); assert.doesNotMatch(await response.text(), /synthetic-deleted-alias-key/);
});

test('a file or folder swapped between the check and the read is refused', async (t) => {
  const { dir } = await setup(t, (dir) => [gitTarget(dir)]), root = realpathSync(join(dir, 'repo')), files = localFiles(() => []);
  mkdirSync(join(root, 'notes'));
  mkdirSync(join(root, 'other'));
  writeFileSync(join(root, 'notes', 'a.txt'), 'shown');
  writeFileSync(join(root, 'other', 'a.txt'), 'secret');
  assert.equal(String(await fileBytes(files, root, 'notes/a.txt', 100)), 'shown');
  assert.equal(await fileBytes(files, root, 'notes/a.txt', 4), 'too large');
  const swapped = (swap: () => void) => fileBytes({ ...files, read: (...given) => { swap(); return files.read(...given); } }, root, 'notes/a.txt', 100);
  await assert.rejects(swapped(() => { rmSync(join(root, 'notes', 'a.txt')); symlinkSync('../other/a.txt', join(root, 'notes', 'a.txt')); }), /unavailable or is a symbolic link/);
  rmSync(join(root, 'notes', 'a.txt'));
  writeFileSync(join(root, 'notes', 'a.txt'), 'shown');
  await assert.rejects(swapped(() => { renameSync(join(root, 'notes'), join(root, 'before')); symlinkSync('other', join(root, 'notes')); }), /unavailable or is a symbolic link/);
});
