// Tests the camera: panning, the input that drives it, and keeping it on
// the terrain. The app's own camera code runs in headless Chrome and is
// fed real input events. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, openHarness, pyramidInfo, pyramidTile, renderPyramid } from "./browser.mjs";
import { assertDepthMatchesRayCast } from "./checks.mjs";
import { project, writePng } from "./image.mjs";
import { heightAt } from "./raycast.mjs";

const NAME = "alta-dev";
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const DEGREES = Math.PI / 180;
/** The canvas `driveControls` makes, in CSS pixels. */
const VIEW = { width: 600, height: 400 };
const START = {
  target: [100, 200, 300],
  distance: 2000,
  azimuth: 40 * DEGREES,
  elevation: 35 * DEGREES,
  fovY: 45 * DEGREES,
};

let harness;
let info;

before(async () => {
  harness = await openHarness();
  info = await pyramidInfo(harness.page, NAME);
});

after(async () => {
  await harness?.close();
});

const probe = (name, ...args) => callProbe(harness.page, name, ...args);
const drive = (steps, start = START) => probe("driveControls", start, steps);

/** Where a world point is drawn by a camera, in the pixels of VIEW. */
async function onScreen(camera, point) {
  const viewProjection = await probe("matrixOf", camera, VIEW.width / VIEW.height);
  return project({ ...VIEW, viewProjection }, point);
}

/** How far a camera's target has moved from START's over the ground, in meters. */
const moved = (camera) =>
  Math.hypot(camera.target[0] - START.target[0], camera.target[1] - START.target[1]);

// Panning.

test("panning moves the ground with the pointer", async () => {
  for (const [dx, dy] of [
    [60, 0],
    [0, 40],
    [-50, -30],
  ]) {
    const camera = await probe("panned", START, dx, dy, VIEW.height);
    // The spot that was in the middle of the view is now where the drag left it.
    const [x, y] = await onScreen(camera, START.target);
    const where = `after a drag of (${dx}, ${dy}) the old center is at (${x}, ${y})`;
    assert.ok(Math.abs(x - (VIEW.width / 2 + dx)) <= 3 + Math.abs(dx) * 0.1, where);
    // Up and down the screen the match is close, not exact: ground nearer
    // the camera is drawn larger, which a flat rate per pixel leaves out.
    assert.ok(Math.abs(y - (VIEW.height / 2 + dy)) <= 3 + Math.abs(dy) * 0.2, where);
    assert.ok(dy === 0 || Math.sign(y - VIEW.height / 2) === Math.sign(dy), where);
    // Panning slides over the ground. It does not climb, turn or zoom.
    assert.equal(camera.target[2], START.target[2]);
    assert.deepEqual(
      [camera.distance, camera.azimuth, camera.elevation],
      [START.distance, START.azimuth, START.elevation],
    );
  }
});

test("a pan covers more ground the farther the camera is", async () => {
  const near = await probe("panned", { ...START, distance: 500 }, 100, 0, VIEW.height);
  const far = await probe("panned", { ...START, distance: 5000 }, 100, 0, VIEW.height);
  assert.ok(Math.abs(moved(far) / moved(near) - 10) < 1e-6);
});

test("a pan at a low angle is held back from running to the horizon", async () => {
  const low = await probe("panned", { ...START, elevation: 3 * DEGREES }, 0, 100, VIEW.height);
  const mid = await probe("panned", { ...START, elevation: 30 * DEGREES }, 0, 100, VIEW.height);
  // Unlimited, 3 degrees would cover almost ten times the ground of 30.
  assert.ok(moved(low) < moved(mid) * 2, `${moved(low)} m against ${moved(mid)} m`);
});

// The controls.

const drag = (from, to, extra = {}) => [
  { type: "pointerdown", id: 1, x: from[0], y: from[1], ...extra },
  { type: "pointermove", id: 1, x: to[0], y: to[1], ...extra },
  { type: "pointerup", id: 1, x: to[0], y: to[1], ...extra },
];

test("a drag with the main button orbits and leaves the target alone", async () => {
  const { camera, changes } = await drive(drag([300, 200], [360, 230]));
  assert.deepEqual(camera.target, START.target);
  assert.ok(camera.azimuth > START.azimuth && camera.elevation > START.elevation);
  assert.equal(changes, 1);
});

