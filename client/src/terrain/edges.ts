// Slopes on a tile's edge, measured across the edge.
//
// A tile has no samples beyond its own edge, so when its normals are worked
// out (normals.ts) the slope at an edge sample is measured over one step,
// from the inside. The tile on the other side measures the same spot from
// its side, the two disagree a little, and the light does too: a faint
// line along every tile edge on rough ground.
//
// The sample that is missing is in a tile the page already holds: the
// neighbor across the edge, or a coarser tile that covers the ground there.
// This file works the normals of a tile's edge samples out again with those
// samples, the same way normals.ts works out the ones inside. The stream
// has it called when a tile arrives (stream.ts), and the renderer writes
// the result over the edges of the tile's normal texture.
//
// See "Slopes across a tile's edge" in
// docs/architecture/renderer/streaming.md and ADR 022.

import { NO_DATA, type Heightmap } from "./heightmap";
import { normalLayout, NORMAL_TEXEL_BYTES, type NormalLevel } from "./normals";

/** A tile's four edges, in the order everything here lists them. */
export const NORTH = 0;
export const EAST = 1;
export const SOUTH = 2;
export const WEST = 3;
export const EDGES = [NORTH, EAST, SOUTH, WEST] as const;

/** A level of a tile's normals that no loaded tile can mend an edge of. */
export const UNMENDED = Infinity;

/** A run of texels of a tile's normal texture, one texel wide or one high. */
export interface NormalStrip {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The east and north parts of each normal, as in the texture. */
  data: Int8Array;
}

/**
 * The heightmap that holds the ground across each of a tile's edges, in the
 * order north, east, south, west: the neighbor of the tile's own level, or
 * a coarser tile that covers the ground there, which can be the tile's own
 * parent. Undefined where none is loaded.
 */
export type Beside = readonly (Heightmap | undefined)[];

/** The height at a world position if a heightmap has a sample exactly there, and NaN if not. */
function heightIn(heightmap: Heightmap, x: number, y: number): number {
  const { size, spacing } = heightmap;
  const column = (x - heightmap.west) / spacing;
  const row = (heightmap.north - y) / spacing;
  if (!Number.isInteger(column) || !Number.isInteger(row)) return NaN;
  if (column < 0 || row < 0 || column >= size || row >= size) return NaN;
  const stored = heightmap.stored[row * size + column] as number;
  // Rounded to 32 bits, as the heights normals.ts works from are.
  return stored === NO_DATA ? NaN : Math.fround(heightmap.base + stored * heightmap.step);
}

/**
 * The finest level of a tile's normals that a heightmap beside it can mend:
 * 0 for a neighbor of the tile's own level, 1 for one whose samples are
 * twice as far apart, which has the samples the tile's second level needs
 * and not the ones its own level needs.
 */
export function finestMendable(heightmap: Heightmap, beside: Heightmap | undefined): number {
  if (!beside) return UNMENDED;
  return Math.max(0, Math.round(Math.log2(beside.spacing / heightmap.spacing)));
}

export interface Mended {
  /** What to write over the tile's normal texture. Empty if nothing new can be mended. */
  strips: NormalStrip[];
  /** For each edge, the finest level of normals that is now measured across it. */
  mendedFrom: number[];
}

/**
 * Where the samples one step beyond an edge are in the heightmap across
 * it: the first one's place in its `stored`, and how far apart they are
 * there. Undefined if that heightmap does not have every one of them.
 */
function lineIn(
  across: Heightmap,
  x: number,
  y: number,
  stepX: number,
  stepY: number,
  count: number,
): { start: number; stride: number } | undefined {
  const { size, spacing } = across;
  const column = (x - across.west) / spacing;
  const row = (across.north - y) / spacing;
  const columns = stepX / spacing;
  const rows = -stepY / spacing;
  const lastColumn = column + (count - 1) * columns;
  const lastRow = row + (count - 1) * rows;
  for (const value of [column, row, columns, rows]) if (!Number.isInteger(value)) return undefined;
  if (column < 0 || row < 0 || lastColumn >= size || lastRow >= size) return undefined;
  return { start: row * size + column, stride: rows * size + columns };
}

