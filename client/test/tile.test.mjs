// Checks the committed M1 terrain tile against its manifest, using only the
// decoding steps the manifest describes. If someone regenerates one file
// without the other, or changes the encoding, this fails.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decodeHeights, file, manifest } from "./tile-file.mjs";

test("the tile file is the one the manifest describes", () => {
  assert.equal(manifest.heights.compression, "gzip");
  assert.equal(manifest.heights.encoding, "uint16-row-delta");
  assert.equal(manifest.heights.byteOrder, "little");
  assert.equal(file.length, manifest.heights.bytes);
  assert.equal(createHash("sha256").update(file).digest("hex"), manifest.heights.sha256);
});

test("the decoded heights match the manifest's range and summit", () => {
  const heights = decodeHeights();
  let min = Infinity;
  let max = -Infinity;
  let highest = 0;
  for (let i = 0; i < heights.length; i++) {
    const height = heights[i];
    if (height < min) min = height;
    if (height > max) {
      max = height;
      highest = i;
    }
  }
  // Stored values are rounded to one step, so allow half a step plus float32 rounding.
  const tolerance = manifest.heights.step / 2 + 0.001;
  assert.ok(Math.abs(min - manifest.minHeight) <= tolerance, `lowest height is ${min}`);
  assert.ok(Math.abs(max - manifest.maxHeight) <= tolerance, `highest height is ${max}`);
  assert.equal(highest % manifest.size, manifest.highestSample.column);
  assert.equal(Math.floor(highest / manifest.size), manifest.highestSample.row);
});

test("the ground is continuous: no spikes or holes between neighbors", () => {
  const heights = decodeHeights();
  const { size, spacing } = manifest;
  let steepest = 0;
  for (let row = 0; row < size; row++) {
    for (let column = 1; column < size; column++) {
      const index = row * size + column;
      steepest = Math.max(steepest, Math.abs(heights[index] - heights[index - 1]));
    }
  }
  for (let row = 1; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      steepest = Math.max(steepest, Math.abs(heights[index] - heights[index - size]));
    }
  }
  // A cliff can be very steep, but a decoding slip shows up as jumps of
  // hundreds of meters between samples one meter apart.
  assert.ok(steepest < 25 * spacing, `largest step between neighbors is ${steepest} m`);
});
