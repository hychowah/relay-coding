import assert from "node:assert/strict";
import { test } from "node:test";

const { YOU, arrange, crosses, curveBetween, homeOf, laneCurve, laneTracks, lanesOf, mapTracks } = await import(new URL("../src/view/graph-layout.js", import.meta.url).href);

type Project = { key: string; sessions: { key: string }[] };
const projects = (...sizes: number[]): Project[] => sizes.map((size, index) => ({ key: `p${index}`, sessions: Array.from({ length: size }, (_, own) => ({ key: `p${index}s${own}` })) }));
const cases = [[], [0], [1], [3, 2], [5, 0, 4], [12, 1, 1, 8], [2, 2, 2, 2, 2, 2], [5, 4, 4, 4, 3, 3, 2]];
/** The keys whose place differs, among those in both. */
const moved = (before: any, after: any) => [...after.at].filter(([key, { x, y }]: any) => before.at.has(key) && Math.hypot(before.at.get(key).x - x, before.at.get(key).y - y) > .01).map(([key]: any) => key).sort();
const without = (all: Project[], ...keys: string[]) => all.filter(({ key }) => !keys.includes(key)).map((project) => ({ ...project, sessions: project.sessions.filter(({ key }) => !keys.includes(key)) }));
const withSession = (all: Project[], project: string, key: string) => all.map((own) => own.key === project ? { ...own, sessions: [...own.sessions, { key }] } : own);

/** Every place has room of its own on its side. */
function roomy({ at }: any, what: string) {
  const all = [...at].filter(([key]: any) => key !== YOU).map(([key, place]: any) => ({ key, ...place }));
  for (const session of all.filter(({ session, queued, home }) => session && !queued && !home)) {
    assert.ok(Math.abs(session.x) > Math.abs(at.get(session.project).x) + 60, `${what}: ${session.key} stands outside its ring`);
    assert.ok(all.every((other) => other.key === session.key || other.queued || !other.session || other.side !== session.side || Math.abs(other.y - session.y) >= 60), `${what}: ${session.key} has a row of its own`);
  }
  const rings = all.filter(({ session }) => !session);
  for (const ring of rings) assert.ok(rings.every((other) => other.key === ring.key || other.side !== ring.side || Math.abs(other.y - ring.y) >= 100), `${what}: ${ring.key}`);
}

test("everything has room of its own around you, and the same graph again moves nothing", () => {
  for (const sizes of cases) {
    const own = projects(...sizes), queue = own.flatMap(({ sessions }) => sessions.slice(1, 2).map(({ key }) => key));
    let last = arrange(own, queue);
    assert.equal(last.at.size, 1 + sizes.length + sizes.reduce((sum, size) => sum + size, 0) + queue.length);
    roomy(last, `${sizes}`);
    for (let reading = 0; reading < 50; reading++) { const next = arrange(own, queue, last); assert.deepEqual(moved(last, next), [], `${sizes}`); last = next; }
  }
  const { at } = arrange(projects(5, 4, 4, 4, 3, 3, 2), []);
  const rows = (side: number) => [...at.values()].filter((place: any) => place.session && place.side === side).length;
  assert.ok(Math.abs(rows(-1) - rows(1)) <= 5, "both sides carry about the same");
});

