// A decoder for Facet terrain tiles (the FHT1 format of ADR 010), written
// from the decision record and not from the Python encoder, so the two can
// be checked against each other.

const HEADER_BYTES = 16;
export const NO_DATA = 0xffff;

/**
 * Decodes one tile's bytes, after the brotli layer has been removed.
 * Returns its base, step and size, the stored whole steps, and the heights
 * in meters with NaN where the tile has no data.
 */
export function decodeTile(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "FHT1") throw new Error(`Not a terrain tile: starts with "${magic}"`);
  const base = view.getFloat32(4, true);
  const step = view.getFloat32(8, true);
  const size = view.getUint16(12, true);
  const count = size * size;
  if (bytes.byteLength !== HEADER_BYTES + 2 * count) {
    throw new Error("The tile's length does not match its header");
  }

  const stored = new Uint16Array(count);
  const heights = new Float32Array(count);
  for (let row = 0, i = 0; row < size; row++) {
    let alongRow = 0;
    for (let column = 0; column < size; column++, i++) {
      // Join the low and high bytes, then undo the sign fold.
      const folded = bytes[HEADER_BYTES + i] | (bytes[HEADER_BYTES + count + i] << 8);
      const residual = (folded >>> 1) ^ -(folded & 1);
      // Running sum along the row, then add the sample above.
      alongRow = (alongRow + residual) & 0xffff;
      const value = row > 0 ? (alongRow + stored[i - size]) & 0xffff : alongRow;
      stored[i] = value;
      heights[i] = value === NO_DATA ? NaN : base + value * step;
    }
  }
  return { base, step, size, stored, heights };
}
