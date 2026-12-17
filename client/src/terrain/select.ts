// Level-of-detail selection: which tiles of the pyramid to draw for a view.
//
// The pyramid is a quadtree. Selection walks it from the coarsest tiles
// down, and at each tile asks one question: seen from here, are this tile's
// samples close enough together on screen? If so the tile is drawn. If not,
// its four children are considered in its place. Ground near the camera
// ends up drawn from fine tiles and ground far away from coarse ones.

import type { Mat4 } from "wgpu-matrix";
import { childrenOf, type Pyramid, type TileFootprint, type TileId } from "./pyramid";

/**
 * The widest one grid cell of a drawn tile may be on screen, in pixels,
 * measured at the tile's nearest point. A tile whose cells are wider is
 * replaced by its children. Lower means sharper ground and more triangles.
 */
export const MAX_CELL_PIXELS = 2;

/**
 * How far away a 1 m grid cell is exactly MAX_CELL_PIXELS wide, in meters.
 * A tile with samples `spacing` apart is fine enough from `spacing` times
 * this distance on. The renderer is given the same number, so that the
 * ground it draws changes shape exactly where selection changes tiles.
 */
export function fullDetailDistance(pixelsPerRadian: number): number {
  return pixelsPerRadian / MAX_CELL_PIXELS;
}

export interface SelectionView {
  /** The camera position in world meters. */
  eye: readonly [number, number, number];
  viewProjection: Mat4;
  /**
   * How many pixels a length covers on screen when it is as far away as it
   * is long: the drawing height in pixels over `2 * tan(fovY / 2)`.
   */
  pixelsPerRadian: number;
}

/**
 * A loaded tile's lowest and highest ground, or undefined if it is not
 * loaded. Selection asks only about tiles the view needs, and the stream
 * relies on that to know which tiles are in use.
 */
export type LoadedRange = (id: TileId) => readonly [number, number] | undefined;

export interface Selection {
  /** Loaded tiles that together cover the visible ground once, with no overlap. */
  draw: TileId[];
  /** Tiles the view wants that are not loaded yet, most important first. */
  fetch: TileId[];
}

type Mat16 = readonly [
  ...[number, number, number, number],
  ...[number, number, number, number],
  ...[number, number, number, number],
  ...[number, number, number, number],
];
type Point = readonly [number, number, number];

interface Box {
  low: Point;
  high: Point;
}

function boxOf(footprint: TileFootprint, range: readonly [number, number], margin: number): Box {
  return {
    low: [footprint.west, footprint.north - footprint.side, range[0] - margin],
    high: [footprint.west + footprint.side, footprint.north, range[1] + margin],
  };
}

/** Meters from a point to the nearest point of a box. 0 inside it. */
function distanceTo(box: Box, point: Point): number {
  const outside = (axis: 0 | 1 | 2) =>
    Math.max(box.low[axis] - point[axis], 0, point[axis] - box.high[axis]);
  return Math.hypot(outside(0), outside(1), outside(2));
}

/**
 * Whether a box is certainly off screen: all eight corners are beyond the
 * same edge of the view, or all behind the camera. A box this does not
 * rule out may still be off screen, which only costs a wasted draw.
 */
export function isOffScreen(box: Box, viewProjection: Mat4): boolean {
  // Column-major: element (row, column) is at column * 4 + row.
  const [m0, m1, , m3, m4, m5, , m7, m8, m9, , m11, m12, m13, , m15] =
    viewProjection as unknown as Mat16;
  let left = 0;
  let right = 0;
  let below = 0;
  let above = 0;
  let behind = 0;
  for (let corner = 0; corner < 8; corner++) {
    const x = corner & 1 ? box.high[0] : box.low[0];
    const y = corner & 2 ? box.high[1] : box.low[1];
    const z = corner & 4 ? box.high[2] : box.low[2];
    const clipX = m0 * x + m4 * y + m8 * z + m12;
    const clipY = m1 * x + m5 * y + m9 * z + m13;
    const clipW = m3 * x + m7 * y + m11 * z + m15;
    if (clipX < -clipW) left++;
    if (clipX > clipW) right++;
    if (clipY < -clipW) below++;
    if (clipY > clipW) above++;
    if (clipW <= 0) behind++;
  }
  return left === 8 || right === 8 || below === 8 || above === 8 || behind === 8;
}

/**
 * Picks the tiles to draw and the tiles to fetch for one view.
 *
 * A tile is replaced by its children only when every child the view can see
 * is loaded. Until then the tile itself stays on screen, so a view is never
 * left with a hole while finer tiles are on their way, and no ground is
 * ever drawn twice.
 */
export function selectTiles(pyramid: Pyramid, view: SelectionView, loaded: LoadedRange): Selection {
  const draw: TileId[] = [];
  const fetch: TileId[] = [];

  const visit = (id: TileId): void => {
    const range = loaded(id);
    if (!range) {
      fetch.push(id);
      return;
    }
    const footprint = pyramid.footprint(id);
    const box = boxOf(footprint, range, 0);
    if (isOffScreen(box, view.viewProjection)) return;

    const distance = Math.max(distanceTo(box, view.eye), 1e-3);
    const fineEnoughFrom = footprint.spacing * fullDetailDistance(view.pixelsPerRadian);
    if (id.level === 0 || distance >= fineEnoughFrom) {
      draw.push(id);
      return;
    }

    // A child's own height range is not known until it is loaded. Its
    // parent's is close, and one cell of slack covers the samples the
    // parent skips.
    const children = childrenOf(id).filter((child) => {
      if (!pyramid.has(child)) return false;
      const childBox = boxOf(pyramid.footprint(child), range, footprint.spacing);
      return !isOffScreen(childBox, view.viewProjection);
    });
    const missing = children.filter((child) => !loaded(child));
    if (children.length === 0 || missing.length > 0) {
      draw.push(id);
      fetch.push(...missing);
      return;
    }
    children.forEach(visit);
  };

  for (const root of pyramid.roots) {
    // Nothing is known about a root's heights before it is loaded, and it
    // is always wanted: it is what is drawn while everything else loads.
    if (!loaded(root)) fetch.push(root);
    else visit(root);
  }
  return { draw, fetch };
}
