import assert from 'node:assert/strict';
import { test } from 'node:test';

// What typing in the workspace menu finds (src/view/workspace-search.js). tests/browser/workspace-search.test.ts covers
// the menu itself.
const { searchWorkspaces } = await import(new URL('../src/view/workspace-search.js', import.meta.url).href);

const names = ['lamp-fs', 'garden-reader', 'garden-cards', 'garden-sessions', 'Garden', 'plant-research', 'plant-entry-timing'];
const workspaces = [...names.map((name) => ({ id: name, name, folderLabel: `~/projects/${name.toLowerCase()}` })),
  { id: 'arm', name: 'arm-control', folderLabel: 'Robot 01 · /home/lab/ws' },
  { id: 'site', name: 'Notes site', folderLabel: '/srv/example/notebook' }];
const search = (query: string, shown = 'garden-sessions') => searchWorkspaces(query, workspaces, shown);
const found = (query: string, shown?: string) => search(query, shown).map((match: any) => match.workspace.name);
// The marked text of the first match, in its name and its folder line.
const marked = (query: string) => {
  const [{ workspace, name, folder }] = search(query);
  const cut = (text: string, ranges: [number, number][]) => ranges.map(([start, end]) => text.slice(start, end));
  return [cut(workspace.name, name), cut(workspace.folderLabel, folder)];
};

test('an exact name comes first, then names that start with the text in menu order, with the shown one last', () => {
  assert.deepEqual(found('garden'), ['Garden', 'garden-reader', 'garden-cards', 'garden-sessions']);
  assert.deepEqual(found(' GARDEN ', 'garden-reader'), ['Garden', 'garden-cards', 'garden-sessions', 'garden-reader']);
  assert.deepEqual(found('en'), ['plant-entry-timing', 'garden-reader', 'garden-cards', 'Garden', 'garden-sessions']); // a word's start, then inside one
});

test('every typed word must match, in any order', () => {
  assert.deepEqual(found('garden ses'), ['garden-sessions']);
  assert.deepEqual(found('cards garden'), ['garden-cards']);
  assert.deepEqual(found('garden plant'), []);
  assert.deepEqual(marked('garden ses'), [['garden', 'ses'], []]);
});

test('close spellings match a whole word, after real matches, by its length', () => {
  assert.deepEqual(found('platn'), ['plant-research', 'plant-entry-timing']); // swapped
  assert.deepEqual(found('reder'), ['garden-reader']); // left out
  assert.deepEqual(found('readder'), ['garden-reader']); // added
  assert.deepEqual(found('resaerhc'), ['plant-research']); // two typos in eight letters
  assert.deepEqual(found('raedre'), []); // two in six
  assert.deepEqual(found('lapm'), ['lamp-fs']);
  assert.deepEqual(found('lma'), []); // none in three
  assert.deepEqual(found('rsrch'), ['plant-research']); // letters in order
  assert.deepEqual(marked('platn'), [['plant'], []]);
});

test('the folder and the device count by their own names, not the folders above them', () => {
  assert.deepEqual(found('projects'), []);
  assert.deepEqual(found('home'), []);
  assert.deepEqual(found('robot'), ['arm-control']);
  assert.deepEqual(marked('robot'), [[], ['Robot']]);
  assert.deepEqual(marked('ws'), [[], ['ws']]);
  assert.deepEqual(marked('notebook'), [[], ['notebook']]);
  assert.deepEqual(marked('arm 01'), [['arm'], ['01']]);
});

test('text with regular expression signs is only text', () => {
  assert.deepEqual(found('.*'), []);
  assert.deepEqual(found('(re'), []);
  assert.deepEqual(found('kindle'), []);
});

test('a match says when a word is only close to it', () => {
  assert.deepEqual(search('gardne').map((match: any) => match.near).every(Boolean), true);
  assert.deepEqual([search('garden cards')[0].near, search('garden crads')[0].near, search('Robot')[0].near], [false, true, false]);
});
