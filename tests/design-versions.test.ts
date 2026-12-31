import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { localHost } from '../src/workspace-host.ts';
import { addVersion, saveLocalVersion } from '../src/design-versions.ts';
import { gitTarget, setup } from './fixture.ts';

test('designs keep immutable, branching versions through restart in the worktree without committing or overwriting the source', async (t) => {
  const { post, request, restart, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const url = '/api/workspaces/repo/designs?worktree=' + encodeURIComponent(join(dir, 'repo')), file = 'mockups/page.html';
  const save = async (parent: number | null, title: string) => {
    const response = await post(url, { file, parent, title, source: `<h1>${title}</h1>` });
    assert.equal(response.status, 201);
    return (await response.json()).version;
  };
  const first = await save(null, 'Original');
  const a = await save(first.id, 'Blue');
  const b = await save(first.id, 'Green');
  const c = await save(a.id, 'Blue 🌏');
  restart();
  const tree = url + '&file=' + encodeURIComponent(file);
  assert.deepEqual(await (await request(url)).json(), { designs: [{ file, count: 4, latest: c.id }], writable: true });
  assert.deepEqual(await (await request(tree)).json(), { versions: [first, a, b, c], writable: true });
  assert.deepEqual([first.parent, a.parent, b.parent, c.parent], [null, first.id, first.id, a.id]);
  for (const { id, title } of [first, a, b, c])
    assert.deepEqual(await (await request(tree + '&version=' + id)).json(), { source: `<h1>${title}</h1>` });
  const root = join(dir, 'repo');
  assert.equal(existsSync(join(root, file)), false);
  assert.equal(readFileSync(join(root, '.design', '.versions', first.id + '.html'), 'utf8'), '<h1>Original</h1>');
  assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }), '?? .design/\n');
  assert.equal(execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '1');
});

test('version reads and parents stay in one workspace and design, with bounded JSON writes', async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const endpoint = '/api/workspaces/repo/designs?worktree=';
  const url = endpoint + encodeURIComponent(join(dir, 'repo')), other = endpoint + encodeURIComponent(join(dir, 'repo-fix-x'));
  const entry = { file: 'index.htm', title: 'First', source: '<p>ok</p>', parent: null };
  const { version } = await (await post(url, entry)).json();
  const child = { ...entry, parent: version.id };
  assert.equal((await post(url, entry)).status, 409);
  assert.equal((await post(other, child)).status, 409);
  assert.equal((await post(url, { ...child, file: 'other.html' })).status, 409);
  assert.equal((await request(other + '&file=index.htm&version=' + version.id)).status, 404);
  assert.deepEqual(await (await request(other)).json(), { designs: [], writable: true });
  assert.equal((await request(url + '&file=other.html&version=' + version.id)).status, 404);
  assert.equal((await request(url + '&version=1')).status, 400);
  assert.equal((await request(url + '&file=index.htm&version=1e2')).status, 400);
  for (const fields of [{ title: ' ' }, { title: '\ud800' }, { file: '\ud800x.html' }, { title: 'a'.repeat(101) }, { source: '' }, { source: 'a\0b' },
    { parent: '1' }, { parent: 1.2 }, { file: '../x.html' }, { file: '.git/x.html' }, { file: 'file.ts' }])
    assert.equal((await post(url, { ...child, ...fields })).status, 400);
  assert.equal((await post(url, child, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(url, child, { 'Content-Type': 'text/plain' })).status, 403);
  assert.equal((await post(url, { ...child, source: 'x'.repeat(512 * 1024) })).status, 201);
  assert.equal((await post(url, { ...child, source: 'é'.repeat(256 * 1024 + 1) })).status, 413);
});

test('design discovery includes ignored nested files and refuses links and unchecked worktrees', async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), tree = encodeURIComponent(root);
  const read = '/api/workspaces/repo/browser/designs?worktree=' + tree;
  const save = '/api/workspaces/repo/designs?worktree=';
  const entry = { file: 'test.html', title: 'First', source: '<p>test</p>', parent: null };
  const designs = join(root, '.design'), outside = join(dir, 'outside');
  mkdirSync(outside);
  assert.equal((await post(save + encodeURIComponent(outside), entry)).status, 400);
  assert.equal(existsSync(designs), false);
  assert.deepEqual(await (await request(read)).json(), { files: [], truncated: false });
  assert.equal(existsSync(designs), false);
  writeFileSync(join(root, '.gitignore'), '.design/\n');
  mkdirSync(join(designs, 'nested'), { recursive: true });
  writeFileSync(join(designs, 'x.HTML'), '<p>Hello</p>');
  writeFileSync(join(designs, 'nested', 'page.htm'), '<p>Nested</p>');
  symlinkSync(outside, join(designs, '.versions'));
  symlinkSync(outside, join(designs, 'linked-folder'));
  symlinkSync(join(designs, 'x.HTML'), join(designs, 'link.html'));
  const listing = await (await request(read)).json();
  assert.deepEqual(listing.files, ['.design/x.HTML', '.design/nested/page.htm']);
  assert.equal(listing.truncated, false);
  assert.deepEqual(Object.keys(listing.revisions), listing.files);
  assert.deepEqual(await (await request(read)).json(), listing);
  writeFileSync(join(designs, 'x.HTML'), '<p>Changed</p>');
  const updated = await (await request(read)).json();
  assert.notEqual(updated.revisions['.design/x.HTML'], listing.revisions['.design/x.HTML']);
  assert.equal(updated.revisions['.design/nested/page.htm'], listing.revisions['.design/nested/page.htm']);
  assert.equal((await post(save + tree, entry)).status, 502);
  const other = join(dir, 'repo-fix-x');
  symlinkSync(outside, join(other, '.design'));
  assert.equal((await post(save + encodeURIComponent(other), entry)).status, 502);
  assert.deepEqual(readdirSync(outside), []);
});

