// Picking a run: from a click on the view to the run or lift under it.

import type { GroundHeight, OrbitCamera } from "../camera/orbit";
import { groundUnder, rayThrough } from "../camera/ray";
import { strokeAt, type Stroke } from "./runs";

/** How near a click has to be to a line to pick it, in pixels of the view. */
export const PICK_PIXELS = 8;
/** How far a click's ray is followed, as a multiple of the camera's distance from what it looks at. */
const REACH = 50;

/**
 * The run or lift under a point of the view, or `undefined` if the point
 * is on bare ground or sky. `x` and `y` are in pixels from the top left of
 * a view `width` by `height`. `ground` is the height of the ground where
 * it is loaded.
 *
 * The point is followed to the ground, and the nearest line within
 * PICK_PIXELS of it there is the pick: a few meters close up, and more
 * the farther away the ground is, as the line itself is drawn wider.
 */
export function pickRun(
  strokes: readonly Stroke[],
  camera: OrbitCamera,
  { width, height }: { width: number; height: number },
  x: number,
  y: number,
  ground: GroundHeight,
): Stroke | undefined {
  const ray = rayThrough(camera, width / height, x / width, y / height);
  const point = groundUnder(ray, ground, camera.distance * REACH);
  if (!point) return undefined;
  const away = Math.hypot(
    point[0] - ray.origin[0],
    point[1] - ray.origin[1],
    point[2] - ray.origin[2],
  );
  // Meters of ground, across the line of sight, that one pixel covers there.
  const metersPerPixel = (away * 2 * Math.tan(camera.fovY / 2)) / height;
  return strokeAt(strokes, point[0], point[1], PICK_PIXELS * metersPerPixel);
}
