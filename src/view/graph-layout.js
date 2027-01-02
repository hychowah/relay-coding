// Where everything in the graph stands, and the lines between, as pure functions. No DOM and no state: graph.js draws what
// these answer. A computer's map (`arrange`, `mapTracks`, `curveBetween`) and a phone's lanes (`lanesOf`, `laneTracks`, `laneCurve`) are two layouts.

/** The user's own place. Every other place is a side of the server's graph (`Side`, src/mailbox-log.ts). */
export const YOU = 'you';
/** Whether two places belong to different projects. */
export const crosses = ({ at }, a, b) => at.get(a).project !== at.get(b).project;

// In the map's own units, which are px at 100%: between two sessions, between two projects, between two in the queue,
// where the queue starts under you, and how far to your side it stands.
const ROW = 66, GAP = 46, QUEUED = 86, QUEUE_TOP = 122, QUEUE_SIDE = 170;
/** How near to you a project's ring comes, in the map's units: the room its name has. */
export const RING = 470;
/** The key of the place a session in the queue goes back to. */
export const homeOf = (key) => `home:${key}`;

/**
 * Where everything belongs on a computer, in the map's own units with you at 0, 0. `before` is the last answer, and is
 * the only memory: what was there keeps its side, its row and its project's order. A new session takes the row farthest from
 * you, a gap closes from the outside, and a project that grows makes way outwards: nothing nearer to you moves, and nothing on
 * the other side. The same input with its own answer as `before` gives the same places. `queue`: the sessions that ask the user, longest wait first; each stands
 * under you, and the place `home:<key>` marks where it goes back to. `drops`: by key, where the user put a project,
 * `{side, above}`: a new one stands on that side and at that end of it, and not where there is most room.
 * `at`: by key {x, y, side, words, project, row?, session?, queued?, home?, from?}; `side` is -1 on your left and 1 on your
 * right, `words` the same for where its name stands beside it, and `from` the place it comes out of and leaves into. A ring has
 * `above`: whether its name stands above it, or else below.
 */
export function arrange(projects, queue, before, drops = new Map()) {
  const known = before?.at ?? new Map(), at = new Map([[YOU, { x: 0, y: 0, you: true }]]);
  const rows = new Map(projects.map((project) => [project.key, rowsIn(project, known)]));
  // How far a project reaches up and down from its ring.
  const up = ({ key }) => (Math.max(0, ...[...rows.get(key).values()].map((row) => -row)) + .5) * ROW;
  const down = ({ key }) => (Math.max(0, ...rows.get(key).values()) + .5) * ROW;
  const sides = sidesOf(projects, known, drops), ys = new Map();
  for (const own of [sides.left, sides.right]) stack(own, { up, down, known, ys, drops });
  for (const project of projects) {
    const side = sides.left.includes(project) ? -1 : 1, y = ys.get(project.key);
    const x = side * (540 - (540 - RING) * Math.min(1, Math.abs(y) / 420) ** 2); // the rings bend around you
    at.set(project.key, { x, y, side, words: -side, above: y <= 0, project: project.key });
    for (const { key } of project.sessions) {
      const row = rows.get(project.key).get(key), place = { side, words: side, project: project.key, row, session: true, x: x + side * (100 + 34 / (1 + (row / 2.2) ** 2)), y: y + row * ROW };
      at.set(key, { ...place, from: project.key });
    }
  }
  queue.filter((key) => at.get(key)?.session).forEach((key, index) => {
    const own = at.get(key);
    at.set(homeOf(key), { ...own, home: true, from: undefined });
    at.set(key, { ...own, x: own.side * QUEUE_SIDE, y: QUEUE_TOP + index * QUEUED, words: -own.side, queued: true });
  });
  return { at };
}

/** How far your height is outside a project as it stood: under 0 when the project was above you, 0 when it was level. */
function offOf(key, known) {
  const { y } = known.get(key), rows = [...known.values()].filter((place) => place.session && place.project === key).map(({ row }) => row);
  return Math.max(0, y + (Math.min(0, ...rows) - .5) * ROW) + Math.min(0, y + (Math.max(0, ...rows) + .5) * ROW);
}