test("only what has a reason to move does", () => { for (const sizes of [[5, 4, 4, 4, 3, 3], [1, 0, 2], [2, 2, 1, 3, 0, 4, 1]]) {
  const own = projects(...sizes), start = arrange(own, []), { at } = start;
  const outside = (key: string) => own.filter((other) => other.key !== key && at.get(other.key).side === at.get(key).side && Math.abs(at.get(other.key).y) > Math.abs(at.get(key).y)).flatMap((project) => [project.key, ...project.sessions.map(({ key }) => key)]);
  for (const { key, sessions } of own) {
    const mayMove = new Set([key, ...sessions.map((session) => session.key), ...outside(key)]);
    const middle = own.every((other) => at.get(other.key).side !== at.get(key).side || Math.abs(at.get(other.key).y) >= Math.abs(at.get(key).y));
    const grown = arrange(withSession(own, key, "new"), [], start);
    for (const one of moved(start, grown)) assert.ok(outside(key).includes(one), `${key} grows: ${one}`);
    roomy(grown, `${key} grows`);
    // One that shrinks can close up, but moves nothing nearer to you and nothing on the other side.
    for (const { key: leaver } of sessions) {
      const left = arrange(without(own, leaver), [], start);
      for (const one of moved(start, left)) assert.ok(mayMove.has(one) && (!middle || one !== key), `${leaver} leaves: ${one}`);
      roomy(left, `${leaver} leaves`);
    }
    const gone = arrange(without(own, key), [], start);
    assert.ok([...gone.at].every(([one, place]: any) => place.side === undefined || place.side === at.get(one).side), "nobody changes sides");
    roomy(gone, `${key} goes`);
  }
  const joined = arrange([{ key: "first", sessions: [{ key: "x" }] }, ...own], [], start);
  assert.deepEqual(moved(start, joined), [], "a new project takes an end");
}
  assert.deepEqual([...arrange([], [], arrange(projects(2, 1), [])).at.keys()], [YOU]);
  const alone = arrange(projects(0), []);
  assert.deepEqual([alone.at.get("p0").y, alone.at.size], [0, 2]);
});

test("a session with a question stands under you, longest wait first, and goes back to the row it left", () => {
  const own = projects(5, 4, 3), start = arrange(own, []), asks = arrange(own, ["p1s2", "p0s0", "nobody"], start), { at } = asks;
  assert.deepEqual(moved(start, asks), ["p0s0", "p1s2"]);
  assert.ok(at.get("p1s2").y > 0 && at.get("p0s0").y > at.get("p1s2").y && at.get("p1s2").queued);
  assert.deepEqual([at.get(homeOf("p0s0")).x, at.get(homeOf("p0s0")).y], [start.at.get("p0s0").x, start.at.get("p0s0").y]);
  assert.equal(at.has(homeOf("nobody")), false);
  const next = arrange(withSession(own, "p0", "new"), ["p0s0"], asks);
  assert.notEqual(next.at.get("new").row, next.at.get("p0s0").row);
  assert.deepEqual(moved(start, arrange(own, [], asks)), []);
});

const numbers = (d: string) => d.match(/-?\d+(\.\d+)?/g)!.map(Number);

test("a line runs from its sender to its receiver along a path that can be drawn, on a computer and on a phone", () => {
  const own = projects(3, 2, 1, 2), queue = ["p0s1", "p1s1", "p2s0"], { at } = arrange(own, queue), keys = [...at.keys()].filter((key: any) => key !== YOU) as string[];
  for (const zoom of [.3, .65, 1.4]) {
    const you = { x: 720, y: 400 }, seen = (key: string) => { const place = at.get(key); return { ...place, x: you.x + place.x * zoom, y: you.y + place.y * zoom, r: place.you ? 40 : 12 }; };
    for (const from of keys) for (const to of [...keys, YOU]) {
      if (from === to) continue;
      const a = seen(from), b = seen(to), { d, x1, y1, x2, y2 } = curveBetween(a, b, { you, zoom, tracks: [1, 2, -1] }), what = `${from} to ${to} at ${zoom}`;
      assert.match(d, /^M [-\d. ]+( ?[CL] [-\d. ]+)+$/, what);
      assert.ok(numbers(d).every(Number.isFinite) && d.endsWith(` ${x2} ${y2}`) && d.startsWith(`M ${x1} ${y1} `), what);
      assert.ok(Math.hypot(x1 - a.x, y1 - a.y) <= a.r + .2 && Math.hypot(x2 - b.x, y2 - b.y) <= b.r + .2, what);
    }
  }
  const layout = lanesOf(own, { width: 390, height: 700 }), sides = own.flatMap(({ key, sessions }) => [key, ...sessions.map((session) => session.key)]);
  for (const from of sides) for (const to of [...sides, YOU]) {
    if (from === to) continue;
    const { d, x1, y1, x2, y2 } = laneCurve({ ...layout.at.get(from), r: 12 }, { ...layout.at.get(to), r: 12 }, { tracks: [1, 2, -1] });
    assert.match(d, /^M [-\d. ]+( ?[CL] [-\d.e ]+)+$/, `${from} to ${to}`);
    assert.ok(Math.hypot(x1 - x2, y1 - y2) > 10 && d.startsWith(`M ${x1} ${y1} `) && d.endsWith(` ${x2} ${y2}`), `${from} to ${to}`);
  }
  assert.deepEqual([crosses(layout, "p0", "p0s1"), crosses(layout, "p0s1", "p1"), crosses(layout, "p0", "p1")], [false, true, true]);
});

