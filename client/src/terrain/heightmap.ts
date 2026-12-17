// A heightmap is a square grid of ground heights. It is laid out like the
// source rasters: row 0 is the north edge, column 0 is the west edge.

/** The stored value that means "no data here". Also in terrain.wgsl. */
export const NO_DATA = 0xffff;

export interface Heightmap {
  /** Samples along each side. */
  size: number;
  /** Meters between neighboring samples. */
  spacing: number;
  /** World X (east) of column 0, in meters. */
  west: number;
  /** World Y (north) of row 0, in meters. */
  north: number;
  /**
   * Heights as whole steps above `base`, row by row from the north-west
   * corner: `row * size + column`. A sample's height in meters is
   * `base + stored * step`. NO_DATA where the ground was not surveyed.
   *
   * These are the 16-bit numbers a tile's file holds (ADR 010), kept as
   * they are. The same array is uploaded to the GPU, and the shader does
   * the same sum with the same base and step.
   */
  stored: Uint16Array;
  /** The height of a stored 0, in meters. */
  base: number;
  /** Meters per stored unit: the heightmap's height resolution. */
  step: number;
  /** Lowest and highest height in meters, leaving out the samples with no data. */
  minHeight: number;
  maxHeight: number;
  /** How many of the samples have no data. */
  missing: number;
  /**
   * The tile's normal texture (`bakeNormals` in normals.ts), when whoever
   * made the heightmap worked it out. The decode worker does. The renderer
   * uploads it when the tile is first drawn and then clears this field, so
   * the bytes are not held twice.
   */
  normals?: Int8Array;
}

/**
 * Ground height at a world position, on the triangles the renderer draws:
 * each cell split along its south-west to north-east diagonal. Undefined
 * outside the heightmap and where a corner of the triangle has no data.
 */
export function heightAt(heightmap: Heightmap, x: number, y: number): number | undefined {
  const { size, spacing, stored, base, step } = heightmap;
  const column = (x - heightmap.west) / spacing;
  const row = (heightmap.north - y) / spacing;
  if (!(column >= 0 && row >= 0 && column <= size - 1 && row <= size - 1)) return undefined;

  const c = Math.min(size - 2, Math.floor(column));
  const r = Math.min(size - 2, Math.floor(row));
  const east = column - c;
  const south = row - r;
  const at = (dc: number, dr: number) => {
    const value = stored[(r + dr) * size + c + dc] as number;
    return value === NO_DATA ? NaN : base + value * step;
  };
  const height =
    east + south <= 1
      ? at(0, 0) + east * (at(1, 0) - at(0, 0)) + south * (at(0, 1) - at(0, 0))
      : at(1, 1) + (1 - east) * (at(0, 1) - at(1, 1)) + (1 - south) * (at(1, 0) - at(1, 1));
  return Number.isNaN(height) ? undefined : height;
}

/**
 * The heights of a heightmap in meters, as 32-bit floats, with NaN where
 * there is no data. A megabyte for a tile, so this is for work that is
 * done once and thrown away (working out a tile's normals) and for tests.
 * Nothing keeps the result.
 */
export function heightsInMeters({
  stored,
  base,
  step,
}: Pick<Heightmap, "stored" | "base" | "step">): Float32Array {
  const heights = new Float32Array(stored.length);
  for (let i = 0; i < stored.length; i++) {
    const value = stored[i] as number;
    heights[i] = value === NO_DATA ? NaN : base + value * step;
  }
  return heights;
}

/** The smallest step `storeHeights` uses: a tenth of a millimeter. */
const FINEST_STEP = 1e-4;

/**
 * Heights in meters, with NaN for no data, as the 16-bit numbers a
 * heightmap holds. For ground that did not come from a tile file, such as
 * the stand-in hills: the base is its lowest height, and the step is the
 * smallest that lets its highest fit, so each height moves by half a step
 * at most (5 mm for ground with 650 m between its lowest and highest).
 */
export function storeHeights(
  heights: Float32Array,
): Pick<Heightmap, "stored" | "base" | "step" | "minHeight" | "maxHeight" | "missing"> {
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < heights.length; i++) {
    const height = heights[i] as number;
    if (height < low) low = height;
    if (height > high) high = height;
  }
  // No ground at all: every sample is stored as "no data".
  if (low > high) low = high = 0;
  // Both go to the GPU as 32-bit floats, so they are rounded to that here.
  const base = Math.fround(low);
  const step = Math.fround(Math.max(FINEST_STEP, (high - base) / (NO_DATA - 1)));
  const stored = new Uint16Array(heights.length);
  let most = 0;
  let least = NO_DATA;
  let missing = 0;
  for (let i = 0; i < heights.length; i++) {
    const height = heights[i] as number;
    if (height !== height) {
      stored[i] = NO_DATA;
      missing++;
      continue;
    }
    const value = Math.min(NO_DATA - 1, Math.max(0, Math.round((height - base) / step)));
    stored[i] = value;
    if (value > most) most = value;
    if (value < least) least = value;
  }
  const none = missing === heights.length;
  return {
    stored,
    base,
    step,
    minHeight: none ? Infinity : Math.fround(base + least * step),
    maxHeight: none ? -Infinity : Math.fround(base + most * step),
    missing,
  };
}

interface Hill {
  x: number;
  y: number;
  height: number;
  radius: number;
}

// A tall hill with a lower one to its south-east, so that from some angles
// one hides the other. That is what the depth buffer has to get right.
const HILLS: Hill[] = [
  { x: -300, y: 250, height: 620, radius: 430 },
  { x: 620, y: -520, height: 300, radius: 240 },
];

/** Ground height of the stand-in terrain at a world position, in meters. */
function syntheticHeight(x: number, y: number): number {
  // Gentle rolls keep the ground between the hills from being perfectly flat.
  let height = 30 + 18 * Math.sin(x / 260) * Math.cos(y / 310);
  for (const hill of HILLS) {
    const dx = x - hill.x;
    const dy = y - hill.y;
    height += hill.height * Math.exp(-(dx * dx + dy * dy) / (2 * hill.radius * hill.radius));
  }
  return height;
}

/**
 * Stand-in terrain used until a real tile is loaded: two smooth hills on a
 * square centered on the world origin.
 */
export function createSyntheticHeightmap(size = 129, spacing = 20): Heightmap {
  const half = ((size - 1) * spacing) / 2;
  const heights = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      heights[row * size + column] = syntheticHeight(
        -half + column * spacing,
        half - row * spacing,
      );
    }
  }
  return { size, spacing, west: -half, north: half, ...storeHeights(heights) };
}
