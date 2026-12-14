// Render test: draws real frames in headless Chrome and checks the pixels.
// It fails if the terrain is drawn in the wrong place, if nearer ground does
// not hide farther ground, or if WebGPU raises an error. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { loadTerrain, openHarness, renderFrame } from "./browser.mjs";
import { BACKGROUND, depthAt, pixelAt, project, rayThrough, writePng } from "./image.mjs";
import { castRay } from "./raycast.mjs";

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
let terrain;

before(async () => {
  harness = await openHarness();
  terrain = await loadTerrain(harness.page);
});

after(async () => {
  await harness?.close();
});

/** Draws a frame, saves it as a PNG for inspection, and returns it. */
async function draw(name, camera) {
  const frame = await renderFrame(harness.page, camera, WIDTH, HEIGHT);
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

/** The depth-buffer value the CPU expects along a ray through (x, y), or 0 for sky. */
function expectedDepth(frame, x, y) {
  const hit = castRay(terrain, frame.eye, rayThrough(frame, x, y));
  return hit ? project(frame, hit)[2] : 0;
}

/**
 * Compares the depth buffer with a CPU ray cast on a grid of pixels.
 * Returns how many pixels showed ground and how many showed sky.
 */
function assertDepthMatchesRayCast(frame) {
  let ground = 0;
  let sky = 0;
  for (let row = SAMPLE_STEP / 2; row < HEIGHT; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < WIDTH; column += SAMPLE_STEP) {
      const expected = expectedDepth(frame, column + 0.5, row + 0.5);

      // The pixel's corners bracket what its center can show. On a ridge
      // line or the tile's edge the corners see something much nearer or
      // farther than each other. Those pixels are skipped: which side the
      // GPU picks there is a rounding question, not a bug.
      const around = [
        expected,
        expectedDepth(frame, column, row),
        expectedDepth(frame, column + 1, row),
        expectedDepth(frame, column, row + 1),
        expectedDepth(frame, column + 1, row + 1),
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
    const counted = assertDepthMatchesRayCast(frame);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, counted);
    assert.ok(counted.ground >= 60, `only ${counted.ground} ground pixels were checked`);
    assertColorFollowsDepth(frame);
  });
}

test("higher ground is drawn lighter", async () => {
  const frame = await draw("colors", { elevation: 60 * DEGREES });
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
