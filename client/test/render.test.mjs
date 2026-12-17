// Render test: draws real frames in headless Chrome and checks the pixels.
// It fails if the terrain is drawn in the wrong place, if nearer ground does
// not hide farther ground, or if WebGPU raises an error. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, moveSunSliders, openHarness, renderFrame } from "./browser.mjs";
import {
  assertDepthMatchesRayCast,
  colorDistance,
  compareShading,
  correlation,
} from "./checks.mjs";
import { BACKGROUND, depthAt, pixelAt, project, writePng } from "./image.mjs";
import { shadedSlopeAt } from "./morph.mjs";
import { heightAt } from "./raycast.mjs";
import { CONTOUR_INTERVAL, shade } from "./shade.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const DEGREES = Math.PI / 180;
/**
 * One 1 m tile of the Alta test pyramid, drawn on its own: 512 m of real
 * ground with a summit inside it, 400 m of relief and no gaps. The pyramid
 * test covers how tiles are decoded, placed and drawn together.
 */
const TILE_NAME = "alta-dev/0/49/184";

let harness;
/** The made-up hills, and the real tile as the app's loader decoded it in the browser. */
let terrain;
let tile;
/** Column and row of the tile's highest sample. */
let highest;

before(async () => {
  harness = await openHarness();
  terrain = await loadTerrain(harness.page);
  tile = await loadTerrain(harness.page, TILE_NAME);
  let top = 0;
  for (let i = 1; i < tile.heights.length; i++) {
    if (tile.heights[i] > tile.heights[top]) top = i;
  }
  highest = { column: top % tile.size, row: Math.floor(top / tile.size) };
});

after(async () => {
  await harness?.close();
});

/** Draws a frame, saves it as a PNG for inspection, and returns it. */
async function draw(name, camera, source, sun) {
  const frame = await renderFrame(harness.page, camera, WIDTH, HEIGHT, source, sun);
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

/** Every pixel with something drawn has a color, and every empty pixel is background. */
function assertColorFollowsDepth(frame) {
  for (let row = 0; row < HEIGHT; row++) {
    for (let column = 0; column < WIDTH; column++) {
      const isBackground = BACKGROUND.every(
        (value, channel) => frame.rgba[(row * WIDTH + column) * 4 + channel] === value,
      );
      const isEmpty = depthAt(frame, column, row) === 0;
      assert.equal(isBackground, isEmpty, `color and depth disagree at (${column}, ${row})`);
    }
  }
}

const VIEWS = [
  { name: "default", camera: {} },
  // Low from the north: the near ground is drawn first, so without a depth
  // test the far ground would be painted over it.
  { name: "low-from-north", camera: { azimuth: 0, elevation: 12 * DEGREES, distance: 2400 } },
  // Low from the south-east: the small hill stands in front of the big one.
  {
    name: "low-from-south-east",
    camera: { azimuth: 135 * DEGREES, elevation: 8 * DEGREES, distance: 2400 },
  },
  { name: "from-above", camera: { elevation: 89 * DEGREES } },
  { name: "close", camera: { azimuth: 250 * DEGREES, elevation: 20 * DEGREES, distance: 1500 } },
];

for (const view of VIEWS) {
  test(`the ground is where a ray cast says it is: ${view.name}`, async () => {
    const frame = await draw(view.name, view.camera);
    const counted = assertDepthMatchesRayCast(frame, [terrain]);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, counted);
    assert.ok(counted.ground >= 60, `only ${counted.ground} ground pixels were checked`);
    assertColorFollowsDepth(frame);
  });
}

