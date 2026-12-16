// Checks the terrain tile format from the browser's side. The pipeline
// (pipeline/pyramid) commits one real tile from its test area with a list of
// heights taken straight from the mosaic. This test decodes that tile with
// separate JavaScript code and expects the same ground.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { decodeTile, NO_DATA } from "./fht1.mjs";

const RESULTS = new URL("../../pipeline/pyramid/results/alta-seam/", import.meta.url);
const sample = JSON.parse(readFileSync(new URL("sample.json", RESULTS), "utf8"));
const manifest = JSON.parse(readFileSync(new URL("manifest.json", RESULTS), "utf8"));
// The storage host sends the file with Content-Encoding: br and the browser
// removes that layer. Here Node does.
const tile = decodeTile(brotliDecompressSync(readFileSync(new URL(sample.tile, RESULTS))));
// Half a step of rounding, plus what a 32-bit float can hold at these heights.
const tolerance = sample.step / 2 + 3e-4;

test("the tile's header matches the manifest", () => {
  assert.equal(tile.size, manifest.tileSamples);
  const level = manifest.levels.find((entry) => entry.level === sample.level);
  assert.ok(Math.abs(tile.step - level.step) < 1e-7);
  assert.ok(Number.isInteger(tile.base));
  const [, column, row] = sample.tile.match(/^\d+\/(\d+)\/(\d+)\.bin$/).map(Number);
  assert.ok(level.tiles.some(([c, r]) => c === column && r === row));
});

test("the tile has data exactly where the mosaic does", () => {
  const withData = tile.stored.reduce((count, value) => count + (value !== NO_DATA ? 1 : 0), 0);
  assert.equal(withData, sample.samplesWithData);
  assert.equal(
    tile.heights.filter((height) => Number.isNaN(height)).length,
    tile.size ** 2 - withData,
  );
});

test("decoded heights match the mosaic within half a step", () => {
  for (const { row, column, height } of sample.mosaicHeights) {
    const decoded = tile.heights[row * tile.size + column];
    assert.ok(
      Math.abs(decoded - height) <= tolerance,
      `row ${row}, column ${column}: decoded ${decoded}, mosaic ${height}`,
    );
  }
});

test("the lowest and highest decoded heights are the mosaic's", () => {
  const heights = tile.heights.filter((height) => !Number.isNaN(height));
  const lowest = heights.reduce((a, b) => Math.min(a, b));
  const highest = heights.reduce((a, b) => Math.max(a, b));
  assert.ok(Math.abs(lowest - sample.minHeight) <= tolerance);
  assert.ok(Math.abs(highest - sample.maxHeight) <= tolerance);
  // The base is a whole number at or below the lowest height.
  assert.ok(tile.base <= lowest && lowest - tile.base < 1 + tolerance);
});

test("a file that is not a tile is refused", () => {
  assert.throws(() => decodeTile(new Uint8Array(16)), /Not a terrain tile/);
});