/** The row of each session of a project, counted from its ring: 0 is level with it. */
function rowsIn({ key, sessions }, known) {
  const rowOf = (session) => known.get(session.key)?.project === key ? known.get(session.key).row : undefined;
  const placed = sessions.filter((session) => rowOf(session) !== undefined).sort((a, b) => rowOf(a) - rowOf(b));
  const above = placed.filter((session) => rowOf(session) < 0).reverse(), below = placed.filter((session) => rowOf(session) >= 0);
  if (!below.length && above.length) below.push(above.shift());
  // A project above you grows upwards and one below you downwards, so that nothing in it moves; a level one grows both ways.
  const off = known.has(key) ? offOf(key, known) : 0, grows = () => below.length && (off < 0 || (!off && above.length < below.length - 1)) ? above : below;
  for (const session of sessions) if (rowOf(session) === undefined) grows().push(session);
  return new Map([...above.map(({ key }, index) => [key, -1 - index]), ...below.map(({ key }, index) => [key, index])]);
}

/** A project keeps its side; a new one goes where the user dropped it, or else where fewer rows are. */
function sidesOf(projects, known, drops) {
  const sides = { left: [], right: [] }, rows = (own) => own.reduce((sum, { sessions }) => sum + Math.max(1, sessions.length) + 1, 0);
  for (const project of projects) if (known.has(project.key)) (known.get(project.key).side < 0 ? sides.left : sides.right).push(project);
  for (const project of projects) if (!known.has(project.key)) ((drops.has(project.key) ? drops.get(project.key).side < 0 : rows(sides.left) <= rows(sides.right)) ? sides.left : sides.right).push(project);
  return sides;
}

/** The height of each ring on one side. The project nearest to your own height keeps its place, and the others stand
 * close to it, outwards. A side that was empty stands in the given order, around your height,
 * with those the user dropped at the end where they did. */
function stack(own, { up, down, known, ys, drops }) {
  const old = own.filter(({ key }) => known.has(key)).sort((a, b) => known.get(a.key).y - known.get(b.key).y);
  if (!old.length) {
    const end = ({ key }) => drops.has(key) ? (drops.get(key).above ? -1 : 1) : 0;
    own = [...own].sort((a, b) => end(a) - end(b));
    let y = -Math.round((own.reduce((sum, project) => sum + up(project) + down(project), 0) + GAP * (own.length - 1)) / 2);
    for (const project of own) { ys.set(project.key, y + up(project)); y += up(project) + down(project) + GAP; }
    return;
  }
  const middle = old.reduce((best, project) => Math.abs(offOf(project.key, known)) < Math.abs(offOf(best.key, known)) ? project : best), { y } = known.get(middle.key);
  const far = Math.max(0, y - up(middle), -y - down(middle)); // how far your height is outside it now
  ys.set(middle.key, far > GAP ? y - Math.sign(y) * (far - GAP / 2) : y); // the one between left, so the rest closes up
  const all = [...old], settle = () => {
    const start = all.indexOf(middle);
    for (let i = start + 1; i < all.length; i++) ys.set(all[i].key, ys.get(all[i - 1].key) + down(all[i - 1]) + GAP + up(all[i]));
    for (let i = start - 1; i >= 0; i--) ys.set(all[i].key, ys.get(all[i + 1].key) - up(all[i + 1]) - GAP - down(all[i]));
  };
  settle();
  for (const project of own) if (!known.has(project.key)) { // at the end where it was dropped, or that is nearer to you
    if (drops.has(project.key) ? drops.get(project.key).above : up(all[0]) - ys.get(all[0].key) < ys.get(all.at(-1).key) + down(all.at(-1))) all.unshift(project); else all.push(project);
    settle();
  }
}

