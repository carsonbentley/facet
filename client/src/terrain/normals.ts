// A tile's surface normals, worked out once from its heights and kept in a
// texture, so that lighting a pixel is two filtered reads of that texture
// and not thirty reads of the heightmap.
//
// The texture holds one picture of normals for each level of detail the tile
// can be drawn at: its own samples, every second one, every fourth, and so
// on. Far ground is lit with the coarser level its distance calls for (see
// "Changing level without a pop" in docs/architecture/renderer/streaming.md),
// and a coarser level's normals are measured over its own, wider spacing.
// They are not an average of the finer ones.
//
// This file runs in the decode worker for streamed tiles and on the page
// for anything else, and has no imports for that reason.

/** Where one level's normals are in the texture, in texels. */
export interface NormalLevel {
  x: number;
  y: number;
  /** Samples along each side of this level: every `step`-th of the tile's. */
  size: number;
  /** How many of the tile's samples apart this level's are. */
  step: number;
}

export interface NormalLayout {
  width: number;
  height: number;
  /** Index 0 is the tile's own samples. */
  levels: NormalLevel[];
}

/** Bytes a texel takes: the east and north parts of the normal, a signed byte each. */
export const NORMAL_TEXEL_BYTES = 2;

/**
 * How the levels are laid out for a tile of `size` samples a side. The
 * tile's own level is in the north-west corner. The coarser ones are in a
 * column to its east, one under the other. `normal_origin` in terrain.wgsl
 * finds them by the same arithmetic.
 *
 * A level exists as long as its step divides the tile's side, as in the
 * shader's `morph_at`. A graphics card's own chain of smaller copies cannot
 * be used: it halves 513 to 256, and the level above has 257 samples.
 */
export function normalLayout(size: number): NormalLayout {
  const cells = size - 1;
  const levels: NormalLevel[] = [{ x: 0, y: 0, size, step: 1 }];
  let y = 0;
  for (let step = 2; cells > 0 && cells % step === 0; step *= 2) {
    const levelSize = cells / step + 1;
    levels.push({ x: size, y, size: levelSize, step });
    y += levelSize;
  }
  const column = levels.length > 1 ? (levels[1] as NormalLevel).size : 0;
  return { width: size + column, height: Math.max(size, y), levels };
}

/** Bytes the normal texture of a tile of `size` samples a side takes. */
export function normalBytes(size: number): number {
  const { width, height } = normalLayout(size);
  return width * height * NORMAL_TEXEL_BYTES;
}

/**
 * The normal texture of a tile: for every level, the unit normal at each
 * sample, as its east and north parts in signed bytes (-127 to 127 for -1
 * to 1). The up part is what is left of the unit length.
 *
 * The slope at a sample is the height difference between its neighbors on
 * either side, over the distance between them. On the tile's edge, or
 * beside a sample with no data (NaN), there is no neighbor on that side, so
 * the sample itself stands in and the distance is one step instead of two.
 * A sample with no data gets the average of the neighbors that have some,
 * so that the ground beside a hole is not lit as if the hole were flat.
 *
 * Plain loops throughout: this runs for every tile that arrives.
 */
export function bakeNormals(heights: Float32Array, size: number, spacing: number): Int8Array {
  const layout = normalLayout(size);
  const row = layout.width * NORMAL_TEXEL_BYTES;
  const out = new Int8Array(row * layout.height);
  const last = size - 1;
  for (const level of layout.levels) {
    const { step } = level;
    const lastOfLevel = level.size - 1;
    // Away from the edges both neighbors are two steps apart.
    const acrossTwo = 1 / (2 * step * spacing);
    const rowStep = step * size;
    let holes = 0;
    for (let r = 0; r <= lastOfLevel; r++) {
      const sampleRow = r * step;
      let at = (level.y + r) * row + level.x * NORMAL_TEXEL_BYTES;
      let sample = sampleRow * size;
      const inside = r > 0 && r < lastOfLevel;
      for (let c = 0; c <= lastOfLevel; c++, at += NORMAL_TEXEL_BYTES, sample += step) {
        let riseEast = NaN;
        let riseNorth = NaN;
        if (inside && c > 0 && c < lastOfLevel) {
          riseEast =
            ((heights[sample + step] as number) - (heights[sample - step] as number)) * acrossTwo;
          riseNorth =
            ((heights[sample - rowStep] as number) - (heights[sample + rowStep] as number)) *
            acrossTwo;
        }
        // NaN is the one value that is not equal to itself. Here it means
        // the sample is on an edge or has a neighbor with no data.
        if (riseEast !== riseEast || riseNorth !== riseNorth) {
          const own = heights[sample] as number;
          if (own !== own) {
            holes++;
            continue;
          }
          const sampleColumn = c * step;
          let west = sampleColumn - step < 0 ? sampleColumn : sampleColumn - step;
          let east = sampleColumn + step > last ? sampleColumn : sampleColumn + step;
          let north = sampleRow - step < 0 ? sampleRow : sampleRow - step;
          let south = sampleRow + step > last ? sampleRow : sampleRow + step;
          let westHeight = heights[sampleRow * size + west] as number;
          let eastHeight = heights[sampleRow * size + east] as number;
          let northHeight = heights[north * size + sampleColumn] as number;
          let southHeight = heights[south * size + sampleColumn] as number;
          if (westHeight !== westHeight) {
            west = sampleColumn;
            westHeight = own;
          }
          if (eastHeight !== eastHeight) {
            east = sampleColumn;
            eastHeight = own;
          }
          if (northHeight !== northHeight) {
            north = sampleRow;
            northHeight = own;
          }
          if (southHeight !== southHeight) {
            south = sampleRow;
            southHeight = own;
          }
          riseEast = east > west ? (eastHeight - westHeight) / ((east - west) * spacing) : 0;
          riseNorth = south > north ? (northHeight - southHeight) / ((south - north) * spacing) : 0;
        }
        // The normal leans away from uphill: normalize(-rise east, -rise north, 1).
        const scale = 127 / Math.sqrt(riseEast * riseEast + riseNorth * riseNorth + 1);
        // Rounded to the nearest whole number, as Math.round does it, without the call.
        out[at] = ((127.5 - riseEast * scale) | 0) - 127;
        out[at + 1] = ((127.5 - riseNorth * scale) | 0) - 127;
      }
    }
    if (holes > 0) fillHoles(out, row, level, heights, size);
  }
  return out;
}

/** Gives each sample with no data the average normal of its four neighbors that have data. */
function fillHoles(
  out: Int8Array,
  row: number,
  level: NormalLevel,
  heights: Float32Array,
  size: number,
): void {
  const { step } = level;
  const present = (c: number, r: number): boolean => {
    if (c < 0 || r < 0 || c >= level.size || r >= level.size) return false;
    const height = heights[r * step * size + c * step] as number;
    return height === height;
  };
  const neighbors = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const;
  for (let r = 0; r < level.size; r++) {
    for (let c = 0; c < level.size; c++) {
      if (present(c, r)) continue;
      let east = 0;
      let north = 0;
      let count = 0;
      for (const [dc, dr] of neighbors) {
        if (!present(c + dc, r + dr)) continue;
        const from = (level.y + r + dr) * row + (level.x + c + dc) * NORMAL_TEXEL_BYTES;
        east += out[from] as number;
        north += out[from + 1] as number;
        count++;
      }
      if (count === 0) continue;
      const at = (level.y + r) * row + (level.x + c) * NORMAL_TEXEL_BYTES;
      out[at] = Math.round(east / count);
      out[at + 1] = Math.round(north / count);
    }
  }
}
