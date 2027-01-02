// The invented projects in the README's pictures (tools/screenshots.ts): four at work, two at rest, over the tests' stand-in
// agents and a mailbox of its own. The tests have a scene of their own (tests/browser/graph-scene.ts), free to change with them.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { delivered, openLog, postStatus, record, type Address, type MessageKind } from '../packages/coding-mailbox/src/message-log.ts';
import { askUser } from '../packages/coding-mailbox/src/user-questions.ts';
import { quietText } from '../src/quiet-sessions.ts';
import { agyStep, antigravityStore, claudeAgents, codexItem, said, setup, transcript } from '../tests/fixture.ts';

const minute = 60_000;
type Status = Parameters<typeof postStatus>[2];
/** `ago`: minutes since its last words. `began`: minutes since it started, which orders a project's sessions on the graph. */
interface Session { folder: string; ago: number; began?: number; run?: 'busy' | 'idle'; asked: string; reply: string; steps?: [name: string, input: object, result: string][] }

// The files of trail-map for the code browser. `offline-tiles` changes src/tiles.ts as its session says. Only that file, which
// a picture opens, is written out; the others stand in the file list.
const FILES = {
  'README.md': '# Trail map\n\nPlan a hike and take the map with you.\n',
  'package.json': '{ "name": "trail-map", "private": true, "type": "module" }\n',
  'src/heights.ts': 'export const climb = (heights: number[]) => heights.slice(1).reduce((sum, height, i) => sum + Math.max(0, height - heights[i]!), 0);\n',
  'src/map.ts': "import { loadTile, type Tile } from './tiles.ts';\n\nexport const draw = (tiles: Tile[]) => Promise.all(tiles.map(loadTile));\n",
  'src/tiles.ts': "export interface Tile { zoom: number; x: number; y: number }\n\nexport async function loadTile(tile: Tile) {\n  return fetchTile(tile);\n}\n",
  'tests/heights.test.ts': "import { climb } from '../src/heights.ts';\n",
};
const OFFLINE = {
  'src/tiles.ts': `import { tilesAlong, type Hike } from './route.ts';

export interface Tile { zoom: number; x: number; y: number }

const keyOf = ({ zoom, x, y }: Tile) => \`/tiles/\${zoom}/\${x}/\${y}.png\`;
const openStore = (hike: Hike) => caches.open(\`hike-\${hike.id}\`);

/** A tile from the phone, else from the server. */
export async function loadTile(tile: Tile) {
  return await stored(tile) ?? fetchTile(tile);
}

/** Downloads the tiles along the route, so that the hike works without a signal. */
export async function saveTiles(hike: Hike) {
  const store = await openStore(hike);
  await store.addAll(tilesAlong(hike.route).map(keyOf));
}

/** Frees the space of a deleted hike. */
export async function removeTiles(hike: Hike) {
  await caches.delete(\`hike-\${hike.id}\`);
}

function stored(tile: Tile) {
  return caches.match(keyOf(tile));
}

async function fetchTile(tile: Tile) {
  const answer = await fetch(keyOf(tile));
  if (!answer.ok) throw new Error(\`The map server answered \${answer.status}.\`);
  return answer;
}
`,
  'src/route.ts': "import type { Tile } from './tiles.ts';\n\nexport interface Hike { id: string; route: Tile[] }\n\nexport const tilesAlong = (route: Tile[]) => route;\n",
  'tests/tiles.test.ts': "import { loadTile, saveTiles } from '../src/tiles.ts';\n",
};

