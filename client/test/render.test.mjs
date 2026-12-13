// Render test: draws real frames in headless Chrome and checks the pixels.
// It fails if the renderer draws nothing, draws in the wrong place, or
// raises a WebGPU error. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openHarness, renderFrame } from "./browser.mjs";
import { BACKGROUND, coverage, pixelAt, project, triangleArea, writePng } from "./image.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;

// The triangle's corners in world meters (X east, Y north, Z up). These
// repeat the values in src/shaders/triangle.wgsl on purpose: the test works
// out where they should land and compares that with what was drawn.
const APEX = [0, 700, 400];
const SOUTH_WEST = [-800, -500, 0];
const SOUTH_EAST = [800, -500, 0];
const CORNERS = [APEX, SOUTH_WEST, SOUTH_EAST];
const APEX_COLOR = [242, 247, 255];
const SOUTH_WEST_COLOR = [64, 140, 242];
const SOUTH_EAST_COLOR = [26, 64, 140];

const DEGREES = Math.PI / 180;

let harness;

before(async () => {
  harness = await openHarness();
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

/** Fails unless every corner is inside the frame, so area math needs no clipping. */
function assertAllInView(frame, points) {
  for (const [x, y] of points) {
    assert.ok(x > 0 && x < frame.width && y > 0 && y < frame.height, "corner is out of view");
  }
}

function assertNear(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: got ${actual.toFixed(3)}, expected ${expected.toFixed(3)} within ${tolerance}`,
  );
}

function assertColorNear(actual, expected, tolerance, message) {
  for (let channel = 0; channel < 3; channel++) {
    assert.ok(
      Math.abs(actual[channel] - expected[channel]) <= tolerance,
      `${message}: got ${actual.slice(0, 3)}, expected about ${expected}`,
    );
  }
}

/** A point a short way from `from` toward `to`. */
function toward(from, to, share) {
  return [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share];
}

test("the triangle is drawn where the camera puts it", async () => {
  const frame = await draw("default", {});
  const corners = CORNERS.map((corner) => project(frame, corner));
  assertAllInView(frame, corners);

  const drawn = coverage(frame);
  assert.ok(drawn.centroid, "nothing was drawn");

  const expectedFraction = triangleArea(corners) / (WIDTH * HEIGHT);
  assertNear(drawn.fraction, expectedFraction, 0.004, "share of the frame covered");

  const expectedCentroid = [
    (corners[0][0] + corners[1][0] + corners[2][0]) / 3,
    (corners[0][1] + corners[1][1] + corners[2][1]) / 3,
  ];
  assertNear(drawn.centroid[0], expectedCentroid[0], 1, "centroid x in pixels");
  assertNear(drawn.centroid[1], expectedCentroid[1], 1, "centroid y in pixels");

  // Just inside the apex the color is close to the apex color.
  const insideApex = toward(corners[0], expectedCentroid, 0.08);
  assertColorNear(pixelAt(frame, ...insideApex), APEX_COLOR, 30, "color near the apex");

  assert.deepEqual(pixelAt(frame, 2, 2).slice(0, 3), BACKGROUND, "top-left pixel is background");
});

test("north is away from a camera in the south and to the right of one in the east", async () => {
  // The apex is the triangle's north corner and its highest one.
  const fromSouth = await draw("from-south", { azimuth: 180 * DEGREES });
  const [apexS, westS, eastS] = CORNERS.map((corner) => project(fromSouth, corner));
  assertNear(apexS[0], WIDTH / 2, 0.5, "apex is centered left to right");
  assert.ok(apexS[1] < westS[1] && apexS[1] < eastS[1], "apex is above the base");
  assert.ok(westS[0] < eastS[0], "west is on the left");
  assertColorNear(
    pixelAt(fromSouth, ...toward(apexS, [WIDTH / 2, westS[1]], 0.08)),
    APEX_COLOR,
    30,
    "color near the apex",
  );

  // The two base corners have different colors, so a left-right mirror of
  // this symmetric triangle would still be caught.
  const middleS = [(apexS[0] + westS[0] + eastS[0]) / 3, (apexS[1] + westS[1] + eastS[1]) / 3];
  assertColorNear(
    pixelAt(fromSouth, ...toward(westS, middleS, 0.08)),
    SOUTH_WEST_COLOR,
    30,
    "color near the south-west corner",
  );
  assertColorNear(
    pixelAt(fromSouth, ...toward(eastS, middleS, 0.08)),
    SOUTH_EAST_COLOR,
    30,
    "color near the south-east corner",
  );

  const fromEast = await draw("from-east", { azimuth: 90 * DEGREES });
  const [apexE, westE, eastE] = CORNERS.map((corner) => project(fromEast, corner));
  assert.ok(apexE[0] > westE[0] && apexE[0] > eastE[0], "north is on the right");
  const drawn = coverage(fromEast);
  assert.ok(drawn.centroid, "nothing was drawn");
  assertAllInView(fromEast, [apexE, westE, eastE]);
  assertNear(
    drawn.fraction,
    triangleArea([apexE, westE, eastE]) / (WIDTH * HEIGHT),
    0.004,
    "share of the frame covered from the east",
  );
});

test("moving the camera closer makes the triangle larger", async () => {
  const far = coverage(await draw("far", { azimuth: 180 * DEGREES, distance: 5200 }));
  const near = coverage(await draw("near", { azimuth: 180 * DEGREES, distance: 2600 }));
  // Half the distance is about twice the size on each axis.
  assertNear(near.fraction / far.fraction, 4, 0.6, "coverage ratio for half the distance");
});
