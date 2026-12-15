// Render test: draws real frames in headless Chrome and checks the pixels.
// It fails if the terrain is drawn in the wrong place, if nearer ground does
// not hide farther ground, or if WebGPU raises an error. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { loadTerrain, moveSunSliders, openHarness, renderFrame, tileError } from "./browser.mjs";
import { BACKGROUND, depthAt, pixelAt, project, rayThrough, writePng } from "./image.mjs";
import { blendedGradientAt, castRay, gradientAt, heightAt } from "./raycast.mjs";
import { CONTOUR_INTERVAL, shade } from "./shade.mjs";
import { TILE_NAME, decodeHeights, manifest } from "./tile-file.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const DEGREES = Math.PI / 180;

/** Pixels between the rays that are checked against the depth buffer. */
const SAMPLE_STEP = 16;
/** How closely the GPU and the CPU must agree on depth, as a share of the value. */
const DEPTH_TOLERANCE = 0.005;
/** A pixel whose corners differ in depth by more than this share is on an edge. */
const MAX_SPREAD = 0.05;

let harness;
/** The made-up hills, and the real tile as the app's loader decoded it in the browser. */
let terrain;
let tile;

before(async () => {
  harness = await openHarness();
  terrain = await loadTerrain(harness.page);
  tile = await loadTerrain(harness.page, TILE_NAME);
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

/** The depth-buffer value the CPU expects along a ray through (x, y), or 0 for sky. */
function expectedDepthOf(ground, frame, x, y) {
  const hit = castRay(ground, frame.eye, rayThrough(frame, x, y));
  return hit ? project(frame, hit)[2] : 0;
}

/**
 * Compares the depth buffer with a CPU ray cast on a grid of pixels.
 * Returns how many pixels showed ground and how many showed sky.
 */
function assertDepthMatchesRayCast(frame, heightmap) {
  const expectedDepth = (x, y) => expectedDepthOf(heightmap, frame, x, y);
  let ground = 0;
  let sky = 0;
  for (let row = SAMPLE_STEP / 2; row < HEIGHT; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < WIDTH; column += SAMPLE_STEP) {
      const expected = expectedDepth(column + 0.5, row + 0.5);

      // The pixel's corners bracket what its center can show. On a ridge
      // line or the tile's edge the corners see something much nearer or
      // farther than each other. Those pixels are skipped: which side the
      // GPU picks there is a rounding question, not a bug.
      const around = [
        expected,
        expectedDepth(column, row),
        expectedDepth(column + 1, row),
        expectedDepth(column, row + 1),
        expectedDepth(column + 1, row + 1),
      ];
      const nearest = Math.max(...around);
      const farthest = Math.min(...around);
      const mixed = farthest === 0 && nearest !== 0;
      if (mixed || nearest > farthest * (1 + MAX_SPREAD)) continue;

      const drawn = depthAt(frame, column, row);
      const where = `pixel (${column}, ${row})`;
      if (nearest === 0) {
        assert.equal(drawn, 0, `${where} should be sky but has depth ${drawn}`);
        sky++;
      } else {
        assert.ok(
          drawn >= farthest * (1 - DEPTH_TOLERANCE) && drawn <= nearest * (1 + DEPTH_TOLERANCE),
          `${where}: depth buffer has ${drawn}, ray cast expects ${farthest} to ${nearest}`,
        );
        ground++;
      }
    }
  }
  return { ground, sky };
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

/** Largest difference between the 8-bit channels of two colors. */
function colorDistance(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/**
 * Compares the color image with the shading model worked out on the CPU, on
 * the same grid of pixels as the depth check. The slope comes from the ray
 * cast's own triangle, not from the shader's arithmetic. Returns how far off
 * each compared pixel was, and what both sides said its brightness is.
 */
function compareShading(frame, heightmap) {
  const errors = [];
  const drawnBrightness = [];
  const expectedBrightness = [];
  for (let row = SAMPLE_STEP / 2; row < HEIGHT; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < WIDTH; column += SAMPLE_STEP) {
      // The pixel's center and corners, as in the depth check.
      const points = [
        [column + 0.5, row + 0.5],
        [column, row],
        [column + 1, row],
        [column, row + 1],
        [column + 1, row + 1],
      ];
      const hits = points.map(([x, y]) => castRay(heightmap, frame.eye, rayThrough(frame, x, y)));
      if (hits.some((hit) => hit === null)) continue;

      // Skip a pixel that straddles a ridge line, where the corners see
      // ground at very different distances.
      const depths = hits.map((hit) => project(frame, hit)[2]);
      if (Math.max(...depths) > Math.min(...depths) * (1 + MAX_SPREAD)) continue;

      // Skip a pixel a contour line may cross. The pixel spans a range of
      // heights. A line is safely away when the nearest contour height is
      // more than two of those ranges from every corner.
      const heights = hits.map((hit) => hit[2]);
      const range = Math.max(...heights) - Math.min(...heights);
      const toContour = Math.min(
        ...heights.map((height) => {
          const level = height / CONTOUR_INTERVAL;
          return Math.abs(level - Math.round(level)) * CONTOUR_INTERVAL;
        }),
      );
      if (toContour < 2 * range + 0.5) continue;

      const [center] = hits;
      const gradient = gradientAt(heightmap, center[0], center[1]);
      const expected = shade(heightmap, center[2], gradient, frame.sunDirection);
      const drawn = pixelAt(frame, column, row).slice(0, 3);
      errors.push({ column, row, drawn, expected, off: colorDistance(drawn, expected) });
      drawnBrightness.push(drawn[0] + drawn[1] + drawn[2]);
      expectedBrightness.push(expected[0] + expected[1] + expected[2]);
    }
  }
  return { errors, drawnBrightness, expectedBrightness };
}

/** How closely two lists of numbers rise and fall together: 1 is exactly, 0 is not at all. */
function correlation(a, b) {
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const meanA = mean(a);
  const meanB = mean(b);
  let both = 0;
  let onlyA = 0;
  let onlyB = 0;
  for (let i = 0; i < a.length; i++) {
    both += (a[i] - meanA) * (b[i] - meanB);
    onlyA += (a[i] - meanA) ** 2;
    onlyB += (b[i] - meanB) ** 2;
  }
  return both / Math.sqrt(onlyA * onlyB);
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
    const counted = assertDepthMatchesRayCast(frame, terrain);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, counted);
    assert.ok(counted.ground >= 60, `only ${counted.ground} ground pixels were checked`);
    assertColorFollowsDepth(frame);
  });
}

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