test("ground that never was 16 bits is kept in 16 bits within half a step", async () => {
  // Hills 650 m high on a 5 by 5 grid, with two samples that have no data.
  const size = 5;
  const hills = Array.from(
    { length: size * size },
    (_, i) => 1830.37 + 650 * Math.sin(i / 3) ** 2 + 0.123 * i,
  );
  hills[7] = null;
  hills[24] = null;
  const spots = [
    [0, 0],
    [0.25, 0.5],
    [3.75, 2.75],
    // In the cell whose corner has no data, on the triangle that corner is
    // not part of, and then on the one it is.
    [2.8, 1.8],
    [2.2, 1.2],
    [9, 9],
  ];
  const kept = await callProbe(harness.page, "storedHeights", hills, size, spots);
  const real = hills.filter((height) => height !== null);
  const range = Math.max(...real) - Math.min(...real);
  // 65,535 means "no data", so the highest ground is stored as 65,534.
  assert.ok(Math.abs(kept.step - range / 65534) < 1e-6, `the step is ${kept.step}`);
  assert.ok(kept.step < 0.01);
  assert.equal(kept.storedBytes, size * size * 2);
  assert.equal(kept.missing, 2);
  // Half a step of rounding, and what a 32-bit float holds at these heights.
  const tolerance = kept.step / 2 + 2e-4;
  hills.forEach((height, i) => {
    if (height === null) return assert.equal(kept.heights[i], null, `sample ${i}`);
    assert.ok(Math.abs(kept.heights[i] - height) <= tolerance, `sample ${i}: ${kept.heights[i]}`);
  });
  assert.ok(Math.abs(kept.minHeight - Math.min(...real)) <= tolerance);
  assert.ok(Math.abs(kept.maxHeight - Math.max(...real)) <= tolerance);

  // The camera's ground lookup reads the same 16-bit values.
  const at = (column, row) => kept.heights[row * size + column];
  const near = (actual, expected) => Math.abs(actual - expected) < 1e-3;
  assert.ok(near(kept.ground[0], at(0, 0)));
  assert.ok(
    near(kept.ground[1], at(0, 0) + 0.25 * (at(1, 0) - at(0, 0)) + 0.5 * (at(0, 1) - at(0, 0))),
  );
  assert.ok(
    near(kept.ground[2], at(4, 3) + 0.25 * (at(3, 3) - at(4, 3)) + 0.25 * (at(4, 2) - at(4, 3))),
  );
  assert.ok(
    near(kept.ground[3], at(3, 2) + 0.2 * (at(2, 2) - at(3, 2)) + 0.2 * (at(3, 1) - at(3, 2))),
  );
  assert.equal(
    kept.ground[4],
    null,
    "ground was found on a triangle with a corner that has no data",
  );
  assert.equal(kept.ground[5], null, "ground was found outside the heightmap");

  // Flat ground has no range to divide, and ground with no data has no heights.
  const flat = await callProbe(harness.page, "storedHeights", [2400, 2400, 2400, 2400], 2, []);
  assert.deepEqual(flat.heights, [2400, 2400, 2400, 2400]);
  assert.deepEqual([flat.minHeight, flat.maxHeight, flat.missing], [2400, 2400, 0]);
  const empty = await callProbe(harness.page, "storedHeights", [null, null, null, null], 2, [
    [0.5, 0.5],
  ]);
  assert.deepEqual(empty.heights, [null, null, null, null]);
  assert.deepEqual([empty.minHeight, empty.maxHeight, empty.missing], [null, null, 4]);
  assert.deepEqual(empty.ground, [null]);
});

test("higher ground is drawn lighter", async () => {
  // The sun is straight overhead, so the slope matters least and the height
  // coloring shows.
  const frame = await draw("colors", { elevation: 60 * DEGREES }, undefined, {
    elevation: 90 * DEGREES,
  });
  let highest = 0;
  let lowest = 0;
  for (let i = 1; i < terrain.heights.length; i++) {
    if (terrain.heights[i] > terrain.heights[highest]) highest = i;
    if (terrain.heights[i] < terrain.heights[lowest]) lowest = i;
  }
  const worldOf = (index) => [
    terrain.west + (index % terrain.size) * terrain.spacing,
    terrain.north - Math.floor(index / terrain.size) * terrain.spacing,
    terrain.heights[index],
  ];
  const brightness = (index) => {
    const [x, y] = project(frame, worldOf(index));
    const [red, green, blue] = pixelAt(frame, x, y);
    return red + green + blue;
  };
  assert.ok(
    brightness(highest) > brightness(lowest) + 150,
    `summit ${brightness(highest)} should be much lighter than the low point ${brightness(lowest)}`,
  );
});

// One real tile, fetched and decoded in the browser by the app's own loader.

test("the real tile is whole ground with a summit inside it", () => {
  // The views below aim at the summit and at the steepest ground on each
  // edge, so they need a tile with no gaps and a top away from its edges.
  assert.equal(tile.heights.filter(Number.isNaN).length, 0, "the tile has samples with no data");
  assert.ok(tile.maxHeight - tile.minHeight > 300, "the tile is too flat to test lighting on");
  const last = tile.size - 1;
  for (const index of [highest.column, highest.row]) {
    assert.ok(index > 50 && index < last - 50, "the summit is on the tile's edge");
  }
});

