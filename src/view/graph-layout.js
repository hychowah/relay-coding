// Where everything in the graph stands, and the lines between, as pure functions. No DOM and no state: graph.js draws what
// these answer. A computer's map (`arrange`, `curveBetween`) and a phone's lanes (`lanesOf`, `laneCurve`) are two layouts.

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
 * right, `words` the same for where its name stands beside it, and `from` the place it comes out of and leaves into.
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
    at.set(project.key, { x, y, side, words: -side, project: project.key });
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

/**
 * The line between two of the places `arrange` gives, as they stand on the screen now: `{x1, y1, x2, y2, d}`, its two
 * ends, for a colour that runs along it, and its path. Each place has its radius `r` there too. `you` is where you stand
 * on the screen, `zoom` its scale, and `lane` keeps apart the lines between projects; give each its own number.
 */
export function curveBetween(a, b, { you, zoom, lane = 0 }) {
  const edge = (place, direction) => ({ x: place.x + direction * place.r, y: place.y });
  // The way out of a place that does not run through its own name: inwards at home, outwards in the queue.
  const out = (place) => place.queued ? place.side : -place.side;
  if (b.you || a.you) {
    const place = b.you ? a : b, me = b.you ? b : a, end = edge(me, place.side), start = edge(place, out(place));
    // From the queue the line swings around the names above it, wider from further down.
    const wide = start.x + place.side * (46 * zoom + Math.max(0, place.y - me.y - 100 * zoom) * .16), half = (start.x + end.x) / 2;
    const [one, two] = place.queued ? [wide, wide] : [half, half], controls = [{ x: one, y: start.y }, { x: two, y: end.y }];
    return b.you ? result(start, end, cubic(...controls, end)) : result(end, start, cubic(...controls.reverse(), start));
  }
  if (a.project !== b.project) { // along a column that is free between the names and the queue, and over your head
    const column = (place) => you.x + place.side * (QUEUE_SIDE * zoom + 62 + 9 * (lane % 4)), start = edge(a, out(a)), end = edge(b, out(b));
    const top = Math.min(a.y, b.y, you.y - 84 - 9 * (lane % 4));
    const corners = a.side === b.side ? [{ x: column(a), y: a.y }, { x: column(a), y: b.y }]
      : [{ x: column(a), y: a.y }, { x: column(a), y: top }, { x: column(b), y: top }, { x: column(b), y: b.y }];
    return result(start, end, rounded([start, ...corners, end]));
  }
  if (a.session && b.session && !!a.queued === !!b.queued) { // two in one column
    const direction = out(a), down = Math.sign(b.y - a.y) || 1, start = { x: a.x + direction * a.r * .8, y: a.y + 4 * down }, end = { x: b.x + direction * b.r * .8, y: b.y - 4 * down };
    return result(start, end, cubic({ x: start.x + 52 * direction, y: start.y }, { x: end.x + 52 * direction, y: end.y }, end));
  }
  const direction = Math.sign(b.x - a.x) || 1, start = edge(a, direction), end = edge(b, -direction), half = (start.x + end.x) / 2;
  return result(start, end, cubic({ x: half, y: start.y }, { x: half, y: end.y }, end));
}

/** Straight between the points, with soft corners. */
function rounded(points) {
  const toward = (from, to, by) => { const long = Math.hypot(to.x - from.x, to.y - from.y) || 1; return { x: from.x + (to.x - from.x) * by / long, y: from.y + (to.y - from.y) * by / long }; };
  const long = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  let d = '';
  for (let i = 1; i < points.length - 1; i++) {
    const [before, corner, after] = points.slice(i - 1, i + 2), size = Math.min(48, long(before, corner) / 2, long(corner, after) / 2);
    const start = toward(corner, before, size), end = toward(corner, after, size);
    d += `L ${round(start.x)} ${round(start.y)} ${cubic(toward(corner, before, size * .4), toward(corner, after, size * .4), end)} `;
  }
  return `${d}L ${round(points.at(-1).x)} ${round(points.at(-1).y)}`;
}

const LANE = { you: 36, others: 49, hub: 66, session: 96 };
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
export function laneCurve(a, b) {
  const dy = Math.sign(b.y - a.y) || 1, { you, others, hub } = LANE;
  if (b.you) return path(a.x - (a.session ? 12 : 15), a.y, you, b.y, `C ${you + 8} ${a.y} ${you} ${a.y + 12} ${you} ${Math.min(b.y, a.y + 44)} L ${you} ${b.y}`);
  if (a.project !== b.project) { // down a lane of their own
    const x1 = a.session ? 84 : 51, x2 = b.session ? 84 : 51;
    return path(x1, a.y, x2, b.y, `C ${others} ${a.y} ${others} ${a.y + 10 * dy} ${others} ${a.y + 24 * dy} L ${others} ${b.y - 24 * dy} C ${others} ${b.y} ${others + 11} ${b.y} ${x2} ${b.y}`);
  }
  if (a.session && b.session) return path(85, a.y, 85, b.y, `C 58 ${a.y} 58 ${b.y} 85 ${b.y}`);
  const edge = (place, to) => place.session ? [84, place.y] : [hub, place.y + 15 * to];
  const [x1, y1] = edge(a, dy), [x2, y2] = edge(b, -dy), half = (y1 + y2) / 2;
  return path(x1, y1, x2, y2, a.session ? `C ${hub} ${y1} ${hub} ${half} ${x2} ${y2}` : `C ${hub} ${half} ${hub} ${y2} ${x2} ${y2}`);
}