// The real tile, loaded in the browser by the app's own loader.

test("the app decodes the tile to the same heights as the test's own decoder", () => {
  const expected = decodeHeights();
  assert.equal(tile.size, manifest.size);
  assert.equal(tile.spacing, manifest.spacing);
  assert.equal(tile.heights.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    if (tile.heights[i] !== expected[i]) {
      assert.fail(`sample ${i} is ${tile.heights[i]} in the app and ${expected[i]} on disk`);
    }
  }
});

test("the tile sits around the world origin, and the origin maps back to the tile", () => {
  const half = ((manifest.size - 1) * manifest.spacing) / 2;
  assert.equal(tile.west, -half);
  assert.equal(tile.north, half);
  // Local (0, 0) plus the origin must give back the map coordinates in the manifest.
  assert.equal(tile.origin.easting + tile.west, manifest.west);
  assert.equal(tile.origin.northing + tile.north, manifest.north);
});

test("a tile that is not there is an error, not an empty tile", async () => {
  const message = await tileError(harness.page, "/tiles/no-such-tile/");
  assert.match(String(message), /manifest\.json answered 404/);
});

/** World position of a sample of the tile. */
function tilePoint(column, row) {
  return [
    tile.west + column * tile.spacing,
    tile.north - row * tile.spacing,
    tile.heights[row * tile.size + column],
  ];
}

const summit = () => tilePoint(manifest.highestSample.column, manifest.highestSample.row);

const TILE_VIEWS = [
  // The camera the app opens with.
  { name: "tile-opening-view", camera: () => ({}) },
  // Close to the summit from the north, where one pixel is about one sample.
  {
    name: "tile-summit-from-north",
    camera: () => ({ target: summit(), azimuth: 0, elevation: 15 * DEGREES, distance: 400 }),
  },
  // Low from the west, looking along the ridge so near ground hides far ground.
  {
    name: "tile-low-from-west",
    camera: () => ({ azimuth: 270 * DEGREES, elevation: 6 * DEGREES, distance: 1100 }),
  },
];

for (const view of TILE_VIEWS) {
  test(`the real tile is where a ray cast says it is: ${view.name}`, async () => {
    const frame = await draw(view.name, view.camera(), TILE_NAME);
    const counted = assertDepthMatchesRayCast(frame, tile);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, counted);
    assert.ok(counted.ground >= 60, `only ${counted.ground} ground pixels were checked`);
    assertColorFollowsDepth(frame);
  });
}

test("the opening view frames the whole tile", async () => {
  const frame = await draw("tile-framing", {}, TILE_NAME);
  const last = tile.size - 1;
  const corners = {
    northWest: [0, 0],
    northEast: [last, 0],
    southWest: [0, last],
    southEast: [last, last],
  };
  for (const [name, [column, row]] of Object.entries(corners)) {
    const [x, y] = project(frame, tilePoint(column, row));
    assert.ok(
      x >= 0 && x <= WIDTH && y >= 0 && y <= HEIGHT,
      `the ${name} corner lands at (${x.toFixed(0)}, ${y.toFixed(0)}), outside the frame`,
    );
  }
  let drawn = 0;
  for (let i = 0; i < frame.depth.length; i++) if (frame.depth[i] !== 0) drawn++;
  const share = drawn / frame.depth.length;
  assert.ok(share > 0.25, `the tile fills only ${(share * 100).toFixed(0)}% of the frame`);
});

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
      const { errors } = compareShading(frame, terrain);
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
      const { errors, drawnBrightness, expectedBrightness } = compareShading(frame, tile);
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
    const expected = shade(tile, point[2], blendedGradientAt(tile, x, y), frame.sunDirection);
    if (process.env.RENDER_TEST_VERBOSE) console.log("edge", name, { drawn, expected });
    // The model here blends slopes exactly as the renderer does, so the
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