/** Points along a path, at most 2 px apart. */
function along(d: string) {
  const points: [number, number][] = [];
  for (const [, kind, rest] of d.matchAll(/([MCL])([^MCL]*)/g)) {
    const at = points.at(-1) ?? [0, 0], own = numbers(rest!), [a, b, c, e, f, g] = (kind === "C" ? own : [...at, ...own, ...own]) as [number, number, number, number, number, number];
    const steps = kind === "M" ? 1 : Math.max(1, Math.ceil((Math.abs(f - at[0]) + Math.abs(g - at[1])) * .8));
    const on = (u: number, p: number, q: number, r: number, s: number) => (1 - u) ** 3 * p + 3 * (1 - u) ** 2 * u * q + 3 * (1 - u) * u ** 2 * r + u ** 3 * s;
    for (let step = 1; step <= steps; step++) points.push([on(step / steps, at[0], a, c, f), on(step / steps, at[1], b, e, g)]);
  }
  return points;
}
/** How many points of one path lie on the other. Two that cross within their corners share some tens. */
const shared = (one: [number, number][], other: [number, number][]) => one.filter(([x, y]) => other.some(([ox, oy]) => Math.abs(x - ox) < 3 && Math.hypot(x - ox, y - oy) < 3)).length;
const pairs = <T>(all: T[]) => all.flatMap((a, index) => all.slice(index + 1).map((b) => [a, b] as const));
/** Lines between projects as they stack most: many that end at one ring, from a session level with its own ring, and along one side. */
const busy = { projects: projects(2, 2, 3, 2, 3, 2, 2, 7), ends: [["p2s0", "p0"], ["p2", "p0"], ["p4s0", "p0s1"], ["p4", "p0"], ["p2", "p7"], ["p2", "p4"], ["p5", "p0"]] };
const named = (ends: string[][]) => ends.map(([from, to]) => ({ key: [from, to].sort().join("|"), from: from!, to: to! }));

test("lines between projects run side by side, clear of the rings they pass and of the names", () => {
  const { at } = arrange(busy.projects, []), lines = named(busy.ends), asks = { key: "p0|you", from: "p0", to: YOU }, tracks = mapTracks(at, [...lines, asks]), you = { x: 0, y: 0 };
  for (const zoom of [.65, 1, 1.4]) {
    const seen = (key: string) => { const place = at.get(key); return { ...place, x: place.x * zoom, y: place.y * zoom, r: place.you ? 55 * zoom : (place.session ? 14 : 18) * zoom }; };
    const drawn = [...lines, asks].map(({ key, from, to }) => ({ key, from, to, points: along(curveBetween(seen(from), seen(to), { you, zoom, tracks: tracks.get(key) }).d) }));
    for (const [one, other] of pairs(drawn)) assert.ok(shared(one.points, other.points) < 60, `${one.key} lies on ${other.key} at ${zoom}`);
    for (const { key: ring } of busy.projects) {
      const { x, y, side, above } = at.get(ring);
      for (const { key, from, to, points } of drawn) {
        if (from !== ring && to !== ring) assert.ok(points.every(([px, py]) => Math.hypot(px - x * zoom, py - y * zoom) > 18 * zoom), `${key} runs through ${ring} at ${zoom}`);
        // The name takes this room at 100%; further out it takes more than the map has.
        if (zoom === 1) assert.ok(points.every(([px, py]) => { const beside = (x - px) * side, off = (py - y) * (above ? -1 : 1); return beside < 0 || beside > 205 || off < 20 || off > 56; }), `${key} runs through the name of ${ring}`);
      }
    }
  }
  const few = { ...busy, projects: busy.projects.slice(0, 5), ends: busy.ends.slice(0, 4) }, layout = lanesOf(few.projects, { width: 390, height: 700 }), own = [...named(few.ends), { key: "p3s0|you", from: "p3s0", to: YOU }], lanes = laneTracks(layout.at, own);
  const seen = (key: string) => { const place = layout.at.get(key); return { ...place, r: place.session ? 12 : 16 }; };
  const drawn = own.map(({ key, from, to }) => ({ key, points: along(laneCurve(seen(from), seen(to), { tracks: lanes.get(key) }).d) }));
  for (const [one, other] of pairs(drawn)) assert.ok(shared(one.points, other.points) < 60, `${one.key} lies on ${other.key} on a phone`);
  for (const { key, points } of drawn) assert.ok(points.every(([x]) => x > 2), `${key} stays on the canvas`);
});