/** World position of a sample of the tile. */
function tilePoint(column, row) {
  return [
    tile.west + column * tile.spacing,
    tile.north - row * tile.spacing,
    tile.heights[row * tile.size + column],
  ];
}

const summit = () => tilePoint(highest.column, highest.row);

const TILE_VIEWS = [
  // The camera the app opens with.
  { name: "tile-opening-view", camera: () => ({}) },
  // Close to the summit from the north, where one pixel is about one sample.
  {
    name: "tile-summit-from-north",
    camera: () => ({ target: summit(), azimuth: 0, elevation: 15 * DEGREES, distance: 200 }),
  },
  // Low from the west, looking along the ridge so near ground hides far ground.
  {
    name: "tile-low-from-west",
    camera: () => ({ azimuth: 270 * DEGREES, elevation: 6 * DEGREES, distance: 550 }),
  },
];

for (const view of TILE_VIEWS) {
  test(`the real tile is where a ray cast says it is: ${view.name}`, async () => {
    const frame = await draw(view.name, view.camera(), TILE_NAME);
    const counted = assertDepthMatchesRayCast(frame, [tile]);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, counted);
    assert.ok(counted.ground >= 60, `only ${counted.ground} ground pixels were checked`);
    assertColorFollowsDepth(frame);
  });
}

// Lighting.

/** A low sun from the east-south-east, so that some slopes are lit and some are in shade. */
const LOW_SIDE_SUN = { azimuth: 120 * DEGREES, elevation: 20 * DEGREES };
const SUNS = [
  { name: "starting sun", sun: {} },
  { name: "low side sun", sun: LOW_SIDE_SUN },
];

/** How far, in 8-bit steps, a pixel on the smooth test hills may be from the model. */
const SMOOTH_COLOR_TOLERANCE = 8;

for (const view of VIEWS) {
  test(`the hills are lit as the shading model says: ${view.name}`, async () => {
    for (const { name, sun } of SUNS) {
      const frame = await draw(
        `lit-${view.name}-${name.replaceAll(" ", "-")}`,
        view.camera,
        undefined,
        sun,
      );
      const { errors } = compareShading(frame, [terrain]);
      assert.ok(errors.length >= 60, `only ${errors.length} pixels were compared (${name})`);
      for (const { column, row, drawn, expected, off } of errors) {
        assert.ok(
          off <= SMOOTH_COLOR_TOLERANCE,
          `pixel (${column}, ${row}) with the ${name}: drawn ${drawn}, the model says ${expected}`,
        );
      }
    }
  });
}

// On real ground the slope under a pixel changes from one meter to the next,
// so single pixels can differ from the model. Most must still agree closely,
// and light and dark must fall in the same places.
for (const view of TILE_VIEWS) {
  test(`the real tile is lit as the shading model says: ${view.name}`, async () => {
    for (const { name, sun } of SUNS) {
      const frame = await draw(
        `lit-${view.name}-${name.replaceAll(" ", "-")}`,
        view.camera(),
        TILE_NAME,
        sun,
      );
      const { errors, drawnBrightness, expectedBrightness } = compareShading(frame, [tile]);
      assert.ok(errors.length >= 50, `only ${errors.length} pixels were compared (${name})`);
      const offs = errors.map((error) => error.off).sort((a, b) => a - b);
      const median = offs[Math.floor(offs.length / 2)];
      const together = correlation(drawnBrightness, expectedBrightness);
      if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, name, { median, together });
      assert.ok(median <= 3, `half the pixels are more than ${median} steps off (${name})`);
      assert.ok(
        together >= 0.95,
        `brightness follows the model only ${together.toFixed(3)} (${name})`,
      );
    }
  });
}

/** The brightness (red + green + blue) of the 3 by 3 pixels around a world point, averaged. */
function brightnessAround(frame, point) {
  const [x, y] = project(frame, point);
  let sum = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const [red, green, blue] = pixelAt(frame, x + dx, y + dy);
      sum += red + green + blue;
    }
  }
  return sum / 9;
}

