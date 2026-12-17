// The morphing of far ground toward coarser levels and the normals it is
// lit with, worked out on the CPU: a second, independent copy of the rule
// in src/shaders/terrain.wgsl and of src/terrain/normals.ts, as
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
 * corner that counts has no data: the point is then not on the ground but
 * on a wall that closes the ground's edge, or on nothing.
 */
function coarseHeight({ size, heights }, column, row, step) {
  let height = 0;
  for (const [cornerColumn, cornerRow, weight] of cornersAt(column, row, step)) {
    if (weight > 0) height += weight * heights[cornerRow * size + cornerColumn];
  }
  return height;
}

/** The level a distance in bands calls for, counted from the tile's own, and how far into the next. */
function byDistance(bands, coarsest) {
  if (bands < MORPH_START) return { level: 0, t: 0 };
  const level = Math.min(coarsest, Math.floor(Math.log2(bands)));
  if (level === coarsest) return { level, t: 0 };
  const t = (bands / 2 ** level - MORPH_START) / (2 - MORPH_START);
  return { level, t: Math.min(1, Math.max(0, t)) };
}

/**
 * The level a point is drawn at: the one its distance calls for, or
 * `coarseness` levels up if that is more. A tile that went on screen late
 * is held that far up while it is eased in, and at 0 otherwise.
 */
function morphAt(bands, coarsest, coarseness = 0) {
  const far = byDistance(bands, coarsest);
  const least = Math.min(coarseness, coarsest);
  if (least <= far.level + far.t) return far;
  return { level: Math.floor(least), t: least - Math.floor(least) };
}

/**
 * How many levels up a tile is still drawn, `elapsedMs` after it went on
 * screen `start` levels up, when one level takes `easeMs`: the second copy
 * of src/terrain/ease.ts. Above one level it falls by the factor e every
 * `easeMs`, and the last level goes at an even pace.
 */
export function easedCoarseness(start, elapsedMs, easeMs) {
  let left = start;
  let time = elapsedMs / easeMs;
  if (left > 1) {
    const untilOne = Math.log(left);
    if (time < untilOne) return left / Math.E ** time;
    time -= untilOne;
    left = 1;
  }
  return Math.max(left - time, 0);
}

/**
 * The heightmap as the renderer draws it for a camera at `eye`: the same
 * grid, with each sample moved to the shape of the level its distance
 * calls for. `fullDetailDistance` is the frame's. 0 leaves the tile as it
 * is. `coarseness` is what a tile being eased in is held at. `floor` is the
 * height a sample with no data stands at, which its distance is measured
 * to. Left out, such a sample stays without ground at every level.
 */
export function morphed(heightmap, eye, fullDetailDistance, coarseness = 0, floor = NaN) {
  if (!(fullDetailDistance > 0)) return heightmap;
  const { size, spacing, west, north, heights } = heightmap;
  const coarsest = halvings(size - 1);
  const out = new Float32Array(heights.length);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      const own = heights[index];
      out[index] = own;
      const standsAt = Number.isNaN(own) ? floor : own;
      if (Number.isNaN(standsAt)) continue;
      const distance = Math.hypot(
        west + column * spacing - eye[0],
        north - row * spacing - eye[1],
        standsAt - eye[2],
      );
      const { level, t } = morphAt(distance / (spacing * fullDetailDistance), coarsest, coarseness);
      if (level === 0 && t === 0) continue;
      // The ground is where the level drawn has ground, and the next one
      // too once the change into it has begun. A sample with no data of
      // its own is ground where the coarser level draws ground over it.
      const near = coarseHeight(heightmap, column, row, 2 ** level);
      const far = t > 0 ? coarseHeight(heightmap, column, row, 2 ** (level + 1)) : near;
      out[index] = near + (far - near) * t;
    }
  }
  // The tile as it was decoded goes along, for the slopes.
  return { ...heightmap, heights: out, decoded: heightmap, coarseness };
}

/**
 * The surface normal a tile `step` samples coarser keeps for one of its
 * samples, as its east and north parts: `normalize(-rise east, -rise north,
 * 1)`, where each rise is the height difference between the neighbors on
 * either side over the distance between them, one-sided on the tile's
 * edge. Each part is rounded to the 127ths the normal texture stores. NaN
 * at and beside samples with no data.
 */
function storedNormal({ size, spacing, heights }, column, row, step) {
  const west = Math.max(column - step, 0);
  const east = Math.min(column + step, size - 1);
  const north = Math.max(row - step, 0);
  const south = Math.min(row + step, size - 1);
  const riseEast =
    (heights[row * size + east] - heights[row * size + west]) / ((east - west) * spacing);
  const riseNorth =
    (heights[north * size + column] - heights[south * size + column]) / ((south - north) * spacing);
  const length = Math.hypot(riseEast, riseNorth, 1) + 0 * heights[row * size + column];
  return [
    Math.round((-riseEast / length) * 127) / 127,
    Math.round((-riseNorth / length) * 127) / 127,
  ];
}

/**
 * The normal a tile `step` samples coarser lights a point of the grid
 * with: the stored normals of its four samples around the point, blended
 * by how close the point is to each.
 */
function coarseNormal(tile, column, row, step) {
  const last = (tile.size - 1) / step;
  const c = Math.min(last - 1, Math.floor(column / step));
  const r = Math.min(last - 1, Math.floor(row / step));
  const east = column / step - c;
  const south = row / step - r;
  const normal = [0, 0];
  for (const [dc, dr, weight] of [
    [0, 0, (1 - east) * (1 - south)],
    [1, 0, east * (1 - south)],
    [0, 1, (1 - east) * south],
    [1, 1, east * south],
  ]) {
    if (weight <= 0) continue;
    const [x, y] = storedNormal(tile, (c + dc) * step, (r + dr) * step, step);
    normal[0] += weight * x;
    normal[1] += weight * y;
  }
  return normal;
}

/**
 * The slope the renderer shades a point of the ground with, in meters per
 * meter toward east and north: from the normals of the level its distance
 * calls for, changing into the next. `tile` is the tile as decoded and
 * `point` a world position on the drawn ground. `fullDetailDistance` 0 is
 * a tile drawn with its own samples. NaN beside samples with no data.
 */
export function shadedSlopeAt(tile, point, eye, fullDetailDistance, coarseness = 0) {
  const { size, spacing, west, north } = tile;
  const column = Math.min(size - 1, Math.max(0, (point[0] - west) / spacing));
  const row = Math.min(size - 1, Math.max(0, (north - point[1]) / spacing));
  let normal;
  if (!(fullDetailDistance > 0)) {
    normal = coarseNormal(tile, column, row, 1);
  } else {
    const distance = Math.hypot(point[0] - eye[0], point[1] - eye[1], point[2] - eye[2]);
    const { level, t } = morphAt(
      distance / (spacing * fullDetailDistance),
      halvings(size - 1),
      coarseness,
    );
    normal = coarseNormal(tile, column, row, 2 ** level);
    if (t > 0) {
      const far = coarseNormal(tile, column, row, 2 ** (level + 1));
      normal = [normal[0] + (far[0] - normal[0]) * t, normal[1] + (far[1] - normal[1]) * t];
    }
  }
  // The up part is what is left of the unit length.
  const up = Math.sqrt(Math.max(1 - normal[0] ** 2 - normal[1] ** 2, 0));
  return [-normal[0] / up, -normal[1] / up];
}
