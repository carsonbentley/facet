// The ground past a tile's corner, at an inside corner of the built area.
//
// Where a tile's edge has no tile beside it, the tile closes the ground
// with a wall that stands out past the edge (terrain.wgsl), as the next
// coarser tile's wall does. That wall is worked out as if every place past
// the edge had no data. At an inside corner of the built area that is not
// so: the tile across the tile's corner has ground along the line the
// wall's last cell runs up to, and the coarser tile's wall ends on that
// ground and not on the floor.
//
// At two of the four kinds of inside corner that changes nothing that can
// be seen, and at the other two a tile has to be told a few heights of the
// tile across its corner: `beyond_at` in terrain.wgsl has the reasons.
// The heights come from whatever loaded tile holds them, as the samples
// for edge normals do (edges.ts).

import { EAST, WEST } from "./edges";
import { NO_DATA, type Heightmap } from "./heightmap";

/**
 * How many heights a tile is told past a corner: at 1, 2, 4 and so on
 * samples out, as far as the far corner of a tile of 513 samples a side.
 * A wall of each level asks for one and two of its own cells out. Also in
 * terrain.wgsl.
 */
export const BEYOND_COUNT = 10;

/**
 * The two corners a tile is told the ground past, in the order their
 * heights are listed: the north-east and the south-west. For each, the
 * edge of the tile whose wall asks for that ground, and where the tile
 * across the corner lies, in columns and rows.
 */
export const CORNERS = [
  { edge: EAST, across: [1, -1] },
  { edge: WEST, across: [-1, 1] },
] as const;

/**
 * The height of a heightmap at a world position on one of its rows, or NaN
 * if it has no ground there. Between two samples of the row it is the
 * line between them, which is what a tile of that spacing draws.
 */
function heightOnRow(heightmap: Heightmap, x: number, y: number): number {
  const { size, spacing, stored, base, step } = heightmap;
  const row = (heightmap.north - y) / spacing;
  const column = (x - heightmap.west) / spacing;
  if (!Number.isInteger(row) || row < 0 || row > size - 1) return NaN;
  if (!(column >= 0 && column <= size - 1)) return NaN;
  const west = Math.floor(column);
  const at = (c: number) => {
    const value = stored[row * size + c] as number;
    return value === NO_DATA ? NaN : base + value * step;
  };
  const share = column - west;
  return share === 0 ? at(west) : at(west) + share * (at(west + 1) - at(west));
}

/**
 * The heights past a tile's corners, for `closeCorners` of a tile: for
 * each corner of CORNERS, BEYOND_COUNT heights in meters along the line
 * of the tile's north or south row, going away from the tile, with NaN
 * where there is no ground.
 *
 * `across` holds, for each corner, a loaded heightmap that covers the tile
 * across it, or nothing: then that corner's heights are all NaN, and the
 * tile's wall there is as it would be with nothing across. A heightmap of
 * a coarser level has every second, fourth or eighth of the samples, and
 * the ones in between are read off the line between two it has.
 */
export function groundBeyond(
  heightmap: Heightmap,
  across: readonly (Heightmap | undefined)[],
): Float32Array {
  const { size, spacing, west, north } = heightmap;
  const side = (size - 1) * spacing;
  const beyond = new Float32Array(CORNERS.length * BEYOND_COUNT).fill(NaN);
  CORNERS.forEach(({ across: [east, south] }, corner) => {
    const from = across[corner];
    if (!from) return;
    const x = east > 0 ? west + side : west;
    const y = south > 0 ? north - side : north;
    for (let level = 0; level < BEYOND_COUNT && 1 << level <= size - 1; level++) {
      beyond[corner * BEYOND_COUNT + level] = heightOnRow(
        from,
        x + east * (1 << level) * spacing,
        y,
      );
    }
  });
  return beyond;
}