test("a line keeps its way when its newest message goes the other way, and a line alone goes straight to its column", () => {
  const { at } = arrange(busy.projects, []), { at: lanes } = lanesOf(busy.projects, { width: 390, height: 700 }), lines = named(busy.ends);
  for (const [tracksOf, places] of [[mapTracks, at], [laneTracks, lanes]]) {
    const tracks = tracksOf(places, lines), turned = tracksOf(places, [...lines].reverse().map(({ key, from, to }) => ({ key, from: to, to: from })));
    assert.equal(tracks.size, lines.length);
    for (const [key, track] of tracks) assert.deepEqual(turned.get(key), [...track].reverse(), key);
    assert.deepEqual(tracksOf(places, named([["p2", "p0"]])).get("p0|p2"), [0, 0, 0]);
    // Also with more lines than there is room for.
    const many = tracksOf(places, named(pairs(busy.projects.slice(0, 6)).map(([a, b]) => [a.key, b.key])));
    assert.ok(many.size === 15 && [...many.values()].every((track: number[]) => track.length === 3));
    assert.equal(tracksOf(places, [{ key: "thread", from: "p2s0", to: "p2" }, { key: "p2|you", from: "p2", to: YOU }]).size, 0);
  }
});

test("on a phone every place has room of its own and stays on the canvas", () => {
  for (const sizes of cases) {
    const own = projects(...sizes), layout = lanesOf(own, { width: 390, height: 700 }), what = `${sizes}`;
    assert.ok(layout.width === 390 && layout.height >= 700, what);
    const rings: any[] = [...layout.at].filter(([key, { session }]: any) => key !== YOU && !session).map(([, place]: any) => place);
    for (const { y } of rings) assert.equal(rings.filter((other) => Math.abs(other.y - y) < 48).length, 1, what);
    const rows: any[] = [...layout.at.values()].filter(({ session }: any) => session);
    for (const { x, y, label } of rows) {
      assert.ok(y >= 20 && y <= layout.height - 20 && label > 200 && x + label < 390, what);
      assert.equal(rows.filter((other) => Math.abs(other.y - y) < 48).length, 1, what);
    }
  }
});

test("on a phone a project that comes up takes the top, and the others keep their order", () => {
  const own = projects(2, 1, 0), size = { width: 390, height: 700 }, [a, b, c] = own, first = lanesOf([a, b], size);
  assert.deepEqual(first.order, ["p0", "p1"]);
  const more = lanesOf([a, b, c], size, first);
  assert.deepEqual(more.order, ["p2", "p0", "p1"]);
  assert.ok(more.at.get("p2").y < more.at.get("p0").y && more.at.get("p0").y < more.at.get("p1").y);
  assert.deepEqual(lanesOf([b, a, c], size, more).order, more.order);
  assert.deepEqual(lanesOf([a, b], size, more).order, first.order);
});

test("projects dropped on a side stand there, at the end of it where they were dropped, also on an empty side", () => {
  const [other, low, high] = projects(1, 1, 1) as [Project, Project, Project], left = arrange([other], []), was = left.at.get(other.key);
  const drops = new Map([[low.key, { side: -was.side, above: false }], [high.key, { side: -was.side, above: true }]]), { at } = arrange([other, low, high], [], left, drops);
  assert.deepEqual([at.get(low.key).side, at.get(high.key).side], [-was.side, -was.side]);
  assert.ok(at.get(high.key).y < at.get(low.key).y);
});