const round = (value) => Math.round(value * 10) / 10;
const result = (from, to, middle) => ({ x1: round(from.x), y1: round(from.y), x2: round(to.x), y2: round(to.y), d: `M ${round(from.x)} ${round(from.y)} ${middle}` });
const cubic = (...points) => `C ${points.map(({ x, y }) => `${round(x)} ${round(y)}`).join(' ')}`;

/** Which way a place's line leaves it without running through its own name: inwards at home, outwards in the queue. */
const out = (place) => place.queued ? place.side : -place.side;

// Lines between projects run side by side, this far apart: px at 100% on the map, px on a phone.
const APART = 12, LANES_APART = 8;
// The way of a line that none was chosen for: it was within a project, and fades while one of its ends moves to another.
const UNCHOSEN = [0, 0, 0];
/** The corners of a line between two projects on the map: along a column that is free between the names and the queue, and over your
 * head to the other side. `tracks`: which way it goes among the others, `[run, aside, run]`, each in steps of APART: how far
 * below its first place it runs, how far outside the first column and bridge, and how far below its last place. */
function mapCorners(a, b, { you, zoom, tracks: [first, aside, last] = UNCHOSEN }) {
  const scale = Math.max(.5, zoom), step = APART * scale, y1 = a.y + first * step, y2 = b.y + last * step;
  const column = ({ side }) => you.x + side * (QUEUE_SIDE * zoom + 44 + aside * step), high = Math.min(y1, y2);
  const top = high < you.y - 66 * scale ? high : you.y - 84 * scale - aside * step; // one that is high enough goes straight across
  const middle = a.side === b.side ? [{ x: column(a), y: y1 }, { x: column(a), y: y2 }] : [{ x: column(a), y: y1 }, { x: column(a), y: top }, { x: column(b), y: top }, { x: column(b), y: y2 }];
  return [{ x: a.x, y: y1 }, ...middle, { x: b.x, y: y2 }];
}
/** The same in a phone's lanes: down a lane at the left. */
function laneCorners(a, b, { tracks: [first, aside, last] = UNCHOSEN }) {
  const x = LANE.others - aside * LANES_APART, y1 = a.y + first * LANES_APART, y2 = b.y + last * LANES_APART;
  return [{ x: a.x, y: y1 }, { x, y: y1 }, { x, y: y2 }, { x: b.x, y: y2 }];
}

/**
 * Which way each line between two projects goes among the others, so that as few as possible lie on another: by its key, the `tracks` that
 * `curveBetween` reads. It goes by where things belong and not where they are, so nothing changes while they move or the view does.
 * `lines`: `[{key, from, to}]`, those within a project and to you too, which keep their way. Neither their order nor which end is `from` changes a way.
 */
export function mapTracks(at, lines) {
  // A ring that asks has its line to you, which leaves it level.
  const you = at.get(YOU), fixed = lines.filter(({ from, to }) => to === YOU && !at.get(from).queued).map(({ from }) => [at.get(from), { x: at.get(from).x / 2, y: at.get(from).y }]), boxes = [];
  for (const [key, { x, y, side, above, session }] of at) if (key !== YOU && !session) {
    const inner = x - side * 215, name = above ? [y - 58, y - 20] : [y + 20, y + 58]; // the most room its name takes at 100%
    boxes.push({ ring: key, left: x - 22, right: x + 22, top: y - 21, bottom: y + 21 }, { left: Math.min(x, inner), right: Math.max(x, inner), top: name[0], bottom: name[1] });
  }
  return keptApart(at, lines, { corners: (a, b, tracks) => mapCorners(a, b, { you, zoom: 1, tracks }), step: APART, columns: 8, fixed, boxes });
}
/** As `mapTracks`, for the lanes and `laneCurve`. */
export function laneTracks(at, lines) {
  const fixed = lines.filter(({ to }) => to === YOU).map(({ from }) => [at.get(from), { x: LANE.you, y: at.get(from).y }, at.get(YOU)]);
  return keptApart(at, lines, { corners: (a, b, tracks) => laneCorners(a, b, { tracks }), step: LANES_APART, columns: 6, fixed, boxes: [] });
}