export async function screenshotScene(t: { after: (fn: () => unknown) => void }) {
  const started = Date.now(), before = (minutes: number) => started - minutes * minute, iso = (minutes: number) => new Date(before(minutes)).toISOString();
  const idOf = (title: string) => {
    const hash = createHash('sha256').update(title).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  const { app, dir, askAboutQuiet } = await setup(t, (dir) => {
    // The app asked recipe-box's orchestrator about this session half an hour after it went quiet, and got no answer.
    const quiet = `claude:${idOf('Show metric units')}`, at = before(160);
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'quiet-sessions.json'), JSON.stringify({ from: 1, projects: { [join(dir, 'recipe-box')]: { named: { [quiet]: at },
      question: { id: randomUUID(), at, asked: quietText([{ key: quiet, since: before(190) }]), sessions: [quiet] } } } }));
    // Only this project has a real repository, for Workspace; the graph reads the others from their sessions.
    const repo = join(dir, 'trail-map');
    const gitIn = (folder: string, ...args: string[]) => execFileSync('git', ['-C', folder, '-c', 'user.name=Example', '-c', 'user.email=example@example.test', ...args], { stdio: 'pipe' });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const commit = (folder: string, files: Record<string, string>, message: string) => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, file)), { recursive: true });
        writeFileSync(join(folder, file), text);
      }
      gitIn(folder, 'add', '.');
      gitIn(folder, 'commit', '-q', '-m', message);
    };
    commit(repo, FILES, 'Start');
    writeFileSync(join(repo, '.git/info/exclude'), '.claude/\n');
    for (const name of ['offline-tiles', 'hut-hours']) gitIn(repo, 'worktree', 'add', '-q', '-b', name, join(repo, '.claude/worktrees', name));
    commit(join(repo, '.claude/worktrees/offline-tiles'), OFFLINE, 'Keep the tiles of a planned hike offline');
    return [{ id: 'trail-map', name: 'trail-map', description: 'Synthetic repository.', directory: repo, agents: ['claude', 'codex', 'antigravity'], permissionMode: 'acceptEdits' }];
  });
  const db = openLog(join(dir, 'mailbox')), agy = antigravityStore(join(dir, 'antigravity')), agents: object[] = [];
  t.after(() => { db.close(); writeFileSync(claudeAgents.list, '[]'); });

  const claude = (title: string, { folder, ago, began = ago + 9, run, asked, reply, steps = [] }: Session): Address => {
    const id = idOf(title), at = (line: Record<string, any>, minutes: number) => ({ ...line, timestamp: iso(minutes) });
    transcript(dir, 'claude', id, [
      { type: 'ai-title', aiTitle: title, sessionId: 'x' },
      at(said('u1', 0, 'user', asked), began),
      ...steps.flatMap(([name, input, result], index) => [
        at(said(`a${index}`, 0, 'assistant', [{ type: 'tool_use', id: `c${index}`, name, input }]), ago + 5),
        at(said(`r${index}`, 0, 'user', [{ type: 'tool_result', tool_use_id: `c${index}`, content: result }]), ago + 4)]),
      at(said('last', 0, 'assistant', [{ type: 'text', text: reply }]), ago),
    ].map((line) => ({ ...line, cwd: folder })), before(ago));
    if (run) agents.push({ kind: 'background', id: id.slice(0, 8), sessionId: id, pid: process.pid, cwd: folder, status: run, state: run === 'busy' ? 'working' : 'done' });
    // The saved model and effort of the job, as a conversation's header shows them.
    mkdirSync(join(dir, 'claude', 'jobs', id.slice(0, 8)), { recursive: true });
    writeFileSync(join(dir, 'claude', 'jobs', id.slice(0, 8), 'state.json'), JSON.stringify({ sessionId: id, template: 'bg', respawnFlags: ['--model', 'opus', '--effort', 'high'] }));
    return `claude:${id}`;
  };
  const codex = (title: string, { folder, ago, asked, reply }: Session): Address => {
    const id = idOf(title);
    transcript(dir, 'codex', id, [
      { timestamp: iso(ago + 9), type: 'session_meta', payload: { id, cwd: folder, timestamp: iso(ago + 9), source: 'cli' } },
      { timestamp: iso(ago + 9), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { ...codexItem(2, 'UserMessage', asked), timestamp: iso(ago + 9) },
      { ...codexItem(3, 'AgentMessage', reply), timestamp: iso(ago) },
    ], before(ago));
    return `codex:${id}`;
  };
  const antigravity = (title: string, { folder, ago, asked, reply }: Session): Address => {
    const id = idOf(title), time = (minutes: number) => iso(minutes).replace(/\.\d+Z$/, 'Z');
    agy.conversation(id, { title, preview: asked, modified: before(ago), workspace: folder });
    agy.steps(id, [
      { ...agyStep(0, 1, 'USER_INPUT', { content: `<USER_REQUEST>\n${asked}\n</USER_REQUEST>` }), created_at: time(ago + 9) },
      { ...agyStep(1, 2, 'PLANNER_RESPONSE', { model: 'gemini-model', content: reply }), created_at: time(ago) },
    ], before(ago));
    return `antigravity:${id}`;
  };
  const leads = (folder: string, name: string, ago: number, run: Session['run'], reply: string) => {
    const side = claude(`${name} orchestrator`, { folder, ago, run, asked: 'You are the orchestrator of this repository.', reply });
    db.prepare('INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, ?)').run(folder, side, before(300));
    return side;
  };
  const say = async (ago: number, from: Address, to: Address, kind: MessageKind, body: string) => {
    const id = randomUUID();
    record(db, { id, from, to, kind, body });
    await delivered(db, id, async () => ({}));
    db.prepare('UPDATE session_messages SET sent_at = ? WHERE id = ?').run(before(ago), id);
  };
  const status = (ago: number, session: Address, words: Status) => {
    postStatus(db, session, words);
    db.prepare('UPDATE session_statuses SET updated_at = ? WHERE session = ?').run(before(ago), session);
  };
  const listAgents = () => writeFileSync(claudeAgents.list, JSON.stringify(agents));

  const map = join(dir, 'trail-map'), api = '/srv/example/trail-api', recipes = join(dir, 'recipe-box'), notes = '/srv/example/field-notes';
  const tree = (project: string, name: string) => `${project}/.claude/worktrees/${name}`;

  const mapLead = leads(map, 'trail-map', 2, 'busy', 'I am running the tests of the offline tiles.');
  const hours = claude('Show when a hut is open', { folder: tree(map, 'hut-hours'), ago: 4, began: 50, run: 'idle', asked: 'Show on the map whether a hut is open today.', reply: 'The label is ready. It needs opening times, which trail-api does not send yet.' });
  const tiles = claude('Keep map tiles offline', { folder: tree(map, 'offline-tiles'), ago: 7, run: 'idle', asked: 'Keep the map of a planned hike on the phone, so that it works without a signal. Add a test too.',
    steps: [['Read', { file_path: 'src/tiles.ts' }, 'export async function loadTile(tile: Tile) { ... }'], ['Edit', { file_path: 'src/tiles.ts', old_string: 'return fetchTile(tile);', new_string: 'return await stored(tile) ?? fetchTile(tile);' }, 'The file was updated.'], ['Bash', { command: 'npm test' }, '# tests 42\n# pass 42\n# fail 0']],
    reply: ['The map of a planned hike now works without a signal:', '', '- `saveTiles` downloads the tiles along the route when you save a hike.', '- `loadTile` looks on the phone first and then asks the server.', '- Tiles of a deleted hike are removed.', '', 'The new test loads a saved route with the network off. All **42 tests** pass, and I handed the change back to the orchestrator.'].join('\n') });
  const heights = claude('Draw the height profile', { folder: tree(map, 'heights'), ago: 48, asked: 'Show the climbs of a route.', reply: 'The change is merged.' });

  const apiLead = leads(api, 'trail-api', 3, 'idle', 'I will look when something is handed back.');
  const weather = claude('Cache the weather answers', { folder: tree(api, 'weather-cache'), ago: 1, began: 5, run: 'busy', asked: 'Do not ask the weather service twice for the same hour.', reply: 'I am fixing the finding about time zones.' });

  const recipeLead = leads(recipes, 'recipe-box', 6, 'idle', 'Nothing waits for review.');
  const scale = codex('Scale recipes to the guests', { folder: tree(recipes, 'scale'), ago: 12, asked: 'Scale recipes to the guests', reply: 'The amounts change with the number of guests. I asked how to round eggs.' });
  mkdirSync(tree(recipes, 'metric'), { recursive: true });
  const units = claude('Show metric units', { folder: tree(recipes, 'metric'), ago: 190, asked: 'Show grams and litres.', reply: 'Weights are done.' });

  const notesLead = leads(notes, 'field-notes', 9, 'busy', 'I am reading the change.');
  const tags = antigravity('Search notes by tag', { folder: tree(notes, 'tags'), ago: 11, asked: 'Let me search my notes by tag.', reply: 'Search by tag works. I handed the change back.' });
  const print = claude('Print a page of notes', { folder: tree(notes, 'print'), ago: 1, run: 'busy', asked: 'Print a day of notes on one page.', reply: 'I am writing the style for paper.' });

  leads('/srv/example/blog', 'blog', 26 * 60, undefined, 'Nothing is open.');
  leads('/srv/example/wiki', 'wiki', 3 * 24 * 60, undefined, 'Nothing is open.');
  listAgents();

  for (const [ago, lead, session] of [[75, mapLead, hours], [80, mapLead, tiles], [120, mapLead, heights], [60, apiLead, weather], [40, recipeLead, scale], [205, recipeLead, units], [55, notesLead, tags], [30, notesLead, print]] as const)
    await say(ago, lead, session, 'brief', 'Build this change in its own worktree and hand it back.');
  await say(70, heights, mapLead, 'hand-back', 'The height profile is ready. One commit, and the tests pass.');
  await say(47, mapLead, heights, 'merged', 'Merged into main.');
  await say(7, tiles, mapLead, 'hand-back', 'Saved hikes work without a signal. One commit, and all 42 tests pass.');
  await say(16, weather, apiLead, 'hand-back', 'The weather is asked once an hour. The tests pass.');
  await say(13, apiLead, weather, 'findings', 'One finding: the hour is taken from the server’s time zone, not from the trail’s.');
  await say(11, tags, notesLead, 'hand-back', 'Search by tag is ready, with tests.');

  status(3, mapLead, { purpose: 'Reviews and merges the changes of trail-map.', done: ['Merged Draw the height profile'], now: 'Reviewing Keep map tiles offline', reviewing: [tiles] });
  status(7, tiles, { purpose: 'Keeps the map of a planned hike on the phone, so that it works without a signal.', done: ['Saved the tiles along a route', 'Tested a saved route with the network off', 'Handed it back'], decided: ['Tiles of a deleted hike are removed'] });
  status(47, heights, { purpose: 'Shows the climbs of a route.', done: ['Drew the profile', 'Merged'] });
  status(1, weather, { purpose: 'Asks the weather service once an hour.', done: ['Kept each answer for an hour'], now: 'Fixing the finding about time zones', next: ['Hand it back again'] });
  status(12, scale, { purpose: 'Changes the amounts of a recipe to the number of guests.', done: ['Scaled weights and volumes'], now: 'Waiting for your answer about eggs', next: ['Round what comes in pieces', 'Hand it back'] });
  status(190, units, { purpose: 'Shows grams and litres beside cups and ounces.', done: ['Converted the weights'], next: ['Convert the volumes', 'Hand it back'] });
  status(4, notesLead, { purpose: 'Reviews and merges the changes of field-notes.', now: 'Reviewing Search notes by tag', reviewing: [tags] });
  status(11, tags, { purpose: 'Finds notes by one or more tags.', done: ['Read the tags of each note', 'Handed it back'] });
  status(1, print, { purpose: 'Prints a day of notes on one page.', done: ['Chose the page size'], now: 'Writing the style for paper', next: ['Hand it back'] });
  askAboutQuiet();
  askUser(db, scale, { question: 'Half an egg is hard to cook with. How should I round what comes in pieces?', choices: ['Up to a whole piece', 'Show the half'] });
  db.prepare('UPDATE user_questions SET asked_at = ?').run(before(12));

  const hoursPurpose = 'Shows on the map whether a hut is open today.', decided = ['A hut without times shows no label'];
  status(4, hours, { purpose: hoursPurpose, done: ['Drew the label'], now: 'Needs the opening times from trail-api', next: ['Read the times', 'Hand it back'], decided, needsProject: { project: 'trail-api', why: 'The map can only say whether a hut is open when trail-api sends its opening times.' } });

  return { app,
    /** What follows once the user pressed Ask trail-api: its orchestrator started a session, and the two sessions build one feature. */
    async askedTrailApi() {
      const publish = claude('Send the opening times', { folder: tree(api, 'hut-hours'), ago: 1, run: 'busy', asked: 'Send the opening times of each hut.', reply: 'I am adding the times to the answer for a hut.' });
      listAgents();
      await say(3, apiLead, publish, 'brief', 'Send the opening times of each hut. Work out the details with the session in trail-map.');
      await say(2.5, publish, hours, 'question', 'Are the hours of today enough, or do you need the whole week?');
      await say(2, hours, publish, 'answer', 'The whole week, so that a hiker can plan ahead.');
      await say(1, hours, publish, 'question', 'What do you send for a hut that is closed all winter?');
      const feature = { name: 'Opening times of huts', mergesFirst: publish };
      status(1, hours, { purpose: hoursPurpose, done: ['Drew the label', 'Agreed to send the whole week'], now: 'Waiting for the answer about winter', next: ['Read the times', 'Hand it back'], decided, feature: { ...feature, sessions: [publish] } });
      status(1, publish, { purpose: 'Sends the opening times of each hut to the map.', done: ['Read the times from the hut list'], now: 'Adding the times of each hut', next: ['Hand it back'], decided: ['Times are in the time zone of the hut'], feature: { ...feature, sessions: [hours] } });
      await new Promise((done) => setTimeout(done, 5_500)); // the app keeps Claude Code's list for 5 s
    } };
}
