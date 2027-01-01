import assert from "node:assert/strict";
import { test } from "node:test";

const { YOU, arrange, crosses, curveBetween, homeOf, laneCurve, lanesOf } = await import(new URL("../src/view/graph-layout.js", import.meta.url).href);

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
      const a = seen(from), b = seen(to), { d, x1, y1, x2, y2 } = curveBetween(a, b, { you, zoom, lane: 2 }), what = `${from} to ${to} at ${zoom}`;
      assert.match(d, /^M [-\d. ]+( ?[CL] [-\d. ]+)+$/, what);
      assert.ok(numbers(d).every(Number.isFinite) && d.endsWith(` ${x2} ${y2}`) && d.startsWith(`M ${x1} ${y1} `), what);
      assert.ok(Math.hypot(x1 - a.x, y1 - a.y) <= a.r + .2 && Math.hypot(x2 - b.x, y2 - b.y) <= b.r + .2, what);
    }
  }
  const layout = lanesOf(own, { width: 390, height: 700 }), sides = own.flatMap(({ key, sessions }) => [key, ...sessions.map((session) => session.key)]);
  for (const from of sides) for (const to of [...sides, YOU]) {
    if (from === to) continue;
    const { d, x1, y1, x2, y2 } = laneCurve(layout.at.get(from), layout.at.get(to));
    assert.match(d, /^M [-\d. ]+( ?[CL] [-\d.e ]+)+$/, `${from} to ${to}`);
    assert.ok(Math.hypot(x1 - x2, y1 - y2) > 10 && d.startsWith(`M ${x1} ${y1} `) && d.endsWith(` ${x2} ${y2}`), `${from} to ${to}`);
  }
  assert.deepEqual([crosses(layout, "p0", "p0s1"), crosses(layout, "p0s1", "p1"), crosses(layout, "p0", "p1")], [false, true, true]);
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
