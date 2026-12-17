// A heightmap is a square grid of ground heights. It is laid out like the
// source rasters: row 0 is the north edge, column 0 is the west edge.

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
   * Heights in meters, row by row from the north-west corner: `row * size + column`.
   * NaN where the ground was not surveyed.
   */
  heights: Float32Array;
  /** Lowest and highest height in `heights`, leaving out the NaNs. */
  minHeight: number;
  maxHeight: number;
  /**
   * How many of the heights are NaN, when whoever made the heightmap
   * counted. The tile decoder does, off the page's thread, which saves the
   * renderer a pass over the heights to find out.
   */
  missing?: number;
  /**
   * The tile's normal texture (`bakeNormals` in normals.ts), when whoever
   * made the heightmap worked it out. The decode worker does. The renderer
   * uploads it and then clears this field, so the bytes are not held twice.
   */
  normals?: Int8Array;
}

/**
 * Ground height at a world position, on the triangles the renderer draws:
 * each cell split along its south-west to north-east diagonal. Undefined
 * outside the heightmap and where a corner of the triangle has no data.
 */
export function heightAt(heightmap: Heightmap, x: number, y: number): number | undefined {
  const { size, spacing, heights } = heightmap;
  const column = (x - heightmap.west) / spacing;
  const row = (heightmap.north - y) / spacing;
  if (!(column >= 0 && row >= 0 && column <= size - 1 && row <= size - 1)) return undefined;

  const c = Math.min(size - 2, Math.floor(column));
  const r = Math.min(size - 2, Math.floor(row));
  const east = column - c;
  const south = row - r;
  const at = (dc: number, dr: number) => heights[(r + dr) * size + c + dc] as number;
  const height =
    east + south <= 1
      ? at(0, 0) + east * (at(1, 0) - at(0, 0)) + south * (at(0, 1) - at(0, 0))
      : at(1, 1) + (1 - east) * (at(0, 1) - at(1, 1)) + (1 - south) * (at(1, 0) - at(1, 1));
  return Number.isNaN(height) ? undefined : height;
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
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const height = syntheticHeight(-half + column * spacing, half - row * spacing);
      heights[row * size + column] = height;
      minHeight = Math.min(minHeight, height);
      maxHeight = Math.max(maxHeight, height);
    }
  }
  return { size, spacing, west: -half, north: half, heights, minHeight, maxHeight };
}
