// A second, independent way to find what the camera sees: walk a ray across
// the heightmap on the CPU. The render test compares this with the GPU's
// depth buffer, so the two have to agree on where the ground is.

/** Ground height at a world position, or null outside the heightmap. */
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
  if (east + south <= 1) {
    return northWest + east * (northEast - northWest) + south * (southWest - northWest);
  }
  return southEast + (1 - east) * (southWest - southEast) + (1 - south) * (northEast - southEast);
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

  let previousT = 0;
  let previous = clearance(0);
  for (let t = step; t <= maxDistance; t += step) {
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