const RUNS = [0, 1, -1, 2, -2, 3, -3, 4, -4]; // how far aside a line may run at its ends, in steps
// What a way costs: most for lying on another line, then for running through a ring or its name, then for crossing a line. A turn with little
// room costs less, each step aside 1, and each step up or down half of that, so that no line goes aside only to be shorter.
const ON_ANOTHER = 200, THROUGH = 150, CROSSES = 12, TIGHT = 4, MANY = 12;
/**
 * The `tracks` of each line between two projects, for the least cost of all together. One after the other takes the way that costs least beside those of the
 * others, and then each once more. Who comes first matters, so it is done in a few orders and the best result counts; with more than MANY lines
 * in one, because the time grows faster than their number.
 * `corners` are those of a line on given tracks, `columns` how many there are room for, `fixed` the corners of lines that stay,
 * and `boxes` what to keep clear of; the one of a `ring` stands in no way of its own lines.
 */
function keptApart(at, lines, { corners, step, columns, fixed, boxes }) {
  const all = RUNS.flatMap((first) => Array.from({ length: columns }, (_, aside) => RUNS.map((last) => [first, aside, last])).flat()), stay = fixed.map(runsOf);
  const ways = lines.filter(({ from, to }) => to !== YOU && crosses({ at }, from, to)).map(({ key, from, to }) => {
    const ends = [from, to].sort(), [a, b] = ends.map((end) => at.get(end));
    const choices = all.map((tracks) => {
      const runs = runsOf(corners(a, b, tracks)), high = runs.filter(({ upright }) => upright).map(({ top, bottom }) => (bottom - top) / step);
      const through = boxes.filter((box) => !ends.includes(box.ring) && runs.some((run) => run.left < box.right && run.right > box.left && run.top < box.bottom && run.bottom > box.top)).length;
      const own = through * THROUGH + high.reduce((sum, steps) => sum + steps / 2 + (steps < 6 ? TIGHT : 0), 0) + tracks.reduce((sum, steps) => sum + Math.abs(steps), 0);
      return { tracks, runs, cost: stay.reduce((sum, other) => sum + clash(runs, other, step), own) };
    }).sort((a, b) => a.cost - b.cost);
    return { key, turned: ends[0] !== from, choices, top: Math.min(a.y, b.y), long: Math.abs(a.y - b.y) };
  }).sort((a, b) => a.key < b.key ? -1 : 1);
  let best = { cost: Infinity };
  for (const order of [(a, b) => a.long - b.long, (a, b) => b.long - a.long, (a, b) => a.top - b.top, (a, b) => b.top - a.top]) {
    const found = settled([...ways].sort(order), step);
    if (found.cost < best.cost) best = found;
    if (ways.length < 2 || ways.length > MANY) break;
  }
  return new Map(ways.map((way) => { const { tracks } = best.taken.get(way); return [way.key, way.turned ? [...tracks].reverse() : tracks]; }));
}
/** What each way takes, by way, when they choose in this order, and what that costs. */
function settled(ways, step) {
  const taken = new Map();
  const beside = (way, choice, least = Infinity) => { let cost = choice.cost; for (const [other, { runs }] of taken) { if (cost >= least) break; if (other !== way) cost += clash(choice.runs, runs, step); } return cost; };
  for (const way of [...ways, ...ways]) {
    let least = taken.has(way) ? beside(way, taken.get(way)) : Infinity;
    for (const choice of way.choices) {
      if (choice.cost >= least) break;
      const cost = beside(way, choice, least);
      if (cost < least) { least = cost; taken.set(way, choice); }
    }
  }
  // Each clash is between two, so each of them bears half.
  return { taken, cost: ways.reduce((sum, way) => { const { cost } = taken.get(way); return sum + (cost + beside(way, taken.get(way))) / 2; }, 0) };
}
/** The straight runs between corners, level or upright. */
const runsOf = (points) => points.slice(1).flatMap((end, index) => {
  const { x, y } = points[index], run = { left: Math.min(x, end.x), right: Math.max(x, end.x), top: Math.min(y, end.y), bottom: Math.max(y, end.y), upright: x === end.x };
  return run.left === run.right && run.top === run.bottom ? [] : [run];
});
/** What two lines cost each other. */
function clash(all, others, step) {
  let cost = 0;
  for (const a of all) for (const b of others) {
    const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left), high = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (a.upright !== b.upright) cost += wide > 0 && high > 0 ? CROSSES : wide >= 0 && high >= 0 ? CROSSES / 2 : 0;
    // Side by side: closer than a step, along each other or almost.
    else if (a.upright ? wide > -.9 * step && high > -step : high > -.9 * step && wide > -step) cost += ON_ANOTHER + Math.max(0, a.upright ? high : wide);
  }
  return cost;
}

