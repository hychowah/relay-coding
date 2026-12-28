// Where everything in the graph stands, and the lines between, as pure functions of the projects and the space there
// is. No DOM and no state: graph.js draws what these answer.

/** The user's own place. Every other place is a side of the server's graph (`Side`, src/mailbox-log.ts). */
export const YOU = 'you';
const PHONE = 760; // below this width the graph stands upright
const ROW = 58, SPACIOUS = 94, BETWEEN = 1.6; // px between two sessions, at least and at most, and rows between two projects
const MARGIN = 85; // px kept free above and below the rows

/**
 * `{phone, width, height, at}`: `at` gives each place, by key, its centre, its `side`, its `project`'s key, the width of
 * its `label` and whether it is a `session`; a project's own place, its hub, also has its `labelTop`. Projects take the
 * left and right side in turn, in the order given, with you in the middle. The canvas grows past the space there is
 * rather than squeezing a row. On a phone everything stands in lanes on the left, with you under the canvas.
 */
export function layoutOf(projects, width, height) {
  return width < PHONE ? lanes(projects, width, height) : columns(projects, Math.max(880, width), Math.max(600, height));
}

function columns(projects, width, space) {
  const sides = { left: projects.filter((_, index) => index % 2 === 0), right: projects.filter((_, index) => index % 2) };
  const rowsOf = (project) => Math.max(1, project.sessions.length);
  // How far a side reaches from its first row to its last, in rows.
  const reach = (own) => own.reduce((sum, project) => sum + rowsOf(project) - 1, 0) + BETWEEN * Math.max(0, own.length - 1);
  const longest = Math.max(1, reach(sides.left), reach(sides.right));
  const step = Math.min(SPACIOUS, Math.max(ROW, (space - 2 * MARGIN) / longest));
  const height = Math.max(space, Math.ceil(longest * step + 2 * MARGIN)), middle = height / 2, centre = width / 2;
  const at = new Map([[YOU, { x: centre, y: middle }]]);
  const label = Math.min(330, width * .245), dot = 44 + label, hub = dot + (centre - dot) * .47;
  for (const [side, own] of Object.entries(sides)) {
    const mirror = (x) => side === 'left' ? x : width - x;
    let y = middle - reach(own) * step / 2;
    for (const project of own) {
      const first = y;
      for (const session of project.sessions) { at.set(session.key, { x: mirror(dot), y, side, project: project.key, session: true, label }); y += step; }
      if (!project.sessions.length) y += step;
      const own = (first + y - step) / 2, near = Math.abs(own - middle) < 100;
      // Beside you the name stands clear of your circle; elsewhere on the side that points away from the middle.
      at.set(project.key, { x: mirror(hub), y: own, side, project: project.key, labelTop: near ? -92 : own < middle ? -48 : 34, label: centre - hub + 6 });
      y += (BETWEEN - 1) * step;
    }
  }
  return { phone: false, width, height, at };
}

const LANE = { you: 36, others: 49, hub: 66, session: 96 };
function lanes(projects, width, space) {
  const at = new Map();
  let y = 4;
  for (const project of projects) {
    at.set(project.key, { x: LANE.hub, y: y + 22, side: 'left', project: project.key, labelTop: -6, label: width - LANE.hub - 32 });
    y += 44;
    for (const session of project.sessions) { at.set(session.key, { x: LANE.session, y: y + 24, side: 'left', project: project.key, session: true, label: width - LANE.session - 26 }); y += 48; }
    y += 12;
  }
  const height = Math.max(space, y + 76);
  at.set(YOU, { x: LANE.you, y: height });
  return { phone: true, width, height, at };
}

/**
 * The line from one place to another, `{x1, y1, x2, y2, d}`: its two ends, for a colour that runs along it, and its
 * path. `lane` keeps apart the lines that run over the top to another project; give each its own number.
 */