test('a .design that is there but cannot be read is an error, with a watched file or an archive too, and a missing one is not', async (t) => {
  const { request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), designs = join(root, '.design'), outside = join(dir, 'outside');
  writeFileSync(join(root, 'page.html'), '<p>Page</p>');
  const scan = async (watch = '') => {
    const response = await request('/api/workspaces/repo/browser/designs?worktree=' + encodeURIComponent(root) + watch);
    return { status: response.status, body: await response.json() };
  };
  const refused = async () => {
    for (const watch of ['', '&watch=page.html']) assert.deepEqual(await scan(watch),
      { status: 404, body: { error: 'This path is unavailable. It may have moved or be a symbolic link.' } });
  };
  assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: false } });
  assert.deepEqual(Object.keys((await scan('&watch=page.html')).body.revisions), ['page.html']);
  // A link is not followed.
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.html'), 'Outside');
  symlinkSync(outside, designs);
  await refused();
  unlinkSync(designs);
  writeFileSync(designs, 'A file');
  await refused();
  unlinkSync(designs);
  mkdirSync(join(designs, '.versions'), { recursive: true });
  assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: false } });
  // Root reads a folder whatever its mode.
  if (process.getuid?.() !== 0) {
    chmodSync(designs, 0o000);
    try { await refused(); } finally { chmodSync(designs, 0o755); }
    // A folder below it that cannot be read cuts the list short instead.
    mkdirSync(join(designs, 'closed'), { mode: 0o000 });
    assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: true } });
    chmodSync(join(designs, 'closed'), 0o755);
  }
  rmSync(designs, { recursive: true });
  assert.deepEqual(await scan(), { status: 200, body: { files: [], truncated: false } });
});

test('missing HTML preserves descendants and cannot bypass the archive budget', async (t) => {
  const { post, request, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), archive = join(root, '.design', '.versions');
  const url = '/api/workspaces/repo/designs?worktree=' + encodeURIComponent(root);
  const entry = { file: 'page.html', title: 'Page', source: '<p>Page</p>', parent: null };
  const first = (await (await post(url, entry)).json()).version;
  const second = (await (await post(url, { ...entry, parent: first.id })).json()).version;
  unlinkSync(join(archive, first.id + '.html'));
  const tree = url + '&file=page.html';
  assert.deepEqual((await (await request(tree)).json()).versions, [{ ...first, missing: true }, second]);
  assert.equal((await request(tree + '&version=' + first.id)).status, 404);
  assert.deepEqual(await (await request(tree + '&version=' + second.id)).json(), { source: entry.source });
  for (let i = 1; i <= 498; i++) writeFileSync(join(archive, i + '.json'), '{}');
  assert.equal((await post(url, { ...entry, parent: second.id })).status, 409);
  assert.equal(readdirSync(archive).length, 501);
  assert.equal((await request(tree)).status, 200);
  writeFileSync(join(archive, '499.json'), '{}');
  const scan = await request('/api/workspaces/repo/browser/designs?worktree=' + encodeURIComponent(root));
  assert.equal(scan.status, 200);
  assert.deepEqual(await scan.json(), { files: [], truncated: true });
});

test('a metadata name collision never publishes submitted HTML under another design', async (t) => {
  const { dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), archive = join(root, '.design', '.versions');
  mkdirSync(archive, { recursive: true });
  const version = { id: 1, title: 'Page', file: 'a.html', parent: null, created: 1 };
  writeFileSync(join(archive, '1.json'), JSON.stringify(version));
  await assert.rejects(saveLocalVersion(root, { ...version, file: 'b.html' }, '<p>Other</p>'));
  assert.deepEqual(readdirSync(archive), ['1.json']);
});

test('a failed save removes only the files it reserved, even after writing the HTML', async (t) => {
  const { dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), archive = join(root, '.design', '.versions');
  mkdirSync(archive, { recursive: true });
  const version = { id: 1, title: 'Page', file: 'a.html', parent: null, created: 1 };
  writeFileSync(join(archive, '1.html'), 'Existing');
  await assert.rejects(saveLocalVersion(root, version, 'New'), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(archive), ['1.html']);
  const failed = { ...version, id: 2, toJSON() { throw new Error('Metadata failed'); } };
  await assert.rejects(saveLocalVersion(root, failed, 'New'), /Metadata failed/);
  assert.deepEqual(readdirSync(archive), ['1.html']);
  assert.equal(readFileSync(join(archive, '1.html'), 'utf8'), 'Existing');
});

test('a concurrent save in the same worktree reports a conflict and releases the lock', async (t) => {
  const { dir, post } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, 'repo'), url = '/api/workspaces/repo/designs?worktree=' + encodeURIComponent(root);
  const entry = { file: 'page.html', title: 'Page', parent: null };
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const host = { ...localHost(() => []), saveVersion: () => held };
  const first = addVersion(host, root, entry, 'First');
  try {
    const second = await post(url, { ...entry, source: 'Second' });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'Another save is in progress.' });
  } finally { release(); await first; }
  assert.equal((await post(url, { ...entry, source: 'Second' })).status, 201);
});