test("a drag with the second button, or with Shift, pans as `pan` does", async () => {
  const expected = await probe("panned", START, 60, 30, VIEW.height);
  for (const extra of [{ button: 2 }, { shift: true }]) {
    const { camera, menuBlocked } = await drive(drag([300, 200], [360, 230], extra));
    assert.deepEqual(camera.target, expected.target, JSON.stringify(extra));
    assert.equal(camera.azimuth, START.azimuth);
    assert.equal(camera.elevation, START.elevation);
    assert.ok(menuBlocked, "the second button must not open the browser's menu");
  }
});

test("two fingers moved together pan, and moved apart zoom", async () => {
  const down = [
    { type: "pointerdown", id: 1, x: 250, y: 200 },
    { type: "pointerdown", id: 2, x: 350, y: 200 },
  ];
  // Both fingers 40 pixels right and 20 down, in small turns as a real
  // gesture arrives: the midpoint moves the same.
  const moves = [];
  for (let i = 1; i <= 20; i++) {
    moves.push({ type: "pointermove", id: 1, x: 250 + 2 * i, y: 200 + i });
    moves.push({ type: "pointermove", id: 2, x: 350 + 2 * i, y: 200 + i });
  }
  const together = await drive([...down, ...moves]);
  const expected = await probe("panned", START, 40, 20, VIEW.height);
  const off = Math.hypot(
    together.camera.target[0] - expected.target[0],
    together.camera.target[1] - expected.target[1],
  );
  assert.ok(off < moved(expected) * 0.02, `${off} m from where one drag of the midpoint ends`);
  assert.ok(Math.abs(together.camera.distance - START.distance) < 1e-6, "no zoom");
  assert.equal(together.camera.azimuth, START.azimuth);

  // Fingers apart, 100 to 200 pixels, about a still midpoint: twice as close.
  const spread = [];
  for (let i = 1; i <= 25; i++) {
    spread.push({ type: "pointermove", id: 1, x: 250 - 2 * i, y: 200 });
    spread.push({ type: "pointermove", id: 2, x: 350 + 2 * i, y: 200 });
  }
  const apart = await drive([...down, ...spread]);
  assert.ok(Math.abs(apart.camera.distance - START.distance / 2) < 1e-6);
  // One pixel of pan is about 4 m here. The fingers take turns, so the
  // midpoint wobbles by a pixel and comes back.
  assert.ok(
    moved(apart.camera) < 4,
    `a pinch about a still midpoint panned ${moved(apart.camera)} m`,
  );
});

test("arrow keys and W A S D pan, and keys on a slider are left to it", async () => {
  const pairs = [
    ["ArrowLeft", "a"],
    ["ArrowRight", "d"],
    ["ArrowUp", "w"],
    ["ArrowDown", "s"],
  ];
  const ends = [];
  for (const [arrow, letter] of pairs) {
    const byArrow = (await drive([{ type: "key", key: arrow }])).camera;
    const byLetter = (await drive([{ type: "key", key: letter }])).camera;
    assert.deepEqual(byArrow.target, byLetter.target);
    assert.ok(moved(byArrow) > 1, `${arrow} did not move the camera`);
    ends.push(byArrow);
  }
  // Left shows ground to the left: what was at the center moves right.
  assert.ok((await onScreen(ends[0], START.target))[0] > VIEW.width / 2);
  assert.ok((await onScreen(ends[1], START.target))[0] < VIEW.width / 2);
  // Up shows ground farther away: what was at the center moves down.
  assert.ok((await onScreen(ends[2], START.target))[1] > VIEW.height / 2);
  assert.ok((await onScreen(ends[3], START.target))[1] < VIEW.height / 2);

  const onSlider = await drive([{ type: "key", key: "ArrowLeft", onSlider: true }]);
  assert.deepEqual(onSlider.camera.target, START.target);
  assert.equal(onSlider.changes, 0);
});

test("the wheel zooms toward the target", async () => {
  const { camera } = await drive([{ type: "wheel", deltaY: -100 }]);
  assert.ok(camera.distance < START.distance);
  assert.deepEqual(camera.target, START.target);
});

// Staying on the terrain.

/** Draws the pyramid, so that the tiles for that view are loaded in the page. */
async function load(name, camera, options) {
  const frame = await renderPyramid(harness.page, NAME, camera, 384, 256, options);
  writePng(frame, `${OUTPUT_DIR}camera-${name}.png`);
  assert.deepEqual(frame.errors, []);
  assert.equal(frame.waiting, 0);
  return frame;
}