/** The path of a line between two projects, from the edge of its first place to that of its last. `ways` are the directions it leaves them. */
function wayRound(a, b, corners, ways, { bend, soft }) {
  const end = (place, corner, next, way) => {
    const aside = corner.y - place.y, off = Math.max(-.7 * place.r, Math.min(.7 * place.r, aside)), edge = { x: place.x + way * Math.sqrt(place.r ** 2 - off ** 2), y: place.y + off };
    // One that runs further aside than its place is high swings out to there first.
    return { edge, run: aside === off ? edge : { x: place.x + way * Math.min(place.r + bend, Math.abs(next.x - place.x) * .7), y: corner.y } };
  };
  const first = end(a, corners[0], corners[1], ways[0]), last = end(b, corners.at(-1), corners.at(-2), ways[1]);
  const swing = ({ edge, run }) => { const half = (run.x - edge.x) / 2; return [{ x: edge.x + half * .6, y: edge.y + (run.y - edge.y) * .5 }, { x: run.x - half, y: run.y }]; };
  const before = first.run === first.edge ? '' : `${cubic(...swing(first), first.run)} `, after = last.run === last.edge ? '' : ` ${cubic(...swing(last).reverse(), last.edge)}`;
  return result(first.edge, last.edge, `${before}${rounded([first.run, ...corners.slice(1, -1), last.run], soft)}${after}`);
}

/**
 * The line between two of the places `arrange` gives, as they stand on the screen now: `{x1, y1, x2, y2, d}`, its two
 * ends, for a colour that runs along it, and its path. Each place has its radius `r` there too. `you` is where you stand
 * on the screen, `zoom` its scale, and `tracks` which way one between projects goes among the others (`mapTracks`).
 */
export function curveBetween(a, b, { you, zoom, tracks }) {
  const edge = (place, direction) => ({ x: place.x + direction * place.r, y: place.y });
  if (b.you || a.you) {
    const place = b.you ? a : b, me = b.you ? b : a, end = edge(me, place.side), start = edge(place, out(place));
    // From the queue the line swings around the names above it, wider from further down.
    const wide = start.x + place.side * (46 * zoom + Math.max(0, place.y - me.y - 100 * zoom) * .16), half = (start.x + end.x) / 2;
    const [one, two] = place.queued ? [wide, wide] : [half, half], controls = [{ x: one, y: start.y }, { x: two, y: end.y }];
    return b.you ? result(start, end, cubic(...controls, end)) : result(end, start, cubic(...controls.reverse(), start));
  }
  if (a.project !== b.project) return wayRound(a, b, mapCorners(a, b, { you, zoom, tracks }), [out(a), out(b)], { bend: 30 * Math.min(1, zoom), soft: 48 });
  if (a.session && b.session && !!a.queued === !!b.queued) { // two in one column
    const direction = out(a), down = Math.sign(b.y - a.y) || 1, start = { x: a.x + direction * a.r * .8, y: a.y + 4 * down }, end = { x: b.x + direction * b.r * .8, y: b.y - 4 * down };
    return result(start, end, cubic({ x: start.x + 52 * direction, y: start.y }, { x: end.x + 52 * direction, y: end.y }, end));
  }
  const direction = Math.sign(b.x - a.x) || 1, start = edge(a, direction), end = edge(b, -direction), half = (start.x + end.x) / 2;
  return result(start, end, cubic({ x: half, y: start.y }, { x: half, y: end.y }, end));
}

