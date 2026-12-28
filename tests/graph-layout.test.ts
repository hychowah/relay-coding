import assert from "node:assert/strict";
import { test } from "node:test";

const { YOU, crosses, curveOf, layoutOf } = await import(new URL("../src/view/graph-layout.js", import.meta.url).href);

const projects = (...sizes: number[]) => sizes.map((size, index) => ({ key: `p${index}`, sessions: Array.from({ length: size }, (_, own) => ({ key: `p${index}s${own}` })) }));
const cases = [[], [0], [1], [3, 2], [5, 0, 4], [12, 1, 1, 8], [2, 2, 2, 2, 2, 2]];

test("every place has room of its own and stays on the canvas, at each width", () => {
  for (const [width, height] of [[1440, 840], [1000, 700], [390, 700]] as const) for (const sizes of cases) {
    const own = projects(...sizes), layout = layoutOf(own, { width, height, phone: width === 390 }), what = `${width}: ${sizes}`;
    assert.equal(layout.phone, width === 390);
    assert.ok(layout.width === width && layout.height >= height, what);
    const rows: any[] = own.flatMap(({ sessions }) => sessions.map(({ key }) => layout.at.get(key)));
    assert.equal(rows.length, sizes.reduce((sum, size) => sum + size, 0));
    for (const { x, y, label, side } of rows) {
      assert.ok(y >= 20 && y <= layout.height - 20, what);
      assert.ok(label > 200 && (side === "left" && !layout.phone ? x - label > 0 : x + label < width), what);
      assert.equal(rows.filter((other) => other.side === side && Math.abs(other.y - y) < 48).length, 1, what);
    }
    const hubs: any[] = own.map(({ key }) => layout.at.get(key));
    for (const hub of hubs) assert.equal(hubs.filter((other) => other.side === hub.side && Math.abs(other.y - hub.y) < 48).length, 1, what);
    if (!layout.phone) assert.deepEqual([layout.at.get(YOU)!.x, layout.at.get(YOU)!.y], [width / 2, layout.height / 2]);
  }
});

test("a line runs from its sender to its receiver along a path that can be drawn", () => {
  for (const width of [1440, 390]) {
    const own = projects(3, 2, 1), layout = layoutOf(own, { width, height: 800, phone: width === 390 }), keys = own.flatMap(({ key, sessions }) => [key, ...sessions.map((session) => session.key)]);
    for (const from of keys) for (const to of [...keys, YOU]) {
      if (from === to) continue;
      const { d, x1, y1, x2, y2 } = curveOf(layout, from, to, 1);
      assert.match(d, /^M [-\d. ]+( ?[CL] [-\d.e ]+)+$/, `${from} to ${to}`);
      assert.ok(Math.hypot(x1 - x2, y1 - y2) > 10 && d.startsWith(`M ${x1} ${y1} `) && d.endsWith(` ${x2} ${y2}`), `${from} to ${to}`);
      for (const [key, x, y] of [[from, x1, y1], ...(to === YOU ? [] : [[to, x2, y2]])] as const) assert.ok(Math.hypot(x - layout.at.get(key).x, y - layout.at.get(key).y) <= 17, `${from} to ${to}`);
    }
    assert.deepEqual([crosses(layout, "p0", "p0s1"), crosses(layout, "p0s1", "p1"), crosses(layout, "p0", "p1")], [false, true, true]);
  }
});