/** The level 0 tile under a world position, decoded by the app. */
function finestTileAt(x, y) {
  const key = Object.keys(info.footprints).find((candidate) => {
    const { west, north, side } = info.footprints[candidate];
    return (
      candidate.startsWith("0/") && x >= west && x < west + side && y <= north && y > north - side
    );
  });
  return pyramidTile(harness.page, NAME, key);
}

test("the target sits on the ground of the finest tile loaded under it", async () => {
  // A spot away from the middle of the area, seen from close up.
  const target = [900.3, -1200.7, 2900];
  const camera = { ...info.camera, target, distance: 500 };
  const frame = await load("on-ground", camera);
  assert.ok(frame.drawn.some((key) => key.startsWith("0/")));

  const result = await probe("settled", NAME, camera);
  const expected = heightAt(await finestTileAt(target[0], target[1]), target[0], target[1]);
  assert.ok(expected > 2400 && expected < 3400);
  assert.ok(
    Math.abs(result.camera.target[2] - expected) < 1e-3,
    `target at ${result.camera.target[2]} m, ground at ${expected} m`,
  );
  assert.deepEqual(result.camera.target.slice(0, 2), target.slice(0, 2));
});

test("the target cannot leave the built area", async () => {
  const { west, north, size, spacing } = info.extent;
  const side = (size - 1) * spacing;
  await load("bounds", {});
  const far = { ...info.camera, target: [west - 50_000, north + 50_000, 2900] };
  const { camera } = await probe("settled", NAME, far);
  assert.deepEqual(camera.target.slice(0, 2), [west, north]);
  const other = { ...info.camera, target: [west + side + 9, north - side - 9, 2900] };
  const second = await probe("settled", NAME, other);
  assert.deepEqual(second.camera.target.slice(0, 2), [west + side, north - side]);
});

test("a camera that would be inside a mountain is lifted over it", async () => {
  await load("lift", { distance: 2500 });
  // Try low cameras all around the middle of the area. Some of them start
  // under a ridge.
  let lifted = 0;
  for (let bearing = 0; bearing < 360; bearing += 30) {
    const start = {
      ...info.camera,
      distance: 1500,
      azimuth: bearing * DEGREES,
      elevation: 2 * DEGREES,
    };
    const before = await probe("settled", NAME, { ...start, elevation: 89 * DEGREES });
    const result = await probe("settled", NAME, start);
    assert.ok(result.groundAtEye !== null, `no ground known under the camera at ${bearing}`);
    assert.ok(
      result.eye[2] >= result.groundAtEye + 10 - 1e-6,
      `bearing ${bearing}: camera at ${result.eye[2]} m over ground at ${result.groundAtEye} m`,
    );
    assert.equal(result.camera.target[2], before.camera.target[2]);
    if (result.camera.elevation > start.elevation) lifted++;
    else assert.equal(result.camera.elevation, start.elevation);
  }
  assert.ok(lifted >= 3, `only ${lifted} of 12 low cameras needed lifting`);
  assert.ok(
    lifted < 12,
    "every camera was lifted, so the test shows nothing about leaving one alone",
  );
});

test("any corner of the area can be brought to 1 m detail", async () => {
  const { west, north, size, spacing } = info.extent;
  const side = (size - 1) * spacing;
  const corners = [
    [west + 300, north - 300],
    [west + side - 300, north - side + 300],
  ];
  for (const [x, y] of corners) {
    const start = { ...info.camera, target: [x, y, 2900], distance: 600 };
    // Without skirts or walls, so the frame can be compared with the heightmaps alone.
    const bare = { skirtCells: 0, walls: false };
    await load("corner-first", start, bare);
    // Settle on the ground that view loaded, as the page does each frame.
    const { camera } = await probe("settled", NAME, start);
    const frame = await load(`corner-${Math.round(x)}`, camera, bare);
    const under = (await finestTileAt(x, y)).key;
    assert.ok(frame.drawn.includes(under), `${under} is not drawn: ${frame.drawn.join(" ")}`);
    const heightmaps = await Promise.all(
      frame.drawn.map((key) => pyramidTile(harness.page, NAME, key)),
    );
    const counted = assertDepthMatchesRayCast(frame, heightmaps);
    assert.ok(counted.ground >= 200, `only ${counted.ground} ground pixels were checked`);
  }
});