/** Straight between the points, with soft corners, of at most `soft` px. */
function rounded(points, soft) {
  const toward = (from, to, by) => { const long = Math.hypot(to.x - from.x, to.y - from.y) || 1; return { x: from.x + (to.x - from.x) * by / long, y: from.y + (to.y - from.y) * by / long }; };
  const long = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  let d = '';
  for (let i = 1; i < points.length - 1; i++) {
    const [before, corner, after] = points.slice(i - 1, i + 2), size = Math.min(soft, long(before, corner) / 2, long(corner, after) / 2);
    const start = toward(corner, before, size), end = toward(corner, after, size);
    d += `L ${round(start.x)} ${round(start.y)} ${cubic(toward(corner, before, size * .4), toward(corner, after, size * .4), end)} `;
  }
  return `${d}L ${round(points.at(-1).x)} ${round(points.at(-1).y)}`;
}

const LANE = { you: 36, others: 46, hub: 66, session: 96 };
/** The phone's projects from the top. `before` is the last answer, and the only memory: one that comes up takes the top,
 * where the user sees it arrive, and the others keep their order. */
function inLanes(projects, before) {
  const rank = new Map(before?.order.map((key, index) => [key, index]));
  return [...projects].sort((a, b) => (rank.get(a.key) ?? -1) - (rank.get(b.key) ?? -1));
}
/** A phone's lanes, `{width, height, at, order}`: everything on the left, with you under the canvas. `at` gives each place, by key, its centre, its
 * `project`'s key, the width of its `label`, whether it is a `session` and the place it comes out of (`from`); a project's ring also has its `labelTop`.
 * The canvas grows past the space there is. `order`: the projects' keys, for the next time (`before`). */
export function lanesOf(projects, { width, height: space }, before) {
  const at = new Map(), own = inLanes(projects, before);
  let y = 4;
  for (const project of own) {
    at.set(project.key, { x: LANE.hub, y: y + 22, project: project.key, labelTop: -6, label: width - LANE.hub - 32 });
    y += 44;
    for (const session of project.sessions) { at.set(session.key, { x: LANE.session, y: y + 24, project: project.key, from: project.key, session: true, label: width - LANE.session - 26 }); y += 48; }
    y += 12;
  }
  const height = Math.max(space, y + 76);
  at.set(YOU, { x: LANE.you, y: height, you: true });
  return { width, height, at, order: own.map(({ key }) => key) };
}

const path = (x1, y1, x2, y2, middle) => ({ x1, y1, x2, y2, d: `M ${x1} ${y1} ${middle}` });
/** A line in the lanes between two of its places, as `curveBetween` gives it. */
export function laneCurve(a, b, { tracks }) {
  const dy = Math.sign(b.y - a.y) || 1, { you, hub } = LANE;
  if (b.you) return path(a.x - (a.session ? 12 : 15), a.y, you, b.y, `C ${you + 8} ${a.y} ${you} ${a.y + 12} ${you} ${Math.min(b.y, a.y + 44)} L ${you} ${b.y}`);
  if (a.project !== b.project) return wayRound(a, b, laneCorners(a, b, { tracks }), [-1, -1], { bend: 12, soft: 24 });
  if (a.session && b.session) return path(85, a.y, 85, b.y, `C 58 ${a.y} 58 ${b.y} 85 ${b.y}`);
  const edge = (place, to) => place.session ? [84, place.y] : [hub, place.y + 15 * to];
  const [x1, y1] = edge(a, dy), [x2, y2] = edge(b, -dy), half = (y1 + y2) / 2;
  return path(x1, y1, x2, y2, a.session ? `C ${hub} ${y1} ${hub} ${half} ${x2} ${y2}` : `C ${hub} ${half} ${hub} ${y2} ${x2} ${y2}`);
}
