// Checks shared by the render tests: a drawn frame against the same view
// worked out on the CPU. The ground is whatever the test says was drawn, one
// heightmap or many tiles at different levels of detail.

import assert from "node:assert/strict";
import { depthAt, pixelAt, project, rayThrough } from "./image.mjs";
import { castRay, gradientAt } from "./raycast.mjs";
import { CONTOUR_INTERVAL, shade } from "./shade.mjs";

/** Pixels between the rays that are checked against the frame. */
export const SAMPLE_STEP = 16;
/** How closely the GPU and the CPU must agree on depth, as a share of the value. */
const DEPTH_TOLERANCE = 0.005;
/** A pixel whose corners differ in depth by more than this share is on an edge. */
export const MAX_SPREAD = 0.05;
/** How far a ray is followed, in meters. Farther than any test camera stands. */
const MAX_DISTANCE = 200_000;

/**
 * The nearest point where a ray meets any of the heightmaps, with the
 * heightmap it met, or null if it meets none. Tiles drawn together do not
 * overlap, so the nearest hit is the ground the frame should show.
 */
export function castRayAt(heightmaps, origin, direction) {
  let nearest = null;
  for (const heightmap of heightmaps) {
    const point = castRay(heightmap, origin, direction, MAX_DISTANCE);
    if (!point) continue;
    const distance = Math.hypot(point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]);
    if (!nearest || distance < nearest.distance) nearest = { point, heightmap, distance };
  }
  return nearest;
}

/** The depth-buffer value the CPU expects along a ray through (x, y), or 0 for sky. */
function expectedDepthOf(heightmaps, frame, x, y) {
  const hit = castRayAt(heightmaps, frame.eye, rayThrough(frame, x, y));
  return hit ? project(frame, hit.point)[2] : 0;
}

/**
 * Compares the depth buffer with a CPU ray cast of the heightmaps that were
 * drawn, on a grid of pixels. Returns how many pixels showed ground and how
 * many showed sky.
 */
export function assertDepthMatchesRayCast(frame, heightmaps) {
  const expectedDepth = (x, y) => expectedDepthOf(heightmaps, frame, x, y);
  let ground = 0;
  let sky = 0;
  for (let row = SAMPLE_STEP / 2; row < frame.height; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < frame.width; column += SAMPLE_STEP) {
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

/**
 * How far the depth buffer is from a ray cast of the heightmaps, as a share
 * of the depth, at each checked pixel that shows ground away from an edge.
 * The depth check above allows for rounding at any distance. This measures
 * how close the two really are, to tell one shape of the ground from another.
 */
export function depthErrors(frame, heightmaps) {
  const expectedDepth = (x, y) => expectedDepthOf(heightmaps, frame, x, y);
  const errors = [];
  for (let row = SAMPLE_STEP / 2; row < frame.height; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < frame.width; column += SAMPLE_STEP) {
      const expected = expectedDepth(column + 0.5, row + 0.5);
      const around = [
        expected,
        expectedDepth(column, row),
        expectedDepth(column + 1, row),
        expectedDepth(column, row + 1),
        expectedDepth(column + 1, row + 1),
      ];
      const farthest = Math.min(...around);
      if (farthest === 0 || Math.max(...around) > farthest * (1 + MAX_SPREAD)) continue;
      const drawn = depthAt(frame, column, row);
      if (drawn === 0) continue;
      errors.push(Math.abs(drawn - expected) / expected);
    }
  }
  return errors;
}

/** Largest difference between the 8-bit channels of two colors. */
export function colorDistance(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/**
 * Compares the color image with the shading model worked out on the CPU, on
 * the same grid of pixels as the depth check. The slope comes from the ray
 * cast's own triangle, not from the shader's arithmetic, unless `slopeAt`
 * gives another for a heightmap and a point on it. Returns how far off
 * each compared pixel was, and what both sides said its brightness is.
 * `colorRange` holds the `minHeight` and `maxHeight` the ground color runs
 * between: the heightmap's own for one heightmap, and the whole pyramid's
 * for tiles drawn together. `lightAt` says how much of its light the sun
 * gives at a point, for a frame with cast shadows: it is given the
 * heightmap that was hit, the point, and the hits of the pixel's center
 * and corners.
 */
export function compareShading(
  frame,
  heightmaps,
  colorRange = heightmaps[0],
  slopeAt = (heightmap, point) => gradientAt(heightmap, point[0], point[1]),
  layers = {},
  lightAt = () => frame.sunLight,
) {
  const errors = [];
  const drawnBrightness = [];
  const expectedBrightness = [];
  for (let row = SAMPLE_STEP / 2; row < frame.height; row += SAMPLE_STEP) {
    for (let column = SAMPLE_STEP / 2; column < frame.width; column += SAMPLE_STEP) {
      // The pixel's center and corners, as in the depth check.
      const points = [
        [column + 0.5, row + 0.5],
        [column, row],
        [column + 1, row],
        [column, row + 1],
        [column + 1, row + 1],
      ];
      const found = points.map(([x, y]) =>
        castRayAt(heightmaps, frame.eye, rayThrough(frame, x, y)),
      );
      if (found.some((hit) => hit === null)) continue;
      const hits = found.map((hit) => hit.point);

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
      const gradient = slopeAt(found[0].heightmap, center);
      if (Number.isNaN(gradient[0] + gradient[1])) continue;
      // Layers that differ from place to place are given as a function of the place.
      // Such a function is also given where the pixel's corners fall, and
      // answers null for a pixel it cannot say: one an arrow's edge crosses.
      const laid = typeof layers === "function" ? layers(center, hits) : layers;
      if (laid === null) continue;
      // How much of its light the sun gives at this pixel: the frame's, or
      // less in the shade of other ground. Null for a pixel that cannot be
      // said, such as one a shadow's edge crosses.
      const sunLight = lightAt(found[0].heightmap, center, found);
      if (sunLight === null) continue;
      const expected = shade(colorRange, center[2], gradient, frame.sunDirection, laid, sunLight);
      const drawn = pixelAt(frame, column, row).slice(0, 3);
      errors.push({
        column,
        row,
        drawn,
        expected,
        off: colorDistance(drawn, expected),
        height: center[2],
        gradient,
        sunLight,
        point: center,
      });
      drawnBrightness.push(drawn[0] + drawn[1] + drawn[2]);
      expectedBrightness.push(expected[0] + expected[1] + expected[2]);
    }
  }
  return { errors, drawnBrightness, expectedBrightness };
}

/** How closely two lists of numbers rise and fall together: 1 is exactly, 0 is not at all. */
export function correlation(a, b) {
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
