import assert from "node:assert/strict";
import { test } from "node:test";

const { createCamera } = await import(new URL("../src/view/graph-camera.js", import.meta.url).href);

const all = { left: -600, right: 600, top: -300, bottom: 300 }, far = { left: -600, right: 2400, top: -300, bottom: 300 }, SIDE = 200;
function scene(last?: any, still = false) {
  const camera = createCamera(last, () => still);
  camera.resize(1440, 840);
  camera.fit(all, SIDE, { now: true });
  /** Runs until nothing moves, and answers how many steps of 8 ms that took. */
  const settle = () => { for (let step = 1; step < 2_000; step++) if (!camera.step(.008)) return step; throw new Error("it never rests"); };
  return { camera, settle, zero: () => camera.onScreen({ x: 0, y: 0 }) };
}
const near = (a: any, b: any, by = .5) => assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= by, `${JSON.stringify(a)} is not near ${JSON.stringify(b)}`);

test("everything stays in view by itself until the user moves the view, and again after Show all", () => {
  const { camera, settle, zero } = scene(), first = zero();
  camera.fit(far, SIDE, { ifNeeded: true });
  settle();
  assert.ok(camera.onScreen({ x: 2400, y: 0 }).x <= 1440 - SIDE + 1);
  for (const act of [() => camera.dragBy(50, 20), () => camera.zoomBy(1.2), () => camera.shift(110, 0), () => camera.goTo({ x: 900, y: 0 }), () => camera.pinch(1, 700, 400, camera.under(700, 400)), () => camera.keepInSight([{ x: 9000, y: 0, left: 40, right: 40 }], { forUser: true })]) {
    camera.showAll();
    camera.fit(all, SIDE);
    settle();
    near(zero(), first);
    assert.equal(camera.theirs, false);
    act();
    camera.letGo();
    settle();
    const own = zero();
    camera.fit(far, SIDE, { ifNeeded: true });
    camera.fit(far, SIDE);
    settle();
    near(zero(), own, .01);
    assert.equal(camera.theirs, true);
  }
});

test("a new motion ends the one before: a wheel during a drag undoes nothing, and a press stops a glide", () => {
  const { camera, settle } = scene();
  camera.dragBy(100, 0);
  const point = camera.under(500, 300);
  camera.zoomTo(1.2, 500, 300);
  camera.step(.008);
  near(camera.onScreen(point), { x: 500, y: 300 });
  camera.dragBy(80, 0);
  const at = camera.onScreen(point);
  camera.letGo();
  settle();
  near(camera.onScreen(point), at, .01);
  camera.dragBy(10, 0);
  camera.letGo(900, 0);
  camera.step(.008);
  camera.grab();
  const stopped = camera.onScreen(point);
  assert.ok(stopped.x > at.x + 10);
  assert.equal(camera.step(.008), false);
  near(camera.onScreen(point), stopped, .01);
  camera.zoomTo(99, 500, 300);
  settle();
  assert.deepEqual([camera.zoom, camera.largest], [2.4, true]);
});

test("a panel gets room and gives it back, unless the user moved the view meanwhile", () => {
  const { camera, settle, zero } = scene(), first = zero(), spot = { x: 600, y: 0, left: 40, right: SIDE };
  const open = () => { camera.panel(420, [spot], {}); settle(); };
  open();
  assert.ok(Math.abs(camera.onScreen(spot).x - (1020 - SIDE)) < 1 && camera.room === 1020);
  camera.panel(0, [], {});
  settle();
  near(zero(), first);
  open();
  near(scene({ ...camera.state() }).zero(), first); // the map left with the panel open
  camera.dragBy(-30, 0);
  camera.letGo();
  const own = zero();
  camera.panel(0, [], {});
  settle();
  near(zero(), own, .01);
  // A narrow window has no room to give.
  camera.resize(800, 600);
  camera.panel(420, [], {});
  assert.equal(camera.room, 800);
});

test("under reduced motion every motion takes one step", () => {
  const { camera } = scene(undefined, true);
  for (const act of [() => camera.zoomBy(1.3), () => camera.shift(200, 0), () => { camera.dragBy(9, 9); camera.letGo(900, 0); }]) { act(); assert.equal(camera.step(0), false); }
});

test("what covers the bottom moves no view when it comes, and the next fit stays above it", () => {
  const { camera, settle, zero } = scene(), first = zero(), tall = { ...all, top: -900, bottom: 900 };
  camera.resize(1440, 840, 56);
  near(zero(), first);
  camera.fit(tall, SIDE);
  settle();
  assert.ok(camera.onScreen({ x: 0, y: 900 }).y <= 840 - 56 - 40);
});
