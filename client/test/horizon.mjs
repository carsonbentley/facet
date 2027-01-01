// The tests' own reader of a horizon file, and their own copy of the
// shadow lookup: how much of the sun shows over the skyline at a point.
// Written apart from the app's reader (src/terrain/fhz1.ts) and from the
// shader, from the format's table of bytes in
// docs/architecture/pipelines/horizons.md and the rule in ADR 015, so a
// frame can be checked against something that does not share their code.

const HEADER_BYTES = 20;
/** Degrees the sun is wide as seen from the ground. SUN_WIDTH in terrain.wgsl. */
export const SUN_WIDTH = 32 / 60;
const DEGREES = Math.PI / 180;

/** Reads a horizon file's bytes, with any compression already removed. */
export function readHorizonFile(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const letters = String.fromCharCode(...bytes.subarray(0, 4));
  if (letters !== "FHZ1") throw new Error(`a horizon file starts with FHZ1, not ${letters}`);
  const places = view.getUint16(4, true);
  const directions = view.getUint8(6);
  const skylines = [];
  let at = HEADER_BYTES;
  for (let direction = 0; direction < directions; direction++) {
    const rows = [];
    for (let row = 0; row < places; row++) {
      const values = [];
      for (let column = 0; column < places; column++) {
        const folded = bytes[at++];
        const residual = folded % 2 === 0 ? folded / 2 : -(folded + 1) / 2;
        // The file holds the change, from the direction before, of each
        // place's difference from the place to its west.
        const before = direction > 0 ? skylines[direction - 1][row] : undefined;
        const westBefore = before ? before[column] - (column > 0 ? before[column - 1] : 0) : 0;
        const west = column > 0 ? values[column - 1] : 0;
        values.push((((west + westBefore + residual) % 256) + 256) % 256);
      }
      rows.push(values);
    }
    skylines.push(rows);
  }
  return {
    places,
    directions,
    firstBearing: view.getFloat32(8, true),
    bearingStep: view.getFloat32(12, true),
    angleStep: view.getFloat32(16, true),
    /** skylines[direction][row][column], in stored units. */
    skylines,
  };
}

/** The same skylines as one flat list, a direction at a time, as the file means them. */
export function flatSkylines({ skylines }) {
  return skylines.flat(2);
}

/**
 * The skyline toward the sun at a point of a map, in degrees above level.
 * `east` and `south` are the point's place in the map as shares of its
 * side, from its north-west place. Blended between the four places round
 * the point and between the two directions either side of the sun's
 * bearing. `azimuth` is in radians clockwise from the grid's north.
 */
export function skylineToward(map, east, south, azimuth) {
  const { places, directions, firstBearing, bearingStep, angleStep, skylines } = map;
  const bearing = (((azimuth / DEGREES) % 360) + 360) % 360;
  const along = Math.min(directions - 1, Math.max(0, (bearing - firstBearing) / bearingStep));
  const first = Math.min(directions - 2, Math.floor(along));
  const x = Math.min(places - 1, Math.max(0, east * (places - 1)));
  const y = Math.min(places - 1, Math.max(0, south * (places - 1)));
  const column = Math.min(places - 2, Math.floor(x));
  const row = Math.min(places - 2, Math.floor(y));
  const blend = (direction) => {
    const at = (r, c) => skylines[direction][r][c];
    const north = at(row, column) + (at(row, column + 1) - at(row, column)) * (x - column);
    const southern =
      at(row + 1, column) + (at(row + 1, column + 1) - at(row + 1, column)) * (x - column);
    return north + (southern - north) * (y - row);
  };
  const stored = blend(first) + (blend(first + 1) - blend(first)) * (along - first);
  return stored * angleStep;
}

/**
 * How much of the sun's width shows over the skyline at that point: 0 in
 * the shade of other ground, 1 in the open. `sun` has `azimuth` and
 * `elevation` in radians.
 */
export function sunShowing(map, east, south, sun) {
  const skyline = skylineToward(map, east, south, sun.azimuth);
  return Math.min(1, Math.max(0, (sun.elevation / DEGREES - skyline) / SUN_WIDTH + 0.5));
}

/** The tile whose horizon file a tile reads, and the part of it that lies over the tile. */
export function mapOf({ level, column, row }, firstLevel = 2) {
  const up = Math.max(0, firstLevel - level);
  const size = 2 ** up;
  return {
    key: `${level + up}/${Math.floor(column / size)}/${Math.floor(row / size)}`,
    east: (column % size) / size,
    south: (row % size) / size,
    scale: 1 / size,
  };
}
