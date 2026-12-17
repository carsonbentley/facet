// A second, independent way to find what the camera sees: walk a ray across
// the heightmap on the CPU. The render test compares this with the GPU's
// depth buffer, so the two have to agree on where the ground is.

/**
 * Ground height at a world position, or null where there is no ground:
 * outside the heightmap, or on a triangle with a corner that has no data
 * (NaN), which the renderer does not draw.
 */
export function heightAt(terrain, x, y) {
  const { size, spacing, west, north, heights } = terrain;
  const column = (x - west) / spacing;
  const row = (north - y) / spacing;
  if (column < 0 || row < 0 || column > size - 1 || row > size - 1) return null;

  const c = Math.min(size - 2, Math.floor(column));
  const r = Math.min(size - 2, Math.floor(row));
  const east = column - c; // 0 at the cell's west edge, 1 at its east edge
  const south = row - r; // 0 at the cell's north edge, 1 at its south edge
  const northWest = heights[r * size + c];
  const northEast = heights[r * size + c + 1];
  const southWest = heights[(r + 1) * size + c];
  const southEast = heights[(r + 1) * size + c + 1];

  // Each cell is two flat triangles split along the south-west to north-east
  // diagonal, the same split the renderer's index buffer makes.
  const height =
    east + south <= 1
      ? northWest + east * (northEast - northWest) + south * (southWest - northWest)
      : southEast + (1 - east) * (southWest - southEast) + (1 - south) * (northEast - southEast);
  return Number.isNaN(height) ? null : height;
}

/**
 * How fast the ground rises toward the east and toward the north at a world
 * position, in meters per meter, or null outside the heightmap. This is the
 * slope of the one flat triangle under the point. The renderer instead
 * blends normals measured at the samples (see morph.mjs), so the two agree
 * where the ground is smooth and differ where it is rough.
 */
export function gradientAt(terrain, x, y) {
  const { size, spacing, west, north, heights } = terrain;
  const column = (x - west) / spacing;
  const row = (north - y) / spacing;
  if (column < 0 || row < 0 || column > size - 1 || row > size - 1) return null;

  const c = Math.min(size - 2, Math.floor(column));
  const r = Math.min(size - 2, Math.floor(row));
  const northWest = heights[r * size + c];
  const northEast = heights[r * size + c + 1];
  const southWest = heights[(r + 1) * size + c];
  const southEast = heights[(r + 1) * size + c + 1];

  if (column - c + (row - r) <= 1) {
    return [(northEast - northWest) / spacing, (northWest - southWest) / spacing];
  }
  return [(southEast - southWest) / spacing, (northEast - southEast) / spacing];
}

/**
 * The part of a ray, as a range of distances, that is inside the box around
 * the heightmap: its footprint on the map, from its lowest to its highest
 * point. The ground can only be crossed in there. Returns null if the ray
 * misses the box.
 */
function insideBox(terrain, origin, direction, maxDistance) {
  const side = (terrain.size - 1) * terrain.spacing;
  const low = [terrain.west, terrain.north - side, terrain.minHeight];
  const high = [terrain.west + side, terrain.north, terrain.maxHeight];
  let enter = 0;
  let exit = maxDistance;
  for (let axis = 0; axis < 3; axis++) {
    if (direction[axis] === 0) {
      if (origin[axis] < low[axis] || origin[axis] > high[axis]) return null;
      continue;
    }
    const a = (low[axis] - origin[axis]) / direction[axis];
    const b = (high[axis] - origin[axis]) / direction[axis];
    enter = Math.max(enter, Math.min(a, b));
    exit = Math.min(exit, Math.max(a, b));
  }
  return enter <= exit ? [enter, exit] : null;
}

/**
 * The first point where a ray goes from above the ground to below it, or
 * null if it never does. Coming up through the ground from underneath does
 * not count: the renderer does not draw the underside either.
 */
export function castRay(terrain, origin, direction, maxDistance = 30_000) {
  const step = terrain.spacing / 4;
  const at = (t) => [
    origin[0] + direction[0] * t,
    origin[1] + direction[1] * t,
    origin[2] + direction[2] * t,
  ];
  /** Positive above the ground, negative below, null outside the heightmap. */
  const clearance = (t) => {
    const [x, y, z] = at(t);
    const ground = heightAt(terrain, x, y);
    return ground === null ? null : z - ground;
  };

  // Walking only the stretch inside the box keeps a 1 m tile affordable. The
  // walk starts a step early and ends a step late so the box's own rounding
  // cannot hide a crossing at its faces.
  const range = insideBox(terrain, origin, direction, maxDistance);
  if (!range) return null;
  const start = Math.max(0, range[0] - step);
  const end = Math.min(maxDistance, range[1] + step);

  let previousT = start;
  let previous = clearance(start);
  for (let t = start + step; t <= end; t += step) {
    const current = clearance(t);
    if (previous !== null && current !== null && previous > 0 && current <= 0) {
      // The crossing is between the last two steps. Halve the gap to find it.
      let above = previousT;
      let below = t;
      for (let i = 0; i < 30; i++) {
        const middle = (above + below) / 2;
        if (clearance(middle) > 0) above = middle;
        else below = middle;
      }
      return at((above + below) / 2);
    }
    previousT = t;
    previous = current;
  }
  return null;
}