/**
 * The normals of the samples along one edge at one level, each measured
 * with its neighbors on both sides where there are any. Returns how many
 * of the samples have no data; those are left as zeros in `data`.
 *
 * `first`, `along` and `inward` find the edge's samples in the tile's
 * `stored`, and `beyond` and `beyondStride` the samples one step outward in
 * the heightmap across the edge. `pastFirst` and `pastLast` are the heights
 * one step past the two ends of the edge, or NaN. `reach` is one step in
 * meters. The last four say which way the edge runs and which way is
 * outward, as east and north parts.
 *
 * A function of its own, with plain loops and no calls per sample: it runs
 * on the page's thread for every tile that arrives and the tiles beside it.
 */
function normalsAlong(
  data: Int8Array,
  count: number,
  own: Heightmap,
  first: number,
  along: number,
  inward: number,
  across: Heightmap,
  beyond: number,
  beyondStride: number,
  pastFirst: number,
  pastLast: number,
  reach: number,
  alongEast: number,
  alongNorth: number,
  outwardEast: number,
  outwardNorth: number,
): number {
  const { stored, base, step } = own;
  const acrossStored = across.stored;
  const acrossBase = across.base;
  const acrossStep = across.step;
  const lastIndex = count - 1;
  let holes = 0;
  for (let i = 0, at = first, out = 0; i < count; i++, at += along, beyond += beyondStride) {
    let value = stored[at] as number;
    if (value === NO_DATA) {
      holes++;
      out += NORMAL_TEXEL_BYTES;
      continue;
    }
    // Rounded to 32 bits, as the heights normals.ts works from are.
    const here = Math.fround(base + value * step);
    // Each of the four neighbors, or the sample itself where there is
    // none, and how many steps apart the two of each pair then are.
    let lower = here;
    let higher = here;
    let alongSteps = 0;
    if (i > 0) {
      value = stored[at - along] as number;
      if (value !== NO_DATA) {
        lower = Math.fround(base + value * step);
        alongSteps++;
      }
    } else if (pastFirst === pastFirst) {
      lower = pastFirst;
      alongSteps++;
    }
    if (i < lastIndex) {
      value = stored[at + along] as number;
      if (value !== NO_DATA) {
        higher = Math.fround(base + value * step);
        alongSteps++;
      }
    } else if (pastLast === pastLast) {
      higher = pastLast;
      alongSteps++;
    }
    let inside = here;
    let outside = here;
    let acrossSteps = 0;
    value = stored[at + inward] as number;
    if (value !== NO_DATA) {
      inside = Math.fround(base + value * step);
      acrossSteps++;
    }
    value = acrossStored[beyond] as number;
    if (value !== NO_DATA) {
      outside = Math.fround(acrossBase + value * acrossStep);
      acrossSteps++;
    }
    const alongRise = alongSteps > 0 ? (higher - lower) / (alongSteps * reach) : 0;
    const outwardRise = acrossSteps > 0 ? (outside - inside) / (acrossSteps * reach) : 0;
    const riseEast = alongRise * alongEast + outwardRise * outwardEast;
    const riseNorth = alongRise * alongNorth + outwardRise * outwardNorth;
    // Packed as `bakeNormals` packs a normal.
    const scale = 127 / Math.sqrt(riseEast * riseEast + riseNorth * riseNorth + 1);
    data[out++] = ((127.5 - riseEast * scale) | 0) - 127;
    data[out++] = ((127.5 - riseNorth * scale) | 0) - 127;
  }
  return holes;
}

/**
 * Works out again the normals along a tile's edges, for every level that
 * the heightmaps beside it can now supply the samples for and that was not
 * mended before.
 *
 * `mendedFrom` is what an earlier call returned for this tile, or UNMENDED
 * for each edge of a tile whose normals are as normals.ts made them.
 *
 * The rule is the one normals.ts follows inside a tile: the slope at a
 * sample is the height difference between its neighbors on either side
 * over the distance between them, and where a neighbor has no data, or no
 * loaded tile has that sample, the sample itself stands in. A sample with
 * no data keeps the normal it has.
 */
