// The morphing of far ground toward coarser levels, worked out on the CPU:
// a second, independent copy of the rule in src/shaders/terrain.wgsl, as
// docs/architecture/renderer/streaming.md states it. The render test draws
// a frame, morphs the same tiles here, and ray casts the result.

/** Where in a band the change to the next level starts. MORPH_START in terrain.wgsl. */
export const MORPH_START = 1.5;

/** How many times `value` can be halved and stay whole. */
function halvings(value) {
  let count = 0;
  while (value > 0 && value % 2 === 0) {
    value /= 2;
    count++;
  }
  return count;
}

/**
 * The corners of the flat triangle that a tile `step` samples coarser draws
 * over a point of the grid, as [column, row, weight]. A corner with weight
 * 0 may lie outside the tile.
 */
function cornersAt(column, row, step) {
  const c = Math.floor(column / step) * step;
  const r = Math.floor(row / step) * step;
  const east = (column - c) / step;
  const south = (row - r) / step;
  // Split along the south-west to north-east diagonal.
  return east + south <= 1
    ? [
        [c, r, 1 - east - south],
        [c + step, r, east],
        [c, r + step, south],
      ]
    : [
        [c + step, r + step, east + south - 1],
        [c, r + step, 1 - east],
        [c + step, r, 1 - south],
      ];
}

/**
 * Height at a sample as the tile `step` samples coarser has it. NaN if a
 * corner that counts has no data.
 */
function coarseHeight({ size, heights }, column, row, step) {
  let height = 0;
  for (const [cornerColumn, cornerRow, weight] of cornersAt(column, row, step)) {
    if (weight > 0) height += weight * heights[cornerRow * size + cornerColumn];
  }
  return height;
}

/** The level a distance in bands calls for, counted from the tile's own, and how far into the next. */
function morphAt(bands, coarsest) {
  if (bands < MORPH_START) return { level: 0, t: 0 };
  const level = Math.min(coarsest, Math.floor(Math.log2(bands)));
  if (level === coarsest) return { level, t: 0 };
  const t = (bands / 2 ** level - MORPH_START) / (2 - MORPH_START);
  return { level, t: Math.min(1, Math.max(0, t)) };
}

/**
 * The heightmap as the renderer draws it for a camera at `eye`: the same
 * grid, with each sample moved to the shape of the level its distance
 * calls for. `fullDetailDistance` is the frame's. 0 leaves the tile as it is.
 */
export function morphed(heightmap, eye, fullDetailDistance) {
  if (!(fullDetailDistance > 0)) return heightmap;
  const { size, spacing, west, north, heights } = heightmap;
  const coarsest = halvings(size - 1);
  const out = new Float32Array(heights.length);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      const own = heights[index];
      out[index] = own;
      if (Number.isNaN(own)) continue;
      const distance = Math.hypot(
        west + column * spacing - eye[0],
        north - row * spacing - eye[1],
        own - eye[2],
      );
      const { level, t } = morphAt(distance / (spacing * fullDetailDistance), coarsest);
      if (level === 0 && t === 0) continue;
      const near = coarseHeight(heightmap, column, row, 2 ** level);
      const far = t > 0 ? coarseHeight(heightmap, column, row, 2 ** (level + 1)) : near;
      out[index] = near + (far - near) * t;
    }
  }
  // The tile as it was decoded goes along, for the slopes.
  return { ...heightmap, heights: out, decoded: heightmap };
}

/**
 * The slope a tile `step` samples coarser gives one of its samples: the
 * height difference between the neighbors on either side, over the
 * distance between them, one-sided on the tile's edge.
 */
function slopeAtSample({ size, spacing, heights }, column, row, step) {
  const west = Math.max(column - step, 0);
  const east = Math.min(column + step, size - 1);
  const north = Math.max(row - step, 0);
  const south = Math.min(row + step, size - 1);
  return [
    (heights[row * size + east] - heights[row * size + west]) / ((east - west) * spacing),
    (heights[north * size + column] - heights[south * size + column]) / ((south - north) * spacing),
  ];
}

/** The slope a tile `step` samples coarser shades a point of the grid with. */
function coarseSlope(tile, column, row, step) {
  const slope = [0, 0];
  for (const [cornerColumn, cornerRow, weight] of cornersAt(column, row, step)) {
    if (weight <= 0) continue;
    const [east, north] = slopeAtSample(tile, cornerColumn, cornerRow, step);
    slope[0] += weight * east;
    slope[1] += weight * north;
  }
  return slope;
}

/**
 * The slope the renderer shades a point of the ground with, in meters per
 * meter toward east and north: the slopes of the level its distance calls
 * for, changing into the next. `tile` is the tile as decoded and `point` a
 * world position on the drawn ground. NaN beside samples with no data.
 */
export function shadedSlopeAt(tile, point, eye, fullDetailDistance) {
  const { size, spacing, west, north } = tile;
  const column = Math.min(size - 1, Math.max(0, (point[0] - west) / spacing));
  const row = Math.min(size - 1, Math.max(0, (north - point[1]) / spacing));
  if (!(fullDetailDistance > 0)) return coarseSlope(tile, column, row, 1);
  const distance = Math.hypot(point[0] - eye[0], point[1] - eye[1], point[2] - eye[2]);
  const { level, t } = morphAt(distance / (spacing * fullDetailDistance), halvings(size - 1));
  const near = coarseSlope(tile, column, row, 2 ** level);
  if (t === 0) return near;
  const far = coarseSlope(tile, column, row, 2 ** (level + 1));
  return [near[0] + (far[0] - near[0]) * t, near[1] + (far[1] - near[1]) * t];
}