export function curveOf(layout, from, to, lane = 0) {
  const a = layout.at.get(from), b = layout.at.get(to);
  return layout.phone ? upright(a, b, to === YOU) : across(layout, a, b, to === YOU, lane);
}
/** Whether two places belong to different projects. */
export const crosses = ({ at }, a, b) => at.get(a).project !== at.get(b).project;

const path = (x1, y1, x2, y2, middle) => ({ x1, y1, x2, y2, d: `M ${x1} ${y1} ${middle}` });

function across({ at }, a, b, toYou, lane) {
  const radius = (place) => place.session ? 12 : 16;
  if (!toYou && a.side !== b.side) { // over the top, clear of everything else
    const s = Math.sign(b.x - a.x), x1 = a.x + radius(a) * s, x2 = b.x - radius(b) * s;
    const top = Math.max(24, Math.min(...Array.from(at.values(), ({ y }) => y)) - 60) + 12 * (lane % 4);
    // A project's line first runs on past its name.
    const run = (place) => place.session ? 0 : 78, bend = Math.min(190, Math.abs(x2 - x1) * .3), turn = (place) => run(place) ? bend * .7 : bend;
    const a1 = x1 + run(a) * s, a2 = x2 - run(b) * s, k1 = turn(a), k2 = turn(b);
    return path(x1, a.y, x2, b.y, `L ${a1} ${a.y} C ${a1 + k1 * .55 * s} ${a.y} ${a1 + k1 * .45 * s} ${top} ${a1 + k1 * s} ${top} L ${a2 - k2 * s} ${top} C ${a2 - k2 * .45 * s} ${top} ${a2 - k2 * .55 * s} ${b.y} ${a2} ${b.y} L ${x2} ${b.y}`);
  }
  if (a.x === b.x) { // two in one column
    const s = a.side === 'left' ? 1 : -1, dy = Math.sign(b.y - a.y), x = a.x + 10 * s, y1 = a.y + 4 * dy, y2 = b.y - 4 * dy;
    return path(x, y1, x, y2, `C ${x + 52 * s} ${y1} ${x + 52 * s} ${y2} ${x} ${y2}`);
  }
  const s = Math.sign(b.x - a.x), x1 = a.x + radius(a) * s, x2 = b.x - (toYou ? 48 : radius(b)) * s, half = (x2 - x1) / 2;
  return path(x1, a.y, x2, b.y, `C ${x1 + half} ${a.y} ${x2 - half} ${b.y} ${x2} ${b.y}`);
}

function upright(a, b, toYou) {
  const dy = Math.sign(b.y - a.y) || 1, { you, others, hub } = LANE;
  if (toYou) return path(a.x - (a.session ? 12 : 15), a.y, you, b.y, `C ${you + 8} ${a.y} ${you} ${a.y + 12} ${you} ${Math.min(b.y, a.y + 44)} L ${you} ${b.y}`);
  if (a.project !== b.project) { // down a lane of their own
    const x1 = a.session ? 84 : 51, x2 = b.session ? 84 : 51;
    return path(x1, a.y, x2, b.y, `C ${others} ${a.y} ${others} ${a.y + 10 * dy} ${others} ${a.y + 24 * dy} L ${others} ${b.y - 24 * dy} C ${others} ${b.y} ${others + 11} ${b.y} ${x2} ${b.y}`);
  }
  if (a.session && b.session) return path(85, a.y, 85, b.y, `C 58 ${a.y} 58 ${b.y} 85 ${b.y}`);
  const edge = (place, to) => place.session ? [84, place.y] : [hub, place.y + 15 * to];
  const [x1, y1] = edge(a, dy), [x2, y2] = edge(b, -dy), half = (y1 + y2) / 2;
  return path(x1, y1, x2, y2, a.session ? `C ${hub} ${y1} ${hub} ${half} ${x2} ${y2}` : `C ${hub} ${half} ${hub} ${y2} ${x2} ${y2}`);
}