export function mendEdges(
  heightmap: Heightmap,
  beside: Beside,
  mendedFrom: readonly number[],
): Mended {
  const can = EDGES.map((edge) => finestMendable(heightmap, beside[edge]));
  const now = EDGES.map((edge) => Math.min(mendedFrom[edge] as number, can[edge] as number));
  const strips: NormalStrip[] = [];
  if (EDGES.every((edge) => now[edge] === mendedFrom[edge])) return { strips, mendedFrom: now };

  const { size, spacing, stored, west, north } = heightmap;
  const cells = size - 1;
  const layout = normalLayout(size);

  for (const edge of EDGES) {
    const across = beside[edge];
    if (!across) continue;
    const upTo = Math.min(mendedFrom[edge] as number, layout.levels.length);
    const alongRow = edge === NORTH || edge === SOUTH;
    // The edges at the two ends of this one, at its first and its last sample.
    const before = alongRow ? WEST : NORTH;
    const after = alongRow ? EAST : SOUTH;
    for (let k = can[edge] as number; k < upTo; k++) {
      const level = layout.levels[k] as NormalLevel;
      const { step } = level;
      const count = level.size;
      const reach = step * spacing;
      // Where the edge's first sample is in the tile, and the way to the
      // next one along the edge and to the one inward of it.
      const along = alongRow ? step : step * size;
      const first = edge === SOUTH ? cells * size : edge === EAST ? cells : 0;
      const inward =
        edge === NORTH ? step * size : edge === SOUTH ? -step * size : edge === WEST ? step : -step;
      // The same samples one step outward, in the heightmap across the edge.
      const line = lineIn(
        across,
        west + (edge === EAST ? cells * spacing + reach : edge === WEST ? -reach : 0),
        north - (edge === SOUTH ? cells * spacing + reach : edge === NORTH ? -reach : 0),
        alongRow ? reach : 0,
        alongRow ? 0 : -reach,
        count,
      );
      if (!line) continue;
      // The samples one step past each end of the edge are across another edge.
      const endX = west + (edge === EAST ? cells * spacing : 0);
      const endY = north - (edge === SOUTH ? cells * spacing : 0);
      const pastOf = (other: number, steps: number): number => {
        const beyond = beside[other];
        if (!beyond) return NaN;
        return alongRow
          ? heightIn(beyond, endX + steps * reach, endY)
          : heightIn(beyond, endX, endY - steps * reach);
      };
      const pastFirst = pastOf(before, -1);
      const pastLast = pastOf(after, count);

      const data = new Int8Array(count * NORMAL_TEXEL_BYTES);
      const holes = normalsAlong(
        data,
        count,
        heightmap,
        first,
        along,
        inward,
        across,
        line.start,
        line.stride,
        pastFirst,
        pastLast,
        reach,
        // Along a row the samples run west to east, along a column north to
        // south, and outward is north, east, south or west.
        alongRow ? 1 : 0,
        alongRow ? 0 : -1,
        edge === EAST ? 1 : edge === WEST ? -1 : 0,
        edge === NORTH ? 1 : edge === SOUTH ? -1 : 0,
      );

      // A corner is on two edges. If the other edge was mended at this
      // level before, and the tile it was mended from has since been
      // dropped, the corner is left as it is and not made worse.
      const keeps = (other: number) =>
        (mendedFrom[other] as number) <= k && (can[other] as number) > k;
      const from = keeps(before) ? 1 : 0;
      const to = keeps(after) ? count - 1 : count;
      // The edge is written in one piece, or in runs broken where a sample has no data.
      const fixed = edge === NORTH || edge === WEST ? 0 : count - 1;
      const push = (start: number, end: number) => {
        if (end <= start) return;
        strips.push({
          x: level.x + (alongRow ? start : fixed),
          y: level.y + (alongRow ? fixed : start),
          width: alongRow ? end - start : 1,
          height: alongRow ? 1 : end - start,
          data: data.subarray(start * NORMAL_TEXEL_BYTES, end * NORMAL_TEXEL_BYTES),
        });
      };
      if (holes === 0) {
        push(from, to);
        continue;
      }
      let start = from;
      for (let i = from, at = first + from * along; i < to; i++, at += along) {
        if (stored[at] !== NO_DATA) continue;
        push(start, i);
        start = i + 1;
      }
      push(start, to);
    }
  }
  return { strips, mendedFrom: now };
}
