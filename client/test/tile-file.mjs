// Reads the committed M1 tile straight from disk, using only the decoding
// steps its manifest describes. This is the tests' own decoder, written
// separately from the one in the app so the two can be compared.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export const TILE_NAME = "m1-baldy";
const TILE_DIR = new URL(`../public/tiles/${TILE_NAME}/`, import.meta.url);

export const manifest = JSON.parse(readFileSync(new URL("manifest.json", TILE_DIR), "utf8"));
export const file = readFileSync(new URL(manifest.heights.file, TILE_DIR));

/** Decodes "uint16-row-delta": a running sum along each row, wrapping at 65536. */
export function decodeHeights() {
  const { size } = manifest;
  const { base, step } = manifest.heights;
  const bytes = gunzipSync(file);
  assert.equal(bytes.length, size * size * 2, "unpacked size");
  const heights = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    let stored = 0;
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      stored = (stored + bytes.readUInt16LE(index * 2)) & 0xffff;
      heights[index] = base + stored * step;
    }
  }
  return heights;
}