test("a slope that faces the light is brighter than the one behind it", async () => {
  // The four flanks of the big hill, 300 m from its top, seen from above.
  let top = 0;
  for (let i = 1; i < terrain.heights.length; i++) {
    if (terrain.heights[i] > terrain.heights[top]) top = i;
  }
  const column = top % terrain.size;
  const row = Math.floor(top / terrain.size);
  const steps = Math.round(300 / terrain.spacing);
  const pointAt = (c, r) => [
    terrain.west + c * terrain.spacing,
    terrain.north - r * terrain.spacing,
    terrain.heights[r * terrain.size + c],
  ];
  const flanks = {
    north: pointAt(column, row - steps),
    east: pointAt(column + steps, row),
    south: pointAt(column, row + steps),
    west: pointAt(column - steps, row),
  };
  const opposite = { north: "south", east: "west", south: "north", west: "east" };
  const bearing = { north: 0, east: 90, south: 180, west: 270 };

  for (const side of Object.keys(flanks)) {
    const frame = await draw(`light-from-${side}`, { elevation: 89 * DEGREES }, undefined, {
      azimuth: bearing[side] * DEGREES,
      elevation: 20 * DEGREES,
    });
    const lit = brightnessAround(frame, flanks[side]);
    const shaded = brightnessAround(frame, flanks[opposite[side]]);
    assert.ok(
      lit > shaded + 100,
      `light from the ${side}: the ${side} flank is ${lit.toFixed(0)}, the ${opposite[side]} flank is ${shaded.toFixed(0)}`,
    );
  }
});

test("ground on the tile's edge is lit by its real slope", async () => {
  // A sample on the edge has no neighbor outside the tile, so its slope has
  // to be measured over one step, not two. On each edge of the real tile,
  // find the sample that drops or rises most steeply into the tile and look
  // straight down at it from 20 m.
  const last = tile.size - 1;
  const height = (column, row) => tile.heights[row * tile.size + column];
  const awayFromContour = (value) =>
    Math.abs(value / CONTOUR_INTERVAL - Math.round(value / CONTOUR_INTERVAL)) * CONTOUR_INTERVAL >
    3;
  const edges = {
    north: (i) => [
      [i, 0],
      [i, 1],
    ],
    south: (i) => [
      [i, last],
      [i, last - 1],
    ],
    west: (i) => [
      [0, i],
      [1, i],
    ],
    east: (i) => [
      [last, i],
      [last - 1, i],
    ],
  };

  for (const [name, samplesAt] of Object.entries(edges)) {
    let steepest = null;
    for (let i = 10; i < last - 10; i++) {
      const [onEdge, inside] = samplesAt(i);
      const step = Math.abs(height(...onEdge) - height(...inside));
      if (awayFromContour(height(...onEdge)) && (!steepest || step > steepest.step)) {
        steepest = { onEdge, inside, step };
      }
    }
    const worldOf = ([column, row]) => [
      tile.west + column * tile.spacing,
      tile.north - row * tile.spacing,
    ];
    const edgePoint = worldOf(steepest.onEdge);
    const insidePoint = worldOf(steepest.inside);
    // A tenth of the way from the edge sample toward its inside neighbor.
    const x = edgePoint[0] + (insidePoint[0] - edgePoint[0]) * 0.1;
    const y = edgePoint[1] + (insidePoint[1] - edgePoint[1]) * 0.1;
    const point = [x, y, heightAt(tile, x, y)];

    const frame = await draw(
      `edge-${name}`,
      { target: point, distance: 20, elevation: 89 * DEGREES },
      TILE_NAME,
    );
    const [pixelX, pixelY] = project(frame, point);
    const drawn = pixelAt(frame, pixelX, pixelY).slice(0, 3);
    const expected = shade(
      tile,
      point[2],
      shadedSlopeAt(tile, point, frame.eye, 0),
      frame.sunDirection,
    );
    if (process.env.RENDER_TEST_VERBOSE) console.log("edge", name, { drawn, expected });
    // The model here blends normals exactly as the renderer does, so the
    // match is close. A slope measured over the wrong distance is 9 or more off.
    assert.ok(
      colorDistance(drawn, expected) <= 3,
      `${name} edge, a step of ${steepest.step.toFixed(2)} m: drawn ${drawn}, the model says ${expected}`,
    );
  }
});

test("the sun sliders move the sun and say where it is", async () => {
  const moved = await moveSunSliders(harness.page, 90, 30);
  assert.equal(moved.panelHidden, false, "the panel is shown once the controls are attached");
  assert.ok(Math.abs(moved.azimuth - 90 * DEGREES) < 1e-9, `azimuth is ${moved.azimuth}`);
  assert.ok(Math.abs(moved.elevation - 30 * DEGREES) < 1e-9, `elevation is ${moved.elevation}`);
  assert.equal(moved.azimuthText, "90° E");
  assert.equal(moved.elevationText, "30°");
  // Once when attached, then once for each slider moved.
  assert.equal(moved.changes, 3);
});
