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
type HeightRange = readonly [number, number];
export type LoadedRange = (id: TileId) => HeightRange | undefined;

/**
 * How far beyond the edge of the screen a tile is asked for, as a share of
 * the distance from the middle of the screen to that edge. A tile that
 * scrolls into view is then loaded before it gets there. Without this a
 * pan asked for each tile only once it was on screen, and its parent went
 * back over the sharp tiles beside it until it arrived. The number is
 * chosen from a measured pan: see "Asked for ahead" in
 * docs/architecture/renderer/streaming.md.
 */
export const AHEAD_MARGIN = 0.25;

/**
 * A tile that is too coarse for where it is counts as close to being drawn
 * from this share on of the distance that draws it: the camera has only to
 * pull back by a third. The stream has a tile's normals ready from then on
 * (see "Normals back before they are needed" in
 * docs/architecture/renderer/streaming.md).
 */
export const NEARLY_FINE_ENOUGH = 0.75;

export interface Selection {
  /** Loaded tiles that together cover the visible ground once, with no overlap. */
  draw: TileId[];
  /** Tiles the view needs now that are not loaded yet, most important first. */
  fetch: TileId[];
  /**
   * Tiles just off screen that are not loaded yet. Nothing on screen waits
   * for them, so they are fetched after the ones in `fetch`.
   */
  ahead: TileId[];
  /**
   * Loaded tiles that are not drawn and that a small move of the camera
   * would put on screen: a tile just off screen that would be drawn there,
   * a tile with a child just off screen that is not loaded, which a pan
   * that way puts back over its children, and a tile the camera has
   * nearly pulled far enough away from (NEARLY_FINE_ENOUGH). A tile can
   * be here and in `draw`, when it is drawn for another reason.
   */
  soon: TileId[];
  /** Meters from the camera to the nearest tile on screen, drawn or walked through. Infinity with none. */
  nearest: number;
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

const STILL: Point = [0, 0, 0];
const isStill = (lead: Point) => lead[0] === 0 && lead[1] === 0 && lead[2] === 0;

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
 * Whether a box is certainly beyond one edge of the view: all eight corners
 * are beyond the same edge, or all behind the camera.
 *
 * With a `margin` the view is taken that much wider and higher than the
 * screen: 0.25 adds a quarter of the half-width beyond the left and the
 * right edge, and a quarter of the half-height above and below.
 *
 * With a `lead` the question is asked of the view on its whole way to
 * where the camera will be: the box is certainly beyond one edge only if
 * it is beyond that same edge from both ends of the way, and then it is
 * from everywhere between.
 */
function isBeyondAnEdge(box: Box, viewProjection: Mat4, margin: number, lead: Point): boolean {
  // Column-major: element (row, column) is at column * 4 + row.
  const [m0, m1, , m3, m4, m5, , m7, m8, m9, , m11, m12, m13, , m15] =
    viewProjection as unknown as Mat16;
  let left = 0;
  let right = 0;
  let below = 0;
  let above = 0;
  let behind = 0;
  // Seen from a camera that has moved by `lead`, the box is where it would
  // be for this one had the box moved the other way.
  const ends = isStill(lead) ? 1 : 2;
  for (let end = 0; end < ends; end++) {
    for (let corner = 0; corner < 8; corner++) {
      const x = (corner & 1 ? box.high[0] : box.low[0]) - end * lead[0];
      const y = (corner & 2 ? box.high[1] : box.low[1]) - end * lead[1];
      const z = (corner & 4 ? box.high[2] : box.low[2]) - end * lead[2];
      const clipX = m0 * x + m4 * y + m8 * z + m12;
      const clipY = m1 * x + m5 * y + m9 * z + m13;
      const clipW = m3 * x + m7 * y + m11 * z + m15;
      const edge = clipW * (1 + margin);
      if (clipX < -edge) left++;
      if (clipX > edge) right++;
      if (clipY < -edge) below++;
      if (clipY > edge) above++;
      if (clipW <= 0) behind++;
    }
  }
  const all = ends * 8;
  return left === all || right === all || below === all || above === all || behind === all;
}

/**
 * The directions of the four rays along the corners of the view, from the
 * eye outward. Everything on screen lies between them. Each is where two
 * of the view's side planes meet, so they come from the matrix's own
 * numbers with no inverse to lose precision in.
 */
function cornerRays(viewProjection: Mat4, margin: number): Point[] {
  // Column-major: element (row, column) is at column * 4 + row.
  const [m0, m1, , m3, m4, m5, , m7, m8, m9, , m11] = viewProjection as unknown as Mat16;
  const reach = 1 + margin;
  // A point is inside the left edge where reach * w + x is positive, and so on.
  const side = (sign: number, a: number, b: number, c: number): Point => [
    reach * m3 + sign * a,
    reach * m7 + sign * b,
    reach * m11 + sign * c,
  ];
  const sides = [
    side(1, m0, m4, m8),
    side(1, m1, m5, m9),
    side(-1, m0, m4, m8),
    side(-1, m1, m5, m9),
  ];
  return sides.map((a, i) => {
    const b = sides[(i + 1) % 4] as Point;
    const ray: Point = [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    // Of the line's two directions, the one that leads away in front of the camera.
    const forward = ray[0] * m3 + ray[1] * m7 + ray[2] * m11;
    return forward >= 0 ? ray : [-ray[0], -ray[1], -ray[2]];
  });
}

/** Numbers kept for each direction in `axesOf`: the direction, how far along it the eye is, and which way the view leads. */
const AXIS_NUMBERS = 5;

/**
 * The directions along which a box and a view may turn out to be apart,
 * besides the view's own edges: the three a box's faces look along, and
 * the twelve square to one of a box's edges and one corner ray. Together
 * these are all a box and a view can be told apart by, if they can be at
 * all. The view is taken to start at the eye, not the near plane, and to
 * have no far end.
 *
 * Only a direction along which the whole view leads one way is of use. The
 * last number of each is 1 if everything in view is at least as far along
 * it as the eye, and -1 if at most as far.
 */
function axesOf(eye: Point, rays: Point[]): Float64Array {
  const units: Point[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const directions = [...units];
  for (const [ux, uy, uz] of units) {
    for (const [rx, ry, rz] of rays) {
      directions.push([uy * rz - uz * ry, uz * rx - ux * rz, ux * ry - uy * rx]);
    }
  }
  const along = ([ax, ay, az]: Point, [x, y, z]: Point) => ax * x + ay * y + az * z;
  const axes: number[] = [];
  for (const direction of directions) {
    const onward = rays.every((ray) => along(direction, ray) >= 0);
    const backward = rays.every((ray) => along(direction, ray) <= 0);
    if (onward !== backward) axes.push(...direction, along(direction, eye), onward ? 1 : -1);
  }
  return new Float64Array(axes);
}

/**
 * Whether the whole view is to one side of a box along some direction: the
 * eye is past the box and no corner ray comes back toward it. A box much
 * larger than the view, lying past a corner of the screen, has corners
 * beyond different edges and is not ruled out by the edges alone.
 *
 * With a `lead` the view must be to that side of the box along the same
 * direction from both ends of the camera's way.
 */
function viewMisses({ low, high }: Box, axes: Float64Array, lead: Point): boolean {
  for (let i = 0; i < axes.length; i += AXIS_NUMBERS) {
    // Turned so that the view leads onward: then the box's farthest corner counts.
    const way = axes[i + 4] as number;
    const x = (axes[i] as number) * way;
    const y = (axes[i + 1] as number) * way;
    const z = (axes[i + 2] as number) * way;
    const reach =
      x * (x > 0 ? high[0] : low[0]) +
      y * (y > 0 ? high[1] : low[1]) +
      z * (z > 0 ? high[2] : low[2]);
    // A camera that goes back along the direction has the box reach further.
    const gained = Math.max(0, -(x * lead[0] + y * lead[1] + z * lead[2]));
    if ((axes[i + 3] as number) * way > reach + gained) return true;
  }
  return false;
}

/**
 * A test for one view: whether a box is certainly off screen, or with a
 * `margin` certainly not within that share of the screen beyond its edges.
 * A box this does not rule out may still be off screen. That costs a
 * wasted draw, and where the box is a tile's child that is not loaded, it
 * holds the tile's other children back until it is.
 *
 * With a `lead`, how far the camera will have moved without turning, the
 * box is ruled out only if it is certainly out of that reach all the way
 * there.
 */
export function offScreenTest(
  view: Pick<SelectionView, "eye" | "viewProjection">,
  margin = 0,
  lead: Point = STILL,
): (box: Box) => boolean {
  const axes = axesOf(view.eye, cornerRays(view.viewProjection, margin));
  return (box) =>
    isBeyondAnEdge(box, view.viewProjection, margin, lead) || viewMisses(box, axes, lead);
}

/** In how many steps the camera's way is walked to find where it comes closest to a tile. */
const LEAD_STEPS = 4;

/**
 * Picks the tiles to draw and the tiles to fetch for one view.
 *
 * A tile is replaced by its children only when every child the view can see
 * is loaded. Until then the tile itself stays on screen, so a view is never
 * left with a hole while finer tiles are on their way, and no ground is
 * ever drawn twice.
 *
 * Ground within `margin` of the screen's edge is walked the same way, down
 * to the tiles that would be drawn if it were on screen, but only to ask
 * for them. Nothing there is drawn, and nothing on screen waits for it.
 *
 * `lead` is how far the camera is expected to move, without turning,
 * before a tile asked for now has arrived. The ground the view passes
 * over on its way there is asked for like the ground within `margin`, at
 * the level the camera will need when it is closest. With no lead a fast
 * pan on a slow connection reaches its tiles before they do. What is
 * drawn does not depend on it.
 */
export function selectTiles(
  pyramid: Pyramid,
  view: SelectionView,
  loaded: LoadedRange,
  margin = AHEAD_MARGIN,
  lead: Point = STILL,
): Selection {
  const draw: TileId[] = [];
  const fetch: TileId[] = [];
  const ahead: TileId[] = [];
  const soon: TileId[] = [];
  let nearest = Infinity;
  const offScreen = offScreenTest(view);
  const led = !isStill(lead);
  const outOfReach = margin > 0 || led ? offScreenTest(view, margin, lead) : () => true;
  /** The least distance to a box from the camera's way to where it will be. */
  const nearestOnTheWay = (box: Box, fromHere: number): number => {
    let nearest = fromHere;
    for (let step = 1; step <= LEAD_STEPS; step++) {
      const share = step / LEAD_STEPS;
      nearest = Math.min(
        nearest,
        distanceTo(box, [
          view.eye[0] + lead[0] * share,
          view.eye[1] + lead[1] * share,
          view.eye[2] + lead[2] * share,
        ]),
      );
    }
    return Math.max(nearest, 1e-3);
  };

  /** `seen` is false for a tile whose parent is itself off screen. */
  const visit = (id: TileId, range: HeightRange, seen: boolean): void => {
    const footprint = pyramid.footprint(id);
    const box = boxOf(footprint, range, 0);
    seen &&= !offScreen(box);
    if (!seen && outOfReach(box)) return;

    const fromHere = Math.max(distanceTo(box, view.eye), 1e-3);
    if (seen) nearest = Math.min(nearest, fromHere);
    const fromTheWay = led ? nearestOnTheWay(box, fromHere) : fromHere;
    // A tile on screen is drawn for where the camera is. One that is not
    // is wanted for where the camera will be when it is.
    const distance = seen ? fromHere : fromTheWay;
    const fineEnoughFrom = footprint.spacing * fullDetailDistance(view.pixelsPerRadian);
    if (id.level === 0 || distance >= fineEnoughFrom) {
      if (seen) draw.push(id);
      else soon.push(id);
      // A drawn tile the camera is coming closer to will be too coarse by
      // the time its children could arrive. They are asked for now, like
      // tiles off screen.
      if (!seen || id.level === 0 || fromTheWay >= fineEnoughFrom) return;
      seen = false;
    }

    // A child's own height range is not known until it is loaded. Its
    // parent's is close, and one cell of slack covers the samples the
    // parent skips.
    const visible: TileId[] = [];
    const beside: TileId[] = [];
    let exist = 0;
    for (const child of childrenOf(id)) {
      if (!pyramid.has(child)) continue;
      exist++;
      const childBox = boxOf(pyramid.footprint(child), range, footprint.spacing);
      if (seen && !offScreen(childBox)) visible.push(child);
      else if (!outOfReach(childBox)) beside.push(child);
    }
    // Every sample of this tile with ground lies in a child the pyramid
    // has: a tile is left out only if it has none. So if each child is
    // off screen, the tile is, although its own box as a whole could not
    // be ruled out, as when it leaves by a corner of the screen. Drawing
    // it would put a coarser tile on for a frame where finer ones had
    // just been. With no children at all the tile is what there is.
    if (visible.length === 0 && exist > 0) seen = false;
    const visibleRanges = visible.map(loaded);
    const besideRanges = beside.map(loaded);
    const before = fetch.length;
    const aheadBefore = ahead.length;
    visible.forEach((child, i) => visibleRanges[i] || fetch.push(child));
    beside.forEach((child, i) => besideRanges[i] || ahead.push(child));
    if (ahead.length > aheadBefore || distance >= NEARLY_FINE_ENOUGH * fineEnoughFrom) {
      soon.push(id);
    }
    if (seen && (visible.length === 0 || fetch.length > before)) {
      draw.push(id);
      return;
    }
    visible.forEach((child, i) => visit(child, visibleRanges[i] as HeightRange, true));
    beside.forEach((child, i) => besideRanges[i] && visit(child, besideRanges[i], false));
  };

  for (const root of pyramid.roots) {
    // Nothing is known about a root's heights before it is loaded, and it
    // is always wanted: it is what is drawn while everything else loads.
    const range = loaded(root);
    if (!range) fetch.push(root);
    else visit(root, range, true);
  }
  return { draw, fetch, ahead, soon, nearest };
}
